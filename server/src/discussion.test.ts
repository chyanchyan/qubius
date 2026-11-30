import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  answerPrompt,
  decomposePrompt,
  DISCUSSION_CONTEXT_MAX_CHARS,
  discussionContext,
  finalPrompt,
  integrationTopic,
  parseAgreement,
  parseSubtasks,
  rebuttalPrompt,
  reviewPrompt,
  subtaskTopic,
  type DiscussionEntry,
  type Discussant,
} from "./discussion.js";
import { Runtime } from "./runtime.js";
import { ROOT_FORK_POINT } from "./session-rewind.js";
import { Store, type CreateSessionInput } from "./store.js";
import type { DiscussionParticipant, Effort } from "./types.js";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "rc-discussion-"));
}

function createInput(id: string, prompt: string): CreateSessionInput {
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
    workflow: "discuss",
  };
}

function participant(name: string, model: string, effort: Effort = "high"): DiscussionParticipant {
  return { name, providerId: "prov1", providerName: "服务商", model, effort };
}

function makeRuntime(store: Store, discussant: Discussant): Runtime {
  return new Runtime(store, {
    maxConcurrent: 2,
    fake: true,
    credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
    permission: () => "default",
    secrets: () => [],
    discussant,
  });
}

function waitUntil(condition: () => boolean, timeout = 3000): Promise<void> {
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
      setTimeout(tick, 10);
    };
    tick();
  });
}

function entry(text: string, name = "甲", round = 1): DiscussionEntry {
  return { participant: participant(name, "m1"), kind: "answer", round, text };
}

test("parseAgreement：只认最后一条非空行的裁定，缺失按不一致处理", () => {
  assert.equal(parseAgreement("……\n裁定：一致"), true);
  assert.equal(parseAgreement("……\n裁定: 一致。"), true);
  assert.equal(parseAgreement("裁定：不一致"), false);
  assert.equal(parseAgreement("先写裁定：一致，但后来又改成\n裁定：不一致"), false);
  assert.equal(parseAgreement("我觉得还行"), false);
  assert.equal(parseAgreement(""), false);
  // 行首尾空白不影响判定；结论行后补闭合围栏仍能回溯到裁定。
  assert.equal(parseAgreement("  \n  裁定：一致  \n  "), true);
  assert.equal(parseAgreement("裁定：不一致\n```"), false);
  // Markdown 包裹与句末标点任意组合都应识别。
  assert.equal(parseAgreement("**裁定：一致**。"), true);
  assert.equal(parseAgreement("裁定：**一致**"), true);
  assert.equal(parseAgreement("**裁定：不一致**。"), false);
});

test("parseAgreement：正文引用旧裁定但末行没有裁定时不误判", () => {
  // 正文里引用了「裁定：一致」，末行只是普通说明 → false。
  assert.equal(parseAgreement("上一轮提到：\n裁定：一致\n本轮仍有遗漏，需要继续修改"), false);
  // 行内引用也不匹配。
  assert.equal(parseAgreement("审核员引用了「裁定：一致」，但本轮没有给出裁定。"), false);
  // 末行写了裁定才按末行判断，不受前面引用的旧裁定影响。
  assert.equal(parseAgreement("正文引用旧裁定：不一致\n裁定：一致"), true);
  assert.equal(parseAgreement("正文引用旧裁定：一致\n裁定：不一致"), false);
});

