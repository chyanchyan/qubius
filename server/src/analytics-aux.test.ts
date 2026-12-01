import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AnalyticsEvent, AnalyticsRecorder } from "./analytics/types.js";
import type { Discussant } from "./discussion.js";
import type { PrimaryConsultDeps } from "./prl-consult.js";
import type { RoleAgent } from "./role-agent.js";
import { instrumentAuxModelCall, Runtime } from "./runtime.js";
import { Store, type CreateSessionInput } from "./store.js";
import type { DiscussionParticipant, TokenUsage } from "./types.js";

/**
 * 辅助模型调用（规划/评审/consult/讨论/角色/标题）的埋点测试。
 *
 * 一部分直接调用 instrumentAuxModelCall 验证事件结构与错误路径；另一部分
 * 通过讨论和角色团队的完整流程确认调用点确实各记一条 model_call。
 */

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "rc-analytics-aux-"));
}

function createInput(id: string, prompt = "你好"): CreateSessionInput {
  return {
    id,
    projectId: "p1",
    projectPath: "/tmp/project",
    title: "标题",
    providerId: "prov1",
    providerName: "服务商",
    model: "model-x",
    effort: "high",
    cwd: "/tmp/project",
    git: false,
    prompt,
  };
}

function makeRecorder(): { events: AnalyticsEvent[]; recorder: AnalyticsRecorder } {
  const events: AnalyticsEvent[] = [];
  return { events, recorder: { record: (event) => events.push(event) } };
}

function waitUntil(condition: () => boolean, timeout = 2000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (condition()) {
        resolve();
        return;
      }
      if (Date.now() - start > timeout) {
        reject(new Error("等待条件超时"));
        return;
      }
      setTimeout(tick, 5);
    };
    tick();
  });
}

const usage: TokenUsage = { input: 12, output: 34, cacheRead: 5, cacheWrite: 6 };

test("instrumentAuxModelCall：成功记录 model_call、usage 和耗时", async () => {
  const { events, recorder } = makeRecorder();
  const result = await instrumentAuxModelCall(
    recorder,
    {
      sessionId: "s1",
      projectId: "p1",
      workflow: "prl",
      role: "consultant",
      providerId: "prov1",
      providerName: "服务商",
      model: "model-x",
      effort: "high",
      promptChars: 99,
      detail: { kind: "review", stage: "consult" },
    },
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { text: "评审意见", usage };
    },
    (output) => output.usage,
  );

  assert.deepEqual(result, { text: "评审意见", usage });
  assert.equal(events.length, 1);
  const event = events[0]!;
  assert.equal(event.eventType, "model_call");
  assert.equal(event.sessionId, "s1");
  assert.equal(event.projectId, "p1");
  assert.equal(event.workflow, "prl");
  assert.equal(event.role, "consultant");
  assert.equal(event.status, "ok");
  assert.equal(event.providerId, "prov1");
  assert.equal(event.providerName, "服务商");
  assert.equal(event.model, "model-x");
  assert.equal(event.effort, "high");
  assert.equal(event.promptChars, 99);
  assert.ok(event.eventId.startsWith("aux:s1:consultant:"));
  assert.ok(event.turnId?.startsWith("aux:"));
  assert.ok((event.durationMs ?? -1) >= 5);
  assert.equal(event.inputTokens, 12);
  assert.equal(event.outputTokens, 34);
  assert.equal(event.cacheReadTokens, 5);
  assert.equal(event.cacheWriteTokens, 6);
  assert.deepEqual(event.detail, { kind: "review", stage: "consult" });
});

test("instrumentAuxModelCall：没有 usage 时省略 token 字段（不写 0）", async () => {
  const { events, recorder } = makeRecorder();
  await instrumentAuxModelCall(
    recorder,
    { sessionId: "s1", role: "planner" },
    async () => "计划正文",
    () => undefined,
  );

  const event = events[0]!;
  assert.equal(event.status, "ok");
  assert.equal(event.role, "planner");
  assert.equal(event.inputTokens, undefined);
  assert.equal(event.outputTokens, undefined);
  assert.equal(event.cacheReadTokens, undefined);
  assert.equal(event.cacheWriteTokens, undefined);
  assert.equal(event.workflow, undefined);
  assert.equal(event.projectId, undefined);
});

test("instrumentAuxModelCall：全 0 usage 视为没有用量", async () => {
  const { events, recorder } = makeRecorder();
  await instrumentAuxModelCall(
    recorder,
    { sessionId: "s1", role: "title" },
    async () => "标题",
    () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
  );

  const event = events[0]!;
  assert.equal(event.inputTokens, undefined);
  assert.equal(event.outputTokens, undefined);
});

test("instrumentAuxModelCall：抛错时记录 error 事件并原样抛出", async () => {
  const { events, recorder } = makeRecorder();
  const failure = new Error("x".repeat(700));
  await assert.rejects(
    () => instrumentAuxModelCall(
      recorder,
      { sessionId: "s1", role: "reviewer", detail: { stage: "review" } },
      async () => {
        throw failure;
      },
      () => undefined,
    ),
    (error) => error === failure,
  );

  assert.equal(events.length, 1);
  const event = events[0]!;
  assert.equal(event.status, "error");
  assert.equal(event.role, "reviewer");
  assert.equal(event.detail?.stage, "review");
  assert.equal(typeof event.detail?.error, "string");
  assert.equal((event.detail?.error as string).length, 500);
});

test("instrumentAuxModelCall：recorder 抛错不影响原调用", async () => {
  const recorder: AnalyticsRecorder = {
    record: () => {
      throw new Error("写入失败");
    },
  };
  const result = await instrumentAuxModelCall(
    recorder,
    { sessionId: "s1", role: "discussant" },
    async () => "回答",
    () => undefined,
  );
  assert.equal(result, "回答");
});