test("讨论记录：单条超长发言保留换行、代码块和标题", () => {
  const text = [
    "结论摘要",
    "",
    "```ts",
    `const value = ${"x".repeat(7_000)};`,
    "```",
    "",
    "补充说明：以上是完整方案。",
  ].join("\n");
  const prompt = reviewPrompt("主题", [entry(text)]);
  // 标题结构保留，且换行没有被压平。
  assert.match(prompt, /【甲 · 回答】\n/);
  assert.match(prompt, /\n```ts\n/);
  assert.match(prompt, /结论摘要/);
});

test("讨论记录：整体超长时保留最近的发言并裁掉更早内容", () => {
  const entries: DiscussionEntry[] = [
    { participant: participant("甲", "m1"), kind: "answer", round: 1, text: `旧回答开头${"旧".repeat(8_000)}` },
    { participant: participant("乙", "m2"), kind: "review", round: 1, text: `第一轮审阅${"审".repeat(8_000)}` },
    { participant: participant("甲", "m1"), kind: "rebuttal", round: 2, text: `答辩正文${"辩".repeat(8_000)}` },
    { participant: participant("乙", "m2"), kind: "review", round: 2, text: `第二轮审阅${"阅".repeat(8_000)}` },
    {
      participant: participant("甲", "m1"),
      kind: "answer",
      round: 3,
      text: "最新答辩\n```ts\nconst done = true;\n```",
    },
  ];
  const prompt = rebuttalPrompt("主题", entries);
  // 最近一条发言及其原始排版完整保留。
  assert.match(prompt, /【甲 · 回答 · 第 3 轮】\n最新答辩\n```ts\nconst done = true;\n```/);
  // 最早的发言被整体截断。
  assert.doesNotMatch(prompt, /旧回答开头/);
  // 截断说明使用“省略更早内容”的尾部保留文案。
  assert.match(prompt, /省略了|截断更早/);
});

test("讨论提示词包含主题、发言身份和裁定格式", () => {
  const topic = "把登录接口改成 JWT";
  assert.match(answerPrompt(topic), /JWT/);
  const review = reviewPrompt(topic, [entry("旧答案")]);
  assert.match(review, /JWT/);
  assert.match(review, /甲 · 回答/);
  assert.match(review, /裁定：一致/);
  const rebuttal = rebuttalPrompt(topic, [entry("旧答案")]);
  assert.match(rebuttal, /逐条回应/);
  const final = finalPrompt(topic, [entry("旧答案")], false);
  assert.match(final, /仍有分歧|未解决/);
});

test("prepareDiscussion：会话进入待配置状态，不启动模型", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "讨论一下"));
    const prepared = store.prepareDiscussion("s1");
    assert.equal(prepared.discussion?.phase, "setup");
    assert.equal(prepared.phase, "setup");
    assert.equal(prepared.workflow?.skill, "discuss");
    assert.equal(prepared.turnActive, false);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("discussionContext：渲染历史发言，跳过空正文，超长保留尾部", () => {
  const text = discussionContext([
    { role: "user", text: "问题一" },
    { role: "assistant", text: "", speaker: "甲" },
    { role: "assistant", text: "回答一", speaker: "乙" },
  ]);
  assert.match(text ?? "", /用户：问题一/);
  assert.match(text ?? "", /乙：回答一/);
  assert.doesNotMatch(text ?? "", /甲/);

  const long = discussionContext([
    { role: "user", text: `开头${"长".repeat(DISCUSSION_CONTEXT_MAX_CHARS)}结尾` },
  ]);
  assert.match(long ?? "", /更早的对话已省略/);
  assert.match(long ?? "", /结尾$/);
  assert.ok((long ?? "").length < DISCUSSION_CONTEXT_MAX_CHARS + 100);
});

test("prepareDiscussion：配置阶段的主题固定为第一条消息", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create({ ...createInput("s1", "第一主题"), sdkUuid: "sdk-first" });
    const first = store.prepareDiscussion("s1");
    const firstId = first.messages[0]?.id;
    assert.equal(first.discussion?.topicMessageId, firstId);

    store.addLocalUserMessage("s1", "补充说明");
    const second = store.prepareDiscussion("s1");
    assert.equal(second.discussion?.topicMessageId, firstId);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("讨论：第一个模型能看到主题之前的对话上下文", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "历史问题"));
    const systemPrompts: string[] = [];
    const runtime = makeRuntime(store, async (request) => {
      if (request.kind === "answer") systemPrompts.push(request.systemPrompt);
      if (request.kind === "review") return "没有阻塞性问题。\n裁定：一致";
      return `${request.participant.name} 的回答`;
    });
    runtime.submit("s1", { text: "历史问题", images: [] });
    await waitUntil(() => store!.require("s1").phase === "completed");

    // 进入讨论模式后的主题消息；它之前的对话应作为上下文。
    store.addLocalUserMessage("s1", "讨论这个");
    store.prepareDiscussion("s1");
    await runtime.startDiscussion("s1", [participant("甲", "m1"), participant("乙", "m2")]);
    await waitUntil(() => store!.require("s1").discussion?.phase === "completed");

    const prompt = systemPrompts[0] ?? "";
    assert.match(prompt, /历史问题/);
    assert.match(prompt, /先看结构/);
    assert.doesNotMatch(prompt, /讨论这个/);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prepareDiscussion：新建会话的首条消息补上回滚截断点", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create({ ...createInput("s1", "讨论一下"), sdkUuid: "sdk-first" });
    const prepared = store.prepareDiscussion("s1");
    const first = prepared.messages[0];
    assert.equal(first?.role, "user");
    assert.equal(first?.forkPoint, ROOT_FORK_POINT);
    assert.equal(first?.local, true);
    // 已经有截断点的不再重复补。
    const again = store.prepareDiscussion("s1");
    assert.equal(again.messages[0]?.forkPoint, ROOT_FORK_POINT);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("旧会话的讨论触发消息在加载时补上回滚指针", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "先跑一轮"));
    store.prepareDiscussion("s1", [participant("甲", "m1")]);
    // 模拟旧版本：触发消息没有 sdkUuid/forkPoint，后面是讨论发言。
    store.addUserMessage("s1", "讨论这个", [], undefined);
    store.appendDiscussionMessage("s1", {
      speaker: "甲",
      text: "回答",
      round: 1,
      kind: "answer",
    });
    await store.flush();

    store = new Store(dataDir);
    const trigger = [...store.require("s1").messages].reverse()
      .find((item) => item.role === "user");
    assert.equal(trigger?.text, "讨论这个");
    assert.ok(trigger?.sdkUuid);
    assert.equal(trigger?.forkPoint, ROOT_FORK_POINT);
    assert.equal(trigger?.local, true);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("讨论：第一个回答、其余审阅，一致后由第一个给最终结论", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "给出一个缓存方案"));
    store.prepareDiscussion("s1");
    const calls: string[] = [];
    const runtime = makeRuntime(store, async (request) => {
      calls.push(`${request.participant.name}:${request.kind}:${request.round}`);
      if (request.kind === "review") return "没有阻塞性问题。\n裁定：一致";
      if (request.kind === "final") return "整合后的最终答复";
      return `${request.participant.name} 的正文`;
    });
    await runtime.startDiscussion("s1", [participant("甲", "m1"), participant("乙", "m2", "low")]);
    await waitUntil(() => store!.require("s1").discussion?.phase === "completed");
    const session = store.require("s1");
    assert.deepEqual(calls, ["甲:answer:1", "乙:review:1", "甲:final:1"]);
    assert.equal(session.phase, "completed");
    assert.equal(session.discussion?.agreed, true);
    const messages = session.messages.filter((item) => item.discussion);
    assert.deepEqual(messages.map((item) => item.discussion?.kind), ["answer", "review", "final"]);
    assert.deepEqual(messages.map((item) => item.speaker), ["甲", "乙", "甲"]);
    assert.match(messages[messages.length - 1]?.text ?? "", /最终答复/);
    assert.ok(session.workflow?.endedAt);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("拆分提示词与解析：JSON、代码块和编号列表都能识别，单行散文退回不拆分", () => {
  assert.match(decomposePrompt("做个缓存"), /JSON 字符串数组/);
  assert.deepEqual(parseSubtasks('["读接口","写缓存"]'), ["读接口", "写缓存"]);
  assert.deepEqual(parseSubtasks('说明如下：\n```json\n["读接口","写缓存"]\n```'), ["读接口", "写缓存"]);
  assert.deepEqual(parseSubtasks("1. 读接口\n2. 写缓存"), ["读接口", "写缓存"]);
  assert.deepEqual(parseSubtasks("这只是对问题的回答，不适合拆分"), []);
  assert.deepEqual(parseSubtasks('["a","a","b","c","d","e"]').length, 4);
  assert.match(subtaskTopic("读接口", "做个缓存"), /只讨论其中一个子任务[\s\S]*读接口/);
  assert.match(integrationTopic("做个缓存", [{ title: "读接口", conclusion: "结论" }]), /子任务 1[\s\S]*结论/);
});

test("dis-prl：第一个模型拆分，子任务并行讨论，最后集成", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create({ ...createInput("s1", "把缓存方案拆开讨论"), workflow: "dis-prl" });
    store.prepareDiscussion("s1", undefined, "dis-prl");
    const calls: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const runtime = makeRuntime(store, async (request) => {
      const isSubtask = request.prompt.includes("本次只讨论其中一个子任务");
      const topic = request.prompt.includes("整合成一个完整答复")
        ? "集成"
        : isSubtask && request.prompt.includes("子任务一")
          ? "子任务一"
          : isSubtask && request.prompt.includes("子任务二")
            ? "子任务二"
            : "拆分";
      calls.push(`${request.participant.name}:${request.kind}:${topic}`);
      if (request.kind === "decompose") return '["子任务一","子任务二"]';
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight -= 1;
      if (request.kind === "review") return "没有阻塞性问题。\n裁定：一致";
      if (request.kind === "final") return `${request.participant.name} 的结论`;
      return `${request.participant.name} 的正文`;
    });
    await runtime.startDiscussion("s1", [participant("甲", "m1"), participant("乙", "m2")], "parallel");
    await waitUntil(() => store!.require("s1").discussion?.phase === "completed");
    const session = store.require("s1");
    const discussion = session.discussion!;
    assert.equal(discussion.strategy, "parallel");
    assert.equal(discussion.agreed, true);
    assert.deepEqual(discussion.subtasks?.map((item) => item.phase), ["completed", "completed"]);
    assert.ok(maxInFlight >= 2, "两个子任务的模型调用应该同时在飞");

    assert.equal(calls.filter((call) => call === "甲:decompose:拆分").length, 1);
    for (const topic of ["子任务一", "子任务二"]) {
      assert.ok(calls.includes(`甲:answer:${topic}`));
      assert.ok(calls.includes(`乙:review:${topic}`));
      assert.ok(calls.includes(`甲:final:${topic}`));
    }
    assert.ok(calls.includes("甲:answer:集成"));
    assert.ok(calls.includes("乙:review:集成"));
    assert.ok(calls.includes("甲:final:集成"));

    const messages = session.messages.filter((item) => item.discussion);
    assert.equal(messages[0]?.discussion?.kind, "decompose");
    // 两个子任务并行，全局顺序不定；按子任务分组，组内必须保持原流程顺序。
    const bySubtask = new Map<number, Array<string | undefined>>();
    for (const item of messages) {
      const subtask = item.discussion?.subtask;
      if (!subtask) continue;
      const list = bySubtask.get(subtask.index) ?? [];
      list.push(item.discussion?.kind);
      bySubtask.set(subtask.index, list);
    }
    assert.deepEqual(bySubtask.get(1), ["answer", "review", "final"]);
    assert.deepEqual(bySubtask.get(2), ["answer", "review", "final"]);
    assert.deepEqual(
      messages.filter((item) => item.discussion?.integration).map((item) => item.discussion?.kind),
      ["answer", "review", "final"],
    );
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("dis-prl：拆分不可靠时退回普通讨论", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create({ ...createInput("s1", "只讨论一个问题"), workflow: "dis-prl" });
    store.prepareDiscussion("s1", undefined, "dis-prl");
    const kinds: string[] = [];
    const runtime = makeRuntime(store, async (request) => {
      kinds.push(request.kind);
      if (request.kind === "decompose") return "这是一个单一问题，不需要拆分。";
      if (request.kind === "review") return "裁定：一致";
      return `${request.participant.name} 的正文`;
    });
    await runtime.startDiscussion("s1", [participant("甲", "m1"), participant("乙", "m2")], "parallel");
    await waitUntil(() => store!.require("s1").discussion?.phase === "completed");
    const discussion = store.require("s1").discussion!;
    assert.equal(discussion.agreed, true);
    assert.equal(discussion.subtasks, undefined);
    assert.deepEqual(kinds, ["decompose", "answer", "review", "final"]);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("讨论：轮数上限可配置，达到上限就收尾", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "给出一个缓存方案"));
    store.prepareDiscussion("s1");
    const calls: string[] = [];
    const runtime = makeRuntime(store, async (request) => {
      calls.push(`${request.participant.name}:${request.kind}:${request.round}`);
      if (request.kind === "review") return "还有遗漏。\n裁定：不一致";
      return `${request.participant.name} 的正文`;
    });
    await runtime.startDiscussion("s1", [participant("甲", "m1"), participant("乙", "m2")], "flat", 1);
    await waitUntil(() => store!.require("s1").discussion?.phase === "completed");
    const session = store.require("s1");
    assert.equal(session.discussion?.maxRounds, 1);
    assert.equal(session.discussion?.round, 1);
    assert.equal(session.discussion?.agreed, false);
    assert.deepEqual(calls, ["甲:answer:1", "乙:review:1", "甲:final:1"]);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("讨论：轮数上限随会话落盘并恢复", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "讨论一下"));
    store.prepareDiscussion("s1");
    store.beginDiscussion("s1", [participant("甲", "m1")], "discuss", 6);
    await store.flush();

    store = new Store(dataDir);
    assert.equal(store.require("s1").discussion?.maxRounds, 6);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("讨论：审阅不一致时进入答辩轮，复审一致后收尾", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "给出一个缓存方案"));
    store.prepareDiscussion("s1");
    const calls: string[] = [];
    const runtime = makeRuntime(store, async (request) => {
      calls.push(`${request.participant.name}:${request.kind}:${request.round}`);
      if (request.kind !== "review") return `${request.participant.name} 的正文`;
      return request.round === 1 ? "还有遗漏。\n裁定：不一致" : "这次可以了。\n裁定：一致";
    });
    await runtime.startDiscussion("s1", [participant("甲", "m1"), participant("乙", "m2")]);
    await waitUntil(() => store!.require("s1").discussion?.phase === "completed");
    const session = store.require("s1");
    assert.deepEqual(calls, [
      "甲:answer:1",
      "乙:review:1",
      "甲:rebuttal:2",
      "乙:review:2",
      "甲:final:2",
    ]);
    assert.equal(session.discussion?.round, 2);
    assert.equal(session.discussion?.agreed, true);
    const kinds = session.messages.filter((item) => item.discussion).map((item) => item.discussion?.kind);
    assert.deepEqual(kinds, ["answer", "review", "rebuttal", "review", "final"]);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("讨论：上一轮结束后空闲 query 仍占用时也能开始", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "先跑一轮普通对话"));
    const runtime = makeRuntime(store, async (request) => {
      if (request.kind === "review") return "没有阻塞性问题。\n裁定：一致";
      return `${request.participant.name} 的回答`;
    });
    runtime.submit("s1", { text: "先跑一轮普通对话", images: [] });
    // 一轮跑完后 streaming-input query 仍开着：active 为 true。
    await waitUntil(() => store!.require("s1").phase === "completed" && runtime.isActive("s1"));
    store.prepareDiscussion("s1");
    await runtime.startDiscussion("s1", [participant("甲", "m1"), participant("乙", "m2")]);
    await waitUntil(() => store!.require("s1").discussion?.phase === "completed");
    assert.equal(store.require("s1").discussion?.agreed, true);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("讨论：后台任务运行中不能开始，也不会把它收成 stopped", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "讨论一下"));
    store.prepareDiscussion("s1");
    const runtime = makeRuntime(store, async () => "回答");
    store.apply("s1", {
      type: "system",
      subtype: "task_started",
      uuid: "bg-1",
      task_id: "shell-1",
      task_type: "local_bash",
      description: "下载模型",
      timestamp: new Date().toISOString(),
    });
    assert.equal(store.require("s1").backgroundTasks?.[0]?.status, "running");

    await assert.rejects(
      () => runtime.startDiscussion("s1", [participant("甲", "m1")]),
      /对话正在运行/,
    );
    // 拒绝启动时不能把仍在跑的后台任务收成 stopped。
    assert.equal(store.require("s1").backgroundTasks?.[0]?.status, "running");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