test("讨论：每次 discussant 调用各记一条 model_call 并映射 usage", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const { events, recorder } = makeRecorder();
    store = new Store(dataDir, recorder);
    store.create(createInput("s1", "讨论一下方案"));
    let calls = 0;
    const discussant: Discussant = async () => {
      calls += 1;
      return { text: "裁定：一致", usage };
    };
    const runtime = new Runtime(store, {
      maxConcurrent: 2,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      discussant,
    });
    const participants: DiscussionParticipant[] = [
      { name: "甲", providerId: "prov1", providerName: "服务商", model: "m1", effort: "high" },
      { name: "乙", providerId: "prov1", providerName: "服务商", model: "m2", effort: "medium" },
    ];
    // 进入讨论配置阶段：清掉新建会话的排队状态，才能开始讨论。
    store.prepareDiscussion("s1");
    await runtime.startDiscussion("s1", participants);
    await waitUntil(() => store!.require("s1").discussion?.phase === "completed");

    // Store 还会记录主线程 prompt 等事件，这里只看辅助模型调用。
    const auxEvents = events.filter((event) => event.role === "discussant");
    assert.ok(calls > 0);
    assert.equal(auxEvents.length, calls);
    // 2 个参与者、首轮审阅即一致：回答 → 审阅 → 最终结论。
    assert.deepEqual(auxEvents.map((event) => event.detail?.participant), ["甲", "乙", "甲"]);
    for (const event of auxEvents) {
      assert.equal(event.eventType, "model_call");
      assert.equal(event.role, "discussant");
      assert.equal(event.status, "ok");
      assert.equal(event.workflow, "discuss");
      assert.equal(event.sessionId, "s1");
      assert.equal(event.projectId, "p1");
      assert.equal(event.inputTokens, usage.input);
      assert.equal(event.outputTokens, usage.output);
      assert.ok((event.durationMs ?? -1) >= 0);
    }
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("角色团队：每个阶段各记一条 role model_call 并保留上下文", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const { events, recorder } = makeRecorder();
    store = new Store(dataDir, recorder);
    store.create(createInput("s1", "实现两个小改动"));
    const calls: string[] = [];
    const roleAgent: RoleAgent = async (request) => {
      calls.push(request.role);
      if (request.role === "orchestrator") {
        return { text: '["单元一","单元二"]', tools: [], usage };
      }
      if (request.role === "executor") {
        return { text: "完成本单元", tools: ["Edit"], usage };
      }
      return { text: "没有阻塞性问题。\n\n结论：PASS", tools: [], usage };
    };
    const runtime = new Runtime(store, {
      maxConcurrent: 2,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      roleAgent,
    });
    const team = {
      orchestrator: { providerId: "prov1", providerName: "服务商", model: "m-orch", effort: "high" as const },
      executor: { providerId: "prov1", providerName: "服务商", model: "m-exec", effort: "high" as const },
      subReviewer: { providerId: "prov1", providerName: "服务商", model: "m-sub", effort: "medium" as const },
      integrationReviewer: { providerId: "prov1", providerName: "服务商", model: "m-int", effort: "high" as const },
    };
    store.prepareRoleRun("s1", team);
    runtime.startRoleRun("s1", team);
    await waitUntil(() => store!.require("s1").roleRun?.phase === "completed");

    assert.equal(events.filter((event) => event.role === "role").length, calls.length);
    const auxEvents = events.filter((event) => event.role === "role");
    assert.equal(auxEvents.length, 7);
    assert.deepEqual(auxEvents.map((event) => event.detail?.role), [
      "executor",
      "orchestrator",
      "executor",
      "sub-reviewer",
      "executor",
      "sub-reviewer",
      "integration-reviewer",
    ]);
    for (const event of auxEvents) {
      assert.equal(event.eventType, "model_call");
      assert.equal(event.role, "role");
      assert.equal(event.status, "ok");
      assert.equal(event.workflow, "prl-role");
      assert.equal(event.sessionId, "s1");
      assert.equal(event.projectId, "p1");
      assert.equal(event.inputTokens, usage.input);
      assert.equal(event.outputTokens, usage.output);
      assert.ok((event.durationMs ?? -1) >= 0);
    }
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

/** 直接调用私有的规划步骤，和 runtime.test.ts 的做法一致。 */
function preparePromptOf(runtime: Runtime): (
  id: string,
  item: unknown,
  skill: undefined,
  signal: AbortSignal,
) => Promise<string | undefined> {
  return (runtime as unknown as {
    preparePrompt: (
      id: string,
      item: unknown,
      skill: undefined,
      signal: AbortSignal,
    ) => Promise<string | undefined>;
  }).preparePrompt.bind(runtime);
}

function runReviewOf(runtime: Runtime): (
  id: string,
  info: { toolName: string; toolInput: unknown },
  signal: AbortSignal,
) => Promise<string | undefined> {
  return (runtime as unknown as {
    runReview: (
      id: string,
      info: { toolName: string; toolInput: unknown },
      signal: AbortSignal,
    ) => Promise<string | undefined>;
  }).runReview.bind(runtime);
}

function primaryConsultDepsOf(runtime: Runtime): (
  id: string,
  signal: AbortSignal,
) => PrimaryConsultDeps {
  return (runtime as unknown as {
    primaryConsultDeps: (id: string, signal: AbortSignal) => PrimaryConsultDeps;
  }).primaryConsultDeps.bind(runtime);
}

function auxEventOf(events: AnalyticsEvent[], role: string): AnalyticsEvent {
  const matches = events.filter((event) => event.role === role);
  assert.equal(matches.length, 1, `${role} 应恰好记录一条 model_call`);
  return matches[0]!;
}

test("规划：注入 fake planner 时记录一条 planner 事件", async () => {
  const dataDir = tempDir();
  try {
    const { events, recorder } = makeRecorder();
    const store = new Store(dataDir, recorder);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: (providerId) => providerId === "exec1",
      planner: async () => ({ text: "先读 a.ts，再改 b.ts。", usage }),
    });
    store.create({
      ...createInput("s1", "改一下登录"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    await preparePromptOf(runtime)(
      "s1",
      { id: "p1", createdAt: new Date().toISOString(), text: "改一下登录", images: [] },
      undefined,
      new AbortController().signal,
    );

    const event = auxEventOf(events, "planner");
    assert.equal(event.status, "ok");
    assert.equal(event.providerId, "prov1");
    assert.equal(event.providerName, "服务商");
    assert.equal(event.model, "model-x");
    assert.equal(event.effort, "high");
    assert.equal(event.detail?.stage, "plan");
    assert.ok((event.promptChars ?? 0) > 0);
    assert.equal(event.inputTokens, usage.input);
    assert.equal(event.outputTokens, usage.output);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("评审：注入 fake reviewer 时记录一条 reviewer 事件", async () => {
  const dataDir = tempDir();
  try {
    const { events, recorder } = makeRecorder();
    const store = new Store(dataDir, recorder);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
      reviewer: async () => ({ text: "建议先确认文件内容。", usage }),
    });
    store.create({
      ...createInput("s1", "改一下登录"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
      reviewLevel: "key",
    });
    await runReviewOf(runtime)(
      "s1",
      { toolName: "Edit", toolInput: { file_path: "a.ts" } },
      new AbortController().signal,
    );

    const event = auxEventOf(events, "reviewer");
    assert.equal(event.status, "ok");
    assert.equal(event.providerId, "prov1");
    assert.equal(event.providerName, "服务商");
    assert.equal(event.model, "model-x");
    assert.equal(event.effort, "high");
    assert.equal(event.detail?.stage, "review");
    assert.equal(event.detail?.tool, "Edit");
    assert.equal(event.inputTokens, usage.input);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("consult：注入 fake consultant 时记录一条 consultant 事件", async () => {
  const dataDir = tempDir();
  try {
    const { events, recorder } = makeRecorder();
    const store = new Store(dataDir, recorder);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
      consultant: async () => ({ text: "评审文本", usage }),
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    const deps = primaryConsultDepsOf(runtime)("s1", new AbortController().signal);
    const result = await deps.consult({
      kind: "review_unit",
      systemPrompt: "系统提示",
      prompt: "评审正文",
      signal: new AbortController().signal,
    });
    assert.deepEqual(result, { text: "评审文本", usage });

    const event = auxEventOf(events, "consultant");
    assert.equal(event.status, "ok");
    assert.equal(event.providerId, "prov1");
    assert.equal(event.providerName, "服务商");
    assert.equal(event.model, "model-x");
    assert.equal(event.effort, "high");
    assert.equal(event.detail?.kind, "review_unit");
    assert.equal(event.detail?.stage, "consult");
    assert.equal(event.inputTokens, usage.input);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("标题：注入 fake titleSummarizer 时记录一条 title 事件", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const { events, recorder } = makeRecorder();
    store = new Store(dataDir, recorder);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      titleSummarizer: async () => ({ title: "总结后的标题", usage }),
    });
    store.create({ ...createInput("s1", "修一下登录"), titlePending: true });
    runtime.submit("s1", { text: "修一下登录", images: [] });
    await waitUntil(() => store!.require("s1").title === "总结后的标题", 3000);

    const event = auxEventOf(events, "title");
    assert.equal(event.status, "ok");
    assert.equal(event.providerId, "prov1");
    assert.equal(event.providerName, "服务商");
    assert.equal(event.model, "model-x");
    // 标题 SDK 调用固定用 low，不写会话主模型的 effort。
    assert.equal(event.effort, "low");
    assert.equal(event.detail?.stage, "title");
    assert.equal(event.inputTokens, usage.input);
    assert.equal(event.outputTokens, usage.output);
    await runtime.stop("s1");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
