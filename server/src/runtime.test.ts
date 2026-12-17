import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { AgyAgentProcess } from "./agy-agent.js";
import type { PermissionResult, SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  approvalInput,
  executorMounted,
  executionBinding,
  approvalRequiresExpand,
  canRemember,
  clearRemembered,
  isRemembered,
  latestPlan,
  normalizeTaskOutput,
  pendingExpiresAt,
  PromptQueue,
  recordedEffort,
  rememberKey,
  runConfigChanged,
  Runtime,
  sdkStartMode,
  sessionDirProblem,
  workflowInstruction,
  type Approval,
  type RunConfig,
} from "./runtime.js";
import { PROVISIONAL_TITLE, type TitleSummarizer, type TitleSummaryInput } from "./session-title.js";
import { ROOT_FORK_POINT } from "./session-rewind.js";
import { Store, type CreateSessionInput } from "./store.js";
import type { DiscussionParticipant, ReviewLevel, TranscriptItem, WorkflowSkill } from "./types.js";
import type { Discussant } from "./discussion.js";
import {
  MAX_PLAN_ROUNDS,
  MAX_PRL_PLAN_CALLS,
  parsePrlUnitFiles,
  runPrimaryConsult,
  type PrimaryConsultDeps,
} from "./prl-consult.js";

/**
 * canSubmit 是纯同步的状态检查：用临时 Store + fake 模式覆盖空会话/正常会话，
 * 不启动任何 run，也不等待 30 秒的停止超时。
 */

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "rc-runtime-"));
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

/** 构造一条主线程 SDK transcript 消息，供补回滚截断点的用例使用。 */
function sdkMessage(
  type: "user" | "assistant",
  uuid: string,
  content: unknown,
): SessionMessage {
  return {
    type,
    uuid,
    session_id: "sdk-1",
    message: { role: type, content },
    parent_tool_use_id: null,
    parent_agent_id: null,
  } as SessionMessage;
}

function waitUntil(condition: () => boolean, timeout = 1000): Promise<void> {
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

function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`超过 ${ms}ms 未完成`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function makeRuntime(
  dataDir: string,
  extra: {
    titleSummarizer?: TitleSummarizer;
    shutdownTimeoutMs?: number;
    approvalTimeoutMinutes?: number;
  } = {},
): { store: Store; runtime: Runtime } {
  const store = new Store(dataDir);
  const runtime = new Runtime(store, {
    maxConcurrent: 1,
    fake: true,
    credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
    permission: () => "default",
    secrets: () => [],
    ...extra,
  });
  return { store, runtime };
}

test("cursor 主模型：直接走 cursor-agent，不经过 SDK", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    const calls: Array<{ argv: string[]; cwd: string; env: NodeJS.ProcessEnv }> = [];
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: false,
      // 走到 SDK 会立刻抛错；这个用例必须完全由 cursor 后端完成。
      credential: () => {
        throw new Error("不应调用 SDK 凭据");
      },
      permission: () => "default",
      secrets: () => [],
      providerKindOf: () => "cursor",
      providerExists: () => true,
      providerApiKey: () => "",
      cursorAgent: {
        findCursor: () => "/usr/bin/cursor-agent",
        runner: async (input) => {
          calls.push({ argv: input.argv, cwd: input.cwd, env: input.env });
          input.onLine?.(JSON.stringify({ type: "system", subtype: "init", session_id: "c1" }));
          input.onLine?.(JSON.stringify({
            type: "assistant",
            timestamp_ms: 1,
            message: { role: "assistant", content: [{ type: "text", text: "先看看" }] },
          }));
          input.onLine?.(JSON.stringify({
            type: "tool_call",
            subtype: "started",
            call_id: "t1",
            tool_call: { readToolCall: { toolCallId: "t1", args: { path: "a.txt" } } },
          }));
          input.onLine?.(JSON.stringify({
            type: "tool_call",
            subtype: "completed",
            call_id: "t1",
            tool_call: {
              readToolCall: {
                toolCallId: "t1",
                args: { path: "a.txt" },
                result: { success: { content: "hello" } },
              },
            },
          }));
          input.onLine?.(JSON.stringify({
            type: "assistant",
            timestamp_ms: 2,
            message: { role: "assistant", content: [{ type: "text", text: "读完了" }] },
          }));
          input.onLine?.(JSON.stringify({
            type: "result",
            subtype: "success",
            is_error: false,
            result: "先看看读完了。补充说明",
            usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
          }));
          return { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false };
        },
      },
    });
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "qubius-cursor-cwd-"));
    try {
      runtimeStore.create({ ...createInput("s1"), cwd, projectPath: cwd });
      runtime.submit("s1", { text: "看 a.txt", images: [] });
      await waitUntil(() => runtimeStore.get("s1")?.phase === "completed");

      const session = runtimeStore.get("s1")!;
      assert.equal(calls.length, 1);
      // agent 模式：不能带 --mode ask，必须信任工作区并指定模型。
      assert.ok(calls[0]!.argv.includes("--trust"));
      assert.ok(!calls[0]!.argv.includes("ask"));
      assert.ok(calls[0]!.argv.includes("--model"));
      assert.match(calls[0]!.argv.at(-1) ?? "", /看 a\.txt/);
      assert.equal(calls[0]!.cwd, cwd);

      const tool = session.messages.find((item) => item.role === "tool");
      assert.equal(tool?.toolName, "Read");
      assert.equal(tool?.result, "hello");
      assert.equal(tool?.toolStatus, "ok");
      const texts = session.messages
        .filter((item) => item.role === "assistant")
        .map((item) => item.text)
        .join("\n");
      assert.match(texts, /先看看/);
      assert.match(texts, /读完了/);
      // result 里多出来的尾部会补进最后一截正文，不会丢。
      assert.equal((texts.match(/补充说明/g) ?? []).length, 1);
      // 用量挂在最后一截助手正文上。
      assert.deepEqual(
        session.messages.find((item) => item.role === "assistant" && item.usage)?.usage,
        { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
      );
      assert.equal(session.lastResult, "success");

      await runtime.stop("s1");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("agy 主模型：直接走 agy agent 模式，工具卡、正文和 usage 映射到对话记录", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    const calls: Array<{ argv: string[]; cwd: string; env: NodeJS.ProcessEnv; stdin: string }> = [];
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: false,
      // 走到 SDK 会立刻抛错；这个用例必须完全由 agy 后端完成。
      credential: () => {
        throw new Error("不应调用 SDK 凭据");
      },
      permission: () => "acceptEdits",
      secrets: () => [],
      providerKindOf: () => "agy",
      providerExists: () => true,
      agyAgent: {
        findAgy: () => "/opt/agy",
        runner: async (input) => {
          calls.push({ argv: input.argv, cwd: input.cwd, env: input.env, stdin: input.stdin });
          input.onLine?.(JSON.stringify({
            event: "init",
            conversation_id: "conv-1",
            init: { model: "Gemini 4 Neon (High)", permission_mode: "request-review" },
          }));
          input.onLine?.(JSON.stringify({
            event: "step_update",
            step_update: {
              step_index: 1,
              state: "ACTIVE",
              step_type: "agent_response",
              text_delta: "先看看",
            },
          }));
          input.onLine?.(JSON.stringify({
            event: "step_update",
            step_update: {
              step_index: 2,
              state: "ACTIVE",
              step_type: "tool",
              tool_name: "run_command",
              tool_info: { name: "run_command", parameters: { CommandLine: "cat a.txt" } },
            },
          }));
          input.onLine?.(JSON.stringify({
            event: "step_update",
            step_update: {
              step_index: 2,
              state: "DONE",
              step_type: "tool",
              tool_name: "run_command",
              tool_info: { name: "run_command", parameters: { CommandLine: "cat a.txt" }, output: "hello\n" },
            },
          }));
          input.onLine?.(JSON.stringify({
            event: "step_update",
            step_update: {
              step_index: 3,
              state: "ACTIVE",
              step_type: "agent_response",
              text_delta: "读完了",
            },
          }));
          input.onLine?.(JSON.stringify({
            event: "result",
            result: {
              status: "SUCCESS",
              response: "先看看读完了",
              usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 2 },
            },
          }));
          return { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false };
        },
      },
    });
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "qubius-agy-cwd-"));
    try {
      runtimeStore.create({ ...createInput("s1"), cwd, projectPath: cwd });
      runtime.submit("s1", { text: "看 a.txt", images: [] });
      await waitUntil(() => runtimeStore.get("s1")?.phase === "completed");

      const session = runtimeStore.get("s1")!;
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0]!.argv.slice(1, 3), ["--mode", "accept-edits"]);
      assert.ok(calls[0]!.argv.includes("--input-format"));
      assert.ok(calls[0]!.argv.includes("--model"));
      assert.equal(calls[0]!.cwd, cwd);
      const payload = JSON.parse(calls[0]!.stdin) as { event: string; message: { content: string } };
      assert.equal(payload.event, "user");
      assert.match(payload.message.content, /看 a\.txt/);

      const tool = session.messages.find((item) => item.role === "tool");
      assert.equal(tool?.toolName, "run_command");
      assert.equal(tool?.result, "hello\n");
      assert.equal(tool?.toolStatus, "ok");
      const texts = session.messages
        .filter((item) => item.role === "assistant")
        .map((item) => item.text)
        .join("\n");
      assert.match(texts, /先看看/);
      assert.match(texts, /读完了/);
      assert.equal((texts.match(/先看看读完了/g) ?? []).length, 0);
      assert.deepEqual(
        session.messages.find((item) => item.role === "assistant" && item.usage)?.usage,
        { input: 10, output: 5, cacheRead: 2, cacheWrite: 0 },
      );
      assert.equal(session.lastResult, "success");

      await runtime.stop("s1");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("agy 主模型：同一会话跨消息复用持久 agy 进程，停止时回收进程树", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    const spawned: Array<{ writes: string[]; kills: () => number }> = [];
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: false,
      credential: () => {
        throw new Error("不应调用 SDK 凭据");
      },
      permission: () => "acceptEdits",
      secrets: () => [],
      providerKindOf: () => "agy",
      providerExists: () => true,
      agyAgent: {
        findAgy: () => "/opt/agy",
        env: {},
        spawnProcess: () => {
          const emitter = new EventEmitter();
          const stdin = new PassThrough();
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const writes: string[] = [];
          let kills = 0;
          stdin.write = ((chunk: string | Uint8Array) => {
            const line = String(chunk);
            writes.push(line);
            const payload = JSON.parse(line) as { message: { content: string } };
            const turn = payload.message.content.includes("第二轮") ? "二" : "一";
            queueMicrotask(() => {
              stdout.write(`${JSON.stringify({
                event: "result",
                result: {
                  status: "SUCCESS",
                  response: `第${turn}轮完成`,
                  usage: { input_tokens: 1, output_tokens: 2 },
                },
              })}\n`);
            });
            return true;
          }) as typeof stdin.write;
          spawned.push({ writes, kills: () => kills });
          return Object.assign(emitter, {
            pid: 4321,
            stdin,
            stdout,
            stderr,
            kill: () => {
              kills += 1;
              return true;
            },
          }) as unknown as AgyAgentProcess;
        },
      },
    });
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "qubius-agy-reuse-"));
    try {
      runtimeStore.create({ ...createInput("s1"), cwd, projectPath: cwd });
      runtime.submit("s1", { text: "第一轮", images: [] });
      await waitUntil(() => runtimeStore.get("s1")?.phase === "completed");
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0]!.writes.length, 1);

      runtime.submit("s1", { text: "第二轮", images: [] });
      await waitUntil(() => (runtimeStore.get("s1")?.messages.some(
        (item) => item.role === "assistant" && (item.text ?? "").includes("第二轮完成"),
      ) ?? false));
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0]!.writes.length, 2);

      await runtime.stop("s1");
      assert.equal(spawned[0]!.kills(), 1);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("通用 CLI 主模型：走配置的 CLI agent，正文、工具和 usage 映射到对话记录", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    const calls: Array<{ argv: string[]; cwd: string; env: NodeJS.ProcessEnv }> = [];
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: false,
      // 走到 SDK 会立刻抛错；这个用例必须完全由 CLI 后端完成。
      credential: () => {
        throw new Error("不应调用 SDK 凭据");
      },
      permission: () => "default",
      secrets: () => [],
      providerKindOf: () => "cli",
      providerExists: () => true,
      providerCli: () => ({
        command: "codex",
        args: ["exec", "--json", "--skip-git-repo-check", "--model", "{model}", "{prompt}"],
        env: { OPENAI_API_KEY: "cli-key" },
        outputFormat: "jsonl",
        preset: "codex",
      }),
      cliAgent: {
        findCommand: () => "/usr/bin/codex",
        env: { PATH: "/usr/bin", OPENAI_API_KEY: "service-key" },
        runner: async (input) => {
          calls.push({ argv: input.argv, cwd: input.cwd, env: input.env });
          input.onLine?.(JSON.stringify({ type: "thread.started", thread_id: "t1" }));
          input.onLine?.(JSON.stringify({
            type: "item.completed",
            item: { id: "a1", type: "agent_message", text: "看完了" },
          }));
          input.onLine?.(JSON.stringify({
            type: "item.started",
            item: { id: "c1", type: "command_execution", command: "ls" },
          }));
          input.onLine?.(JSON.stringify({
            type: "item.completed",
            item: {
              id: "c1",
              type: "command_execution",
              command: "ls",
              aggregated_output: "a.txt\n",
              exit_code: 0,
            },
          }));
          input.onLine?.(JSON.stringify({
            type: "turn.completed",
            usage: { input_tokens: 10, cached_input_tokens: 2, output_tokens: 5 },
          }));
          return { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false };
        },
      },
    });
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "qubius-cli-cwd-"));
    try {
      runtimeStore.create({ ...createInput("s1"), cwd, projectPath: cwd });
      runtime.submit("s1", { text: "看看目录", images: [] });
      await waitUntil(() => runtimeStore.get("s1")?.phase === "completed");

      const session = runtimeStore.get("s1")!;
      assert.equal(calls.length, 1);
      // Codex 预设：带 exec --json，默认权限补 workspace-write 沙箱。
      assert.equal(calls[0]!.argv[1], "exec");
      assert.ok(calls[0]!.argv.includes("--json"));
      assert.equal(calls[0]!.argv[calls[0]!.argv.indexOf("--sandbox") + 1], "workspace-write");
      assert.equal(calls[0]!.cwd, cwd);
      // 配置里的环境变量覆盖服务环境。
      assert.equal(calls[0]!.env.OPENAI_API_KEY, "cli-key");

      const tool = session.messages.find((item) => item.role === "tool");
      assert.equal(tool?.toolName, "Bash");
      assert.equal(tool?.result, "a.txt\n");
      assert.equal(tool?.toolStatus, "ok");
      const texts = session.messages
        .filter((item) => item.role === "assistant")
        .map((item) => item.text)
        .join("\n");
      assert.match(texts, /看完了/);
      assert.deepEqual(
        session.messages.find((item) => item.role === "assistant" && item.usage)?.usage,
        { input: 10, output: 5, cacheRead: 2, cacheWrite: 0 },
      );
      assert.equal(session.lastResult, "success");

      await runtime.stop("s1");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

/** 讨论参与者：同接口不同模型，方便按名字区分审阅顺序。 */
function discussionParticipant(name: string, model: string): DiscussionParticipant {
  return { name, providerId: "prov1", providerName: "服务商", model, effort: "high" };
}

/** 讨论测试用的 Runtime：并发 2，并注入可观察/可闸门的 discussant。 */
function makeDiscussionRuntime(store: Store, discussant: Discussant): Runtime {
  return new Runtime(store, {
    maxConcurrent: 2,
    fake: true,
    credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
    permission: () => "default",
    secrets: () => [],
    discussant,
  });
}

test("canSubmit：会话不存在时返回 404", async () => {
  const dataDir = tempDir();
  try {
    const { store, runtime } = makeRuntime(dataDir);
    assert.deepEqual(runtime.canSubmit("missing"), {
      ok: false,
      status: 404,
      error: "找不到对话",
    });
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("canSubmit：正常会话返回可提交", async () => {
  const dataDir = tempDir();
  try {
    const { store, runtime } = makeRuntime(dataDir);
    store.create(createInput("s1"));
    assert.deepEqual(runtime.canSubmit("s1"), { ok: true });
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("canSubmit：讨论进行中拒绝普通消息，讨论自身状态不受影响", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 2,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      // 第一次发言卡住，让讨论保持 running，模拟用户在这期间发普通消息。
      discussant: async (request) => {
        started();
        await gate;
        return request.kind === "review" ? "没有阻塞性问题。\n裁定：一致" : `${request.participant.name} 的回答`;
      },
    });
    runtimeStore.create(createInput("s1"));
    // 进入讨论配置阶段：清掉新建会话的排队状态，才能开始讨论。
    runtimeStore.prepareDiscussion("s1");
    await runtime.startDiscussion("s1", [
      { name: "甲", providerId: "prov1", providerName: "服务商", model: "m1", effort: "high" },
      { name: "乙", providerId: "prov1", providerName: "服务商", model: "m2", effort: "high" },
    ]);
    await startedPromise;
    assert.equal(runtime.isDiscussing("s1"), true);

    // 旧实现只挡角色团队：这里会返回 ok，API/CLI 随后另起 SDK run 并覆盖讨论。
    assert.deepEqual(runtime.canSubmit("s1"), {
      ok: false,
      status: 409,
      error: "讨论正在启动或运行，等讨论结束后再发消息",
    });
    assert.equal(runtime.isDiscussing("s1"), true);
    assert.equal(runtimeStore.get("s1")?.discussion?.phase, "running");

    // 讨论本身仍能正常收尾。
    release();
    await waitUntil(() => runtimeStore.get("s1")?.discussion?.phase === "completed");
    assert.equal(runtime.isDiscussing("s1"), false);
    assert.equal(runtimeStore.get("s1")?.phase, "completed");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("canSubmit：讨论正在启动（startingDiscussions）时也返回 409", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 2,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      discussant: async (request) => (request.kind === "review" ? "没有阻塞性问题。\n裁定：一致" : "回答"),
    });
    runtimeStore.create(createInput("s1"));
    // 先跑完一轮，留下一个仍开着的空闲 query；startDiscussion 会先 stop 它。
    runtime.submit("s1", { text: "先跑一轮", images: [] });
    await waitUntil(() => runtimeStore.get("s1")?.phase === "completed");
    // 把 stop 卡在 await 上，让 startDiscussion 停留在 startingDiscussions 阶段。
    const privateRuntime = runtime as unknown as { stop: (id: string) => Promise<void> };
    const originalStop = privateRuntime.stop.bind(runtime);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    privateRuntime.stop = async (id: string) => {
      await gate;
      return originalStop(id);
    };

    const starting = runtime.startDiscussion("s1", [
      { name: "甲", providerId: "prov1", providerName: "服务商", model: "m1", effort: "high" },
      { name: "乙", providerId: "prov1", providerName: "服务商", model: "m2", effort: "high" },
    ]);
    // 同步执行到 await stop(id)：startingDiscussions 已占位，但讨论还没真正开始。
    assert.deepEqual(runtime.canSubmit("s1"), {
      ok: false,
      status: 409,
      error: "讨论正在启动或运行，等讨论结束后再发消息",
    });
    release();
    await within(starting, 2000);
    await waitUntil(() => runtimeStore.get("s1")?.discussion?.phase === "completed");
    await runtime.stop("s1");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("讨论进行中被 schedule() 挡下的普通消息，在讨论结束后恢复执行", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 2,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      discussant: async (request) => {
        started();
        await gate;
        return request.kind === "review" ? "没有阻塞性问题。\n裁定：一致" : "回答";
      },
    });
    runtimeStore.create(createInput("s1"));
    runtimeStore.prepareDiscussion("s1");
    await runtime.startDiscussion("s1", [
      { name: "甲", providerId: "prov1", providerName: "服务商", model: "m1", effort: "high" },
      { name: "乙", providerId: "prov1", providerName: "服务商", model: "m2", effort: "high" },
    ]);
    await startedPromise;
    assert.equal(runtime.isDiscussing("s1"), true);

    // 绕过 canSubmit 直接提交（模拟旧页面/竞态）：schedule() 不能为同一会话
    // 另起 SDK run，应把消息留在 waiting 里等讨论收尾。
    runtime.submit("s1", { text: "讨论结束后执行", images: [] });
    assert.deepEqual(runtime.queueSnapshot("s1").map((item) => item.text), ["讨论结束后执行"]);
    assert.equal(runtime.isDiscussing("s1"), true);
    assert.equal(runtimeStore.get("s1")?.discussion?.phase, "running");

    // 讨论结束后 schedule() 恢复这条消息；用户消息在真正被 agent 取走时才落库。
    release();
    await waitUntil(() => {
      const session = runtimeStore.get("s1");
      return !!session && session.messages.some((item) => item.role === "user" && item.text === "讨论结束后执行");
    }, 3000);
    await waitUntil(() => {
      const session = runtimeStore.get("s1");
      return !!session && session.phase === "completed" && !session.turnActive;
    }, 3000);
    assert.deepEqual(runtime.queueSnapshot("s1"), []);
    assert.equal(runtimeStore.get("s1")?.discussion?.phase, "completed");
    await runtime.stop("s1");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("讨论审阅：所有审阅者先全部启动后才放行，不再串行等待", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  let release: () => void = () => {};
  try {
    store = new Store(dataDir);
    store.create(createInput("s1"));
    store.prepareDiscussion("s1");
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;
    let allStarted!: () => void;
    const allStartedPromise = new Promise<void>((resolve) => {
      allStarted = resolve;
    });
    const runtime = makeDiscussionRuntime(store, async (request) => {
      if (request.kind === "review") {
        started += 1;
        if (started === 2) allStarted();
        await gate;
        return "没有阻塞性问题。\n裁定：一致";
      }
      if (request.kind === "final") return "最终结论";
      return `${request.participant.name} 的回答`;
    });
    await runtime.startDiscussion("s1", [
      discussionParticipant("甲", "m1"),
      discussionParticipant("乙", "m2"),
      discussionParticipant("丙", "m3"),
    ]);
    // 旧实现逐个 await：第二个审阅者永远等不到第一个 resolve（闸门只在
    // 两人都 started 后才放行），这里会超时。
    await within(allStartedPromise, 2000);
    assert.equal(started, 2);
    release();
    await waitUntil(() => store!.get("s1")?.discussion?.phase === "completed");
    assert.equal(store.require("s1").discussion?.agreed, true);
  } finally {
    release();
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("讨论审阅：各审阅者拿到同一轮快照，互相看不到本轮审阅意见", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1"));
    store.prepareDiscussion("s1");
    const prompts = new Map<string, string>();
    const runtime = makeDiscussionRuntime(store, async (request) => {
      if (request.kind === "review") {
        prompts.set(request.participant.name, request.prompt);
        return request.participant.name === "乙"
          ? "乙的独立审阅意见：补充失效策略。\n裁定：不一致"
          : "丙的独立审阅意见：同意。\n裁定：一致";
      }
      if (request.kind === "final") return "最终结论";
      return `${request.participant.name}的回答正文`;
    });
    await runtime.startDiscussion(
      "s1",
      [
        discussionParticipant("甲", "m1"),
        discussionParticipant("乙", "m2"),
        discussionParticipant("丙", "m3"),
      ],
      "flat",
      1,
    );
    await waitUntil(() => store!.get("s1")?.discussion?.phase === "completed");
    const yi = prompts.get("乙") ?? "";
    const bing = prompts.get("丙") ?? "";
    // 同一份快照 + 同一份提示词：只包含审阅开始前第一个模型的回答。
    assert.equal(yi, bing);
    assert.match(yi, /甲的回答正文/);
    assert.doesNotMatch(bing, /乙的独立审阅意见/);
    assert.doesNotMatch(yi, /丙的独立审阅意见/);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("讨论审阅：完成顺序相反时记录仍按参与者顺序落盘", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  let resolveYi: () => void = () => {};
  try {
    store = new Store(dataDir);
    store.create(createInput("s1"));
    store.prepareDiscussion("s1");
    const yiGate = new Promise<void>((resolve) => {
      resolveYi = resolve;
    });
    const finished: string[] = [];
    let startedYi!: () => void;
    let startedBing!: () => void;
    const yiStarted = new Promise<void>((resolve) => {
      startedYi = resolve;
    });
    const bingStarted = new Promise<void>((resolve) => {
      startedBing = resolve;
    });
    const runtime = makeDiscussionRuntime(store, async (request) => {
      if (request.kind === "review") {
        if (request.participant.name === "丙") {
          startedBing();
          finished.push("丙");
          return "丙的审阅意见\n裁定：一致";
        }
        startedYi();
        await yiGate;
        finished.push("乙");
        return "乙的审阅意见\n裁定：一致";
      }
      if (request.kind === "final") return "最终结论";
      return `${request.participant.name} 的回答`;
    });
    await runtime.startDiscussion("s1", [
      discussionParticipant("甲", "m1"),
      discussionParticipant("乙", "m2"),
      discussionParticipant("丙", "m3"),
    ]);
    await within(Promise.all([yiStarted, bingStarted]), 2000);
    // 丙（下标 2）先返回，乙（下标 1）仍卡在闸门后。
    await within(waitUntil(() => finished.includes("丙")), 2000);
    assert.deepEqual(finished, ["丙"]);
    resolveYi();
    await waitUntil(() => store!.get("s1")?.discussion?.phase === "completed");
    const reviews = store
      .require("s1")
      .messages.filter((item) => item.discussion?.kind === "review");
    assert.deepEqual(reviews.map((item) => item.speaker), ["乙", "丙"]);
  } finally {
    resolveYi();
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("讨论审阅：答辩前已包含全部审阅意见，全部一致才达成一致", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1"));
    store.prepareDiscussion("s1");
    const rebuttalPrompts: string[] = [];
    const runtime = makeDiscussionRuntime(store, async (request) => {
      if (request.kind === "review") {
        if (request.round === 1) {
          return request.participant.name === "乙"
            ? "乙第一轮意见：需要补充测试。\n裁定：不一致"
            : "丙第一轮意见：同意。\n裁定：一致";
        }
        return `${request.participant.name}第二轮同意。\n裁定：一致`;
      }
      if (request.kind === "rebuttal") rebuttalPrompts.push(request.prompt);
      if (request.kind === "final") return "最终结论";
      return `${request.participant.name} 的回答`;
    });
    await runtime.startDiscussion(
      "s1",
      [
        discussionParticipant("甲", "m1"),
        discussionParticipant("乙", "m2"),
        discussionParticipant("丙", "m3"),
      ],
      "flat",
      2,
    );
    await waitUntil(() => store!.get("s1")?.discussion?.phase === "completed");
    const session = store.require("s1");
    assert.equal(session.discussion?.agreed, true);
    // 答辩发生在第二轮审阅之前，此时记录里必须已有两位审阅者的第一轮意见。
    assert.equal(rebuttalPrompts.length, 1);
    assert.match(rebuttalPrompts[0]!, /乙第一轮意见/);
    assert.match(rebuttalPrompts[0]!, /丙第一轮意见/);
    const kinds = session.messages
      .filter((item) => item.discussion)
      .map((item) => item.discussion?.kind);
    assert.deepEqual(kinds, [
      "answer",
      "review",
      "review",
      "rebuttal",
      "review",
      "review",
      "final",
    ]);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("讨论审阅：任一审阅不一致就不算达成一致", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1"));
    store.prepareDiscussion("s1");
    const runtime = makeDiscussionRuntime(store, async (request) => {
      if (request.kind === "review") {
        return request.participant.name === "乙"
          ? "乙同意。\n裁定：一致"
          : "丙仍有保留。\n裁定：不一致";
      }
      if (request.kind === "final") return "最终结论";
      return `${request.participant.name} 的回答`;
    });
    await runtime.startDiscussion(
      "s1",
      [
        discussionParticipant("甲", "m1"),
        discussionParticipant("乙", "m2"),
        discussionParticipant("丙", "m3"),
      ],
      "flat",
      1,
    );
    await waitUntil(() => store!.get("s1")?.discussion?.phase === "completed");
    assert.equal(store.require("s1").discussion?.agreed, false);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("讨论审阅：任一审阅者失败则整场讨论失败，不写入部分审阅记录", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1"));
    store.prepareDiscussion("s1");
    const runtime = makeDiscussionRuntime(store, async (request) => {
      if (request.kind === "review") {
        if (request.participant.name === "乙") throw new Error("乙审阅失败");
        return "丙的审阅意见\n裁定：一致";
      }
      if (request.kind === "final") return "最终结论";
      return `${request.participant.name} 的回答`;
    });
    await runtime.startDiscussion("s1", [
      discussionParticipant("甲", "m1"),
      discussionParticipant("乙", "m2"),
      discussionParticipant("丙", "m3"),
    ]);
    await waitUntil(() => store!.get("s1")?.discussion?.phase === "failed");
    const session = store.require("s1");
    assert.equal(session.discussion?.phase, "failed");
    assert.match(session.discussion?.error ?? "", /乙审阅失败/);
    assert.equal(session.lastResult, "error");
    // 成功的丙也没有被部分写入；整轮讨论直接失败。
    assert.equal(session.messages.some((item) => item.speaker === "乙"), false);
    assert.equal(session.messages.some((item) => item.speaker === "丙"), false);
    assert.equal(session.messages.some((item) => item.discussion?.kind === "review"), false);
    assert.equal(session.messages.some((item) => item.discussion?.kind === "final"), false);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("讨论发言：全 0 的 usage 占位不写入 transcript", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1"));
    store.prepareDiscussion("s1");
    const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const runtime = makeDiscussionRuntime(store, async (request) => ({
      text: request.kind === "review" ? "裁定：一致" : `${request.participant.name} 的正文`,
      usage: zero,
    }));
    await runtime.startDiscussion("s1", [
      discussionParticipant("甲", "m1"),
      discussionParticipant("乙", "m2"),
    ]);
    await waitUntil(() => store!.get("s1")?.discussion?.phase === "completed");
    const messages = store.require("s1").messages.filter((item) => item.discussion);
    assert.ok(messages.length > 0);
    // 回答、审阅、最终结论都经过同一层过滤，占位 usage 一律不落盘。
    assert.equal(messages.every((item) => item.usage === undefined), true);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("讨论审阅：先 reject 的失败要等慢成功也落定后才统一失败，中途不写记录", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  let releaseBing: () => void = () => {};
  try {
    store = new Store(dataDir);
    store.create(createInput("s1"));
    store.prepareDiscussion("s1");
    const order: string[] = [];
    let yiRejected!: () => void;
    let bingStarted!: () => void;
    const yiRejectedPromise = new Promise<void>((resolve) => {
      yiRejected = resolve;
    });
    const bingStartedPromise = new Promise<void>((resolve) => {
      bingStarted = resolve;
    });
    const bingGate = new Promise<void>((resolve) => {
      releaseBing = resolve;
    });
    const runtime = makeDiscussionRuntime(store, async (request) => {
      if (request.kind === "review") {
        if (request.participant.name === "乙") {
          order.push("乙:reject");
          yiRejected();
          throw new Error("乙先失败");
        }
        bingStarted();
        await bingGate;
        order.push("丙:resolve");
        return "丙的审阅意见\n裁定：一致";
      }
      if (request.kind === "final") return "最终结论";
      return `${request.participant.name} 的回答`;
    });
    await runtime.startDiscussion("s1", [
      discussionParticipant("甲", "m1"),
      discussionParticipant("乙", "m2"),
      discussionParticipant("丙", "m3"),
    ]);
    await within(Promise.all([yiRejectedPromise, bingStartedPromise]), 2000);
    // 乙已经 reject，丙仍卡在闸门后：allSettled 尚未落定，不能写入任何审阅记录。
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(order, ["乙:reject"]);
    assert.equal(store.require("s1").discussion?.phase, "running");
    assert.equal(
      store.require("s1").messages.some((item) => item.discussion?.kind === "review"),
      false,
    );
    releaseBing();
    await waitUntil(() => store!.get("s1")?.discussion?.phase === "failed");
    const session = store.require("s1");
    // 慢成功也落定后，才用先失败的原因统一失败；丙的成功结果同样不写入。
    assert.deepEqual(order, ["乙:reject", "丙:resolve"]);
    assert.match(session.discussion?.error ?? "", /乙先失败/);
    assert.equal(session.messages.some((item) => item.discussion?.kind === "review"), false);
    assert.equal(session.messages.some((item) => item.speaker === "丙"), false);
  } finally {
    releaseBing();
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("讨论审阅：并行审阅期间中止落定为 stopped 而非 failed", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1"));
    store.prepareDiscussion("s1");
    let started = 0;
    let bothStarted!: () => void;
    const bothStartedPromise = new Promise<void>((resolve) => {
      bothStarted = resolve;
    });
    const runtime = makeDiscussionRuntime(store, async (request) => {
      if (request.kind === "review") {
        started += 1;
        if (started === 2) bothStarted();
        // 两个审阅都在等；abort 后各自以 rejection 收敛，模拟真实模型调用被取消。
        await new Promise<void>((resolve, reject) => {
          if (request.signal.aborted) {
            reject(new Error("已取消"));
            return;
          }
          request.signal.addEventListener("abort", () => reject(new Error("已取消")), { once: true });
        });
        return "不会到达\n裁定：一致";
      }
      if (request.kind === "final") return "最终结论";
      return `${request.participant.name} 的回答`;
    });
    await runtime.startDiscussion("s1", [
      discussionParticipant("甲", "m1"),
      discussionParticipant("乙", "m2"),
      discussionParticipant("丙", "m3"),
    ]);
    await within(bothStartedPromise, 2000);
    await runtime.stop("s1");
    const session = store.require("s1");
    assert.equal(started, 2);
    assert.equal(session.discussion?.phase, "stopped");
    assert.equal(session.lastResult, "stopped");
    assert.equal(session.messages.some((item) => item.discussion?.kind === "review"), false);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("queueSnapshot 展示排队消息，cancelPrompt 可撤回且重复撤回返回 false", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
    });
    runtimeStore.create(createInput("s1"));
    // 第一条含“慢”，fake 会等 1200ms，给后续消息留出排队窗口。
    runtime.submit("s1", { text: "慢慢来", images: [] });
    await new Promise((resolve) => setImmediate(resolve));

    runtime.submit("s1", { text: "第二条", images: [] });
    runtime.submit("s1", { text: "第三条", images: [] });

    const snapshot = runtime.queueSnapshot("s1");
    assert.deepEqual(snapshot.map((item) => item.text), ["第二条", "第三条"]);
    for (const item of snapshot) {
      assert.ok(item.id.length > 0);
      assert.ok(!Number.isNaN(Date.parse(item.createdAt)));
      assert.equal(item.images, 0);
    }

    const target = snapshot[0]!.id;
    assert.equal(runtime.cancelPrompt("s1", target), true);
    assert.equal(runtime.cancelPrompt("s1", target), false);
    assert.deepEqual(runtime.queueSnapshot("s1").map((item) => item.text), ["第三条"]);

    await runtime.stop("s1");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("queueSnapshot 也覆盖还没开始运行的 buffered 消息", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
    });
    runtimeStore.create(createInput("s1"));
    runtimeStore.create(createInput("s2"));
    // s1 占住唯一的并发槽，s2 的消息只能留在 buffered 里。
    runtime.submit("s1", { text: "慢慢来", images: [] });
    await new Promise((resolve) => setImmediate(resolve));
    runtime.submit("s2", { text: "等待中的消息", images: [] });

    const snapshot = runtime.queueSnapshot("s2");
    assert.equal(snapshot.length, 1);
    assert.equal(snapshot[0]!.text, "等待中的消息");
    assert.equal(runtime.cancelPrompt("s2", snapshot[0]!.id), true);
    assert.deepEqual(runtime.queueSnapshot("s2"), []);

    // 撤回最后一条排队消息后，Store 的排队标记必须同步清掉，不能永远显示“排队”。
    const cancelled = runtimeStore.get("s2");
    assert.equal(cancelled?.queued, false);
    assert.equal(cancelled?.phase, "stopped");

    await runtime.stop("s1");
    await runtime.stop("s2");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("live 队列已关闭时撤回 buffered 消息不会残留等待项或启动空 run", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 2,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
    });
    runtimeStore.create(createInput("s1"));
    runtimeStore.create(createInput("s2"));
    runtimeStore.create(createInput("s3"));

    // s1 占住一个槽；s2 快速跑完一轮后 live 队列仍打开但已空闲。
    runtime.submit("s1", { text: "慢慢来", images: [] });
    runtime.submit("s2", { text: "快一点", images: [] });
    await waitUntil(() => runtimeStore.get("s2")?.phase === "completed");

    // s3 入队会同步触发 releaseIdle，把 s2 空闲的 live 队列关掉。
    runtime.submit("s3", { text: "第三条", images: [] });

    // 此时 s2 的 live 队列已关闭但仍在 Map 里，submit 会落到 buffered：这是交叉窗口。
    // 下面三步之间不 await，确保取消发生在该微任务窗口内。
    runtime.submit("s2", { text: "撤回我", images: [] });
    const queued = runtime.queueSnapshot("s2");
    assert.equal(queued.length, 1);
    assert.equal(runtime.cancelPrompt("s2", queued[0]!.id), true);
    assert.deepEqual(runtime.queueSnapshot("s2"), []);

    // Store 的排队标记要清掉，且不能为 s2 启动空 run 占住后面的 s3。
    const cancelled = runtimeStore.get("s2");
    assert.equal(cancelled?.queued, false);
    assert.notEqual(cancelled?.phase, "queued");
    assert.notEqual(cancelled?.phase, "running");

    await waitUntil(() => runtimeStore.get("s3")?.phase === "completed", 800);

    await runtime.stop("s1");
    await runtime.stop("s2");
    await runtime.stop("s3");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("PromptQueue：shouldRestart 为 true 时不消费消息并保留队列", async () => {
  const queue = new PromptQueue(() => true);
  queue.push({ id: "p1", createdAt: new Date().toISOString(), text: "你好", images: [] });
  const first = await queue.messages().next();
  assert.equal(first.done, true);
  assert.equal(queue.size, 1);
  assert.deepEqual(queue.snapshot().map((item) => item.id), ["p1"]);
});

test("PromptQueue：shouldRestart 为 false 时正常产出消息", async () => {
  const queue = new PromptQueue(() => false);
  queue.push({ id: "p1", createdAt: new Date().toISOString(), text: "你好", images: [] });
  const iterator = queue.messages();
  const first = await iterator.next();
  assert.equal(first.done, false);
  assert.equal(queue.size, 0);
  await iterator.return?.(undefined);
});

/** 从 PromptQueue 产出的 SDKUserMessage 里取出用户正文，方便断言顺序。 */
function queueText(message: { message: { content: unknown } }): string {
  const content = message.message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) => (block && typeof block === "object" && (block as { type?: string }).type === "text"
      ? [(block as { text: string }).text]
      : []))
    .join("\n");
}

test("PromptQueue：排队消息要 releaseNext 才放行，promote 立即放行", async () => {
  const at = new Date().toISOString();
  const queue = new PromptQueue(() => false);
  queue.push({ id: "p1", createdAt: at, text: "先跑", images: [] });
  queue.push({ id: "p2", createdAt: at, text: "排队", images: [] }, true);
  const iterator = queue.messages();
  // 只有真正交给 agent 的消息才算消费过；消费前失败不能触发重排队。
  assert.equal(queue.consumed, false);
  const first = await iterator.next();
  assert.equal(first.done, false);
  assert.equal(queueText(first.value!), "先跑");
  assert.equal(queue.consumed, true);

  // 排队消息不能自己冒出来：轮末由 runtime 调 releaseNext。
  const blocked = iterator.next();
  assert.equal(await Promise.race([
    blocked.then(() => "yield"),
    new Promise((resolve) => setTimeout(() => resolve("wait"), 20)),
  ]), "wait");
  assert.equal(queue.releaseNext(), true);
  const second = await blocked;
  assert.equal(second.done, false);
  assert.equal(queueText(second.value!), "排队");
  // 已经没有排队项了。
  assert.equal(queue.releaseNext(), false);
  await iterator.return?.(undefined);

  // 插话 / 「现在发送」：promote 直接放行，不用等 result。
  const prompt = new PromptQueue(() => false);
  prompt.push({ id: "p1", createdAt: at, text: "先跑", images: [] });
  prompt.push({ id: "p2", createdAt: at, text: "插话", images: [] }, true);
  const promptIterator = prompt.messages();
  await promptIterator.next();
  const pending = promptIterator.next();
  assert.equal(await Promise.race([
    pending.then(() => "yield"),
    new Promise((resolve) => setTimeout(() => resolve("wait"), 20)),
  ]), "wait");
  assert.equal(prompt.promote("p2"), true);
  // 重复放行同一个也返回 true：它可能还没被 agent 取走。
  assert.equal(prompt.promote("p2"), true);
  assert.equal(prompt.promote("missing"), false);
  const promoted = await pending;
  assert.equal(queueText(promoted.value!), "插话");
  await promptIterator.return?.(undefined);
});

test("PromptQueue：edit 改写正文，remove 后 promote 失败", async () => {
  const at = new Date().toISOString();
  const queue = new PromptQueue(() => false);
  queue.push({ id: "p1", createdAt: at, text: "原文", images: [] });
  assert.equal(queue.edit("p1", "改过"), true);
  assert.equal(queue.edit("missing", "改过"), false);
  assert.equal(queue.snapshot()[0]?.text, "改过");
  assert.equal(queue.remove("p1"), true);
  assert.equal(queue.promote("p1"), false);
});

test("PromptQueue：prepare 结果作为隐藏正文排在工作流说明之后、用户原文之前", async () => {
  const at = new Date().toISOString();
  const seen: string[] = [];
  const queue = new PromptQueue(
    () => false,
    (item, skill) => seen.push(`consume:${item.text}:${skill ?? ""}`),
    async (item, skill) => {
      seen.push(`prepare:${item.text}:${skill ?? ""}`);
      return "【主模型执行计划】先读文件";
    },
  );
  queue.push({ id: "p1", createdAt: at, text: "改一下登录", images: [], workflow: "prl" });
  const iterator = queue.messages();
  const first = await iterator.next();
  const content = first.value!.message.content as Array<{ type: string; text?: string }>;
  assert.deepEqual(content.map((block) => block.type), ["text", "text", "text"]);
  assert.match(content[0]!.text ?? "", /prl/);
  assert.equal(content[1]!.text, "【主模型执行计划】先读文件");
  assert.equal(content[2]!.text, "改一下登录");
  // onConsume 先记录用户消息和工作流，prepare 接着规划。
  assert.deepEqual(seen, ["consume:改一下登录:prl", "prepare:改一下登录:prl"]);
  await iterator.return?.(undefined);
});

test("PromptQueue：prepare 返回空时不插入额外正文", async () => {
  const at = new Date().toISOString();
  const queue = new PromptQueue(
    () => false,
    undefined,
    async () => undefined,
  );
  queue.push({ id: "p1", createdAt: at, text: "普通消息", images: [] });
  const iterator = queue.messages();
  const first = await iterator.next();
  const content = first.value!.message.content as Array<{ type: string; text?: string }>;
  assert.deepEqual(content.map((block) => block.text), ["普通消息"]);
  await iterator.return?.(undefined);
});

/** 测试里直接调用私有的规划步骤，验证计划如何写进记录、如何交给执行模型。 */
function preparePromptOf(runtime: Runtime): (
  id: string,
  item: unknown,
  skill: WorkflowSkill | undefined,
  signal: AbortSignal,
) => Promise<string | undefined> {
  return (runtime as unknown as {
    preparePrompt: (
      id: string,
      item: unknown,
      skill: WorkflowSkill | undefined,
      signal: AbortSignal,
    ) => Promise<string | undefined>;
  }).preparePrompt.bind(runtime);
}

test("preparePrompt：有执行模型时先写主模型计划，并把它交给执行模型", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    let seen: { prompt: string; context?: string } | undefined;
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: (providerId) => providerId === "exec1",
      planner: async (input) => {
        seen = { prompt: input.prompt, ...(input.context ? { context: input.context } : {}) };
        return "先读 a.ts，再改 b.ts。";
      },
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    const prepared = await preparePromptOf(runtime)("s1", {
      id: "p1",
      createdAt: new Date().toISOString(),
      text: "改一下登录",
      images: [],
    }, undefined, new AbortController().signal);

    assert.equal(seen?.prompt, "改一下登录");
    assert.match(prepared ?? "", /主模型执行计划（服务商 \/ model-x）/);
    assert.match(prepared ?? "", /先读 a\.ts，再改 b\.ts/);
    const plan = store.require("s1").messages.find((item) => item.kind === "plan");
    assert.ok(plan);
    // 计划由主模型产出，标注主模型而不是执行模型。
    assert.equal(plan.model, "model-x");
    assert.match(plan.text, /先读 a\.ts/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("preparePrompt：规划期间暴露 planning 状态，结束后清除并记录规划用量", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: (providerId) => providerId === "exec1",
      planner: async () => {
        await gate;
        return {
          text: "先读 a.ts，再改 b.ts。",
          usage: { input: 1200, output: 340, cacheRead: 0, cacheWrite: 0 },
        };
      },
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    const pending = preparePromptOf(runtime)("s1", {
      id: "p1",
      createdAt: new Date().toISOString(),
      text: "改一下登录",
      images: [],
    }, undefined, new AbortController().signal);

    await new Promise((resolve) => setTimeout(resolve, 0));
    const during = store.summary("s1");
    assert.equal(during.planning?.model, "model-x");
    assert.equal(during.planning?.providerName, "服务商");
    assert.ok(Date.parse(during.planning?.startedAt ?? "") > 0);

    release();
    await pending;
    assert.equal(store.summary("s1").planning, undefined);
    const plan = store.require("s1").messages.find((item) => item.kind === "plan");
    assert.ok(plan);
    assert.deepEqual(plan.usage, { input: 1200, output: 340, cacheRead: 0, cacheWrite: 0 });
    // 规划输出按耗时均摊进速度计，顶栏能显示这次规划的平均速度。
    assert.ok((store.summary("s1").tokensPerSecond ?? 0) > 0);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("preparePrompt：规划失败时仍交给执行模型，并在记录里写明原因", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => ["sk-secret"],
      providerExists: (providerId) => providerId === "exec1",
      planner: async () => {
        throw new Error("配额用尽 sk-secret");
      },
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    const prepared = await preparePromptOf(runtime)("s1", {
      id: "p1",
      createdAt: new Date().toISOString(),
      text: "改一下登录",
      images: [],
    }, undefined, new AbortController().signal);

    assert.match(prepared ?? "", /主模型规划失败/);
    assert.match(prepared ?? "", /配额用尽/);
    assert.doesNotMatch(prepared ?? "", /sk-secret/);
    const plan = store.require("s1").messages.find((item) => item.kind === "plan");
    assert.ok(plan);
    assert.match(plan.text, /未能给出计划/);
    assert.doesNotMatch(plan.text, /sk-secret/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("preparePrompt：没有可用执行模型时不规划", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    let called = false;
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => false,
      planner: async () => {
        called = true;
        return "计划";
      },
    });
    store.create(createInput("s1"));
    const prepared = await preparePromptOf(runtime)("s1", {
      id: "p1",
      createdAt: new Date().toISOString(),
      text: "改一下登录",
      images: [],
    }, undefined, new AbortController().signal);
    assert.equal(prepared, undefined);
    assert.equal(called, false);
    assert.equal(store.require("s1").messages.some((item) => item.kind === "plan"), false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("preparePrompt：prl + 执行模型跳过盲规划，注入主模型协作说明", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    let called = false;
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: (providerId) => providerId === "exec1",
      planner: async () => {
        called = true;
        return "计划";
      },
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    // 生产路径里 onConsume 先 setWorkflow 再 preparePrompt。
    store.setWorkflow("s1", "prl");
    const prepared = await preparePromptOf(runtime)("s1", {
      id: "p1",
      createdAt: new Date().toISOString(),
      text: "改一下登录",
      images: [],
    }, "prl", new AbortController().signal);

    assert.equal(called, false);
    assert.match(prepared ?? "", /主模型协作/);
    assert.match(prepared ?? "", /consult_primary/);
    assert.match(prepared ?? "", /decompose/);
    assert.equal(store.require("s1").messages.some((item) => item.kind === "plan"), false);
    assert.equal(store.summary("s1").planning, undefined);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("preparePrompt：prl 运行中插话（不带 prl token）仍沿用协作说明", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    let called = false;
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: (providerId) => providerId === "exec1",
      planner: async () => {
        called = true;
        return "计划";
      },
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    store.setWorkflow("s1", "prl");

    // 插话消息不带 prl token，preparePrompt 收到的 skill 是 undefined。
    const prepared = await preparePromptOf(runtime)("s1", {
      id: "p2",
      createdAt: new Date().toISOString(),
      text: "顺手把日志也加上",
      images: [],
    }, undefined, new AbortController().signal);

    assert.equal(called, false);
    assert.match(prepared ?? "", /主模型协作/);
    assert.match(prepared ?? "", /consult_primary/);
    assert.equal(store.require("s1").messages.some((item) => item.kind === "plan"), false);
    assert.equal(store.summary("s1").planning, undefined);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("preparePrompt：prl 运行中显式选择其它工作流时不注入 prl 协作说明", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    let called = false;
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: (providerId) => providerId === "exec1",
      planner: async () => {
        called = true;
        return "ser 的正常计划。";
      },
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    store.setWorkflow("s1", "prl");

    const prepared = await preparePromptOf(runtime)("s1", {
      id: "p3",
      createdAt: new Date().toISOString(),
      text: "换成 ser 跑",
      images: [],
    }, "ser", new AbortController().signal);

    // 显式选了 ser，应走正常规划路径，不能同时注入 prl 协作说明。
    assert.equal(called, true);
    assert.doesNotMatch(prepared ?? "", /主模型协作/);
    assert.equal(store.require("s1").messages.some((item) => item.kind === "plan"), true);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("preparePrompt：其它 workflow 运行中显式选 prl（被 defer）时不注入协作说明", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    let called = false;
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: (providerId) => providerId === "exec1",
      planner: async () => {
        called = true;
        return "ser 还在跑，先按普通计划。";
      },
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    // ser 正在运行；此时显式选 prl 会被 setWorkflow 推迟，当前 workflow 仍是 ser。
    store.setWorkflow("s1", "ser");
    store.setWorkflow("s1", "prl");
    assert.equal(store.require("s1").workflow?.skill, "ser");

    const prepared = await preparePromptOf(runtime)("s1", {
      id: "p4",
      createdAt: new Date().toISOString(),
      text: "顺便用 prl 拆一下",
      images: [],
    }, "prl", new AbortController().signal);

    // consult_primary 此时不可用，不能注入协作说明，走正常规划。
    assert.equal(called, true);
    assert.doesNotMatch(prepared ?? "", /主模型协作/);
    assert.equal(store.require("s1").messages.some((item) => item.kind === "plan"), true);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
test("preparePrompt：ser + 执行模型跳过盲规划，注入串行协作说明", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    let called = false;
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: (providerId) => providerId === "exec1",
      planner: async () => {
        called = true;
        return "计划";
      },
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    store.setWorkflow("s1", "ser");
    const prepared = await preparePromptOf(runtime)("s1", {
      id: "p1",
      createdAt: new Date().toISOString(),
      text: "串行推进登录改造",
      images: [],
    }, "ser", new AbortController().signal);

    assert.equal(called, false);
    assert.match(prepared ?? "", /【ser 主模型协作】/);
    assert.match(prepared ?? "", /consult_primary/);
    assert.match(prepared ?? "", /kind="decompose"/);
    assert.match(prepared ?? "", /kind="review_unit"/);
    assert.match(prepared ?? "", /串行/);
    assert.match(prepared ?? "", /\[wf:ser:i\/n:dev\]/);
    assert.equal(store.require("s1").messages.some((item) => item.kind === "plan"), false);
    assert.equal(store.summary("s1").planning, undefined);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("preparePrompt：plan + 执行模型跳过盲规划，注入主模型计划说明", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    let called = false;
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: (providerId) => providerId === "exec1",
      planner: async () => {
        called = true;
        return "计划";
      },
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    store.setWorkflow("s1", "plan");
    const prepared = await preparePromptOf(runtime)("s1", {
      id: "p1",
      createdAt: new Date().toISOString(),
      text: "出一份改造计划",
      images: [],
    }, "plan", new AbortController().signal);

    assert.equal(called, false);
    assert.match(prepared ?? "", /【plan 主模型协作】/);
    assert.match(prepared ?? "", /kind="plan"/);
    assert.match(prepared ?? "", /\[wf:plan:1\/1:review\]/);
    assert.equal(store.require("s1").messages.some((item) => item.kind === "plan"), false);
    assert.equal(store.summary("s1").planning, undefined);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("preparePrompt：ser 运行中插话（skill undefined）仍注入 ser 协作说明", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    let called = false;
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: (providerId) => providerId === "exec1",
      planner: async () => {
        called = true;
        return "计划";
      },
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    store.setWorkflow("s1", "ser");

    const prepared = await preparePromptOf(runtime)("s1", {
      id: "p2",
      createdAt: new Date().toISOString(),
      text: "顺便补个测试",
      images: [],
    }, undefined, new AbortController().signal);

    assert.equal(called, false);
    assert.match(prepared ?? "", /【ser 主模型协作】/);
    assert.match(prepared ?? "", /consult_primary/);
    assert.equal(store.require("s1").messages.some((item) => item.kind === "plan"), false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

function runReviewOf(runtime: Runtime): (
  id: string,
  info: {
    toolName: string;
    toolInput: unknown;
    toolUseId?: string;
    toolResult?: unknown;
    error?: string;
  },
  signal: AbortSignal,
) => Promise<string | undefined> {
  return (runtime as unknown as {
    runReview: (
      id: string,
      info: {
        toolName: string;
        toolInput: unknown;
        toolUseId?: string;
        toolResult?: unknown;
        error?: string;
      },
      signal: AbortSignal,
    ) => Promise<string | undefined>;
  }).runReview.bind(runtime);
}

function reviewRuntime(
  dataDir: string,
  options: { reviewLevel?: ReviewLevel; executor?: boolean; reviewer?: ConstructorParameters<typeof Runtime>[1]["reviewer"] } = {},
): { store: Store; runtime: Runtime } {
  const store = new Store(dataDir);
  const runtime = new Runtime(store, {
    maxConcurrent: 1,
    fake: true,
    credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
    permission: () => "default",
    secrets: () => ["sk-secret"],
    providerExists: (providerId) => providerId === "exec1",
    ...(options.reviewer ? { reviewer: options.reviewer } : {}),
  });
  store.create({
    ...createInput("s1", "改一下登录"),
    ...(options.executor === false
      ? {}
      : { executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" } }),
    reviewLevel: options.reviewLevel ?? "key",
  });
  return { store, runtime };
}

test("runReview：关键动作按级别评审，写入记录并把建议返回给执行模型", async () => {
  const dataDir = tempDir();
  try {
    const calls: Array<{ toolName: string; toolInput: unknown }> = [];
    const { store, runtime } = reviewRuntime(dataDir, {
      reviewer: async (input) => {
        calls.push({ toolName: input.toolName, toolInput: input.toolInput });
        return "建议先确认文件内容。";
      },
    });
    const advice = await runReviewOf(runtime)("s1", {
      toolName: "Edit",
      toolInput: { file_path: "a.ts" },
      toolUseId: "t1",
    }, new AbortController().signal);

    assert.match(advice ?? "", /主模型评审·执行后·Edit/);
    assert.match(advice ?? "", /建议先确认文件内容/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.toolName, "Edit");

    const review = store.require("s1").messages.find((item) => item.kind === "review");
    assert.ok(review);
    assert.equal(review.model, "model-x");
    assert.equal(review.review?.phase, "after");
    assert.equal(review.review?.toolName, "Edit");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("runReview：off、读工具、没有执行模型时都不评审", async () => {
  for (const options of [
    { reviewLevel: "off" as const },
    { reviewLevel: "key" as const, toolName: "Read" },
    { reviewLevel: "key" as const, executor: false },
  ]) {
    const dataDir = tempDir();
    try {
      let called = false;
      const { store, runtime } = reviewRuntime(dataDir, {
        ...options,
        reviewer: async () => {
          called = true;
          return "评审";
        },
      });
      const advice = await runReviewOf(runtime)("s1", {
        toolName: ("toolName" in options ? options.toolName : "Edit") ?? "Edit",
        toolInput: {},
      }, new AbortController().signal);
      assert.equal(advice, undefined);
      assert.equal(called, false);
      assert.equal(store.require("s1").messages.some((item) => item.kind === "review"), false);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }
});

test("runReview：all 级别评审读工具；失败时写失败评审但不阻断", async () => {
  const dataDir = tempDir();
  try {
    let calls = 0;
    const { store, runtime } = reviewRuntime(dataDir, {
      reviewLevel: "all",
      reviewer: async () => {
        calls += 1;
        if (calls === 1) return "可以继续";
        throw new Error("评审服务失败 sk-secret");
      },
    });
    const ok = await runReviewOf(runtime)("s1", {
      toolName: "Read",
      toolInput: { file_path: "a.ts" },
      toolResult: "文件内容",
    }, new AbortController().signal);
    assert.match(ok ?? "", /主模型评审·执行后·Read/);

    const failed = await runReviewOf(runtime)("s1", {
      toolName: "Bash",
      toolInput: { command: "false" },
      error: "exit code 1",
    }, new AbortController().signal);
    assert.equal(failed, undefined);
    const reviews = store.require("s1").messages.filter((item) => item.kind === "review");
    assert.equal(reviews.length, 2);
    assert.match(reviews[1]?.text ?? "", /主模型评审失败/);
    assert.doesNotMatch(reviews[1]?.text ?? "", /sk-secret/);
    assert.equal(reviews[1]?.review?.failed, true);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("runReview：prl 工作流跳过逐工具评审", async () => {
  const dataDir = tempDir();
  try {
    let called = false;
    const { store, runtime } = reviewRuntime(dataDir, {
      reviewLevel: "all",
      reviewer: async () => {
        called = true;
        return "评审建议";
      },
    });
    store.setWorkflow("s1", "prl");

    const skipped = await runReviewOf(runtime)("s1", {
      toolName: "Edit",
      toolInput: { file_path: "a.ts" },
    }, new AbortController().signal);
    assert.equal(skipped, undefined);
    assert.equal(called, false);
    assert.equal(store.require("s1").messages.some((item) => item.kind === "review"), false);

    // 对照：另一个没有工作流的会话，同样的工具仍会走逐工具评审。
    store.create({
      ...createInput("s2", "改一下登录"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
      reviewLevel: "all",
    });
    const reviewed = await runReviewOf(runtime)("s2", {
      toolName: "Edit",
      toolInput: { file_path: "a.ts" },
    }, new AbortController().signal);
    assert.match(reviewed ?? "", /主模型评审·执行后·Edit/);
    assert.equal(called, true);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("runReview：ser 与 plan 工作流同样跳过逐工具评审", async () => {
  for (const skill of ["ser", "plan"] as const) {
    const dataDir = tempDir();
    try {
      let called = false;
      const { store, runtime } = reviewRuntime(dataDir, {
        reviewLevel: "all",
        reviewer: async () => {
          called = true;
          return "评审建议";
        },
      });
      store.setWorkflow("s1", skill);

      const skipped = await runReviewOf(runtime)("s1", {
        toolName: "Edit",
        toolInput: { file_path: "a.ts" },
      }, new AbortController().signal);
      assert.equal(skipped, undefined, skill);
      assert.equal(called, false, skill);
      assert.equal(
        store.require("s1").messages.some((item) => item.kind === "review"),
        false,
        skill,
      );
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }
});

test("reviewHooks：不注册执行前 hook，子 agent 工具不触发评审", async () => {
  const dataDir = tempDir();
  try {
    const calls: string[] = [];
    const { store, runtime } = reviewRuntime(dataDir, {
      reviewLevel: "all",
      reviewer: async (input) => {
        calls.push(input.toolName);
        return "可以继续";
      },
    });
    const hooks = (runtime as unknown as {
      reviewHooks: (id: string) => Record<string, Array<{
        hooks: Array<(input: unknown, toolUseID: unknown, options: unknown) => Promise<unknown>>;
      }>>;
    }).reviewHooks("s1");
    assert.equal("PreToolUse" in hooks, false);
    assert.deepEqual(Object.keys(hooks).sort(), ["PostToolUse", "PostToolUseFailure"]);

    const post = hooks.PostToolUse?.[0]?.hooks[0];
    assert.ok(post);
    const invoke = (input: Record<string, unknown>) =>
      post(input as never, undefined, { signal: new AbortController().signal } as never);

    // 子 agent 内部工具：直接跳过，不调用主模型。
    const skipped = await invoke({
      hook_event_name: "PostToolUse",
      tool_name: "Edit",
      tool_input: {},
      tool_use_id: "t1",
      tool_response: "ok",
      agent_id: "agent-1",
    });
    assert.deepEqual(skipped, {});
    assert.equal(calls.length, 0);
    assert.equal(store.require("s1").messages.some((item) => item.kind === "review"), false);

    // 主 agent 的工具仍按 reviewLevel 评审。
    const reviewed = await invoke({
      hook_event_name: "PostToolUse",
      tool_name: "Edit",
      tool_input: {},
      tool_use_id: "t2",
      tool_response: "ok",
    });
    assert.equal(calls.length, 1);
    assert.deepEqual(reviewed, {
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: "【主模型评审·执行后·Edit】\n可以继续",
      },
    });

    // PostToolUseFailure 收到 agent_id 时同样跳过。
    const failure = hooks.PostToolUseFailure?.[0]?.hooks[0];
    assert.ok(failure);
    const skippedFailure = await failure({
      hook_event_name: "PostToolUseFailure",
      tool_name: "Bash",
      tool_input: {},
      tool_use_id: "t3",
      error: "boom",
      agent_id: "agent-1",
    } as never, undefined, { signal: new AbortController().signal } as never);
    assert.deepEqual(skippedFailure, {});
    assert.equal(calls.length, 1);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("runReview：评审期间 planning.stage=review，结束后清除", async () => {
  const dataDir = tempDir();
  try {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { store, runtime } = reviewRuntime(dataDir, {
      reviewer: async () => {
        await gate;
        return "可以继续";
      },
    });
    const pending = runReviewOf(runtime)("s1", {
      toolName: "Edit",
      toolInput: {},
    }, new AbortController().signal);
    const during = store.get("s1")?.planning;
    assert.equal(during?.stage, "review");
    assert.equal(during?.providerId, "prov1");
    assert.equal(during?.model, "model-x");

    release();
    await pending;
    assert.equal(store.get("s1")?.planning, undefined);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("runReview：并发评审先结束者不清后开始者的等待状态", async () => {
  const dataDir = tempDir();
  try {
    const gates: Array<() => void> = [];
    const { store, runtime } = reviewRuntime(dataDir, {
      reviewer: async () => {
        await new Promise<void>((resolve) => gates.push(resolve));
        return "可以继续";
      },
    });
    const signal = new AbortController().signal;
    const first = runReviewOf(runtime)("s1", {
      toolName: "Edit",
      toolInput: {},
      toolUseId: "t1",
    }, signal);
    const second = runReviewOf(runtime)("s1", {
      toolName: "Edit",
      toolInput: {},
      toolUseId: "t2",
    }, signal);
    assert.equal(gates.length, 2);

    // 先开始、先结束的评审不能清掉后开始者仍在进行的等待状态。
    gates[0]!();
    await first;
    assert.equal(store.get("s1")?.planning?.stage, "review");

    gates[1]!();
    await second;
    assert.equal(store.get("s1")?.planning, undefined);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("runReview：评审抛错或中止时 planning 仍被清除", async () => {
  for (const mode of ["throw", "abort"] as const) {
    const dataDir = tempDir();
    try {
      const abort = new AbortController();
      const { store, runtime } = reviewRuntime(dataDir, {
        reviewer: async () => {
          if (mode === "abort") abort.abort();
          throw new Error(mode === "abort" ? "aborted" : "评审失败");
        },
      });
      await runReviewOf(runtime)("s1", {
        toolName: "Edit",
        toolInput: {},
      }, abort.signal);
      assert.equal(store.get("s1")?.planning, undefined, mode);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }
});

test("latestPlan：只取最后一条用户消息之后的计划，跳过失败提示", () => {
  const previous: TranscriptItem[] = [
    { id: "u1", role: "user", text: "上一轮" },
    { id: "p1", role: "assistant", kind: "plan", text: "上一轮的计划" },
  ];
  assert.equal(latestPlan(previous), "上一轮的计划");
  // 出现新的用户消息后，旧计划不再属于本轮。
  assert.equal(latestPlan([
    ...previous,
    { id: "u2", role: "user", text: "这一轮" },
  ]), undefined);

  const failure: TranscriptItem = {
    id: "p2",
    role: "assistant",
    kind: "plan",
    text: "（主模型未能给出计划：超时）\n\n执行模型将直接按用户请求处理。",
  };
  assert.equal(latestPlan([
    { id: "u2", role: "user", text: "这一轮" },
    failure,
  ]), undefined);
  // 同一轮里失败提示之后还有计划时，仍取最新的有效计划。
  assert.equal(latestPlan([
    { id: "u2", role: "user", text: "这一轮" },
    { id: "p3", role: "assistant", kind: "plan", text: "本轮计划" },
    failure,
  ]), "本轮计划");
});

/** 测试里直接调用私有的主模型协作依赖构造。 */
function primaryConsultDepsOf(runtime: Runtime): (
  id: string,
  signal: AbortSignal,
) => PrimaryConsultDeps {
  return (runtime as unknown as {
    primaryConsultDeps: (id: string, signal: AbortSignal) => PrimaryConsultDeps;
  }).primaryConsultDeps.bind(runtime);
}

test("primaryConsultDeps：快照缺失时回退最近用户消息", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    const deps = primaryConsultDepsOf(runtime)("s1", new AbortController().signal);

    assert.equal(deps.active(), false);
    store.setWorkflow("s1", "prl");
    assert.equal(deps.active(), true);

    // 没经过 preparePrompt 写入快照时走兜底路径：回退最近用户消息，不是主路径。
    assert.equal(deps.request(), "你好");
    store.addUserMessage("s1", "最近一句");
    assert.equal(deps.request(), "最近一句");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：prl 记录触发消息，插话作为补充要求追加，新一轮清空", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    const deps = primaryConsultDepsOf(runtime)("s1", new AbortController().signal);

    // workflow.startedAt 先于触发消息被消费写入（preview/排队时的实际时序）。
    store.setWorkflow("s1", "prl");
    assert.equal(store.require("s1").workflow?.skill, "prl");
    const prepared = await preparePromptOf(runtime)("s1", {
      id: "p1",
      createdAt: new Date().toISOString(),
      text: "原始触发消息",
      images: [],
    }, "prl", new AbortController().signal);
    assert.match(prepared ?? "", /主模型协作/);

    // 插话（不带 prl token，同一 startedAt）也注入协作说明，不覆盖触发消息，
    // 但会作为「同一轮补充要求」出现在 request() 里，供后续主模型评审使用。
    store.addUserMessage("s1", "插话：顺手加日志");
    const interjection = await preparePromptOf(runtime)("s1", {
      id: "p2",
      createdAt: new Date().toISOString(),
      text: "插话：顺手加日志",
      images: [],
    }, undefined, new AbortController().signal);
    assert.match(interjection ?? "", /主模型协作/);
    assert.equal(
      deps.request(),
      "原始触发消息\n\n【同一轮补充要求】\n- 插话：顺手加日志",
    );

    // 同一条插话再次进入 preparePrompt：同一个 id 不重复追加。
    await preparePromptOf(runtime)("s1", {
      id: "p2",
      createdAt: new Date().toISOString(),
      text: "插话：顺手加日志",
      images: [],
    }, undefined, new AbortController().signal);
    assert.equal(
      deps.request(),
      "原始触发消息\n\n【同一轮补充要求】\n- 插话：顺手加日志",
    );

    // 新的插话按顺序追加为第二条补充要求。
    await preparePromptOf(runtime)("s1", {
      id: "p4",
      createdAt: new Date().toISOString(),
      text: "补充：把日志也格式化",
      images: [],
    }, undefined, new AbortController().signal);
    assert.equal(
      deps.request(),
      "原始触发消息\n\n【同一轮补充要求】\n- 插话：顺手加日志\n- 补充：把日志也格式化",
    );

    // 新一轮 prl：startedAt 变化，记录新的触发消息并清空上一轮的补充要求。
    const internal = (store as unknown as {
      sessions: Map<string, {
        workflow?: { skill: string; startedAt: string; endedAt?: string };
      }>;
    }).sessions.get("s1")!;
    internal.workflow = {
      skill: "prl",
      startedAt: new Date(Date.now() + 1_000).toISOString(),
    };
    await preparePromptOf(runtime)("s1", {
      id: "p3",
      createdAt: new Date().toISOString(),
      text: "新一轮触发",
      images: [],
    }, "prl", new AbortController().signal);
    assert.equal(deps.request(), "新一轮触发");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：workflow.startedAt 远早于触发消息时仍返回触发消息", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    const deps = primaryConsultDepsOf(runtime)("s1", new AbortController().signal);

    store.setWorkflow("s1", "prl");
    // previewWorkflow 可能提前 10s 写 startedAt，消息并发排队很久后才被消费；
    // 旧的时间窗实现会把窗口外的消息当成原始请求，快照方案不受影响。
    const internal = (store as unknown as {
      sessions: Map<string, {
        workflow?: { skill: string; startedAt: string; endedAt?: string };
      }>;
    }).sessions.get("s1")!;
    internal.workflow = {
      skill: "prl",
      startedAt: new Date(Date.now() - 10_000).toISOString(),
    };

    await preparePromptOf(runtime)("s1", {
      id: "p1",
      createdAt: new Date().toISOString(),
      text: "排队后消费的触发消息",
      images: [],
    }, "prl", new AbortController().signal);
    assert.equal(deps.request(), "排队后消费的触发消息");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：快照 startedAt 与当前 workflow 不一致时回退最近用户消息", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    const deps = primaryConsultDepsOf(runtime)("s1", new AbortController().signal);

    store.setWorkflow("s1", "prl");
    await preparePromptOf(runtime)("s1", {
      id: "p1",
      createdAt: new Date().toISOString(),
      text: "原始触发消息",
      images: [],
    }, "prl", new AbortController().signal);
    assert.equal(deps.request(), "原始触发消息");

    store.addUserMessage("s1", "插话：顺手加日志");
    // workflow 重新开始，startedAt 变化后旧快照不再匹配，回退最近用户消息。
    const internal = (store as unknown as {
      sessions: Map<string, {
        workflow?: { skill: string; startedAt: string; endedAt?: string };
      }>;
    }).sessions.get("s1")!;
    internal.workflow = {
      skill: "prl",
      startedAt: new Date(Date.now() + 1_000).toISOString(),
    };
    assert.equal(deps.request(), "插话：顺手加日志");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：补充要求超预算时保留最新的插话", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    store.setWorkflow("s1", "prl");
    const signal = new AbortController().signal;
    const deps = primaryConsultDepsOf(runtime)("s1", signal);
    await preparePromptOf(runtime)("s1", {
      id: "p0",
      createdAt: new Date().toISOString(),
      text: "原始需求",
      images: [],
    }, "prl", signal);
    for (let index = 1; index <= 5; index += 1) {
      await preparePromptOf(runtime)("s1", {
        id: `p${index}`,
        createdAt: new Date().toISOString(),
        text: `补充${index}：${"x".repeat(300)}`,
        images: [],
      }, undefined, signal);
    }
    const request = deps.request() ?? "";
    // 超出补充预算时保留最近的插话，最旧的被截掉。
    assert.match(request, /补充5：/);
    assert.doesNotMatch(request, /补充1：/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：noteOutput 计入速度计，redact 去掉密钥", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => ["sk-secret"],
      providerExists: () => true,
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    const deps = primaryConsultDepsOf(runtime)("s1", new AbortController().signal);

    // 非流式输出按耗时均摊进速度计。
    deps.noteOutput("一段输出", Date.now() - 1000);
    assert.ok((store.summary("s1").tokensPerSecond ?? 0) > 0);

    const redacted = deps.redact?.("sk-secret 内容") ?? "";
    assert.doesNotMatch(redacted, /sk-secret/);
    assert.match(redacted, /\[redacted\]/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：consult 透传 kind，字符串结果归一化为 {text}", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    let seen:
      | { sessionId: string; kind: string; systemPrompt: string; prompt: string }
      | undefined;
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
      consultant: async (input) => {
        seen = {
          sessionId: input.session.id,
          kind: input.kind,
          systemPrompt: input.systemPrompt,
          prompt: input.prompt,
        };
        return "评审文本";
      },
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

    assert.deepEqual(result, { text: "评审文本" });
    assert.deepEqual(seen, {
      sessionId: "s1",
      kind: "review_unit",
      systemPrompt: "系统提示",
      prompt: "评审正文",
    });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：等待状态用栈恢复，失败/中止/会话删除都会清理", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    store.setWorkflow("s1", "prl");
    const deps = primaryConsultDepsOf(runtime)("s1", new AbortController().signal);
    // 门禁要求先拆解；本用例只关心等待状态栈，先写入合法的已拆解状态。
    store.patchWorkflow("s1", {
      prl: { decomposed: true, unitCount: 1, verdicts: { "1": "pass" }, stale: [] },
    });

    // 先后两次等待：栈顶（后开始的）生效。
    const waitUnit = deps.beginWait!({
      kind: "review_unit",
      unitIndex: 1,
      unitTitle: "登录",
      round: 2,
    });
    const first = store.summary("s1").planning;
    assert.equal(first?.stage, "review_unit");
    assert.equal(first?.unitIndex, 1);
    assert.equal(first?.unitTitle, "登录");
    assert.equal(first?.round, 2);
    assert.ok(first?.startedAt);

    const waitDecompose = deps.beginWait!({ kind: "decompose" });
    const top = store.summary("s1").planning;
    assert.equal(top?.stage, "decompose");
    assert.equal(top?.unitIndex, undefined);
    assert.equal(top?.unitTitle, undefined);
    assert.equal(top?.round, undefined);

    // 栈顶先结束：恢复到单元评审，并保留它原来的 startedAt。
    deps.endWait!(waitDecompose);
    const restored = store.summary("s1").planning;
    assert.equal(restored?.stage, "review_unit");
    assert.equal(restored?.unitIndex, 1);
    assert.equal(restored?.unitTitle, "登录");
    assert.equal(restored?.round, 2);
    assert.equal(restored?.startedAt, first?.startedAt);

    // 底部后结束：清掉等待状态。
    deps.endWait!(waitUnit);
    assert.equal(store.summary("s1").planning, undefined);

    // 反向：底部先结束，栈顶保持生效，恢复时仍是栈顶自己的 startedAt。
    const bottom = deps.beginWait!({ kind: "review_unit", unitIndex: 2, unitTitle: "底部" });
    const topAgain = deps.beginWait!({ kind: "decompose" });
    const topStartedAt = store.summary("s1").planning?.startedAt;
    deps.endWait!(bottom);
    const stillTop = store.summary("s1").planning;
    assert.equal(stillTop?.stage, "decompose");
    assert.equal(stillTop?.startedAt, topStartedAt);
    deps.endWait!(topAgain);
    assert.equal(store.summary("s1").planning, undefined);

    // 中止时 runPrimaryConsult 的 finally 也要清理。
    const controller = new AbortController();
    const abortRuntime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
      consultant: async () => {
        controller.abort();
        throw new Error("调用被 abort");
      },
    });
    const abortDeps = primaryConsultDepsOf(abortRuntime)("s1", controller.signal);
    const aborted = await runPrimaryConsult(
      { kind: "review_integration", context: "验证摘要" },
      abortDeps,
    );
    assert.equal(aborted.isError, true);
    assert.ok(aborted.text.includes("已停止"));
    assert.equal(store.summary("s1").planning, undefined);

    // 会话在等待期间被删除：endWait 不抛错，栈也清空。
    const orphan = deps.beginWait!({ kind: "decompose" });
    assert.ok(store.summary("s1").planning);
    store.remove("s1");
    deps.endWait!(orphan);
    assert.equal(
      (runtime as unknown as { consultPlanning: Map<string, unknown[]> }).consultPlanning.size,
      0,
    );
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：并行 review_unit 下发完整等待列表，结束一个后剩一项", () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    store.setWorkflow("s1", "prl");
    const deps = primaryConsultDepsOf(runtime)("s1", new AbortController().signal);

    // 两个单元并行 consult：列表按进入顺序保留两项，planning 等于最后一项。
    const wait1 = deps.beginWait!({ kind: "review_unit", unitIndex: 1, unitTitle: "登录", round: 1 });
    const wait2 = deps.beginWait!({ kind: "review_unit", unitIndex: 2, unitTitle: "支付", round: 2 });
    const both = store.summary("s1");
    assert.equal(both.plannings?.length, 2);
    assert.deepEqual(both.plannings?.map((item) => item.unitIndex), [1, 2]);
    assert.deepEqual(both.plannings?.map((item) => item.round), [1, 2]);
    assert.equal(both.plannings?.[0]?.startedAt, wait1.startedAt);
    assert.equal(both.plannings?.[1]?.startedAt, wait2.startedAt);
    assert.deepEqual(both.planning, both.plannings?.[1]);

    // 结束第一个：列表剩第二个，planning 跟着变成它。
    deps.endWait!(wait1);
    const one = store.summary("s1");
    assert.equal(one.plannings?.length, 1);
    assert.equal(one.plannings?.[0]?.unitIndex, 2);
    assert.equal(one.plannings?.[0]?.startedAt, wait2.startedAt);
    assert.equal(one.planning?.unitIndex, 2);

    // 全部结束：plannings 和 planning 都清掉。
    deps.endWait!(wait2);
    const none = store.summary("s1");
    assert.equal(none.plannings, undefined);
    assert.equal(none.planning, undefined);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：两个 runPrimaryConsult 真正并行时列表逐个收缩", async () => {
  const dataDir = tempDir();
  const release = new Map<string, () => void>();
  try {
    const gates = new Map<string, Promise<void>>();
    for (const title of ["登录", "支付"]) {
      gates.set(title, new Promise<void>((resolve) => release.set(title, resolve)));
    }
    const entered: string[] = [];
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 2,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
      // 两个调用都停在 consultant 里，模拟真正同时在途的并行 review。
      consultant: async (input) => {
        const title = input.prompt.includes("支付") ? "支付" : "登录";
        entered.push(title);
        await gates.get(title)!;
        return "结论：PASS";
      },
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    store.setWorkflow("s1", "prl");
    // 门禁要求先拆解；两个单元都可评审。
    store.patchWorkflow("s1", {
      prl: { decomposed: true, unitCount: 2, verdicts: { "1": "pass" }, stale: [] },
    });
    const deps = primaryConsultDepsOf(runtime)("s1", new AbortController().signal);

    const first = runPrimaryConsult(
      { kind: "review_unit", unitIndex: 1, unitTitle: "登录", round: 1 },
      deps,
    );
    const second = runPrimaryConsult(
      { kind: "review_unit", unitIndex: 2, unitTitle: "支付", round: 1 },
      deps,
    );
    // 两个调用都进入 consultant：此时各自的 beginWait 都已执行。
    await waitUntil(() => entered.length === 2);
    const both = store.summary("s1");
    assert.equal(both.plannings?.length, 2);
    assert.deepEqual(both.plannings?.map((item) => item.unitIndex), [1, 2]);
    assert.deepEqual(both.planning, both.plannings?.[1]);

    // 先放行单元 1：结束后列表只剩单元 2。
    release.get("登录")!();
    await first;
    const one = store.summary("s1");
    assert.equal(one.plannings?.length, 1);
    assert.equal(one.plannings?.[0]?.unitIndex, 2);
    assert.equal(one.planning?.unitIndex, 2);

    // 再放行单元 2：全部结束，列表和 planning 一起清空。
    release.get("支付")!();
    await second;
    const none = store.summary("s1");
    assert.equal(none.plannings, undefined);
    assert.equal(none.planning, undefined);
  } finally {
    // 断言失败时也要放行，避免未完成的 promise 拖住测试。
    release.get("登录")?.();
    release.get("支付")?.();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Store.beginPlanning/endPlanning：owner 不匹配时不清别人的等待状态", () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    store.create(createInput("s1"));
    const planner = { providerId: "p1", providerName: "服务商", model: "model-x" };

    // consult 的等待状态不会被普通规划结束清掉。
    store.beginPlanning("s1", planner, { stage: "review_unit", unitIndex: 1 }, undefined, "consult");
    store.endPlanning("s1", "prompt");
    assert.equal(store.summary("s1").planning?.stage, "review_unit");
    store.endPlanning("s1", "consult");
    assert.equal(store.summary("s1").planning, undefined);

    // 反之，普通规划的等待状态也不会被 consult 结束清掉。
    store.beginPlanning("s1", planner, undefined, undefined, "prompt");
    store.endPlanning("s1", "consult");
    assert.ok(store.summary("s1").planning);
    store.endPlanning("s1", "prompt");
    assert.equal(store.summary("s1").planning, undefined);

    // 不传 owner 仍保持旧行为：无条件清除。
    store.beginPlanning("s1", planner);
    store.endPlanning("s1");
    assert.equal(store.summary("s1").planning, undefined);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：长触发消息下补充要求仍进入主模型 prompt", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const prompts: string[] = [];
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
      consultant: async (input) => {
        prompts.push(input.prompt);
        return "结论：PASS";
      },
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    store.setWorkflow("s1", "prl");
    const signal = new AbortController().signal;

    // 触发消息接近 request 上限，插话内容不能被整段截掉。
    await preparePromptOf(runtime)("s1", {
      id: "p1",
      createdAt: new Date().toISOString(),
      text: "长".repeat(3_900),
      images: [],
    }, "prl", signal);
    await preparePromptOf(runtime)("s1", {
      id: "p2",
      createdAt: new Date().toISOString(),
      text: "插话边界标记 EXTRA-MARKER-7f2a",
      images: [],
    }, undefined, signal);

    const deps = primaryConsultDepsOf(runtime)("s1", signal);
    const request = deps.request() ?? "";
    assert.ok(request.length <= 4_000);
    assert.match(request, /EXTRA-MARKER-7f2a/);
    deps.rememberUnits!([{ index: 1, title: "单元", files: [] }]);

    const result = await runPrimaryConsult(
      { kind: "review_unit", unitIndex: 1, unitTitle: "单元" },
      deps,
    );
    assert.equal(result.isError, undefined);
    assert.match(prompts[0] ?? "", /EXTRA-MARKER-7f2a/);
    assert.match(prompts[0] ?? "", /【同一轮补充要求】/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：短插话不会挤压长触发消息的预算", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    store.setWorkflow("s1", "prl");
    const signal = new AbortController().signal;

    // 触发消息约 3_900 字；短插话只占很少预算，触发内容应保留到尾部标记。
    await preparePromptOf(runtime)("s1", {
      id: "p1",
      createdAt: new Date().toISOString(),
      text: "长".repeat(3_880) + "TRIGGER-END-MARKER",
      images: [],
    }, "prl", signal);
    await preparePromptOf(runtime)("s1", {
      id: "p2",
      createdAt: new Date().toISOString(),
      text: "短插话MARK",
      images: [],
    }, undefined, signal);

    const deps = primaryConsultDepsOf(runtime)("s1", signal);
    const request = deps.request() ?? "";
    assert.ok(request.length <= 4_000);
    assert.match(request, /TRIGGER-END-MARKER/);
    assert.match(request, /短插话MARK/);
    // 旧实现固定把触发消息截到 2_600，短插话时不应再这样浪费预算。
    assert.ok(request.length > 3_900);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：非 git 工作区明确提示读不到 diff", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
    });
    store.create(createInput("s1"));
    const deps = primaryConsultDepsOf(runtime)("s1", new AbortController().signal);

    const first = await deps.diff(["src/a.ts"]);
    const text = typeof first === "string" ? first : first.text;
    assert.match(text, /【工作区不是 git 仓库，服务端读不到 diff】/);
    assert.match(text, /context 里提供本单元改动摘要/);
    assert.match(text, /最终报告里说明该限制/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：带 files 过滤时列出清单外改动路径", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rc-runtime-diff-"));
  const cwd = path.join(base, "work");
  const dataDir = path.join(base, "data");
  fs.mkdirSync(cwd);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  try {
    execFileSync("git", ["init", "-q", "-b", "main", cwd], { encoding: "utf8" });
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    fs.mkdirSync(path.join(cwd, "src"));
    fs.writeFileSync(path.join(cwd, "src", "owned.ts"), "export const a = 1;\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    fs.writeFileSync(path.join(cwd, "src", "owned.ts"), "export const a = 2;\n");
    fs.writeFileSync(path.join(cwd, "src", "extra.ts"), "export const b = 1;\n");
    fs.writeFileSync(path.join(cwd, "outside.ts"), "export const c = 1;\n");

    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
    });
    store.create({ ...createInput("s1"), cwd, git: true });
    const deps = primaryConsultDepsOf(runtime)("s1", new AbortController().signal);

    const first = await deps.diff(["src/owned.ts"]);
    const text = typeof first === "string" ? first : first.text;
    const firstUncovered = typeof first === "string" ? [] : (first.uncovered ?? []);
    const hintStart = text.indexOf("【未列入本单元但有改动的文件");
    assert.ok(hintStart >= 0, "缺少清单外改动提示");
    const hint = text.slice(hintStart);
    assert.match(hint, /src\/extra\.ts/);
    assert.match(hint, /outside\.ts/);
    // 清单内的文件不算「未列入」。
    assert.doesNotMatch(hint, /src\/owned\.ts/);
    // 清单外路径随本次调用返回，不再依赖会话级暂存配对。
    assert.deepEqual(firstUncovered.sort(), ["outside.ts", "src/extra.ts"]);
    // 清单内文件的真实 diff 仍在正文里。
    assert.match(text, /owned\.ts/);

    // 目录前缀覆盖其下所有文件：files=["src"] 时只列出 outside.ts。
    const dirDiff = await deps.diff(["src"]);
    const dirText = typeof dirDiff === "string" ? dirDiff : dirDiff.text;
    const dirHintStart = dirText.indexOf("【未列入本单元但有改动的文件");
    assert.ok(dirHintStart >= 0);
    assert.doesNotMatch(dirText.slice(dirHintStart), /src\//);
    assert.match(dirText.slice(dirHintStart), /outside\.ts/);

    // 归一化口径一致：`./` 和 magic 不会让本单元文件被误报成「清单外」。
    const normalizedDiff = await deps.diff(["./src/owned.ts", ":(exclude)src/owned.ts"]);
    const normalizedText =
      typeof normalizedDiff === "string" ? normalizedDiff : normalizedDiff.text;
    const normalizedHintStart = normalizedText.indexOf("【未列入本单元但有改动的文件");
    assert.ok(normalizedHintStart >= 0);
    assert.doesNotMatch(
      normalizedText.slice(normalizedHintStart),
      /src\/owned\.ts/,
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：recordPlan/recordReview/recordFailure 写入正确记录", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => ["sk-secret"],
      providerExists: () => true,
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    // recordPlan 现在要求仍属于进行中的 prl 工作流。
    store.setWorkflow("s1", "prl");
    const deps = primaryConsultDepsOf(runtime)("s1", new AbortController().signal);
    const usage = { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 };
    const lastOf = (kind: string) =>
      store.require("s1").messages.filter((item) => item.kind === kind).at(-1);

    deps.recordPlan({ text: "计划内容", usage });
    const plan = lastOf("plan");
    assert.ok(plan);
    assert.equal(plan.text, "计划内容");
    assert.equal(plan.model, "model-x");
    assert.equal(plan.providerId, "prov1");
    assert.equal(plan.providerName, "服务商");
    assert.deepEqual(plan.usage, usage);

    deps.recordReview({
      text: "评审内容",
      toolName: "单元 1 · 登录",
      unit: { index: 1, title: "登录" },
      round: 2,
      verdict: "pass",
      usage,
    });
    const review = lastOf("review");
    assert.ok(review);
    assert.equal(review.text, "评审内容");
    assert.equal(review.model, "model-x");
    assert.deepEqual(review.usage, usage);
    assert.equal(review.review?.phase, "after");
    assert.equal(review.review?.toolName, "单元 1 · 登录");
    assert.deepEqual(review.review?.unit, { index: 1, title: "登录" });
    assert.equal(review.review?.integration, undefined);
    assert.equal(review.review?.round, 2);
    assert.equal(review.review?.verdict, "pass");
    assert.equal(review.review?.failed, undefined);

    // 集成评审透传 integration；普通动作评审不带 verdict 等字段。
    deps.recordReview({
      text: "集成评审内容",
      toolName: "集成 diff",
      integration: true,
      round: 1,
      verdict: "changes",
    });
    const integration = lastOf("review");
    assert.ok(integration);
    assert.equal(integration.review?.integration, true);
    assert.equal(integration.review?.unit, undefined);
    assert.equal(integration.review?.round, 1);
    assert.equal(integration.review?.verdict, "changes");

    // 拆解失败写计划，评审失败写失败的评审；错误信息已由 prl-consult 脱敏后传入。
    deps.recordFailure({ kind: "decompose", text: "拆解失败" });
    assert.equal(
      lastOf("plan")?.text,
      "（主模型拆解失败：拆解失败）\n\n执行模型将退回原 prl 流程。",
    );

    deps.recordFailure({
      kind: "review_unit",
      text: "评审失败",
      unit: { index: 2, title: "登录" },
      round: 3,
    });
    const failed = lastOf("review");
    assert.ok(failed);
    assert.equal(failed.text, "（主模型单元评审失败：评审失败）");
    assert.equal(failed.review?.toolName, "consult_primary");
    assert.equal(failed.review?.failed, true);
    assert.deepEqual(failed.review?.unit, { index: 2, title: "登录" });
    assert.equal(failed.review?.integration, undefined);
    assert.equal(failed.review?.round, 3);

    deps.recordFailure({ kind: "review_integration", text: "集成失败", round: 2 });
    const integrationFailed = lastOf("review");
    assert.equal(integrationFailed?.text, "（主模型集成评审失败：集成失败）");
    assert.equal(integrationFailed?.review?.unit, undefined);
    // 失败集成评审也要标明 integration，前端才能显示「集成评审 · 第 N 轮」。
    assert.equal(integrationFailed?.review?.integration, true);
    assert.equal(integrationFailed?.review?.round, 2);

    // 全 0 usage 在这一层直接透传；过滤占位 usage 是 prl-consult 的 runPrimaryConsult 负责。
    const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    deps.recordPlan({ text: "零用量计划", usage: zero });
    assert.deepEqual(lastOf("plan")?.usage, zero);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：服务端门禁按拆解和评审状态放行/拒绝", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    store.setWorkflow("s1", "prl");
    const deps = primaryConsultDepsOf(runtime)("s1", new AbortController().signal);
    const prl = () => store.require("s1").workflow?.prl;

    // 未拆解：单元/集成评审都被拒绝；decompose 本身放行。
    assert.match(
      deps.gate!({ kind: "review_unit", unitIndex: 1, unitTitle: "单元一" }) ?? "",
      /请先调用 consult_primary.*decompose/,
    );
    assert.match(
      deps.gate!({ kind: "review_integration" }) ?? "",
      /请先调用 consult_primary.*decompose/,
    );
    assert.equal(deps.gate!({ kind: "decompose", context: "代码简报" }), undefined);

    deps.rememberUnits!([
      { index: 1, title: "单元一", files: ["src/a.ts"] },
      { index: 2, title: "单元二", files: ["src/b.ts"] },
    ]);
    assert.equal(prl()?.decomposed, true);
    assert.equal(prl()?.unitCount, 2);
    assert.deepEqual(prl()?.verdicts, {});
    assert.deepEqual(prl()?.stale, []);
    assert.deepEqual(prl()?.rounds, {});

    // 单元序号超出拆解范围。
    assert.match(
      deps.gate!({ kind: "review_unit", unitIndex: 3, unitTitle: "单元三" }) ?? "",
      /超出拆解范围/,
    );

    // 单元一 PASS、单元二未评审：集成评审被拒并点名单元二。
    deps.recordReview({
      text: "结论：PASS",
      toolName: "单元 1 · 单元一",
      unit: { index: 1, title: "单元一" },
      round: 1,
      verdict: "pass",
    });
    assert.equal(prl()?.verdicts?.["1"], "pass");
    assert.match(
      deps.gate!({ kind: "review_integration" }) ?? "",
      /单元 2.*尚未通过评审|尚未通过评审.*单元 2/,
    );

    // 单元二也 PASS 后集成放行。
    deps.recordReview({
      text: "结论：PASS",
      toolName: "单元 2 · 单元二",
      unit: { index: 2, title: "单元二" },
      round: 1,
      verdict: "pass",
    });
    assert.equal(deps.gate!({ kind: "review_integration" }), undefined);

    // 集成 CHANGES 指向 src/b.ts：只有单元二进入待复审。
    deps.recordReview({
      text: "- [阻塞] src/b.ts:3 需要修正\n\n结论：CHANGES_REQUESTED",
      toolName: "集成 diff",
      integration: true,
      round: 1,
      verdict: "changes",
    });
    assert.deepEqual(prl()?.stale, ["2"]);
    const blocked = deps.gate!({ kind: "review_integration" }) ?? "";
    assert.match(blocked, /需要先复审/);
    assert.match(blocked, /单元 2/);

    // 复审单元二 PASS：stale 清除，集成重新放行。
    deps.recordReview({
      text: "结论：PASS",
      toolName: "单元 2 · 单元二",
      unit: { index: 2, title: "单元二" },
      round: 2,
      verdict: "pass",
    });
    assert.deepEqual(prl()?.stale, []);
    assert.equal(deps.gate!({ kind: "review_integration" }), undefined);

    // 重新拆解：结论、待复审和轮次全部重置。
    deps.rememberUnits!([{ index: 1, title: "新单元", files: ["src/c.ts"] }]);
    assert.deepEqual(prl()?.verdicts, {});
    assert.deepEqual(prl()?.stale, []);
    assert.deepEqual(prl()?.rounds, {});
    assert.equal(prl()?.unitCount, 1);
    assert.deepEqual(prl()?.units, { "1": ["src/c.ts"] });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：ser 状态独立写入 workflow.ser，门禁要求串行", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    store.setWorkflow("s1", "ser");
    const deps = primaryConsultDepsOf(runtime)("s1", new AbortController().signal);
    const workflow = () => store.require("s1").workflow;

    assert.equal(deps.active(), true);
    assert.equal(deps.workflow?.(), "ser");
    // 未拆解时拒绝单元/集成评审，decompose 本身放行。
    assert.match(
      deps.gate!({ kind: "review_unit", unitIndex: 1, unitTitle: "单元一" }) ?? "",
      /请先调用 consult_primary.*decompose/,
    );
    assert.equal(deps.gate!({ kind: "decompose", context: "代码简报" }), undefined);

    deps.rememberUnits!([
      { index: 1, title: "单元一", files: ["src/a.ts"] },
      { index: 2, title: "单元二", files: ["src/b.ts"] },
    ]);
    // 状态写到 workflow.ser，不碰 workflow.prl。
    assert.equal(workflow()?.ser?.decomposed, true);
    assert.equal(workflow()?.ser?.unitCount, 2);
    assert.deepEqual(workflow()?.ser?.units, { "1": ["src/a.ts"], "2": ["src/b.ts"] });
    assert.equal(workflow()?.prl, undefined);

    // 严格串行：单元一未通过时不能先评审单元二。
    assert.match(
      deps.gate!({ kind: "review_unit", unitIndex: 2, unitTitle: "单元二" }) ?? "",
      /ser 工作流必须按顺序推进/,
    );
    assert.equal(
      deps.gate!({ kind: "review_unit", unitIndex: 1, unitTitle: "单元一" }),
      undefined,
    );

    deps.recordReview({
      text: "结论：PASS",
      toolName: "单元 1 · 单元一",
      unit: { index: 1, title: "单元一" },
      round: 1,
      verdict: "pass",
    });
    assert.equal(workflow()?.ser?.verdicts?.["1"], "pass");
    assert.equal(workflow()?.ser?.rounds?.["review_unit:1"], 1);
    assert.equal(workflow()?.prl, undefined);
    // 单元一通过后单元二放行。
    assert.equal(
      deps.gate!({ kind: "review_unit", unitIndex: 2, unitTitle: "单元二" }),
      undefined,
    );
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：plan 只允许 kind=plan，计划与 request 快照独立", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    store.setWorkflow("s1", "plan");
    const signal = new AbortController().signal;
    const deps = primaryConsultDepsOf(runtime)("s1", signal);
    const workflow = () => store.require("s1").workflow;

    assert.equal(deps.active(), true);
    assert.equal(deps.workflow?.(), "plan");
    assert.equal(deps.gate!({ kind: "plan", context: "代码简报" }), undefined);
    assert.match(
      deps.gate!({ kind: "review_unit", unitIndex: 1, unitTitle: "单元一" }) ?? "",
      /plan 工作流只支持/,
    );
    assert.match(
      deps.gate!({ kind: "decompose", context: "代码简报" }) ?? "",
      /plan 工作流只支持/,
    );

    // plan 结果走 recordPlan 追加计划消息，不产生评审记录。
    deps.recordPlan({ text: "主模型计划正文" });
    const plan = store.require("s1").messages.filter((item) => item.kind === "plan").at(-1);
    assert.equal(plan?.text, "主模型计划正文");
    assert.equal(
      store.require("s1").messages.some((item) => item.kind === "review"),
      false,
    );

    // preparePrompt 把触发消息快照写入 workflow.plan；request() 能读到。
    await preparePromptOf(runtime)("s1", {
      id: "p1",
      createdAt: new Date().toISOString(),
      text: "给我一份改造计划",
      images: [],
    }, "plan", signal);
    assert.equal(workflow()?.plan?.request?.text, "给我一份改造计划");
    assert.equal(deps.request(), "给我一份改造计划");
    assert.equal(workflow()?.prl, undefined);
    assert.equal(workflow()?.ser, undefined);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：ser 的评审令牌在切到 prl 后不写状态", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    store.setWorkflow("s1", "ser");
    const signal = new AbortController().signal;
    const serDeps = primaryConsultDepsOf(runtime)("s1", signal);
    serDeps.rememberUnits!([{ index: 1, title: "旧单元", files: ["src/a.ts"] }]);
    const round = serDeps.nextReviewRound!({ kind: "review_unit", unitIndex: 1 });
    const token = typeof round === "object" ? round.token : undefined;
    assert.ok(token);

    // 结束 ser 并开启新一轮 prl：startedAt 与 skill 都变了。
    store.stop("s1", "停止");
    await new Promise((resolve) => setTimeout(resolve, 2));
    store.setWorkflow("s1", "prl");
    const prlDeps = primaryConsultDepsOf(runtime)("s1", signal);
    assert.equal(prlDeps.active(), true);
    assert.equal(store.require("s1").workflow?.skill, "prl");
    const messagesBefore = store.require("s1").messages.length;

    // ser 的旧评审令牌晚到：跨 skill，整条丢弃，不写状态也不追加消息。
    serDeps.recordReview({
      text: "结论：PASS",
      toolName: "单元 1 · 旧单元",
      unit: { index: 1, title: "旧单元" },
      round: 1,
      verdict: "pass",
      token,
    });
    const workflow = store.require("s1").workflow;
    assert.equal(workflow?.prl?.verdicts, undefined);
    assert.equal(workflow?.ser, undefined);
    assert.equal(store.require("s1").messages.length, messagesBefore);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：交错评审按令牌隔离，旧结果不污染新一轮", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    store.setWorkflow("s1", "prl");
    const signal = new AbortController().signal;
    const depsA = primaryConsultDepsOf(runtime)("s1", signal);
    depsA.rememberUnits!([{ index: 1, title: "旧单元", files: ["src/a.ts"] }]);
    // A 在旧工作流里发起同一单元的评审，拿到两个令牌（评审与失败各一个）。
    const roundA = depsA.nextReviewRound!({ kind: "review_unit", unitIndex: 1 });
    const tokenA = typeof roundA === "object" ? roundA.token : undefined;
    const failA = depsA.nextReviewRound!({ kind: "review_integration" });
    const tokenFailA = typeof failA === "object" ? failA.token : undefined;
    assert.ok(tokenA);
    assert.ok(tokenFailA);

    // 用户 stop 后开启新一轮 prl（B），对同一单元重新发起评审。
    store.stop("s1", "停止");
    await new Promise((resolve) => setTimeout(resolve, 2));
    store.setWorkflow("s1", "prl");
    const depsB = primaryConsultDepsOf(runtime)("s1", signal);
    depsB.rememberUnits!([{ index: 1, title: "新单元", files: ["src/b.ts"] }]);
    const roundB = depsB.nextReviewRound!({ kind: "review_unit", unitIndex: 1 });
    const tokenB = typeof roundB === "object" ? roundB.token : undefined;
    assert.ok(tokenB);

    // B 先完成：结论和消息都记在 B 上。
    depsB.recordReview({
      text: "结论：PASS",
      toolName: "单元 1 · 新单元",
      unit: { index: 1, title: "新单元" },
      round: 1,
      verdict: "pass",
      token: tokenB,
    });
    const afterB = store.require("s1");
    assert.deepEqual(afterB.workflow?.prl?.verdicts, { "1": "pass" });
    assert.deepEqual(afterB.workflow?.prl?.stale, []);
    const messagesAfterB = afterB.messages.length;

    // A 的评审晚到：不能改 B 的 verdicts/stale，也不能追加消息。
    depsA.recordReview({
      text: "- [阻塞] src/a.ts:1 旧问题\n\n结论：CHANGES_REQUESTED",
      toolName: "单元 1 · 旧单元",
      unit: { index: 1, title: "旧单元" },
      round: 1,
      verdict: "changes",
      token: tokenA,
    });
    // A 的失败记录晚到：同样丢弃，不追加消息。
    depsA.recordFailure({
      kind: "review_unit",
      text: "旧评审失败",
      unit: { index: 1, title: "旧单元" },
      round: 1,
      token: tokenFailA,
    });
    const afterA = store.require("s1");
    assert.deepEqual(afterA.workflow?.prl?.verdicts, { "1": "pass" });
    assert.deepEqual(afterA.workflow?.prl?.stale, []);
    assert.equal(afterA.messages.length, messagesAfterB);

    // 本轮工作流已结束（endedAt 已写入）后，B 自己的结果晚到也应整条丢弃。
    const lateB = depsB.nextReviewRound!({ kind: "review_unit", unitIndex: 1 });
    const tokenLateB = typeof lateB === "object" ? lateB.token : undefined;
    store.stop("s1", "停止 B");
    const messagesAfterStop = store.require("s1").messages.length;
    depsB.recordReview({
      text: "结论：CHANGES_REQUESTED",
      toolName: "单元 1 · 新单元",
      unit: { index: 1, title: "新单元" },
      round: 2,
      verdict: "changes",
      token: tokenLateB,
    });
    assert.deepEqual(store.require("s1").workflow?.prl?.verdicts, { "1": "pass" });
    assert.equal(store.require("s1").messages.length, messagesAfterStop);

    // releaseToken 后令牌失效：记录既不改状态也不追加消息。
    const released = depsB.nextReviewRound!({ kind: "review_unit", unitIndex: 1 });
    const tokenReleased = typeof released === "object" ? released.token : undefined;
    assert.ok(tokenReleased);
    depsB.releaseToken!(tokenReleased!);
    const beforeReleaseReview = store.require("s1").messages.length;
    depsB.recordReview({
      text: "结论：PASS",
      toolName: "单元 1 · 新单元",
      unit: { index: 1, title: "新单元" },
      round: 3,
      verdict: "pass",
      token: tokenReleased,
    });
    assert.equal(store.require("s1").messages.length, beforeReleaseReview);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：重新 decompose 作废在途评审令牌", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    store.setWorkflow("s1", "prl");
    const signal = new AbortController().signal;
    const deps = primaryConsultDepsOf(runtime)("s1", signal);
    deps.rememberUnits!([{ index: 1, title: "旧单元", files: ["src/a.ts"] }]);
    const round = deps.nextReviewRound!({ kind: "review_unit", unitIndex: 1 });
    const token = typeof round === "object" ? round.token : undefined;
    assert.ok(token);

    // 同一工作流（startedAt 不变）里重新拆解：旧计划的在途评审必须作废。
    deps.rememberUnits!([{ index: 1, title: "新单元", files: ["src/b.ts"] }]);
    const before = store.require("s1");
    const messagesBefore = before.messages.length;
    deps.recordReview({
      text: "结论：PASS",
      toolName: "单元 1 · 旧单元",
      unit: { index: 1, title: "旧单元" },
      round: 1,
      verdict: "pass",
      token,
    });
    const after = store.require("s1");
    assert.deepEqual(after.workflow?.prl?.verdicts, {});
    assert.equal(after.messages.length, messagesBefore);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：按位置归一单元编号后门禁与全 PASS 正常", () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    store.setWorkflow("s1", "prl");
    const deps = primaryConsultDepsOf(runtime)("s1", new AbortController().signal);

    // 模型自报 0 起、1/3 不连续、重复、3.5：一律按数组位置归一到 1..4。
    const units = parsePrlUnitFiles(
      JSON.stringify([
        { index: 0, title: "零号", files: ["src/a.ts"] },
        { index: 3, title: "三号", files: ["src/b.ts"] },
        { index: 3, title: "重复三号", files: ["src/c.ts"] },
        { index: 3.5, title: "小数", files: ["src/d.ts"] },
      ]),
    )!;
    deps.rememberUnits!(units);
    const prl = () => store.require("s1").workflow?.prl;
    assert.equal(prl()?.unitCount, 4);
    assert.deepEqual(Object.keys(prl()?.units ?? {}).sort(), ["1", "2", "3", "4"]);

    // 0 号和越界的 5 号都不能逃出门禁。
    assert.match(
      deps.gate!({ kind: "review_unit", unitIndex: 0, unitTitle: "零号" }) ?? "",
      /unitIndex/,
    );
    assert.match(
      deps.gate!({ kind: "review_unit", unitIndex: 5, unitTitle: "越界" }) ?? "",
      /超出拆解范围/,
    );

    // 四个归一后的单元全部 PASS 后，集成评审放行。
    for (let index = 1; index <= 4; index += 1) {
      deps.recordReview({
        text: "结论：PASS",
        toolName: `单元 ${index}`,
        unit: { index, title: `单元${index}` },
        round: 1,
        verdict: "pass",
      });
    }
    assert.equal(deps.gate!({ kind: "review_integration" }), undefined);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("runConfigChanged：任一配置字段变化都返回 true", () => {
  const config: RunConfig = { providerId: "p1", model: "m1", effort: "high" };
  assert.equal(runConfigChanged(config, { ...config }), false);
  assert.equal(runConfigChanged(config, { ...config, providerId: "p2" }), true);
  assert.equal(runConfigChanged(config, { ...config, model: "m2" }), true);
  assert.equal(runConfigChanged(config, { ...config, effort: "low" }), true);

  const executor = { providerId: "prov-executor", providerName: "执行接口", model: "model-x" };
  assert.equal(runConfigChanged(config, { ...config, executor }), true);
  const withExecutor: RunConfig = { ...config, executorKey: "prov-executor\u0000model-x" };
  assert.equal(runConfigChanged(withExecutor, { ...config, executor }), false);
  assert.equal(
    runConfigChanged(withExecutor, { ...config, executor: { ...executor, model: "model-y" } }),
    true,
  );
});

test("executorMounted：接口被删除后不再可用", () => {
  const executor = { providerId: "prov-executor", providerName: "执行接口", model: "model-x" };
  assert.equal(executorMounted(undefined, () => true), false);
  assert.equal(executorMounted(executor, undefined), false);
  assert.equal(executorMounted(executor, () => false), false);
  assert.equal(executorMounted(executor, () => true), true);
});

test("recordedEffort：不使用 effort 的接口不记录未生效的档位", () => {
  assert.equal(recordedEffort("anthropic", "high"), "high");
  assert.equal(recordedEffort("local", "xhigh"), "xhigh");
  assert.equal(recordedEffort("local-pool", "max"), "max");
  // Gemini 适配层没有把 thinking / effort 翻译成 thinkingConfig，不能显示档位。
  assert.equal(recordedEffort("gemini", "medium"), undefined);
  assert.equal(recordedEffort("agy", "high"), undefined);
  assert.equal(recordedEffort("cursor", "high"), undefined);
  assert.equal(recordedEffort("cli", "high"), undefined);
  assert.equal(recordedEffort(undefined, "low"), "low");
});

test("executionBinding：有执行模型时用执行模型，否则由主模型自己执行", () => {
  const base = { providerId: "p1", providerName: "主接口", model: "m1", effort: "high" as const };
  assert.deepEqual(executionBinding(base), base);
  const withExecutor = {
    ...base,
    executor: { providerId: "p2", providerName: "执行接口", model: "m2" },
  };
  // 执行模型没有单独的 effort 配置，沿用会话（主模型）的档位。
  assert.deepEqual(
    executionBinding(withExecutor),
    { providerId: "p2", providerName: "执行接口", model: "m2", effort: "high" },
  );
  // 执行接口被删除后退回主模型，避免 SDK 用不存在的接口取凭据。
  assert.deepEqual(executionBinding(withExecutor, () => false), base);
});

test("中途改 model/effort 后下一轮用新配置重启，不会误判失败", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
    });
    runtimeStore.create(createInput("s1"));
    runtime.submit("s1", { text: "第一轮", images: [] });
    await waitUntil(() => runtimeStore.get("s1")?.phase === "completed");
    const before = runtimeStore.get("s1")?.messages.length ?? 0;

    // 轮间修改 provider/model/effort，下一条消息应触发旧 query 收尾、新配置重启。
    runtimeStore.updateRunConfig("s1", {
      providerId: "prov1",
      providerName: "服务商",
      model: "model-y",
      effort: "low",
    });
    runtime.submit("s1", { text: "第二轮", images: [] });

    await waitUntil(() => {
      const session = runtimeStore.get("s1");
      return !!session
        && session.phase === "completed"
        && session.lastResult === "success"
        && session.messages.length > before
        && !session.queued
        && !session.turnActive;
    }, 2000);

    const session = runtimeStore.get("s1");
    assert.equal(session?.phase, "completed");
    assert.equal(session?.lastResult, "success");
    assert.equal(session?.queued, false);
    assert.equal(session?.turnActive, false);
    assert.deepEqual(runtime.queueSnapshot("s1"), []);
    // 每轮回答记住启动时绑定的模型：第一轮 model-x，切换配置后的第二轮 model-y。
    const answerModels = (session?.messages ?? [])
      .filter((item) => item.role === "assistant" && item.text)
      .map((item) => item.model);
    assert.ok(answerModels.includes("model-x"), `第一轮应记录 model-x：${answerModels.join(",")}`);
    assert.ok(answerModels.includes("model-y"), `第二轮应记录 model-y：${answerModels.join(",")}`);
    assert.equal(answerModels.at(-1), "model-y");

    await runtime.stop("s1");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("空闲重启与连续提交并发时不会重复消费，也不会卡住停止", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 2,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
    });
    runtimeStore.create(createInput("s1"));
    runtime.submit("s1", { text: "第一轮", images: [] });
    await waitUntil(() => runtimeStore.get("s1")?.phase === "completed");

    runtimeStore.updateRunConfig("s1", {
      providerId: "prov1",
      providerName: "服务商",
      model: "model-y",
      effort: "low",
    });
    // 同步连续两次提交：第一条触发空闲重启并关闭旧队列，第二条进入 buffered 并
    // 调用 schedule()。releasing 守卫必须阻止新 run 在旧 finally 之前启动。
    runtime.submit("s1", { text: "慢慢来", images: [] });
    runtime.submit("s1", { text: "第二条", images: [] });

    // 新 run 已用新配置启动、正在消费“慢慢来”，队列里应当只剩“第二条”。
    await waitUntil(() => {
      const items = runtime.queueSnapshot("s1");
      return items.length === 1 && items[0]?.text === "第二条";
    });
    assert.deepEqual(runtime.queueSnapshot("s1").map((item) => item.text), ["第二条"]);

    // 停止必须及时结束：慢消息的 1200ms 等待应被 abort，不能等 30 秒 zombie 超时。
    const started = Date.now();
    await within(runtime.stop("s1"), 1000);
    assert.ok(Date.now() - started < 1000);
    assert.equal(runtimeStore.get("s1")?.phase, "stopped");
    assert.equal(runtimeStore.get("s1")?.queued, false);
    assert.equal(runtimeStore.get("s1")?.turnActive, false);
    assert.deepEqual(runtime.queueSnapshot("s1"), []);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("approvalInput：Bash 取原文，其他工具格式化 JSON，超长截断", () => {
  assert.deepEqual(approvalInput({ command: "echo a\necho b" }, "Bash"), {
    inputText: "echo a\necho b",
    inputTruncated: false,
  });
  assert.deepEqual(approvalInput({ file_path: "a.ts", content: "x" }, "Write"), {
    inputText: JSON.stringify({ file_path: "a.ts", content: "x" }, null, 2),
    inputTruncated: false,
  });
  const full = "x".repeat(64 * 1024 + 25);
  const long = approvalInput({ command: full }, "Bash");
  assert.equal(long.inputTruncated, true);
  assert.equal(long.inputText.length, 64 * 1024);
  assert.equal(long.inputText, full.slice(0, 64 * 1024));
});

test("approvalInput：按 UTF-8 字节截断，不切开多字节字符", () => {
  const full = "你".repeat(30_000); // 90000 字节
  const result = approvalInput({ command: full }, "Bash");
  assert.equal(result.inputTruncated, true);
  assert.ok(Buffer.byteLength(result.inputText, "utf8") <= 64 * 1024);
  assert.ok(!result.inputText.includes("�"));
  assert.ok(full.startsWith(result.inputText));
});

test("approvalRequiresExpand：Bash 看换行/长度，非 Bash 只看长度和截断", () => {
  assert.equal(approvalRequiresExpand("Bash", "echo hi", false), false);
  assert.equal(approvalRequiresExpand("Bash", "echo a\necho b", false), true);
  assert.equal(approvalRequiresExpand("Bash", "x".repeat(2000), false), false);
  assert.equal(approvalRequiresExpand("Bash", "x".repeat(2001), false), true);

  // 缩进 JSON 必然含换行，但小对象不应要求展开。
  const smallWrite = JSON.stringify({ file_path: "a.ts", content: "x" }, null, 2);
  assert.ok(smallWrite.includes("\n"));
  assert.equal(approvalRequiresExpand("Write", smallWrite, false), false);
  assert.equal(approvalRequiresExpand("Write", "x".repeat(8001), false), true);
  assert.equal(approvalRequiresExpand("Write", "x", true), true);
  assert.equal(approvalRequiresExpand("Bash", "x", true), true);
});

test("canRemember/rememberKey：只记住文件工具，按目录区分并规范化路径", () => {
  for (const tool of ["Bash", "Agent", "Task", "AskUserQuestion", "BashOutput", "KillBash", "Read"]) {
    assert.equal(canRemember(tool), false, tool);
  }
  for (const tool of ["Write", "Edit", "MultiEdit", "NotebookEdit"]) {
    assert.equal(canRemember(tool), true, tool);
  }
  assert.equal(
    rememberKey("Write", { file_path: "/a/b/c.ts" }),
    `Write:${path.dirname(path.resolve("/a/b/c.ts"))}`,
  );
  assert.equal(
    rememberKey("Edit", { path: "src/x.ts" }),
    `Edit:${path.dirname(path.resolve("src/x.ts"))}`,
  );
  assert.equal(
    rememberKey("MultiEdit", { notebook_path: "nbs/a.ipynb" }),
    `MultiEdit:${path.dirname(path.resolve("nbs/a.ipynb"))}`,
  );
  assert.equal(
    rememberKey("NotebookEdit", { target_file: "x.ipynb" }),
    `NotebookEdit:${path.dirname(path.resolve("x.ipynb"))}`,
  );
  // 相对/绝对、`./` 写法指向同一目录时生成同一个键。
  assert.equal(
    rememberKey("Write", { file_path: "src/./x.ts" }),
    rememberKey("Write", { file_path: path.join(process.cwd(), "src", "y.ts") }),
  );
  // 路径取不到时退化成工具名。
  assert.equal(rememberKey("Write", {}), "Write");
  assert.equal(rememberKey("Bash", { command: "ls" }), "Bash");
});

test("isRemembered：只有文件工具按目录命中，命令和提问永不拦截", () => {
  const srcKey = rememberKey("Write", { file_path: "src/a.ts" });
  assert.equal(isRemembered(undefined, "Write", { file_path: "src/a.ts" }), false);
  assert.equal(isRemembered(new Set([srcKey]), "Write", { file_path: "src/b.ts" }), true);
  assert.equal(isRemembered(new Set([srcKey]), "Write", { file_path: "lib/c.ts" }), false);
  assert.equal(isRemembered(new Set(["Bash"]), "Bash", { command: "ls" }), false);
  assert.equal(isRemembered(new Set(["AskUserQuestion"]), "AskUserQuestion", {}), false);
});

/**
 * 手工登记一个等待中的确认，用来在不起 SDK 的情况下测 answer()。
 * 需要和 runtime 内部的 Waiter 结构保持一致（含队首计时器所需的字段）。
 */
function installWaiter(
  runtime: Runtime,
  id: string,
  requestId: string,
  resolve: (approval: Approval) => void,
): void {
  const waiters = (runtime as unknown as {
    waiters: Map<string, Array<{
      requestId: string;
      pending: {
        requestId: string;
        kind: "permission";
        toolName: string;
        inputPreview: string;
        inputText: string;
        inputTruncated: boolean;
      };
      resolve: (approval: Approval) => void;
      reject: (error: Error) => void;
      settled: boolean;
      signal: AbortSignal;
      onAbort: () => void;
    }>>;
  }).waiters;
  waiters.set(id, [{
    requestId,
    pending: {
      requestId,
      kind: "permission",
      toolName: "Bash",
      inputPreview: "",
      inputText: "",
      inputTruncated: false,
    },
    resolve,
    reject: () => undefined,
    settled: false,
    signal: new AbortController().signal,
    onAbort: () => undefined,
  }]);
}

type AllowTool = (
  id: string,
  toolName: string,
  input: Record<string, unknown>,
  options: { signal: AbortSignal },
) => Promise<PermissionResult>;

/** 直接调用私有的 allowTool，验证 canUseTool 的确认排队行为。 */
function allowToolOf(runtime: Runtime): AllowTool {
  return (runtime as unknown as { allowTool: AllowTool }).allowTool.bind(runtime);
}

/** 读取某个会话当前确认队列里的 requestId（FIFO 顺序），用于验证排队分支。 */
function waiterRequestIds(runtime: Runtime, id: string): string[] {
  const waiters = (runtime as unknown as { waiters: Map<string, Array<{ requestId: string }>> }).waiters;
  return (waiters.get(id) ?? []).map((waiter) => waiter.requestId);
}

test("需要展开的确认缺 approvedFull 时拒绝允许，补上后放行", async () => {
  const dataDir = tempDir();
  try {
    const { store, runtime } = makeRuntime(dataDir);
    store.create(createInput("s1"));
    let resolved: Approval | undefined;
    installWaiter(runtime, "s1", "r1", (approval) => {
      resolved = approval;
    });
    store.setPending("s1", {
      requestId: "r1",
      kind: "permission",
      toolName: "Bash",
      inputPreview: "a b",
      inputText: "a\nb",
      inputTruncated: false,
      requiresExpand: true,
    });

    assert.throws(() => runtime.answer("s1", "r1", { behavior: "allow" }), /需要展开完整输入后才能允许/);
    // 用 typeof 避免 TS 依据 assert.equal 把 resolved 窄化成 undefined。
    assert.equal(typeof resolved, "undefined");
    // 校验失败后确认仍在等待，补上 approvedFull 可以重试。
    runtime.answer("s1", "r1", { behavior: "allow", approvedFull: true });
    assert.equal(resolved?.behavior, "allow");
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("需要展开的确认直接拒绝不需要 approvedFull", async () => {
  const dataDir = tempDir();
  try {
    const { store, runtime } = makeRuntime(dataDir);
    store.create(createInput("s1"));
    let resolved: Approval | undefined;
    installWaiter(runtime, "s1", "r1", (approval) => {
      resolved = approval;
    });
    store.setPending("s1", {
      requestId: "r1",
      kind: "permission",
      toolName: "Bash",
      inputPreview: "a b",
      inputText: "a\nb",
      inputTruncated: false,
      requiresExpand: true,
    });
    runtime.answer("s1", "r1", { behavior: "deny" });
    assert.equal(resolved?.behavior, "deny");
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("并发确认按 FIFO 排队：新请求不拒绝旧的，队首结束后下一个接棒", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
    });
    runtimeStore.create(createInput("s1"));
    // 开启审批超时（默认 0 表示一直等），用来验证排队时间不计入超时。
    runtime.setApprovalTimeoutMinutes(1);
    const allowTool = allowToolOf(runtime);
    const signal = new AbortController().signal;
    // 两个并行的子 agent 同时请求确认：旧实现第二个会拒绝第一个。
    const first = allowTool("s1", "Bash", { command: "echo first" }, { signal });
    const second = allowTool("s1", "Bash", { command: "echo second" }, { signal });

    await waitUntil(() => runtimeStore.get("s1")?.pending?.inputText === "echo first");
    const firstPending = runtimeStore.require("s1").pending!;
    assert.match(firstPending.inputText, /echo first/);
    // 后到的确认排队等待，不能挤掉队首。
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(runtimeStore.require("s1").pending?.requestId, firstPending.requestId);

    runtime.answer("s1", firstPending.requestId, { behavior: "allow" });
    assert.deepEqual(await within(first, 1000), { behavior: "allow" });

    // 队首结束，第二个接棒；超时从接棒时刻重新起算，不把排队时间算进去。
    await waitUntil(() => runtimeStore.get("s1")?.pending?.inputText === "echo second");
    const secondPending = runtimeStore.require("s1").pending!;
    assert.notEqual(secondPending.requestId, firstPending.requestId);
    assert.ok(
      Date.parse(secondPending.expiresAt!) > Date.parse(firstPending.expiresAt!),
      "排队时间不应计入审批超时",
    );
    runtime.answer("s1", secondPending.requestId, { behavior: "allow" });
    assert.deepEqual(await within(second, 1000), { behavior: "allow" });
    assert.equal(runtimeStore.require("s1").pending, null);

    await runtimeStore.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("停止时排队中的确认整队清理，不留下悬挂的 pending", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
    });
    runtimeStore.create(createInput("s1"));
    const allowTool = allowToolOf(runtime);
    const signal = new AbortController().signal;
    const first = allowTool("s1", "Bash", { command: "echo first" }, { signal });
    const second = allowTool("s1", "Bash", { command: "echo second" }, { signal });
    await waitUntil(() => runtimeStore.get("s1")?.pending !== null);

    await within(runtime.stop("s1"), 1000);
    assert.deepEqual(
      (await within(Promise.all([first, second]), 1000)).map((result) => result.behavior),
      ["deny", "deny"],
    );
    assert.equal(runtimeStore.get("s1")?.pending, null);

    await runtimeStore.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("确认队列：单个请求 abort 只撤自己，队首和后续等待者不受影响", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const { store: runtimeStore, runtime } = makeRuntime(dataDir);
    store = runtimeStore;
    runtimeStore.create(createInput("s1"));
    // 开启超时才能观察队首的 expiresAt 有没有被非队首的中止重置。
    runtime.setApprovalTimeoutMinutes(1);
    const allowTool = allowToolOf(runtime);
    const firstCtl = new AbortController();
    const secondCtl = new AbortController();
    const thirdCtl = new AbortController();
    const first = allowTool("s1", "Bash", { command: "echo first" }, { signal: firstCtl.signal });
    const second = allowTool("s1", "Bash", { command: "echo second" }, { signal: secondCtl.signal });
    const third = allowTool("s1", "Bash", { command: "echo third" }, { signal: thirdCtl.signal });
    await waitUntil(() => runtimeStore.get("s1")?.pending?.inputText === "echo first");
    const headPending = runtimeStore.require("s1").pending!;

    // 非队首被 abort：只拒绝自己，队首的展示和超时都不动。
    secondCtl.abort();
    assert.equal((await within(second, 1000)).behavior, "deny");
    assert.equal(runtimeStore.require("s1").pending?.requestId, headPending.requestId);
    assert.equal(runtimeStore.require("s1").pending?.expiresAt, headPending.expiresAt);

    // 队首被 abort：只拒绝队首，下一个接棒而不是整队一起被拒。
    firstCtl.abort();
    assert.equal((await within(first, 1000)).behavior, "deny");
    await waitUntil(() => runtimeStore.get("s1")?.pending?.inputText === "echo third");
    const thirdPending = runtimeStore.require("s1").pending!;
    runtime.answer("s1", thirdPending.requestId, { behavior: "allow" });
    assert.equal((await within(third, 1000)).behavior, "allow");
    assert.equal(runtimeStore.require("s1").pending, null);

    await runtimeStore.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("确认队列：审批超时只拒绝当时的队首，接棒后重新计时", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    // 0.01 分钟 = 600ms，测试内能触发两次超时。
    const { store: runtimeStore, runtime } = makeRuntime(dataDir, { approvalTimeoutMinutes: 0.01 });
    store = runtimeStore;
    runtimeStore.create(createInput("s1"));
    const allowTool = allowToolOf(runtime);
    const signal = new AbortController().signal;
    const first = allowTool("s1", "Bash", { command: "echo first" }, { signal });
    const second = allowTool("s1", "Bash", { command: "echo second" }, { signal });
    const third = allowTool("s1", "Bash", { command: "echo third" }, { signal });
    await waitUntil(() => runtimeStore.get("s1")?.pending?.inputText === "echo first");
    const firstPending = runtimeStore.require("s1").pending!;

    // 第一个到点只拒绝自己；第二个接棒且没有被连带拒绝，还能被用户放行。
    const firstResult = await within(first, 2000);
    assert.equal(firstResult.behavior, "deny");
    await waitUntil(() => runtimeStore.get("s1")?.pending?.inputText === "echo second");
    const secondPending = runtimeStore.require("s1").pending!;
    assert.ok(
      Date.parse(secondPending.expiresAt!) > Date.parse(firstPending.expiresAt!),
      "接棒后应重新计时",
    );
    runtime.answer("s1", secondPending.requestId, { behavior: "allow" });
    assert.equal((await within(second, 1000)).behavior, "allow");

    // 第三个接棒后重新计时，到点只拒绝它自己。
    await waitUntil(() => runtimeStore.get("s1")?.pending?.inputText === "echo third");
    const thirdResult = await within(third, 2000);
    assert.equal(thirdResult.behavior, "deny");
    assert.equal(runtimeStore.require("s1").pending, null);
    assert.deepEqual(waiterRequestIds(runtime, "s1"), []);

    await runtimeStore.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("项目授权切到接受编辑后，等待中的文件写入确认自动放行", async () => {
  const dataDir = tempDir();
  const cwd = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    let permission: "default" | "acceptEdits" = "default";
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => permission,
      secrets: () => [],
    });
    runtimeStore.create({ ...createInput("s1"), cwd, projectPath: cwd });
    const allowTool = allowToolOf(runtime);
    const signal = new AbortController().signal;
    const first = allowTool("s1", "Edit", { file_path: path.join(cwd, "a.txt"), old_string: "a", new_string: "b" }, { signal });
    const second = allowTool("s1", "Write", { file_path: path.join(cwd, "b.txt"), content: "hi" }, { signal });
    await waitUntil(() => runtimeStore.get("s1")?.pending !== null);
    assert.ok(runtimeStore.require("s1").pending);
    assert.equal(waiterRequestIds(runtime, "s1").length, 2);

    permission = "acceptEdits";
    runtime.recheckProjectPermissions("p1");

    assert.deepEqual(await within(first, 1000), { behavior: "allow" });
    assert.deepEqual(await within(second, 1000), { behavior: "allow" });
    assert.equal(runtimeStore.require("s1").pending, null);
    assert.deepEqual(waiterRequestIds(runtime, "s1"), []);

    await runtimeStore.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("项目授权切到全部允许后，需要展开的确认也直接放行", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    let permission: "default" | "bypassPermissions" = "default";
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => permission,
      secrets: () => [],
    });
    runtimeStore.create(createInput("s1"));
    const allowTool = allowToolOf(runtime);
    const signal = new AbortController().signal;
    const pending = allowTool("s1", "Bash", { command: "echo one\necho two" }, { signal });
    await waitUntil(() => runtimeStore.get("s1")?.pending !== null);
    assert.equal(runtimeStore.require("s1").pending?.requiresExpand, true);

    permission = "bypassPermissions";
    runtime.recheckProjectPermissions("p1");

    assert.deepEqual(await within(pending, 1000), { behavior: "allow" });
    assert.equal(runtimeStore.require("s1").pending, null);

    await runtimeStore.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("项目授权切到只规划后，等待中的写操作确认自动拒绝", async () => {
  const dataDir = tempDir();
  const cwd = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    let permission: "default" | "plan" = "default";
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => permission,
      secrets: () => [],
    });
    runtimeStore.create({ ...createInput("s1"), cwd, projectPath: cwd });
    const allowTool = allowToolOf(runtime);
    const signal = new AbortController().signal;
    const pending = allowTool("s1", "Edit", { file_path: path.join(cwd, "a.txt"), old_string: "a", new_string: "b" }, { signal });
    await waitUntil(() => runtimeStore.get("s1")?.pending !== null);

    permission = "plan";
    runtime.recheckProjectPermissions("p1");

    const result = await within(pending, 1000);
    assert.equal(result.behavior, "deny");
    assert.match(result.message ?? "", /只规划/);
    assert.equal(runtimeStore.require("s1").pending, null);

    await runtimeStore.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("项目授权变化不会自动处理待回答的 Agent 提问，也不会放行仍需确认的命令", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    let permission: "default" | "acceptEdits" | "bypassPermissions" = "default";
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => permission,
      secrets: () => [],
    });
    runtimeStore.create(createInput("s1"));
    const allowTool = allowToolOf(runtime);
    const signal = new AbortController().signal;
    const question = allowTool("s1", "AskUserQuestion", {
      questions: [{ question: "选哪个", header: "选择", options: [{ label: "A" }], multiSelect: false }],
    }, { signal });
    await waitUntil(() => runtimeStore.get("s1")?.pending?.kind === "question");
    const questionId = runtimeStore.require("s1").pending!.requestId;

    permission = "bypassPermissions";
    runtime.recheckProjectPermissions("p1");
    assert.equal(runtimeStore.require("s1").pending?.requestId, questionId);
    runtime.answer("s1", questionId, { behavior: "allow", answers: { "选哪个": "A" } });
    const answer = await within(question, 1000);
    assert.equal(answer.behavior, "allow");
    assert.deepEqual(answer.updatedInput, {
      questions: [{ question: "选哪个", header: "选择", options: [{ label: "A" }], multiSelect: false }],
      answers: { "选哪个": "A" },
    });

    permission = "default";
    const risky = allowTool("s1", "Bash", { command: "echo $(whoami)" }, { signal });
    await waitUntil(() => runtimeStore.get("s1")?.pending?.toolName === "Bash");
    const riskyId = runtimeStore.require("s1").pending!.requestId;
    permission = "acceptEdits";
    runtime.recheckProjectPermissions("p1");
    assert.equal(runtimeStore.require("s1").pending?.requestId, riskyId);
    runtime.answer("s1", riskyId, { behavior: "deny" });
    assert.equal((await within(risky, 1000)).behavior, "deny");
    assert.equal(runtimeStore.require("s1").pending, null);

    await runtimeStore.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("确认队列：用排队中的非队首 requestId 回答会被拒绝", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const { store: runtimeStore, runtime } = makeRuntime(dataDir);
    store = runtimeStore;
    runtimeStore.create(createInput("s1"));
    const allowTool = allowToolOf(runtime);
    const signal = new AbortController().signal;
    const first = allowTool("s1", "Bash", { command: "echo first" }, { signal });
    const second = allowTool("s1", "Bash", { command: "echo second" }, { signal });
    await waitUntil(() => runtimeStore.get("s1")?.pending?.inputText === "echo first");
    const headId = runtimeStore.require("s1").pending!.requestId;
    const queuedId = waiterRequestIds(runtime, "s1")[1]!;
    assert.notEqual(queuedId, headId);

    assert.throws(() => runtime.answer("s1", queuedId, { behavior: "allow" }), /没有等待中的确认/);
    // 被拒后队首仍在，仍然可以正常回答。
    assert.equal(runtimeStore.require("s1").pending?.requestId, headId);
    runtime.answer("s1", headId, { behavior: "allow" });
    assert.equal((await within(first, 1000)).behavior, "allow");
    await waitUntil(() => runtimeStore.get("s1")?.pending?.requestId === queuedId);
    runtime.answer("s1", queuedId, { behavior: "allow" });
    assert.equal((await within(second, 1000)).behavior, "allow");

    await runtimeStore.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("确认队列：shutdown 整队拒绝且清空 pending", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const { store: runtimeStore, runtime } = makeRuntime(dataDir);
    store = runtimeStore;
    runtimeStore.create(createInput("s1"));
    const allowTool = allowToolOf(runtime);
    const signal = new AbortController().signal;
    const first = allowTool("s1", "Bash", { command: "echo first" }, { signal });
    const second = allowTool("s1", "Bash", { command: "echo second" }, { signal });
    await waitUntil(() => runtimeStore.get("s1")?.pending !== null);

    await within(runtime.shutdown(), 1000);
    assert.deepEqual(
      (await within(Promise.all([first, second]), 1000)).map((result) => result.behavior),
      ["deny", "deny"],
    );
    assert.equal(runtimeStore.get("s1")?.pending, null);
    assert.deepEqual(waiterRequestIds(runtime, "s1"), []);

    await runtimeStore.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("clearRemembered 清空指定会话的放行记录", () => {
  const remembered = new Map<string, Set<string>>([["s1", new Set(["Write:src"])]]);
  assert.equal(clearRemembered(remembered, "s1"), true);
  assert.equal(remembered.has("s1"), false);
  assert.equal(isRemembered(remembered.get("s1"), "Write", { file_path: "src/a.ts" }), false);
  assert.equal(clearRemembered(remembered, "missing"), false);
});

test("forgetApprovals 对没有记录的会话也安全", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const { store: runtimeStore, runtime } = makeRuntime(dataDir);
    store = runtimeStore;
    runtimeStore.create(createInput("s1"));
    runtime.forgetApprovals("s1");
    runtime.forgetApprovals("missing");
    // 删除会话时补回滚标记的失败指纹也要清掉，避免运行时缓存残留。
    const repairAttempts = (runtime as unknown as { repairAttempts: Map<string, string> }).repairAttempts;
    repairAttempts.set("s1", "fingerprint");
    runtime.forgetApprovals("s1");
    assert.equal(repairAttempts.has("s1"), false);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("runtime.stop 手动停止后对话记为已停止而不是失败", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
    });
    runtimeStore.create(createInput("s1"));
    // fake 模式遇到“慢”会等待，给 stop 留出命中运行中会话的窗口。
    runtime.submit("s1", { text: "慢慢来", images: [] });
    await new Promise((resolve) => setImmediate(resolve));

    await runtime.stop("s1");

    const session = runtimeStore.get("s1");
    assert.equal(session?.phase, "stopped");
    assert.equal(session?.lastResult, "stopped");
    assert.equal(session?.lastError, "已停止");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("本轮已完成后 stop 只收掉空闲进程，不会把完成改写成已停止", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
    });
    runtimeStore.create(createInput("s1"));
    runtime.submit("s1", { text: "你好", images: [] });
    // 等 fake 轮次落定：query 仍开着等待下一条消息，但会话已经“本轮完成”。
    await waitUntil(() => runtimeStore.get("s1")?.phase === "completed");

    await runtime.stop("s1");

    const session = runtimeStore.get("s1");
    assert.equal(session?.phase, "completed");
    assert.equal(session?.lastResult, "success");
    assert.equal(session?.lastError, undefined);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("退出时卡住的 run 不会阻止落盘（有界等待后仍 flush）", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    // 用很短的退出等待上限，避免测试真的等 5 秒。
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      shutdownTimeoutMs: 30,
    });
    runtimeStore.create(createInput("s1"));
    // 模拟一个永远不结束的 run：旧实现会在这里无界 await，走不到 flush。
    (runtime as unknown as { runs: Map<string, Promise<void>> }).runs.set(
      "s1",
      new Promise<void>(() => undefined),
    );
    let flushed = false;
    const originalFlush = runtimeStore.flush.bind(runtimeStore);
    runtimeStore.flush = async () => {
      flushed = true;
      await originalFlush();
    };

    const started = Date.now();
    await within(runtime.shutdown(), 1000);
    assert.equal(flushed, true);
    assert.ok(Date.now() - started < 1000);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("正常退出会等 run 收尾，不会因退出超时提前返回", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      shutdownTimeoutMs: 10_000,
    });
    runtimeStore.create(createInput("s1"));
    // run 在几十毫秒内正常结束：shutdown 必须等它，而不是立刻走超时分支。
    (runtime as unknown as { runs: Map<string, Promise<void>> }).runs.set(
      "s1",
      new Promise<void>((resolve) => setTimeout(resolve, 60)),
    );
    let flushed = false;
    const originalFlush = runtimeStore.flush.bind(runtimeStore);
    runtimeStore.flush = async () => {
      flushed = true;
      await originalFlush();
    };
    const logged: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map((item) => String(item)).join(" "));
    };
    try {
      const started = Date.now();
      await within(runtime.shutdown(), 1000);
      // 已等 run 结束（约 60ms），不是立即返回也不是等满 10 秒。
      const elapsed = Date.now() - started;
      assert.ok(elapsed >= 50, `shutdown 过早返回：${elapsed}ms`);
      assert.ok(elapsed < 1000, `shutdown 不应等满超时：${elapsed}ms`);
      assert.equal(flushed, true);
      assert.ok(!logged.some((line) => line.includes("退出时仍有任务未收尾")));
    } finally {
      console.error = originalError;
    }
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("normalizeTaskOutput：normalizes snake_case SDK response", () => {
  assert.deepEqual(
    normalizeTaskOutput({ output: "hello", total_bytes: 5, truncated: true }),
    { output: "hello", totalBytes: 5, truncated: true },
  );
});

test("normalizeTaskOutput：缺失字段按保守默认值处理", () => {
  assert.deepEqual(normalizeTaskOutput({}), { output: "", totalBytes: 0, truncated: false });
  assert.deepEqual(normalizeTaskOutput(undefined), { output: "", totalBytes: 0, truncated: false });
  assert.deepEqual(normalizeTaskOutput(null), { output: "", totalBytes: 0, truncated: false });
  // output 非字符串、bytes 缺失
  assert.deepEqual(
    normalizeTaskOutput({ output: 123, truncated: false }),
    { output: "", totalBytes: 0, truncated: false },
  );
});

test("normalizeTaskOutput：负数/NaN/Infinity 的字节数按 0，truncated 非 true 按 false", () => {
  assert.deepEqual(
    normalizeTaskOutput({ output: "x", total_bytes: -1, truncated: false }),
    { output: "x", totalBytes: 0, truncated: false },
  );
  assert.deepEqual(
    normalizeTaskOutput({ output: "x", total_bytes: Number.NaN, truncated: 1 }),
    { output: "x", totalBytes: 0, truncated: false },
  );
  assert.deepEqual(
    normalizeTaskOutput({ output: "x", total_bytes: Number.POSITIVE_INFINITY, truncated: "true" }),
    { output: "x", totalBytes: 0, truncated: false },
  );
  assert.deepEqual(
    normalizeTaskOutput({ output: "x", total_bytes: 0, truncated: 0 }),
    { output: "x", totalBytes: 0, truncated: false },
  );
});

test("没有活跃 query 时 taskOutput/backgroundTask/stopTask 分别拒绝", async () => {
  const dataDir = tempDir();
  try {
    const { store, runtime } = makeRuntime(dataDir);
    // fake 模式不创建 Query 句柄。
    await assert.rejects(runtime.taskOutput("s1", "task-1"), { message: "对话当前没有运行中的进程" });
    await assert.rejects(runtime.backgroundTask("s1", "tool-1"), { message: "对话当前没有运行中的进程" });
    await assert.rejects(runtime.stopTask("s1", "task-1"), { message: "对话当前没有运行中的进程" });
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("空 taskId/toolUseId 被拒绝", async () => {
  const dataDir = tempDir();
  try {
    const { store, runtime } = makeRuntime(dataDir);
    await assert.rejects(runtime.taskOutput("s1", "  "), { message: "缺少任务 id" });
    await assert.rejects(runtime.backgroundTask("s1", ""), { message: "缺少任务 id" });
    await assert.rejects(runtime.stopTask("s1", "\t\n"), { message: "缺少任务 id" });
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("任务控制方法转发到活跃 Query 句柄并保留 this", async () => {
  const dataDir = tempDir();
  try {
    const { store, runtime } = makeRuntime(dataDir);
    const calls: Array<[string, string]> = [];
    const handle = {
      async getTaskOutput(this: unknown, taskId: string) {
        assert.equal(this, handle);
        calls.push(["output", taskId]);
        return { output: "progress", total_bytes: 8, truncated: false };
      },
      async backgroundTasks(this: unknown, toolUseId: string) {
        assert.equal(this, handle);
        calls.push(["background", toolUseId]);
        return true;
      },
      async stopTask(this: unknown, taskId: string) {
        assert.equal(this, handle);
        calls.push(["stop", taskId]);
      },
    };
    // 直接注入私有 Map：只在测试里做，避免生产代码暴露测试专用 setter。
    (runtime as unknown as { queries: Map<string, unknown> }).queries.set("s1", handle);

    assert.deepEqual(
      await runtime.taskOutput("s1", " task-1 "),
      { output: "progress", totalBytes: 8, truncated: false },
    );
    assert.equal(await runtime.backgroundTask("s1", " tool-1 "), true);
    await runtime.stopTask("s1", " task-1 ");
    assert.deepEqual(calls, [
      ["output", "task-1"],
      ["background", "tool-1"],
      ["stop", "task-1"],
    ]);
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Query 不含 getTaskOutput 时给出明确错误", async () => {
  const dataDir = tempDir();
  try {
    const { store, runtime } = makeRuntime(dataDir);
    (runtime as unknown as { queries: Map<string, unknown> }).queries.set("s1", {
      backgroundTasks: async () => true,
      stopTask: async () => undefined,
    });
    await assert.rejects(runtime.taskOutput("s1", "task-1"), {
      message: "当前 SDK 不支持读取后台任务输出",
    });
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("有运行中的后台任务时 releaseIdle 不释放 query，下载结束后再让位", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
    });
    runtimeStore.create(createInput("s1"));
    runtimeStore.create(createInput("s2"));

    // s1 本轮已完成，但后台下载还在跑：query 必须继续占用唯一的并发槽。
    runtime.submit("s1", { text: "快一点", images: [] });
    await waitUntil(() => runtimeStore.get("s1")?.phase === "completed");
    runtimeStore.apply("s1", {
      type: "system",
      subtype: "task_started",
      uuid: "bg-1",
      task_id: "shell-1",
      task_type: "local_bash",
      description: "下载模型",
    });
    assert.equal(runtimeStore.get("s1")?.backgroundTasks?.[0]?.status, "running");

    runtime.submit("s2", { text: "快一点", images: [] });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(runtime.isActive("s1"), true);
    assert.equal(runtimeStore.get("s2")?.phase, "queued");

    // 后台任务结束后，s2 才应接手并发槽并完成。
    runtimeStore.apply("s1", {
      type: "system",
      subtype: "task_notification",
      uuid: "bg-2",
      task_id: "shell-1",
      status: "completed",
      summary: "下载完成",
    });
    runtime.submit("s2", { text: "再快一点", images: [] });
    await waitUntil(() => runtimeStore.get("s2")?.phase === "completed", 2000);

    await runtime.stop("s1");
    await runtime.stop("s2");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("run 收尾时调用 stopBackgroundTasks 收敛 running 后台任务", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
    });
    runtimeStore.create(createInput("s1"));
    runtimeStore.beginTurn("s1");
    runtimeStore.apply("s1", {
      type: "system",
      subtype: "task_started",
      uuid: "bg-1",
      task_id: "shell-1",
      task_type: "local_bash",
      description: "下载模型",
    });

    // 记录 Runtime finally 对 stopBackgroundTasks 的调用；用户 stop 先把任务收敛，
    // 所以这里主要验证“进程收尾时一定会调用”且幂等。
    const calls: Array<[string, string]> = [];
    const original = runtimeStore.stopBackgroundTasks.bind(runtimeStore);
    (runtimeStore as unknown as {
      stopBackgroundTasks: (id: string, summary: string) => void;
    }).stopBackgroundTasks = (id, summary) => {
      calls.push([id, summary]);
      original(id, summary);
    };

    runtime.submit("s1", { text: "慢慢来", images: [] });
    await new Promise((resolve) => setImmediate(resolve));
    await runtime.stop("s1");

    assert.deepEqual(calls, [["s1", "对话进程已结束"]]);
    assert.equal(runtimeStore.get("s1")?.backgroundTasks?.[0]?.status, "stopped");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("setMaxConcurrent 调高后立即启动排队中的对话", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
    });
    runtimeStore.create(createInput("s1"));
    runtimeStore.create(createInput("s2"));

    // s1 含“慢”字，fake 会占住唯一的并发槽约 1200ms；s2 只能排队。
    runtime.submit("s1", { text: "慢慢来", images: [] });
    runtime.submit("s2", { text: "快一点", images: [] });
    assert.equal(runtimeStore.get("s2")?.phase, "queued");

    // 调高并发上限后不需要等 s1 结束，s2 应立刻开始并完成。
    runtime.setMaxConcurrent(2);
    await waitUntil(() => runtimeStore.get("s2")?.phase === "completed", 800);

    await runtime.stop("s1");
    await runtime.stop("s2");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("确认超时时间按当前时间加上服务端等待时长，0 表示不倒计时", () => {
  const now = Date.UTC(2026, 0, 2, 3, 4, 5);
  assert.equal(pendingExpiresAt(now, 10 * 60_000), "2026-01-02T03:14:05.000Z");
  assert.equal(pendingExpiresAt(now, 60_000), "2026-01-02T03:05:05.000Z");
  assert.equal(pendingExpiresAt(now, 0), undefined);
});

test("项目目录不存在时，开跑前给出可读错误而不是 SDK 的原始 stderr", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: false,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "acceptEdits",
      secrets: () => [],
    });
    const cwd = path.join(dataDir, "workspace");
    fs.mkdirSync(cwd, { recursive: true });
    store.create({
      ...createInput("s1"),
      projectPath: path.join(dataDir, "missing-project"),
      cwd,
      git: true,
    });

    runtime.submit("s1", { text: "你好", images: [] });
    await waitUntil(() => store.get("s1")?.phase === "failed");
    assert.match(store.get("s1")?.lastError ?? "", /项目目录不存在或不可访问/);
    assert.match(store.get("s1")?.lastError ?? "", /更新项目配置/);
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("接口 credential 抛错时只尝试一次并落定为失败，不无限重排队", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    let attempts = 0;
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: false,
      credential: () => {
        attempts += 1;
        throw new Error("这个接口配置还没有 API key");
      },
      permission: () => "default",
      secrets: () => [],
    });
    const cwd = path.join(dataDir, "workspace");
    fs.mkdirSync(cwd, { recursive: true });
    runtimeStore.create({ ...createInput("s1"), cwd, projectPath: cwd });
    // 旧实现会陷入微任务热循环，定时器根本不会触发；给 start 加调用上限，
    // 让回归时测试能快速失败而不是整晚卡住。
    const privateRuntime = runtime as unknown as {
      start: (id: string) => Promise<void>;
    };
    const originalStart = privateRuntime.start.bind(runtime);
    let starts = 0;
    privateRuntime.start = (id: string) => {
      starts += 1;
      if (starts > 5) throw new Error("start 被反复调用：出现重排队热循环");
      return originalStart(id);
    };

    runtime.submit("s1", { text: "你好", images: [] });
    await waitUntil(() => runtimeStore.get("s1")?.phase === "failed");
    // 旧实现会把没被消费的消息重新排队并立刻重试：3.8 秒内 10 万次，
    // 这里多等一会确认不会再有后续尝试。
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(starts, 1);
    assert.equal(attempts, 1);
    assert.match(runtimeStore.get("s1")?.lastError ?? "", /API key/);
    // 不静默丢消息：消息留在排队面板里，等用户修复接口后再发。
    assert.deepEqual(runtime.queueSnapshot("s1").map((item) => item.text), ["你好"]);
    assert.equal(runtime.isActive("s1"), false);

    await runtime.stop("s1");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("配置变化导致的重新排队仍然保留（插话消息在新配置下继续执行）", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
    });
    runtimeStore.create(createInput("s1"));
    // fake 的“慢慢来”会等 1200ms，给运行中改配置和插话留出窗口。
    runtime.submit("s1", { text: "慢慢来", images: [] });
    await waitUntil(() => runtimeStore.get("s1")?.turnActive === true);

    runtimeStore.updateRunConfig("s1", {
      providerId: "prov1",
      providerName: "服务商",
      model: "model-y",
      effort: "low",
    });
    // 插话已放行但 agent 还没取走；旧 run 在下一轮看到配置过期后会重启，
    // 这条消息必须重新排队，由新配置的 run 消费，而不是被 finally 丢掉。
    runtime.submit("s1", { text: "插话", images: [] }, { interject: true });

    await waitUntil(() => {
      const session = runtimeStore.get("s1");
      return !!session
        && !session.turnActive
        && session.messages.some((item) => item.role === "assistant" && item.model === "model-y");
    }, 3000);
    const session = runtimeStore.get("s1");
    assert.equal(session?.phase, "completed");
    // 每轮 fake 会写一条助手正文和一条结果摘要；两轮各一次，
    // 第一轮 model-x，插话在新配置下用 model-y，没有重复执行。
    const answers = (session?.messages ?? []).filter((item) => item.role === "assistant" && item.text);
    assert.deepEqual(answers.map((item) => item.model), ["model-x", "model-x", "model-y", "model-y"]);
    const slowUser = (session?.messages ?? []).filter((item) => item.role === "user" && item.text === "慢慢来");
    assert.equal(slowUser.length, 1);
    assert.deepEqual(runtime.queueSnapshot("s1"), []);

    await runtime.stop("s1");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("credential 失败后修复并重试，旧消息只执行一次", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    let broken = true;
    let credentialCalls = 0;
    const credential = (_providerId: string) => {
      credentialCalls += 1;
      if (broken) throw new Error("这个接口配置还没有 API key");
      return { apiKey: "test-key", baseUrl: "http://localhost" };
    };
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: false,
      credential,
      permission: () => "default",
      secrets: () => [],
    });
    const cwd = path.join(dataDir, "workspace");
    fs.mkdirSync(cwd, { recursive: true });
    runtimeStore.create({ ...createInput("s1"), cwd, projectPath: cwd });
    // 复刻真实 runSdk 在消费队列前调用 credential 的校验；通过后用 fake 轮次
    // 完成消费，避免测试真的启动 SDK 进程。
    const privateRuntime = runtime as unknown as {
      runSdk: (id: string, queue: PromptQueue, signal: AbortSignal) => Promise<void>;
      runFake: (id: string, queue: PromptQueue, signal: AbortSignal) => Promise<void>;
    };
    const fakeRun = privateRuntime.runFake.bind(runtime);
    let runs = 0;
    privateRuntime.runSdk = async (id, queue, signal) => {
      runs += 1;
      const execution = executionBinding(runtimeStore.require(id), () => false);
      credential(execution.providerId);
      return fakeRun(id, queue, signal);
    };

    runtime.submit("s1", { text: "第一条", images: [] });
    await waitUntil(() => runtimeStore.get("s1")?.phase === "failed");
    assert.match(runtimeStore.get("s1")?.lastError ?? "", /API key/);
    assert.equal(credentialCalls, 1);
    const queued = runtime.queueSnapshot("s1");
    assert.deepEqual(queued.map((item) => item.text), ["第一条"]);

    // 修复接口后点“现在发送”：旧消息只执行一次。
    broken = false;
    assert.equal(runtime.promotePrompt("s1", queued[0]!.id), true);
    await waitUntil(() => {
      const session = runtimeStore.get("s1");
      return !!session
        && !session.turnActive
        && session.messages.some((item) => item.role === "user" && item.text === "第一条");
    });
    assert.equal(runs, 2);
    assert.equal(credentialCalls, 2);

    // 再发一条新消息：旧消息不会跟着重复执行，两条各一次。
    const resultText = "本轮完成。这是本地假运行，没有调用模型。";
    runtime.submit("s1", { text: "第二条", images: [] });
    await waitUntil(() => {
      const session = runtimeStore.get("s1");
      return !!session
        && !session.turnActive
        && session.messages.filter((item) => item.role === "assistant" && item.text === resultText).length === 2;
    });
    const session = runtimeStore.get("s1");
    const userTexts = (session?.messages ?? [])
      .filter((item) => item.role === "user")
      .map((item) => item.text);
    assert.equal(userTexts.filter((text) => text === "第一条").length, 1);
    assert.equal(userTexts.filter((text) => text === "第二条").length, 1);
    // 每轮 fake 写一条助手正文和一条结果摘要：两条消息共 4 条，没有重复轮次。
    const answers = (session?.messages ?? []).filter((item) => item.role === "assistant" && item.text);
    assert.equal(answers.length, 4);
    // 第二次消息复用同一个空闲 query，没有为旧消息再启动一次 run。
    assert.equal(runs, 2);
    assert.deepEqual(runtime.queueSnapshot("s1"), []);

    await runtime.stop("s1");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("sessionDirProblem：cwd 或项目目录缺失时分别报错", () => {
  const base = tempDir();
  try {
    const cwd = path.join(base, "work");
    const project = path.join(base, "project");
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(project, { recursive: true });
    assert.equal(sessionDirProblem({ cwd, projectPath: project }), undefined);
    assert.match(sessionDirProblem({ cwd: path.join(base, "gone"), projectPath: project }) ?? "", /工作目录/);
    assert.match(sessionDirProblem({ cwd, projectPath: path.join(base, "gone") }) ?? "", /项目目录/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("PromptQueue：yield 的 SDKUserMessage 带上排队时给的 uuid", async () => {
  const queue = new PromptQueue(() => false);
  queue.push({
    id: "p1",
    createdAt: new Date().toISOString(),
    text: "你好",
    images: [],
    uuid: "uuid-1",
  });
  const iterator = queue.messages();
  const first = await iterator.next();
  assert.equal(first.done, false);
  assert.equal(first.value?.uuid, "uuid-1");
  await iterator.return?.(undefined);

  // 没有 uuid 时不要凭空生成一个：SDK 自行分配 chain uuid。
  const plain = new PromptQueue(() => false);
  plain.push({ id: "p2", createdAt: new Date().toISOString(), text: "无 uuid", images: [] });
  const plainIterator = plain.messages();
  const second = await plainIterator.next();
  assert.equal(second.done, false);
  assert.equal(second.value && "uuid" in second.value, false);
  await plainIterator.return?.(undefined);
});

test("sdkStartMode：回滚新建、首次新建、其余 resume", () => {
  // 回滚到最开始：即使有 claudeSessionId 也必须新建（不能 resume 旧 transcript）。
  assert.deepEqual(sdkStartMode({ id: "s1", claudeSessionId: "sdk-1", newSdkSession: true }), {
    kind: "new",
    id: "sdk-1",
  });
  // 从未跑过：沿用本地会话 id 新建。
  assert.deepEqual(sdkStartMode({ id: "s1" }), { kind: "new", id: "s1" });
  // 有 SDK 会话且没有回滚标记：resume。
  assert.deepEqual(sdkStartMode({ id: "s1", claudeSessionId: "sdk-1" }), {
    kind: "resume",
    id: "sdk-1",
  });
});

test("fake 模式：isFake、文件检查点回滚与分叉接口", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const { store: runtimeStore, runtime } = (() => {
      const s = new Store(dataDir);
      return { store: s, runtime: new Runtime(s, {
        maxConcurrent: 1,
        fake: true,
        credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
        permission: () => "default",
        secrets: () => [],
      }) };
    })();
    store = runtimeStore;

    assert.equal(runtime.isFake(), true);
    assert.equal(runtime.canRewindFiles("s1"), false);
    await assert.rejects(runtime.rewindFiles("s1", "u1"), /没有运行中的进程/);

    // transcript / fork 接口不依赖进程存活。
    const forked = await runtime.forkSdkSession("source-sdk", "up-to", "/tmp/project");
    assert.equal(typeof forked, "string");
    assert.ok(forked.length > 0);
    assert.deepEqual(await runtime.sdkSessionMessages("sdk-1", "/tmp/project"), []);

    // 进程活跃时文件检查点可用，回滚返回空改动。
    runtimeStore.create(createInput("s1"));
    runtime.submit("s1", { text: "慢慢来", images: [] });
    await waitUntil(() => runtime.isActive("s1"));
    assert.equal(runtime.canRewindFiles("s1"), true);
    assert.deepEqual(await runtime.rewindFiles("s1", "u1"), {
      canRewind: true,
      filesChanged: [],
      insertions: 0,
      deletions: 0,
    });

    await runtime.stop("s1");
    assert.equal(runtime.canRewindFiles("s1"), false);
    await assert.rejects(runtime.rewindFiles("s1", "u1"), /没有运行中的进程/);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("fake 运行会回显 user 消息并在 applySdkMessage 里写入 forkPoint", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const { store: runtimeStore, runtime } = makeRuntime(dataDir);
    store = runtimeStore;
    runtimeStore.create({ ...createInput("s1"), sdkUuid: "sdk-u1" });
    runtime.submit("s1", { text: "你好", images: [], uuid: "sdk-u1" });

    await waitUntil(() => store?.get("s1")?.messages[0]?.forkPoint !== undefined);
    assert.equal(store.get("s1")?.messages[0]?.forkPoint, ROOT_FORK_POINT);

    // 截断点只在 user 回显路径记录：Store 上不再有 onConsume 用的旧方法。
    assert.equal("markPromptConsumed" in Store.prototype, false);

    await runtime.stop("s1");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("fake 运行：两条排队 prompt 都通过 user 回显记录 forkPoint", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const { store: runtimeStore, runtime } = makeRuntime(dataDir);
    store = runtimeStore;
    runtimeStore.create({ ...createInput("s1"), prompt: "第一问", sdkUuid: "sdk-u1" });
    runtimeStore.addUserMessage("s1", "第二问", [], "sdk-u2");

    runtime.submit("s1", { text: "第一问", images: [], uuid: "sdk-u1" });
    runtime.submit("s1", { text: "第二问", images: [], uuid: "sdk-u2" });

    await waitUntil(() => {
      const users = store?.get("s1")?.messages.filter((item) => item.role === "user") ?? [];
      return users.length >= 2 && users.every((item) => item.forkPoint !== undefined);
    });
    const users = store.get("s1")!.messages.filter((item) => item.role === "user");
    assert.equal(users[0]?.forkPoint, ROOT_FORK_POINT);
    // 第二条截断点已推进到第一条之后（fake 在两条 prompt 之间会插入 assistant，
    // 所以这里不要求恰好等于 sdk-u1；背靠背 echo 的精确断言见下一条测试）。
    assert.notEqual(users[1]?.forkPoint, ROOT_FORK_POINT);
    assert.notEqual(users[1]?.forkPoint, users[1]?.sdkUuid);

    await runtime.stop("s1");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("排队消息被 agent 取走前只在队列里，取走后按真实顺序写进记录", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const { store: runtimeStore, runtime } = makeRuntime(dataDir);
    store = runtimeStore;
    runtimeStore.create(createInput("s1"));
    runtime.submit("s1", { text: "慢慢来", images: [] });
    // 第一轮的正文还没到达时又排了一条：它不占对话记录的位置。
    runtime.submit("s1", { text: "第二条", images: [] });

    await waitUntil(() => runtimeStore.get("s1")?.messages.some((item) => item.role === "assistant") === true);
    const during = runtimeStore.get("s1")!.messages;
    assert.ok(!during.some((item) => item.text === "第二条"));
    assert.deepEqual(runtime.queueSnapshot("s1").map((item) => item.text), ["第二条"]);

    // 轮末放行、agent 真正取走：这一刻才写进记录，第二条自己的输出接在它后面。
    await waitUntil(() => {
      const messages = runtimeStore.get("s1")?.messages ?? [];
      const index = messages.findIndex((item) => item.text === "第二条");
      return index >= 0
        && messages.slice(index + 1).some((item) => item.role === "assistant");
    }, 3000);
    const after = runtimeStore.get("s1")!.messages;
    const index = after.findIndex((item) => item.text === "第二条");
    // 第一轮的输出已经在它前面，不是停在发送位置。
    assert.ok(index > 0);
    assert.ok(after.slice(0, index).some((item) => item.role === "assistant"));

    await runtime.stop("s1");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("首个成功轮次后用 agent 总结替换占位标题", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const calls: TitleSummaryInput[] = [];
    const { store: runtimeStore, runtime } = makeRuntime(dataDir, {
      titleSummarizer: async (input) => {
        calls.push(input);
        return "修复登录接口超时。";
      },
    });
    store = runtimeStore;
    runtimeStore.create({
      ...createInput("s1"),
      prompt: "修一下登录",
      title: PROVISIONAL_TITLE,
      titlePending: true,
    });
    runtime.submit("s1", { text: "修一下登录", images: [] });

    await waitUntil(() => store?.get("s1")?.title === "修复登录接口超时");
    assert.equal(store.get("s1")?.titlePending, undefined);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.request, "修一下登录");
    // result 消息的全文会作为最后一条助手正文落定，标题总结取的是它。
    assert.match(calls[0]?.reply ?? "", /本地假运行/);
    assert.equal(calls[0]?.providerId, "prov1");
    assert.equal(calls[0]?.model, "model-x");

    await runtime.stop("s1");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("失败的轮次不生成标题，占位标题保持原样", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    let calls = 0;
    const { store: runtimeStore, runtime } = makeRuntime(dataDir, {
      titleSummarizer: async () => {
        calls += 1;
        return "不该出现的标题";
      },
    });
    store = runtimeStore;
    runtimeStore.create({
      ...createInput("s1"),
      prompt: "一个会失败的任务",
      title: PROVISIONAL_TITLE,
      titlePending: true,
    });
    runtime.submit("s1", { text: "一个会失败的任务", images: [] });

    await waitUntil(() => store?.get("s1")?.phase === "failed");
    assert.equal(calls, 0);
    assert.equal(store.get("s1")?.title, PROVISIONAL_TITLE);
    assert.equal(store.get("s1")?.titlePending, true);

    await runtime.stop("s1");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("没有占位标记的旧会话不会触发标题总结", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    let calls = 0;
    const { store: runtimeStore, runtime } = makeRuntime(dataDir, {
      titleSummarizer: async () => {
        calls += 1;
        return "不该出现的标题";
      },
    });
    store = runtimeStore;
    // createInput 没有 titlePending，模拟升级前就存在的会话。
    runtimeStore.create(createInput("s1"));
    runtime.submit("s1", { text: "你好", images: [] });

    await waitUntil(() => store?.get("s1")?.phase === "completed");
    assert.equal(calls, 0);
    assert.equal(store.get("s1")?.title, "标题");

    await runtime.stop("s1");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("总结返回前用户手动改名，总结结果不会覆盖", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = false;
    const { store: runtimeStore, runtime } = makeRuntime(dataDir, {
      titleSummarizer: async () => {
        started = true;
        await gate;
        return "agent 总结的标题";
      },
    });
    store = runtimeStore;
    runtimeStore.create({
      ...createInput("s1"),
      prompt: "修一下登录",
      title: PROVISIONAL_TITLE,
      titlePending: true,
    });
    runtime.submit("s1", { text: "修一下登录", images: [] });
    await waitUntil(() => started);

    runtimeStore.updateMeta("s1", { title: "我自己起的标题" });
    release();
    // 等后台总结跑完再断言；它应该因为 titlePending 已清除而放弃写入。
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(store.get("s1")?.title, "我自己起的标题");

    await runtime.stop("s1");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("主轮结束后残留的 running 子任务不会把新消息永久挂住", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
    });
    runtimeStore.create(createInput("s1"));
    runtime.submit("s1", { text: "第一轮", images: [] });
    await waitUntil(() => runtimeStore.get("s1")?.phase === "completed");
    // 模拟进程级残留：主轮已经 result，子任务却一直 running。它不会再补
    // result 来放行排队消息，所以新消息不能因为“看起来忙”而一直排队。
    runtimeStore.apply("s1", {
      type: "system",
      subtype: "task_started",
      uuid: "stale-task-start",
      task_id: "stale-task",
      task_type: "local_agent",
      description: "残留子任务",
    });
    assert.ok(runtimeStore.get("s1")?.subagents.some((item) => item.status === "running"));

    runtime.submit("s1", { text: "第二轮", images: [] });
    await waitUntil(
      () => (runtimeStore.get("s1")?.messages.filter((item) => item.role === "assistant").length ?? 0) >= 2,
      3000,
    );
    await runtime.stop("s1");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("还没启动的会话里，promotePrompt 把消息挪到最前面", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
    });
    runtimeStore.create(createInput("s1"));
    runtimeStore.create(createInput("s2"));
    // s1 占住唯一的并发槽，s2 的两条消息都留在 buffered 里。
    runtime.submit("s1", { text: "慢慢来", images: [] });
    await new Promise((resolve) => setImmediate(resolve));
    runtime.submit("s2", { text: "第一条", images: [] });
    runtime.submit("s2", { text: "第二条", images: [] });
    const before = runtime.queueSnapshot("s2");
    assert.deepEqual(before.map((item) => item.text), ["第一条", "第二条"]);
    assert.equal(runtime.promotePrompt("s2", before[1]!.id), true);
    assert.deepEqual(runtime.queueSnapshot("s2").map((item) => item.text), ["第二条", "第一条"]);
    assert.equal(runtime.promotePrompt("s2", "missing"), false);

    await runtime.stop("s1");
    await runtime.stop("s2");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("默认排队的消息在上一轮结束后自动开跑，不会被永久挂起", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const runtimeStore = new Store(dataDir);
    store = runtimeStore;
    const runtime = new Runtime(runtimeStore, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
    });
    runtimeStore.create(createInput("s1"));
    // 第一条是慢轮，第二条默认排队：要等 result 之后才被放行。
    runtime.submit("s1", { text: "慢慢来", images: [] });
    await new Promise((resolve) => setImmediate(resolve));
    runtime.submit("s1", { text: "排队第二条", images: [] });
    assert.equal(runtime.queueSnapshot("s1")[0]?.interjecting, undefined);

    await waitUntil(() => {
      const session = runtimeStore.get("s1");
      return !!session
        && session.phase === "completed"
        && runtime.queueSnapshot("s1").length === 0;
    }, 5000);

    const session = runtimeStore.get("s1");
    assert.equal(session?.phase, "completed");
    // 两轮都真的跑了（每轮 fake 都会写一条助理消息）。
    assert.ok((session?.messages.filter((item) => item.role === "assistant").length ?? 0) >= 2);
    await runtime.stop("s1");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("PromptQueue 背靠背取走两条 prompt 时，第二条 forkPoint 指向第一条 uuid", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create({ ...createInput("s1"), prompt: "第一问", sdkUuid: "sdk-u1" });
    store.addUserMessage("s1", "第二问", [], "sdk-u2");

    // 模拟真实 SDK 的 streaming input：两条 prompt 在一条 turn 内被连续取走。
    const queue = new PromptQueue(() => false);
    queue.push({ id: "p1", createdAt: new Date().toISOString(), text: "第一问", images: [], uuid: "sdk-u1" });
    queue.push({ id: "p2", createdAt: new Date().toISOString(), text: "第二问", images: [], uuid: "sdk-u2" });
    const iterator = queue.messages();
    for (let index = 0; index < 2; index += 1) {
      const next = await iterator.next();
      assert.equal(next.done, false);
      const value = next.value;
      if (!value) continue;
      store.apply("s1", {
        type: "user",
        uuid: value.uuid,
        parent_tool_use_id: null,
        message: { role: "user", content: value.message.content },
      });
    }
    await iterator.return?.(undefined);

    const users = store.get("s1")!.messages.filter((item) => item.role === "user");
    assert.equal(users[0]?.forkPoint, ROOT_FORK_POINT);
    assert.equal(users[1]?.forkPoint, "sdk-u1");

    await store.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

const roleTeam = {
  orchestrator: { providerId: "prov1", providerName: "服务商", model: "m-orch", effort: "high" as const },
  executor: { providerId: "prov1", providerName: "服务商", model: "m-exec", effort: "high" as const },
  subReviewer: { providerId: "prov1", providerName: "服务商", model: "m-sub", effort: "medium" as const },
  integrationReviewer: { providerId: "prov1", providerName: "服务商", model: "m-int", effort: "high" as const },
};

function makeRoleRuntime(
  store: Store,
  roleAgent: import("./role-agent.js").RoleAgent,
  providerKind?: import("./types.js").ProviderKind,
): Runtime {
  return new Runtime(store, {
    maxConcurrent: 2,
    fake: true,
    credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
    permission: () => "default",
    secrets: () => [],
    roleAgent,
    ...(providerKind ? { providerKindOf: () => providerKind } : {}),
  });
}

test("prl-role：编排拆分、逐单元开发-审核、最后集成审核", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "实现两个小改动"));
    const calls: string[] = [];
    const runtime = makeRoleRuntime(store, async (request) => {
      calls.push(`${request.role}:${request.preset ? "preset" : "custom"}`);
      if (request.role === "orchestrator") return { text: '["单元一","单元二"]', tools: [] };
      if (request.role === "executor") return { text: "完成本单元", tools: ["Edit"] };
      return { text: "没有阻塞性问题。\n\n结论：PASS", tools: [] };
    });

    store.prepareRoleRun("s1", roleTeam);
    runtime.startRoleRun("s1", roleTeam);
    await waitUntil(() => store!.require("s1").roleRun?.phase === "completed");

    const session = store.require("s1");
    assert.deepEqual(session.roleRun?.units.map((item) => [item.title, item.phase]), [
      ["单元一", "passed"],
      ["单元二", "passed"],
    ]);
    assert.equal(session.roleRun?.agreed, true);
    assert.equal(session.phase, "completed");
    assert.equal(session.lastResult, "success");
    assert.ok(session.workflow?.endedAt);
    assert.deepEqual(calls, [
      "executor:preset",
      "orchestrator:custom",
      "executor:preset",
      "sub-reviewer:custom",
      "executor:preset",
      "sub-reviewer:custom",
      "integration-reviewer:custom",
    ]);
    const messages = session.messages.filter((item) => item.roleRun);
    assert.deepEqual(
      messages.map((item) => item.roleRun?.kind),
      ["executor", "orchestrator", "executor", "sub-reviewer", "executor", "sub-reviewer", "integration-reviewer"],
    );
    // 第一条是编排前的只读探索简报，不是工作单元。
    assert.equal(messages[0]?.roleRun?.exploring, true);
    assert.equal(messages[0]?.roleRun?.unit, undefined);
    assert.deepEqual(messages[2]?.roleRun?.unit, { index: 1, title: "单元一" });
    assert.equal(messages.at(-1)?.roleRun?.integrating, true);
    assert.match(messages[1]?.speaker ?? "", /编排/);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：编排前先只读探索，编排提示词带上对话上下文和代码简报", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "先讨论开发计划：拆成 U1 和 U2"));
    store.addUserMessage("s1", "现在开始根据最新的开发计划推进");
    const calls: Array<{
      role: string;
      prompt: string;
      preset: boolean;
      permissionMode: string;
      tools?: string[];
    }> = [];
    const runtime = makeRoleRuntime(store, async (request) => {
      calls.push({
        role: request.role,
        prompt: request.prompt,
        preset: request.preset,
        permissionMode: request.permissionMode,
        ...(request.tools ? { tools: request.tools } : {}),
      });
      if (request.role === "executor" && request.prompt.includes("请先只读探索工作区")) {
        return { text: "代码简报：a.ts 第 10 行是校验入口。", tools: ["Read"] };
      }
      if (request.role === "orchestrator") return { text: '["单元一"]', tools: [] };
      if (request.role === "executor") return { text: "完成", tools: [] };
      return { text: "结论：PASS", tools: [] };
    }, "cursor");

    store.prepareRoleRun("s1", roleTeam);
    runtime.startRoleRun("s1", roleTeam);
    await waitUntil(() => store!.require("s1").roleRun?.phase === "completed");

    // 第一步是执行模型的只读探索，带上此前的对话（不含本轮触发消息）。
    const explore = calls[0]!;
    assert.equal(explore.role, "executor");
    assert.equal(explore.preset, true);
    assert.deepEqual(explore.tools, ["Read", "Grep", "Glob", "LS"]);
    // cursor 执行器按 permissionMode 传 --mode plan；只读探索不能跑在可写模式。
    assert.equal(explore.permissionMode, "plan");
    assert.match(explore.prompt, /先讨论开发计划/);
    // 本轮触发消息只作为「用户请求」出现一次，不在对话上下文里重复。
    assert.equal(explore.prompt.match(/现在开始根据最新的开发计划推进/g)?.length, 1);

    // 编排模型拿到对话上下文和探索简报，不再凭空拆分。
    const decompose = calls[1]!;
    assert.equal(decompose.role, "orchestrator");
    assert.match(decompose.prompt, /现在开始根据最新的开发计划推进/);
    assert.match(decompose.prompt, /先讨论开发计划/);
    assert.match(decompose.prompt, /a\.ts 第 10 行是校验入口/);

    const brief = store.require("s1").messages.filter((item) => item.roleRun?.exploring);
    assert.equal(brief.length, 1);
    assert.match(brief[0]?.text ?? "", /a\.ts 第 10 行是校验入口/);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：非 cursor 执行器的只读探索保持 default 模式", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "实现一个小改动"));
    const modes: string[] = [];
    const runtime = makeRoleRuntime(store, async (request) => {
      if (request.role === "executor" && request.prompt.includes("请先只读探索工作区")) {
        modes.push(request.permissionMode);
        return { text: "代码简报", tools: ["Read"] };
      }
      if (request.role === "orchestrator") return { text: '["单元一"]', tools: [] };
      if (request.role === "executor") return { text: "完成", tools: [] };
      return { text: "结论：PASS", tools: [] };
    }, "anthropic");
    store.prepareRoleRun("s1", roleTeam);
    runtime.startRoleRun("s1", roleTeam);
    await waitUntil(() => store!.require("s1").roleRun?.phase === "completed");
    // 只有 cursor 的本地 CLI 需要 plan 模式；Claude SDK 保持 default + 只读工具。
    assert.deepEqual(modes, ["default"]);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：审核先 CHANGES 后 PASS，修复轮带上问题原文", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "改一处校验"));
    const executorPrompts: string[] = [];
    let reviews = 0;
    let devRound = 0;
    const runtime = makeRoleRuntime(store, async (request) => {
      if (request.role === "orchestrator") return { text: '["单元一"]', tools: [] };
      if (request.role === "executor") {
        // 编排前的只读探索不算开发轮次。
        if (request.prompt.includes("请先只读探索工作区")) return { text: "代码简报：a.ts 有校验函数。", tools: [] };
        devRound += 1;
        executorPrompts.push(request.prompt);
        return { text: `第 ${devRound} 轮完成`, tools: [] };
      }
      if (request.role === "sub-reviewer") {
        reviews += 1;
        return reviews === 1
          ? { text: "- [阻塞] a.ts:10 缺少空值判断\n\n结论：CHANGES", tools: [] }
          : { text: "已修复。\n\n结论：PASS", tools: [] };
      }
      return { text: "结论：PASS", tools: [] };
    });

    store.prepareRoleRun("s1", roleTeam);
    runtime.startRoleRun("s1", roleTeam, 3);
    await waitUntil(() => store!.require("s1").roleRun?.phase === "completed");

    const unit = store.require("s1").roleRun?.units[0];
    assert.equal(unit?.phase, "passed");
    assert.equal(unit?.round, 2);
    assert.equal(devRound, 2);
    assert.equal(reviews, 2);
    assert.match(executorPrompts[1] ?? "", /a\.ts:10/);
    assert.match(executorPrompts[1] ?? "", /上一轮审核/);
    assert.equal(store.require("s1").roleRun?.agreed, true);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：审核一直不通过时达到上限标为需要关注", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "改一处校验"));
    let devCalls = 0;
    const runtime = makeRoleRuntime(store, async (request) => {
      if (request.role === "orchestrator") return { text: '["单元一"]', tools: [] };
      if (request.role === "executor") {
        if (request.prompt.includes("请先只读探索工作区")) return { text: "代码简报", tools: [] };
        devCalls += 1;
        return { text: "又改了一版", tools: [] };
      }
      if (request.role === "sub-reviewer") {
        return { text: "- [阻塞] 还有问题\n\n结论：CHANGES", tools: [] };
      }
      return { text: "整体仍有问题。\n\n结论：CHANGES", tools: [] };
    });

    store.prepareRoleRun("s1", roleTeam);
    runtime.startRoleRun("s1", roleTeam, 2);
    await waitUntil(() => store!.require("s1").roleRun?.phase === "completed");

    const session = store.require("s1");
    // 单元两轮都 CHANGES 后，集成审核第 1 轮仍 CHANGES，意见里没有可定位路径，
    // 保守回退把单元再派回修；回修按独立的 maxRounds 预算继续「开发 → 子审核」，
    // 子审核仍 CHANGES 时不会忽略结论，所以执行者总共被调用 2 + 2 = 4 次，
    // 最后按回修预算耗尽标为需要关注。
    assert.equal(devCalls, 4);
    assert.equal(session.roleRun?.units[0]?.phase, "needs_attention");
    assert.equal(session.roleRun?.units[0]?.verdict, "changes");
    assert.equal(session.roleRun?.agreed, false);
    assert.equal(session.roleRun?.phase, "completed");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：stop 中止正在执行的角色调用", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "改一处校验"));
    const runtime = makeRoleRuntime(store, async (request) => {
      if (request.role === "orchestrator") return { text: '["单元一"]', tools: [] };
      if (request.role === "executor") {
        if (request.prompt.includes("请先只读探索工作区")) return { text: "代码简报", tools: [] };
        request.onProgress?.({ toolName: "Edit" });
        await new Promise<void>((_, reject) => {
          if (request.signal.aborted) {
            reject(new Error("aborted"));
            return;
          }
          request.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      return { text: "结论：PASS", tools: [] };
    });

    store.prepareRoleRun("s1", roleTeam);
    runtime.startRoleRun("s1", roleTeam);
    await waitUntil(() => {
      const run = store!.require("s1").roleRun;
      return run?.activeRole === "executor" && run.activeUnit === 1 && run.activeTool === "Edit";
    });
    await within(runtime.stop("s1"), 3000);

    const session = store.require("s1");
    assert.equal(session.roleRun?.phase, "stopped");
    assert.equal(session.roleRun?.error, "已停止");
    assert.equal(session.roleRun?.activeRole, undefined);
    assert.equal(session.roleRun?.activeUnit, undefined);
    assert.equal(session.roleRun?.activeTool, undefined);
    assert.equal(session.roleRun?.integrating, undefined);
    assert.ok(session.workflow?.endedAt);
    assert.equal(session.lastResult, "stopped");
    assert.ok(session.roleRun?.endedAt);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：角色调用抛错时整场运行标为失败", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "改一处校验"));
    const runtime = makeRoleRuntime(store, async (request) => {
      if (request.role === "orchestrator") return { text: '["单元一"]', tools: [] };
      throw new Error("接口连接失败");
    });

    store.prepareRoleRun("s1", roleTeam);
    runtime.startRoleRun("s1", roleTeam);
    await waitUntil(() => {
      const phase = store!.require("s1").roleRun?.phase;
      return phase === "failed" || phase === "completed";
    });

    const session = store.require("s1");
    assert.equal(session.roleRun?.phase, "failed");
    assert.match(session.roleRun?.error ?? "", /接口连接失败/);
    assert.equal(session.lastResult, "error");
    assert.ok(session.workflow?.endedAt);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：审核没有裁定行时按未通过进入下一轮", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "改一处校验"));
    const executorPrompts: string[] = [];
    let reviews = 0;
    const runtime = makeRoleRuntime(store, async (request) => {
      if (request.role === "orchestrator") return { text: '["单元一"]', tools: [] };
      if (request.role === "executor") {
        if (request.prompt.includes("请先只读探索工作区")) return { text: "代码简报", tools: [] };
        executorPrompts.push(request.prompt);
        return { text: "改了一版", tools: [] };
      }
      if (request.role === "sub-reviewer") {
        reviews += 1;
        // 第一轮不写裁定行：按未通过处理，宁可多修一轮。
        return reviews === 1
          ? { text: "看起来没写结论，只是泛泛检查了一下。", tools: [] }
          : { text: "已确认。\n\n结论：PASS", tools: [] };
      }
      return { text: "结论：PASS", tools: [] };
    });

    store.prepareRoleRun("s1", roleTeam);
    runtime.startRoleRun("s1", roleTeam, 3);
    await waitUntil(() => store!.require("s1").roleRun?.phase === "completed");

    const unit = store.require("s1").roleRun?.units[0];
    assert.equal(reviews, 2);
    assert.equal(executorPrompts.length, 2);
    assert.match(executorPrompts[1] ?? "", /看起来没写结论/);
    assert.equal(unit?.phase, "passed");
    assert.equal(unit?.round, 2);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：编排/集成进度字段与每轮清理 activeTool", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "观察角色进度"));
    let orchestratorActive: string | undefined;
    let exploringAtRecon: boolean | undefined;
    let reconActiveTool: string | undefined;
    const toolAtExecutorEntry: Array<string | undefined> = [];
    let reviews = 0;
    let integration: import("./types.js").RoleRunState | undefined;
    const runtime = makeRoleRuntime(store, async (request) => {
      if (request.role === "orchestrator") {
        orchestratorActive = store!.require("s1").roleRun?.activeRole;
        return { text: '["单元一","单元二"]', tools: [] };
      }
      if (request.role === "executor") {
        if (request.prompt.includes("请先只读探索工作区")) {
          const run = store!.require("s1").roleRun;
          exploringAtRecon = run?.exploring;
          reconActiveTool = run?.activeTool;
          request.onProgress?.({ toolName: "Read" });
          return { text: "代码简报", tools: ["Read"] };
        }
        toolAtExecutorEntry.push(store!.require("s1").roleRun?.activeTool);
        request.onProgress?.({ toolName: "Edit" });
        return { text: "完成一轮", tools: ["Edit"] };
      }
      if (request.role === "sub-reviewer") {
        reviews += 1;
        // 每个单元都是先 CHANGES 再 PASS，最后一个单元实际跑满 2 轮。
        return reviews % 2 === 1
          ? { text: "- [阻塞] 还要改\n\n结论：CHANGES", tools: [] }
          : { text: "已修复。\n\n结论：PASS", tools: [] };
      }
      const current = store!.require("s1").roleRun;
      integration = current ? { ...current } : undefined;
      return { text: "整体通过。\n\n结论：PASS", tools: [] };
    });

    store.prepareRoleRun("s1", roleTeam);
    runtime.startRoleRun("s1", roleTeam, 3);
    await waitUntil(() => store!.require("s1").roleRun?.phase === "completed");

    assert.equal(exploringAtRecon, true);
    assert.equal(reconActiveTool, undefined);
    assert.equal(orchestratorActive, "orchestrator");
    // 每次进入新一轮执行时，上一轮的 activeTool 都已被清掉。
    assert.deepEqual(toolAtExecutorEntry, [undefined, undefined, undefined, undefined]);
    assert.equal(integration?.activeRole, "integration-reviewer");
    assert.equal(integration?.integrating, true);
    assert.equal(integration?.activeUnit, undefined);
    assert.equal(integration?.activeTool, undefined);
    // 集成审核按自己的轮次计数，首轮集成是第 1 轮，不再沿用最后一个单元的轮次。
    assert.equal(integration?.round, 1);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：集成 CHANGES 只派回受影响单元修复并重新集成", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "改两个文件"));
    const unit1Dev: string[] = [];
    const unit2Dev: string[] = [];
    let subReviews = 0;
    const integrationPrompts: string[] = [];
    const integrationProgress: Array<{
      round?: number;
      activeRole?: string;
      integrating?: boolean;
      activeUnit?: number;
    }> = [];
    const fixProgress: Array<{
      activeRole?: string;
      activeUnit?: number;
      round?: number;
      integrating?: boolean;
    }> = [];
    const runtime = makeRoleRuntime(store, async (request) => {
      if (request.role === "orchestrator") {
        return {
          text: JSON.stringify([
            { title: "单元一", files: ["src/one.ts"] },
            { title: "单元二", files: ["src/two.ts"] },
          ]),
          tools: [],
        };
      }
      if (request.role === "executor") {
        if (request.prompt.includes("请先只读探索工作区")) return { text: "代码简报", tools: [] };
        if (request.prompt.includes("第 1 个")) {
          unit1Dev.push(request.prompt);
          if (unit1Dev.length > 1) {
            const run = store!.require("s1").roleRun;
            fixProgress.push({
              activeRole: run?.activeRole,
              activeUnit: run?.activeUnit,
              round: run?.round,
              integrating: run?.integrating,
            });
          }
          return { text: `单元一第 ${unit1Dev.length} 次`, tools: [] };
        }
        unit2Dev.push(request.prompt);
        return { text: "单元二完成", tools: [] };
      }
      if (request.role === "sub-reviewer") {
        subReviews += 1;
        return { text: "没有阻塞。\n\n结论：PASS", tools: [] };
      }
      // integration-reviewer
      integrationPrompts.push(request.prompt);
      const run = store!.require("s1").roleRun;
      integrationProgress.push({
        round: run?.round,
        activeRole: run?.activeRole,
        integrating: run?.integrating,
        activeUnit: run?.activeUnit,
      });
      return integrationPrompts.length === 1
        ? { text: "- [阻塞] src/one.ts:1 集成后还需要修正\n\n结论：CHANGES", tools: [] }
        : { text: "整体通过。\n\n结论：PASS", tools: [] };
    });

    store.prepareRoleRun("s1", roleTeam);
    runtime.startRoleRun("s1", roleTeam, 3);
    await waitUntil(() => store!.require("s1").roleRun?.phase === "completed");

    const session = store.require("s1");
    assert.equal(session.roleRun?.agreed, true);
    // 只有单元一被派回修复一次；单元二不重复执行。
    assert.equal(unit1Dev.length, 2);
    assert.equal(unit2Dev.length, 1);
    assert.equal(subReviews, 3);
    assert.equal(integrationPrompts.length, 2);

    // 回修时执行者收到集成审核的问题原文。
    assert.match(unit1Dev[1] ?? "", /src\/one\.ts:1/);
    assert.match(unit1Dev[1] ?? "", /上一轮审核/);
    // 集成提示词带轮次，第二轮带上一轮问题。
    assert.match(integrationPrompts[0] ?? "", /这是第 1 轮集成审核/);
    assert.match(integrationPrompts[1] ?? "", /这是第 2 轮集成审核/);
    assert.match(integrationPrompts[1] ?? "", /上一轮集成审核提出的问题/);

    // 集成进度：两轮都是 integrating、指向集成审核，轮次依次递增。
    assert.deepEqual(integrationProgress, [
      { round: 1, activeRole: "integration-reviewer", integrating: true, activeUnit: undefined },
      { round: 2, activeRole: "integration-reviewer", integrating: true, activeUnit: undefined },
    ]);
    // 回修期间进度回到执行者并指向单元一。
    assert.deepEqual(fixProgress, [
      { activeRole: "executor", activeUnit: 1, round: 2, integrating: undefined },
    ]);

    // 消息轮次：单元一开发有第 1、2 轮，集成有第 1、2 轮。
    const roleMessages = session.messages.filter((item) => item.roleRun);
    const unit1DevelopRounds = roleMessages
      .filter((item) => item.roleRun?.kind === "executor" && item.roleRun?.unit?.index === 1)
      .map((item) => item.roleRun?.round);
    assert.deepEqual(unit1DevelopRounds, [1, 2]);
    const integrationMessageRounds = roleMessages
      .filter((item) => item.roleRun?.kind === "integration-reviewer")
      .map((item) => item.roleRun?.round);
    assert.deepEqual(integrationMessageRounds, [1, 2]);

    // 消息元数据只带 index/title，不把完整单元规格（files 等）持久化进 transcript。
    const unit1Message = roleMessages.find(
      (item) => item.roleRun?.kind === "executor" && item.roleRun?.unit?.index === 1,
    );
    assert.deepEqual(unit1Message?.roleRun?.unit, { index: 1, title: "单元一" });
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：集成意见路径不匹配任何单元时保守回修全部单元", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "改两个文件"));
    let unit1Dev = 0;
    let unit2Dev = 0;
    let subReviews = 0;
    let integrations = 0;
    const runtime = makeRoleRuntime(store, async (request) => {
      if (request.role === "orchestrator") {
        return {
          text: JSON.stringify([
            { title: "单元一", files: ["src/one.ts"] },
            { title: "单元二", files: ["src/two.ts"] },
          ]),
          tools: [],
        };
      }
      if (request.role === "executor") {
        if (request.prompt.includes("请先只读探索工作区")) return { text: "代码简报", tools: [] };
        if (request.prompt.includes("第 1 个")) {
          unit1Dev += 1;
          return { text: "单元一完成", tools: [] };
        }
        unit2Dev += 1;
        return { text: "单元二完成", tools: [] };
      }
      if (request.role === "sub-reviewer") {
        subReviews += 1;
        return { text: "没有阻塞。\n\n结论：PASS", tools: [] };
      }
      integrations += 1;
      return integrations === 1
        ? { text: "- [阻塞] elsewhere/unknown.ts:1 看不到归属\n\n结论：CHANGES", tools: [] }
        : { text: "整体通过。\n\n结论：PASS", tools: [] };
    });

    store.prepareRoleRun("s1", roleTeam);
    runtime.startRoleRun("s1", roleTeam, 3);
    await waitUntil(() => store!.require("s1").roleRun?.phase === "completed");

    const session = store.require("s1");
    assert.equal(session.roleRun?.agreed, true);
    // 没有单元匹配时两个单元都回修一次。
    assert.equal(unit1Dev, 2);
    assert.equal(unit2Dev, 2);
    assert.equal(subReviews, 4);
    assert.equal(integrations, 2);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：集成始终 CHANGES 时最多 maxRounds 轮后停止", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "改一处校验"));
    let devCalls = 0;
    let subReviews = 0;
    let integrations = 0;
    const runtime = makeRoleRuntime(store, async (request) => {
      if (request.role === "orchestrator") {
        return { text: JSON.stringify([{ title: "单元一", files: ["src/a.ts"] }]), tools: [] };
      }
      if (request.role === "executor") {
        if (request.prompt.includes("请先只读探索工作区")) return { text: "代码简报", tools: [] };
        devCalls += 1;
        return { text: "又改了一版", tools: [] };
      }
      if (request.role === "sub-reviewer") {
        subReviews += 1;
        return { text: "没有阻塞。\n\n结论：PASS", tools: [] };
      }
      integrations += 1;
      return { text: "- [阻塞] src/a.ts:1 仍然不对\n\n结论：CHANGES", tools: [] };
    });

    store.prepareRoleRun("s1", roleTeam);
    runtime.startRoleRun("s1", roleTeam, 2);
    await waitUntil(() => store!.require("s1").roleRun?.phase === "completed");

    const session = store.require("s1");
    assert.equal(session.roleRun?.phase, "completed");
    assert.equal(session.roleRun?.agreed, false);
    // 初始开发 1 次 + 第 1 轮集成 CHANGES 后的回修 1 次；第 2 轮达到上限不再回修。
    assert.equal(devCalls, 2);
    assert.equal(subReviews, 2);
    // 集成调用次数有界，等于 maxRounds。
    assert.equal(integrations, 2);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：回修轮子审核 CHANGES 后集成 PASS 时单元记为需要关注而不是停止", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "改一处校验"));
    let subReviews = 0;
    let integrations = 0;
    let devCalls = 0;
    const runtime = makeRoleRuntime(store, async (request) => {
      if (request.role === "orchestrator") {
        return { text: JSON.stringify([{ title: "单元一", files: ["src/a.ts"] }]), tools: [] };
      }
      if (request.role === "executor") {
        if (request.prompt.includes("请先只读探索工作区")) return { text: "代码简报", tools: [] };
        devCalls += 1;
        return { text: "改了一版", tools: [] };
      }
      if (request.role === "sub-reviewer") {
        subReviews += 1;
        return subReviews === 1
          ? { text: "通过。\n\n结论：PASS", tools: [] }
          : { text: "- [阻塞] src/a.ts:1 还有问题\n\n结论：CHANGES", tools: [] };
      }
      integrations += 1;
      return integrations === 1
        ? { text: "- [阻塞] src/a.ts:1 集成问题\n\n结论：CHANGES", tools: [] }
        : { text: "整体通过。\n\n结论：PASS", tools: [] };
    });

    store.prepareRoleRun("s1", roleTeam);
    runtime.startRoleRun("s1", roleTeam, 3);
    await waitUntil(() => store!.require("s1").roleRun?.phase === "completed");

    const session = store.require("s1");
    assert.equal(session.roleRun?.agreed, true);
    // 集成回修不再忽略子审核结论：子审核一直 CHANGES 时会用满回修预算
    // （单元已用 1 轮 + maxRounds 3 轮 = 4），执行者共被调用 4 次。
    assert.equal(devCalls, 4);
    assert.equal(integrations, 2);
    const unit = session.roleRun?.units[0];
    // 回修轮子审核 CHANGES 且回修预算耗尽：最终不能残留 running，也不能被
    // settleRoleRun 静默改成 stopped，而是按最后一次结论记为 needs_attention。
    assert.equal(unit?.round, 4);
    assert.equal(unit?.verdict, "changes");
    assert.equal(unit?.phase, "needs_attention");
    assert.notEqual(unit?.phase, "stopped");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：maxRounds 小于 1 时在入口夹到 1", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "改一处校验"));
    const runtime = makeRoleRuntime(store, async (request) => {
      if (request.role === "orchestrator") return { text: '["单元一"]', tools: [] };
      if (request.role === "executor") {
        if (request.prompt.includes("请先只读探索工作区")) return { text: "代码简报", tools: [] };
        return { text: "完成", tools: [] };
      }
      return { text: "结论：PASS", tools: [] };
    });

    store.prepareRoleRun("s1", roleTeam);
    runtime.startRoleRun("s1", roleTeam, 0);
    await waitUntil(() => store!.require("s1").roleRun?.phase === "completed");

    const session = store.require("s1");
    assert.equal(session.roleRun?.maxRounds, 1);
    assert.equal(session.roleRun?.agreed, true);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：普通轮次结束后空闲 query 仍占用时也能开始", async () => {
  const dataDir = tempDir();
  try {
    const { store, runtime } = makeRuntime(dataDir);
    store.create(createInput("s1", "普通请求"));
    runtime.submit("s1", { text: "普通请求", images: [] });
    // 一轮跑完后 streaming-input query 仍开着：active 为 true。
    await waitUntil(
      () => store.require("s1").phase === "completed" && runtime.isActive("s1"),
      3000,
    );

    store.prepareRoleRun("s1", roleTeam);
    await runtime.startRoleRun("s1", roleTeam);
    await waitUntil(() => store.require("s1").roleRun?.phase === "completed");

    const session = store.require("s1");
    assert.equal(session.roleRun?.phase, "completed");
    assert.equal(session.lastResult, "success");
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("workflowInstruction：prl-role 给出角色团队说明而不是 plan", () => {
  const text = workflowInstruction("prl-role");
  assert.match(text, /角色团队/);
  assert.match(text, /prl-role/);
  assert.doesNotMatch(text, /plan 工作流/);
});

test("prl-role：后台任务运行中不能开始角色团队", async () => {
  const dataDir = tempDir();
  try {
    const { store, runtime } = makeRuntime(dataDir);
    store.create(createInput("s1", "后台任务"));
    store.prepareRoleRun("s1", roleTeam);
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
      () => runtime.startRoleRun("s1", roleTeam),
      /对话正在运行/,
    );
    // 拒绝启动时不能把仍在跑的后台任务收成 stopped。
    assert.equal(store.require("s1").backgroundTasks?.[0]?.status, "running");
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：各角色 usage 按实际接口落进消息并计入用量报告", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 2,
      fake: true,
      credential: () => ({ apiKey: "k", baseUrl: "https://example.test" }),
      permission: () => "acceptEdits",
      secrets: () => [],
      roleAgent: async (request) => {
        if (request.role === "orchestrator") {
          return {
            text: `["单任务"]`,
            tools: [],
            usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
          };
        }
        if (request.role === "executor") {
          return {
            text: "已改完",
            tools: ["Edit"],
            usage: { input: 0, output: 1_000_000, cacheRead: 0, cacheWrite: 0 },
          };
        }
        return {
          text: "检查通过\n\n结论：PASS",
          tools: ["Read"],
          usage: { input: 500_000, output: 0, cacheRead: 0, cacheWrite: 0 },
        };
      },
    });
    store.create(createInput("s1", "记账测试"));
    const crossTeam = {
      orchestrator: { providerId: "prov-a", providerName: "接口 A", model: "m-a", effort: "high" as const },
      executor: { providerId: "prov-b", providerName: "接口 B", model: "m-b", effort: "high" as const },
      subReviewer: { providerId: "prov-c", providerName: "接口 C", model: "m-c", effort: "high" as const },
      integrationReviewer: { providerId: "prov-c", providerName: "接口 C", model: "m-c", effort: "high" as const },
    };
    store.prepareRoleRun("s1", crossTeam);
    await runtime.startRoleRun("s1", crossTeam);
    await waitUntil(() => store.require("s1").roleRun?.phase === "completed");

    const report = store.usageReport([
      { id: "prov-a", name: "接口 A", pricing: { input: 2 } },
      { id: "prov-b", name: "接口 B", pricing: { output: 5 } },
      { id: "prov-c", name: "接口 C", pricing: { input: 4 } },
    ]);
    // A: 1M*2=2; B: 两次（只读探索 + 开发）各 1M*5=5 => 10; C: (0.5M+0.5M)*4=4 => total 16
    assert.equal(report.totals.calls, 5);
    assert.ok(Math.abs(report.cost - 16) < 1e-9);
    const byId = new Map(report.byProvider.map((item) => [item.providerId, item]));
    assert.equal(byId.get("prov-a")?.totals.calls, 1);
    assert.equal(byId.get("prov-b")?.totals.calls, 2);
    assert.equal(byId.get("prov-c")?.totals.calls, 2);
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：并发已满时会先释放其它会话的空闲 query 再启动", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "k", baseUrl: "https://example.test" }),
      permission: () => "acceptEdits",
      secrets: () => [],
    });
    store.create(createInput("idle-s", "先跑一轮普通对话"));
    runtime.submit("idle-s", { text: "先跑一轮普通对话", images: [] });
    await waitUntil(() => store.require("idle-s").phase === "completed");
    assert.equal(runtime.isActive("idle-s"), true);

    store.create(createInput("role-s", "再跑角色团队"));
    store.prepareRoleRun("role-s", roleTeam);
    await runtime.startRoleRun("role-s", roleTeam);
    await waitUntil(() => store.require("role-s").roleRun?.phase === "completed");

    assert.equal(store.require("role-s").roleRun?.phase, "completed");
    assert.equal(runtime.isActive("idle-s"), false);
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：真实模式下工作目录不存在时直接拒绝启动", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 2,
      fake: false,
      credential: () => ({ apiKey: "k", baseUrl: "https://example.test" }),
      permission: () => "acceptEdits",
      secrets: () => [],
      roleAgent: async () => ({ text: "不应被调用", tools: [] }),
    });
    const missingDir = path.join(dataDir, "deleted-worktree");
    store.create({
      ...createInput("s-missing", "目录被删了"),
      cwd: missingDir,
      projectPath: missingDir,
    });
    store.prepareRoleRun("s-missing", roleTeam);

    await assert.rejects(
      () => runtime.startRoleRun("s-missing", roleTeam),
      /对话工作目录不存在或不可访问/,
    );
    assert.equal(store.require("s-missing").roleRun?.phase, "setup");
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：成功后触发标题总结", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    let summarized = false;
    const runtime = new Runtime(store, {
      maxConcurrent: 2,
      fake: true,
      credential: () => ({ apiKey: "k", baseUrl: "https://example.test" }),
      permission: () => "acceptEdits",
      secrets: () => [],
      titleSummarizer: async () => {
        summarized = true;
        return "总结后的标题";
      },
    });
    store.create({ ...createInput("s-title", "帮我做个功能"), titlePending: true });
    store.prepareRoleRun("s-title", roleTeam);
    await runtime.startRoleRun("s-title", roleTeam);
    await waitUntil(() => store.require("s-title").title === "总结后的标题");
    assert.equal(summarized, true);
    assert.equal(store.require("s-title").titlePending, undefined);
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：并发释放空闲槽期间同会话第二次 start 被启动锁拒绝", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "k", baseUrl: "https://example.test" }),
      permission: () => "acceptEdits",
      secrets: () => [],
    });
    store.create(createInput("idle-s", "先占一个空闲槽"));
    runtime.submit("idle-s", { text: "先占一个空闲槽", images: [] });
    await waitUntil(() => store.require("idle-s").phase === "completed");
    assert.equal(runtime.isActive("idle-s"), true);

    store.create(createInput("role-s", "并发启动测试"));
    store.prepareRoleRun("role-s", roleTeam);
    // 同一 tick 连发两次 start：第一个进入 await stop(idle-s)，第二个必须被启动锁挡住。
    const first = runtime.startRoleRun("role-s", roleTeam);
    const second = runtime.startRoleRun("role-s", roleTeam);
    const results = await Promise.allSettled([first, second]);
    assert.equal(results[0]?.status, "fulfilled");
    assert.equal(results[1]?.status, "rejected");
    assert.match(String(results[1]?.status === "rejected" ? results[1].reason : ""), /正在启动/);
    await waitUntil(() => store.require("role-s").roleRun?.phase === "completed");
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：目录不存在时不会先踢掉其它会话的空闲 query", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: false,
      credential: () => ({ apiKey: "k", baseUrl: "https://example.test" }),
      permission: () => "acceptEdits",
      secrets: () => [],
      roleAgent: async () => ({ text: "不应被调用", tools: [] }),
    });
    // 构造一个已占槽的空闲会话（用真实目录的 fake 风格不方便直接跑 SDK，直接测同会话前移校验）。
    const missingDir = path.join(dataDir, "deleted-dir");
    store.create({
      ...createInput("s-missing", "目录不存在"),
      cwd: missingDir,
      projectPath: missingDir,
    });
    store.prepareRoleRun("s-missing", roleTeam);
    let stopCalled = false;
    const origStop = runtime.stop.bind(runtime);
    runtime.stop = async (id: string) => {
      stopCalled = true;
      return origStop(id);
    };
    await assert.rejects(() => runtime.startRoleRun("s-missing", roleTeam), /对话工作目录不存在或不可访问/);
    assert.equal(stopCalled, false);
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});



test("repairForkPoints：回显缺失时按 transcript 补回 forkPoint，补全后不再重读", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: false,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
    });
    store.create({ ...createInput("s1", "第一问"), sdkUuid: "u1" });
    store.apply("s1", { type: "system", subtype: "init", uuid: "init-1", session_id: "sdk-1" });
    store.addUserMessage("s1", "第二问", [], "u2");
    let reads = 0;
    runtime.sdkSessionMessages = async () => {
      reads += 1;
      return [
        sdkMessage("user", "u1", "第一问"),
        sdkMessage("assistant", "a1", []),
        sdkMessage("user", "u2", "第二问"),
      ];
    };

    await runtime.repairForkPoints("s1");
    const messages = store.require("s1").messages;
    assert.equal(messages[0]?.forkPoint, ROOT_FORK_POINT);
    assert.equal(messages[1]?.forkPoint, "a1");

    // 已经补全：再次调用（例如每次打开会话）不再读 transcript。
    await runtime.repairForkPoints("s1");
    assert.equal(reads, 1);
    assert.equal(store.require("s1").messages[1]?.forkPoint, "a1");
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("repairForkPoints：transcript 里没有的消息保持原样，且同一状态不重复读", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: false,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
    });
    store.create({ ...createInput("s1", "第一问"), sdkUuid: "u1" });
    store.apply("s1", { type: "system", subtype: "init", uuid: "init-1", session_id: "sdk-1" });
    let reads = 0;
    runtime.sdkSessionMessages = async () => {
      reads += 1;
      return [
        sdkMessage("assistant", "a1", []),
      ];
    };

    await runtime.repairForkPoints("s1");
    assert.equal(store.require("s1").messages[0]?.forkPoint, undefined);
    await runtime.repairForkPoints("s1");
    assert.equal(reads, 1);
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("repairForkPoints：打开会话时的读失败不挡住轮次结束后的强制补全", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: false,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
    });
    store.create({ ...createInput("s1", "第一问"), sdkUuid: "u1" });
    store.apply("s1", { type: "system", subtype: "init", uuid: "init-1", session_id: "sdk-1" });
    // 新 SDK 会话的 transcript 还没落盘时打开会话会读失败。
    let reading = 0;
    runtime.sdkSessionMessages = async () => {
      reading += 1;
      if (reading === 1) throw new Error("找不到 SDK 会话 transcript");
      return [sdkMessage("user", "u1", "第一问")];
    };

    await runtime.repairForkPoints("s1");
    assert.equal(store.require("s1").messages[0]?.forkPoint, undefined);
    // 同一状态下的普通调用被失败指纹挡住，不再读文件。
    await runtime.repairForkPoints("s1");
    assert.equal(reading, 1);
    assert.equal(store.require("s1").messages[0]?.forkPoint, undefined);
    // 轮次结束/停止后的强制补全必须再读一次并补上。
    await runtime.repairForkPoints("s1", { force: true });
    assert.equal(store.require("s1").messages[0]?.forkPoint, ROOT_FORK_POINT);
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：rememberUnits 记住单元文件，filesForUnit 按序号取用", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
    });
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    store.setWorkflow("s1", "prl");
    const deps = primaryConsultDepsOf(runtime)("s1", new AbortController().signal);

    deps.rememberUnits?.([
      { index: 1, title: "登录", files: ["src/login.ts", "src/login.test.ts"] },
      { index: 2, title: "没有文件", files: [] },
    ]);
    assert.deepEqual(deps.filesForUnit?.(1), ["src/login.ts", "src/login.test.ts"]);
    // 空文件清单不记，避免用空路径过滤出「没有改动」。
    assert.equal(deps.filesForUnit?.(2), undefined);
    assert.equal(deps.filesForUnit?.(9), undefined);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

/** 建一个临时 git 仓库并配好提交身份；调用方负责删除 base。 */
function initGitRepo(): {
  base: string;
  cwd: string;
  git: (...args: string[]) => string;
} {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rc-runtime-git-"));
  const cwd = path.join(base, "work");
  fs.mkdirSync(cwd);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  execFileSync("git", ["init", "-q", "-b", "main", cwd], { encoding: "utf8" });
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  return { base, cwd, git };
}

function consultRuntime(store: Store): Runtime {
  return new Runtime(store, {
    maxConcurrent: 1,
    fake: true,
    credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
    permission: () => "default",
    secrets: () => [],
    providerExists: () => true,
    consultant: async () => "结论：PASS",
  });
}

test("primaryConsultDeps：decompose 记录起点 HEAD，已有基线不覆盖", async () => {
  const { base, cwd, git } = initGitRepo();
  try {
    fs.mkdirSync(path.join(cwd, "src"));
    fs.writeFileSync(path.join(cwd, "src", "a.ts"), "export const a = 1;\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    const initial = git("rev-parse", "HEAD").trim();

    const store = new Store(path.join(base, "data"));
    const runtime = consultRuntime(store);
    store.create({ ...createInput("s1"), cwd, git: true });
    store.setWorkflow("s1", "prl");
    const signal = new AbortController().signal;
    const deps = primaryConsultDepsOf(runtime)("s1", signal);
    const input = { kind: "decompose" as const, systemPrompt: "", prompt: "", signal };

    await deps.consult(input);
    assert.equal(store.require("s1").workflow?.baseCommit, initial);

    // 流程中途又提交一次：既有基线不能被覆盖成新的 HEAD。
    fs.writeFileSync(path.join(cwd, "src", "a.ts"), "export const a = 2;\n");
    git("add", "-A");
    git("commit", "-qm", "second");
    await deps.consult(input);
    assert.equal(store.require("s1").workflow?.baseCommit, initial);
    await store.flush();
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：工作流中途 git commit 后 review diff 仍包含该提交", async () => {
  const { base, cwd, git } = initGitRepo();
  try {
    fs.mkdirSync(path.join(cwd, "src"));
    fs.writeFileSync(path.join(cwd, "src", "a.ts"), "export const a = 1;\n");
    git("add", "-A");
    git("commit", "-qm", "init");

    const store = new Store(path.join(base, "data"));
    const runtime = consultRuntime(store);
    store.create({ ...createInput("s1"), cwd, git: true });
    store.setWorkflow("s1", "prl");
    const signal = new AbortController().signal;
    const deps = primaryConsultDepsOf(runtime)("s1", signal);
    await deps.consult({ kind: "decompose", systemPrompt: "", prompt: "", signal });

    // 执行者中途 commit，工作区重新变干净；只看 staged/unstaged 会读成「没有改动」。
    fs.writeFileSync(path.join(cwd, "src", "a.ts"), "export const a = 2;\n");
    git("add", "-A");
    git("commit", "-qm", "dev");
    assert.equal(git("status", "--porcelain").trim(), "");

    const committed = await deps.diff(["src/a.ts"]);
    const text = typeof committed === "string" ? committed : committed.text;
    assert.match(text, /export const a = 2/);
    assert.doesNotMatch(text, /（没有改动）/);
    await store.flush();
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("prl-role：启动记录 baseCommit，执行者中途 commit 后子审核 diff 可见", async () => {
  const { base, cwd } = initGitRepo();
  let store: Store | undefined;
  try {
    fs.mkdirSync(path.join(cwd, "src"));
    fs.writeFileSync(path.join(cwd, "src", "a.ts"), "export const a = 1;\n");
    execFileSync("git", ["-C", cwd, "add", "-A"], { encoding: "utf8" });
    execFileSync("git", ["-C", cwd, "commit", "-qm", "init"], { encoding: "utf8" });
    const initial = execFileSync("git", ["-C", cwd, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();

    store = new Store(path.join(base, "data"));
    store.create({ ...createInput("s1", "实现改动"), cwd, git: true });
    let subReviewPrompt = "";
    let committed = false;
    const runtime = makeRoleRuntime(store, async (request) => {
      if (request.role === "orchestrator") return { text: '["单元一"]', tools: [] };
      if (request.role === "executor") {
        // 探索调用带只读工具清单；开发调用不带 tools。
        if (request.tools) return { text: "代码简报", tools: ["Read"] };
        if (!committed) {
          committed = true;
          fs.writeFileSync(path.join(cwd, "src", "a.ts"), "export const a = 2;\n");
          execFileSync("git", ["-C", cwd, "add", "-A"], { encoding: "utf8" });
          execFileSync("git", ["-C", cwd, "commit", "-qm", "dev"], { encoding: "utf8" });
        }
        return { text: "完成", tools: ["Edit"] };
      }
      if (request.role === "sub-reviewer") {
        subReviewPrompt = request.prompt;
        return { text: "没有阻塞性问题。\n\n结论：PASS", tools: [] };
      }
      return { text: "结论：PASS", tools: [] };
    });

    store.prepareRoleRun("s1", roleTeam);
    runtime.startRoleRun("s1", roleTeam);
    await waitUntil(() => store!.require("s1").roleRun?.phase === "completed");

    assert.equal(store.require("s1").workflow?.baseCommit, initial);
    // 子审核的 diff 以起点 HEAD 为基线，执行者已提交的改动仍能看到。
    assert.match(subReviewPrompt, /export const a = 2/);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：nextReviewRound 按工作流/评审类型/单元递增，新工作流重置", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = consultRuntime(store);
    store.create(createInput("s1", "prl"));
    store.setWorkflow("s1", "prl");
    type RoundResult = number | { round: number; token?: string; limit?: number };
    type WithRounds = PrimaryConsultDeps & {
      nextReviewRound: (input: {
        kind: "review_unit" | "review_integration";
        unitIndex?: number;
      }) => RoundResult;
    };
    const roundOf = (value: RoundResult) =>
      typeof value === "number" ? value : value.round;
    const tokenOf = (value: RoundResult) =>
      typeof value === "number" ? undefined : value.token;
    const signal = new AbortController().signal;
    const deps = primaryConsultDepsOf(runtime)("s1", signal) as WithRounds;

    const unit1First = deps.nextReviewRound({ kind: "review_unit", unitIndex: 1 });
    const unit1Second = deps.nextReviewRound({ kind: "review_unit", unitIndex: 1 });
    const unit2First = deps.nextReviewRound({ kind: "review_unit", unitIndex: 2 });
    const integrationFirst = deps.nextReviewRound({ kind: "review_integration" });
    const integrationSecond = deps.nextReviewRound({ kind: "review_integration" });
    assert.equal(roundOf(unit1First), 1);
    assert.equal(roundOf(unit1Second), 2);
    assert.equal(roundOf(unit2First), 1);
    assert.equal(roundOf(integrationFirst), 1);
    assert.equal(roundOf(integrationSecond), 2);
    // 只预留不落盘：失败/中止不会永久吃掉轮次。
    assert.equal(store.require("s1").workflow?.prl?.rounds, undefined);

    // 拿到有效评审结果后才提交轮次。
    const commit = (
      unit: { index: number; title: string } | undefined,
      round: number,
      token: string | undefined,
    ) => deps.recordReview({
      text: "结论：PASS",
      toolName: "评审",
      ...(unit ? { unit } : { integration: true }),
      round,
      verdict: "pass",
      ...(token ? { token } : {}),
    });
    commit({ index: 1, title: "单元一" }, roundOf(unit1Second), tokenOf(unit1Second));
    commit({ index: 2, title: "单元二" }, roundOf(unit2First), tokenOf(unit2First));
    commit(undefined, roundOf(integrationSecond), tokenOf(integrationSecond));
    assert.deepEqual(store.require("s1").workflow?.prl?.rounds, {
      "review_unit:1": 2,
      "review_unit:2": 1,
      review_integration: 2,
    });

    // 新一轮 prl（startedAt 变化）从 1 重新计数。中间让出 1ms，避免
    // stop 和 setWorkflow 落在同一毫秒、生成相同的 startedAt。
    store.stop("s1", "测试结束");
    await new Promise((resolve) => setTimeout(resolve, 2));
    store.setWorkflow("s1", "prl");
    const next = primaryConsultDepsOf(runtime)("s1", signal) as WithRounds;
    assert.equal(roundOf(next.nextReviewRound({ kind: "review_unit", unitIndex: 1 })), 1);
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：nextPlanCall 按工作流累计并落盘，超限后拒绝，新一轮重置", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    const runtime = consultRuntime(store);
    store.create(createInput("s1", "plan"));
    store.setWorkflow("s1", "plan");
    type PlanCallResult = number | { count: number; limit?: number };
    type WithPlanCalls = PrimaryConsultDeps & {
      nextPlanCall: (input: { kind: "decompose" | "plan" }) => PlanCallResult;
    };
    const countOf = (value: PlanCallResult) =>
      typeof value === "number" ? value : value.count;
    const signal = new AbortController().signal;
    const deps = primaryConsultDepsOf(runtime)("s1", signal) as WithPlanCalls;

    // 每次调用立即计数并落到 workflow.plan.planCalls。
    for (let expected = 1; expected <= MAX_PRL_PLAN_CALLS; expected += 1) {
      assert.equal(countOf(deps.nextPlanCall({ kind: "plan" })), expected);
    }
    assert.equal(store.require("s1").workflow?.plan?.planCalls, MAX_PRL_PLAN_CALLS);
    // 超限调用返回超限值，但不再把计数写大。
    assert.equal(countOf(deps.nextPlanCall({ kind: "decompose" })), MAX_PRL_PLAN_CALLS + 1);
    assert.equal(store.require("s1").workflow?.plan?.planCalls, MAX_PRL_PLAN_CALLS);

    // 重启后计数仍在：清空预算只能靠开新一轮工作流，不能靠重载。
    await store.flush();
    const reloaded = new Store(dataDir);
    const reloadedDeps = primaryConsultDepsOf(consultRuntime(reloaded))(
      "s1",
      signal,
    ) as WithPlanCalls;
    assert.equal(countOf(reloadedDeps.nextPlanCall({ kind: "plan" })), MAX_PRL_PLAN_CALLS + 1);

    // 新一轮 plan（startedAt 变化）从 1 重新计数。中间让出 1ms，避免 stop 和
    // setWorkflow 落在同一毫秒、生成相同的 startedAt。
    reloaded.stop("s1", "测试结束");
    await new Promise((resolve) => setTimeout(resolve, 2));
    reloaded.setWorkflow("s1", "plan");
    const next = primaryConsultDepsOf(consultRuntime(reloaded))(
      "s1",
      signal,
    ) as WithPlanCalls;
    assert.equal(countOf(next.nextPlanCall({ kind: "plan" })), 1);
    await reloaded.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：plan 轮次按首稿+5 轮修订预留，recordPlan 提交，失败回退", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = consultRuntime(store);
    store.create(createInput("s1", "plan"));
    store.setWorkflow("s1", "plan");
    const deps = primaryConsultDepsOf(runtime)("s1", new AbortController().signal);
    const planRound = () => deps.nextPlanRound?.();
    assert.ok(deps.beginPlan);
    assert.ok(planRound);

    // 首稿：beginPlan 发令牌，nextPlanRound 把在途调用算进预留。
    const firstToken = deps.beginPlan!("plan");
    assert.ok(firstToken);
    assert.deepEqual(planRound(), { round: 1, limit: MAX_PLAN_ROUNDS });
    deps.recordPlan({ text: "首稿", token: firstToken, round: 1 });
    assert.equal(store.require("s1").workflow?.plan?.rounds?.plan, 1);

    // 失败/中止：释放令牌即回退预留，不提交轮次，修订预算不被吃掉。
    const failedToken = deps.beginPlan!("plan");
    assert.ok(failedToken);
    assert.deepEqual(planRound(), { round: 2, limit: MAX_PLAN_ROUNDS });
    deps.releasePlanToken?.(failedToken);
    assert.deepEqual(planRound(), { round: 2, limit: MAX_PLAN_ROUNDS });

    // 连续成功修订到第 6 次（首稿 + 5 轮修订）；第 7 次越过上限。
    for (let round = 2; round <= MAX_PLAN_ROUNDS; round += 1) {
      const token = deps.beginPlan!("plan");
      assert.ok(token);
      assert.deepEqual(planRound(), { round, limit: MAX_PLAN_ROUNDS });
      deps.recordPlan({ text: `修订 ${round}`, token, round });
    }
    assert.equal(store.require("s1").workflow?.plan?.rounds?.plan, MAX_PLAN_ROUNDS);
    const overflowToken = deps.beginPlan!("plan");
    assert.ok(overflowToken);
    assert.deepEqual(planRound(), {
      round: MAX_PLAN_ROUNDS + 1,
      limit: MAX_PLAN_ROUNDS,
    });
    deps.releasePlanToken?.(overflowToken);
    await store.flush();

    // plan 轮次随 workflow 状态持久化；重启后仍保留已用次数。
    const reloaded = new Store(dataDir);
    try {
      assert.equal(
        reloaded.require("s1").workflow?.plan?.rounds?.plan,
        MAX_PLAN_ROUNDS,
      );
    } finally {
      await reloaded.flush();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：评审失败释放预留轮次，不永久吃掉评审预算", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = consultRuntime(store);
    store.create(createInput("s1", "prl"));
    store.setWorkflow("s1", "prl");
    type RoundResult = number | { round: number; token?: string; limit?: number };
    type WithRounds = PrimaryConsultDeps & {
      nextReviewRound: (input: {
        kind: "review_unit" | "review_integration";
        unitIndex?: number;
      }) => RoundResult;
    };
    const deps = primaryConsultDepsOf(runtime)(
      "s1",
      new AbortController().signal,
    ) as WithRounds;
    const roundOf = (value: RoundResult) =>
      typeof value === "number" ? value : value.round;
    const tokenOf = (value: RoundResult) =>
      typeof value === "number" ? undefined : value.token;

    const first = deps.nextReviewRound({ kind: "review_unit", unitIndex: 1 });
    assert.equal(roundOf(first), 1);
    const token = tokenOf(first);
    assert.ok(token);
    // 偶发网络错误/限流：失败记录消费令牌，但轮次不提交。
    deps.recordFailure({
      kind: "review_unit",
      text: "网络超时",
      unit: { index: 1, title: "单元一" },
      round: 1,
      token,
    });
    assert.equal(store.require("s1").workflow?.prl?.rounds, undefined);
    const retry = deps.nextReviewRound({ kind: "review_unit", unitIndex: 1 });
    assert.equal(roundOf(retry), 1, "失败后重试仍应从第 1 轮开始");
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：集成退回给单元追加预算，第 5 轮后仍能复审", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = consultRuntime(store);
    store.create(createInput("s1", "prl"));
    store.setWorkflow("s1", "prl");
    type RoundResult = number | { round: number; token?: string; limit?: number };
    type WithRounds = PrimaryConsultDeps & {
      nextReviewRound: (input: {
        kind: "review_unit" | "review_integration";
        unitIndex?: number;
      }) => RoundResult;
    };
    const deps = primaryConsultDepsOf(runtime)(
      "s1",
      new AbortController().signal,
    ) as WithRounds;
    const roundOf = (value: RoundResult) =>
      typeof value === "number" ? value : value.round;
    const tokenOf = (value: RoundResult) =>
      typeof value === "number" ? undefined : value.token;
    deps.rememberUnits!([{ index: 1, title: "登录", files: ["src/a.ts"] }]);

    // 单元先用满 5 轮。
    for (let round = 1; round <= 5; round += 1) {
      const planned = deps.nextReviewRound({ kind: "review_unit", unitIndex: 1 });
      assert.equal(roundOf(planned), round);
      deps.recordReview({
        text: "结论：PASS",
        toolName: "单元 1 · 登录",
        unit: { index: 1, title: "登录" },
        round,
        verdict: "pass",
        ...(tokenOf(planned) ? { token: tokenOf(planned) } : {}),
      });
    }
    // 没有集成退回时第 6 轮直接越界。
    const rejected = deps.nextReviewRound({ kind: "review_unit", unitIndex: 1 });
    assert.equal(roundOf(rejected), 6);
    assert.equal(tokenOf(rejected), undefined);

    // 集成评审退回，阻塞项定位到单元 1。
    const integration = deps.nextReviewRound({ kind: "review_integration" });
    deps.recordReview({
      text: "- [阻塞] src/a.ts:1 还要改\n\n结论：CHANGES",
      toolName: "集成 diff",
      integration: true,
      round: 1,
      verdict: "changes",
      ...(tokenOf(integration) ? { token: tokenOf(integration) } : {}),
    });
    assert.deepEqual(store.require("s1").workflow?.prl?.stale, ["1"]);
    assert.equal(
      store.require("s1").workflow?.prl?.allowance?.["review_unit:1"],
      5,
    );

    // 复审直接走 runPrimaryConsult：服务端会分配第 6 轮，且预算已放宽，
    // 不会再报“最多 5 轮”。
    const result = await runPrimaryConsult(
      { kind: "review_unit", unitIndex: 1, unitTitle: "登录", round: 1 },
      deps,
    );
    assert.equal(result.isError, undefined);
    assert.match(result.text, /第 6 轮/);
    // 第 6 轮成功提交后继续保留放宽后的上限（5 + 5 = 10）。
    const after = deps.nextReviewRound({ kind: "review_unit", unitIndex: 1 });
    assert.equal(roundOf(after), 7);
    assert.equal(typeof after === "number" ? undefined : after.limit, 10);
    await store.flush();

    // 追加预算和已用轮次随会话状态保存；服务重启后工作流会落定，
    // 新一轮 prl 使用新的状态，这里只验证持久化本身不丢字段。
    const reloaded = new Store(dataDir);
    try {
      assert.equal(
        reloaded.require("s1").workflow?.prl?.allowance?.["review_unit:1"],
        5,
      );
      assert.equal(
        reloaded.require("s1").workflow?.prl?.rounds?.["review_unit:1"],
        6,
      );
    } finally {
      await reloaded.flush();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：单元文件清单持久化，会话重载后仍可取到", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  let reloaded: Store | undefined;
  try {
    store = new Store(dataDir);
    const runtime = consultRuntime(store);
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    store.setWorkflow("s1", "prl");
    const signal = new AbortController().signal;
    const deps = primaryConsultDepsOf(runtime)("s1", signal);
    deps.rememberUnits?.([
      { index: 1, title: "登录", files: ["./src/login.ts", "src/login.test.ts"] },
    ]);
    assert.deepEqual(deps.filesForUnit?.(1), ["src/login.ts", "src/login.test.ts"]);
    await store.flush();

    reloaded = new Store(dataDir);
    assert.deepEqual(reloaded.require("s1").workflow?.prl?.units, {
      "1": ["src/login.ts", "src/login.test.ts"],
    });
    const reloadedRuntime = consultRuntime(reloaded);
    const reloadedDeps = primaryConsultDepsOf(reloadedRuntime)("s1", signal);
    assert.deepEqual(reloadedDeps.filesForUnit?.(1), ["src/login.ts", "src/login.test.ts"]);
    await reloaded.flush();
  } finally {
    await reloaded?.flush().catch(() => undefined);
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：review_unit 连续传 round=1 时第 6 次被拒", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = consultRuntime(store);
    store.create({
      ...createInput("s1"),
      executor: { providerId: "exec1", providerName: "执行接口", model: "exec-model" },
    });
    store.setWorkflow("s1", "prl");
    const signal = new AbortController().signal;
    type WithRounds = PrimaryConsultDeps & {
      nextReviewRound: (input: {
        kind: "review_unit" | "review_integration";
        unitIndex?: number;
      }) => number;
    };

    // 探测并行单元是否已把 nextReviewRound 接入 prl-consult：让它直接返回
    // 第 6 轮，接入后首次调用就会被上限拒绝。
    let roundCalls = 0;
    const probeDeps: WithRounds = {
      active: () => true,
      request: () => "需求",
      diff: async () => "",
      consult: async () => ({ text: "结论：PASS" }),
      recordPlan: () => {},
      recordReview: () => {},
      recordFailure: () => {},
      noteOutput: () => {},
      signal,
      nextReviewRound: () => {
        roundCalls += 1;
        return 6;
      },
    };
    const probe = await runPrimaryConsult(
      { kind: "review_unit", unitIndex: 1, unitTitle: "登录", round: 1 },
      probeDeps,
    );
    assert.ok(roundCalls > 0, "prl-consult 未接入 nextReviewRound，轮次上限失效");
    assert.equal(probe.isError, true);

    const deps = primaryConsultDepsOf(runtime)("s1", signal) as WithRounds;
    deps.rememberUnits!([{ index: 1, title: "登录", files: [] }]);
    const args = { kind: "review_unit" as const, unitIndex: 1, unitTitle: "登录", round: 1 };
    for (let index = 1; index <= 5; index += 1) {
      const result = await runPrimaryConsult(args, deps);
      assert.equal(result.isError, undefined, `第 ${index} 次应通过`);
    }
    const sixth = await runPrimaryConsult(args, deps);
    assert.equal(sixth.isError, true);
    assert.match(sixth.text, /最多 5 轮/);
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：consult 工具结果回传清单外改动路径", async () => {
  const { base, cwd, git } = initGitRepo();
  try {
    fs.mkdirSync(path.join(cwd, "src"));
    fs.writeFileSync(path.join(cwd, "src", "owned.ts"), "export const a = 1;\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    fs.writeFileSync(path.join(cwd, "src", "owned.ts"), "export const a = 2;\n");
    fs.writeFileSync(path.join(cwd, "src", "extra.ts"), "export const b = 1;\n");
    fs.writeFileSync(path.join(cwd, "outside.ts"), "export const c = 1;\n");

    const store = new Store(path.join(base, "data"));
    const runtime = consultRuntime(store);
    store.create({ ...createInput("s1"), cwd, git: true });
    store.setWorkflow("s1", "prl");
    const signal = new AbortController().signal;
    const deps = primaryConsultDepsOf(runtime)("s1", signal);
    deps.rememberUnits!([{ index: 1, title: "登录", files: ["src/owned.ts"] }]);

    const result = await runPrimaryConsult(
      { kind: "review_unit", unitIndex: 1, unitTitle: "登录", files: ["src/owned.ts"], round: 1 },
      deps,
    );
    assert.equal(result.isError, undefined);
    assert.match(result.text, /【未列入本单元但有改动的文件（仅路径）】/);
    assert.match(result.text, /src\/extra\.ts/);
    assert.match(result.text, /outside\.ts/);
    assert.doesNotMatch(result.text, /src\/owned\.ts/);
    // 附加段落不能破坏末行结论解析。
    assert.match(result.text, /【判定】PASS/);
    await store.flush();
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：baseCommit 基线后执行者提交的清单外文件仍回传", async () => {
  const { base, cwd, git } = initGitRepo();
  try {
    fs.mkdirSync(path.join(cwd, "src"));
    fs.writeFileSync(path.join(cwd, "src", "a.ts"), "export const a = 1;\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    const baseCommit = git("rev-parse", "HEAD").trim();

    // 基线之后：修改本单元文件、修改并提交清单外的 b.ts、再留一个未跟踪的 c.ts。
    fs.writeFileSync(path.join(cwd, "src", "a.ts"), "export const a = 2;\n");
    fs.writeFileSync(path.join(cwd, "src", "b.ts"), "export const b = 1;\n");
    git("add", "src/b.ts");
    git("commit", "-qm", "add b");
    fs.writeFileSync(path.join(cwd, "src", "c.ts"), "export const c = 1;\n");
    // 工作区里已经看不到 b.ts 的未提交改动（已 commit），只能靠基线发现。
    assert.equal(git("status", "--porcelain", "src/b.ts").trim(), "");

    let prompt = "";
    const store = new Store(path.join(base, "data"));
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
      consultant: async (request) => {
        prompt = request.prompt;
        return "结论：PASS";
      },
    });
    store.create({ ...createInput("s1"), cwd, git: true });
    store.setWorkflow("s1", "prl");
    store.patchWorkflow("s1", { baseCommit });
    const signal = new AbortController().signal;
    const deps = primaryConsultDepsOf(runtime)("s1", signal);
    deps.rememberUnits!([{ index: 1, title: "登录", files: ["src/a.ts"] }]);

    const result = await runPrimaryConsult(
      { kind: "review_unit", unitIndex: 1, unitTitle: "登录", files: ["src/a.ts"], round: 1 },
      deps,
    );
    assert.equal(result.isError, undefined);

    // 主模型 prompt 的清单外提示包含已提交的 b.ts 和未跟踪的 c.ts。
    const hintStart = prompt.indexOf("【未列入本单元但有改动的文件");
    assert.ok(hintStart >= 0, "主模型 prompt 缺少清单外改动提示");
    const hint = prompt.slice(hintStart);
    assert.match(hint, /src\/b\.ts/);
    assert.match(hint, /src\/c\.ts/);
    assert.doesNotMatch(hint, /src\/a\.ts/);

    // 工具结果同样回传，执行模型能据此补齐 files。
    assert.match(result.text, /【未列入本单元但有改动的文件（仅路径）】/);
    assert.match(result.text, /src\/b\.ts/);
    assert.match(result.text, /src\/c\.ts/);
    assert.doesNotMatch(result.text, /src\/a\.ts/);
    assert.match(result.text, /【判定】PASS/);
    await store.flush();
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：baseCommit 模式下未跟踪新目录展开成文件、不误报目录", async () => {
  const { base, cwd, git } = initGitRepo();
  try {
    fs.mkdirSync(path.join(cwd, "src"));
    fs.writeFileSync(path.join(cwd, "src", "a.ts"), "export const a = 1;\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    const baseCommit = git("rev-parse", "HEAD").trim();

    // 两个完全未跟踪的新目录：一个属于本单元，一个不属于。
    fs.mkdirSync(path.join(cwd, "src", "feature"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "src", "feature", "new.ts"), "export const n = 1;\n");
    fs.mkdirSync(path.join(cwd, "src", "other"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "src", "other", "extra.ts"), "export const e = 1;\n");

    let prompt = "";
    const store = new Store(path.join(base, "data"));
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
      consultant: async (request) => {
        prompt = request.prompt;
        return "结论：PASS";
      },
    });
    store.create({ ...createInput("s1"), cwd, git: true });
    store.setWorkflow("s1", "prl");
    store.patchWorkflow("s1", { baseCommit });
    const signal = new AbortController().signal;
    const deps = primaryConsultDepsOf(runtime)("s1", signal);
    deps.rememberUnits!([{ index: 1, title: "登录", files: ["src/a.ts", "src/feature/new.ts"] }]);

    const result = await runPrimaryConsult(
      {
        kind: "review_unit",
        unitIndex: 1,
        unitTitle: "登录",
        files: ["src/a.ts", "src/feature/new.ts"],
        round: 1,
      },
      deps,
    );
    assert.equal(result.isError, undefined);

    const hintStart = prompt.indexOf("【未列入本单元但有改动的文件");
    assert.ok(hintStart >= 0, "缺少清单外改动提示");
    const hint = prompt.slice(hintStart);
    // 清单外的真实文件要出现；本单元目录内的文件不能被误报成目录 `src/feature`。
    assert.match(hint, /src\/other\/extra\.ts/);
    assert.doesNotMatch(hint, /src\/feature/);

    const resultHintStart = result.text.indexOf("【未列入本单元但有改动的文件");
    assert.ok(resultHintStart >= 0, "工具结果缺少清单外改动提示");
    const resultHint = result.text.slice(resultHintStart);
    assert.match(resultHint, /src\/other\/extra\.ts/);
    assert.doesNotMatch(resultHint, /src\/feature/);
    await store.flush();
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：清单外改动追加不改变 PASS / CHANGES_REQUESTED 判定", async () => {
  const { base, cwd, git } = initGitRepo();
  try {
    fs.mkdirSync(path.join(cwd, "src"));
    fs.writeFileSync(path.join(cwd, "src", "owned.ts"), "export const a = 1;\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    fs.writeFileSync(path.join(cwd, "src", "owned.ts"), "export const a = 2;\n");
    fs.writeFileSync(path.join(cwd, "src", "extra.ts"), "export const b = 1;\n");

    const store = new Store(path.join(base, "data"));
    let reply = "";
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
      consultant: async () => reply,
    });
    store.create({ ...createInput("s1"), cwd, git: true });
    store.setWorkflow("s1", "prl");
    const signal = new AbortController().signal;
    const deps = primaryConsultDepsOf(runtime)("s1", signal);
    deps.rememberUnits!([{ index: 1, title: "登录", files: ["src/owned.ts"] }]);

    const cases: Array<[string, RegExp]> = [
      // 模型用 **---** / `---` 这类分隔线收尾：parsePrlVerdict 会剥壳后跳过，
      // 追加提示必须同样识别并插在结论行之前。
      ["没有阻塞性问题。\n\n结论：PASS\n\n**---**", /【判定】PASS/],
      ["没有阻塞性问题。\n\n结论：PASS\n\n`---`", /【判定】PASS/],
      ["需要修改。\n\n结论：CHANGES_REQUESTED\n\n**---**", /【判定】CHANGES_REQUESTED/],
      // 结论值两侧加粗、句末标点：判定与插入位置必须共用同一份正则。
      ["没有阻塞性问题。\n\n结论：**PASS**", /【判定】PASS/],
      ["没有阻塞性问题。\n\n结论：PASS。", /【判定】PASS/],
    ];
    for (const [text, expected] of cases) {
      reply = text;
      const result = await runPrimaryConsult(
        { kind: "review_unit", unitIndex: 1, unitTitle: "登录", files: ["src/owned.ts"], round: 1 },
        deps,
      );
      assert.equal(result.isError, undefined);
      assert.match(result.text, /【未列入本单元但有改动的文件（仅路径）】/);
      assert.match(result.text, expected);
      assert.doesNotMatch(result.text, /【判定】UNKNOWN/);
    }
    await store.flush();
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：旧 decompose 晚到时不写入新工作流的单元清单", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    let consulted = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
      consultant: async () => {
        consulted = true;
        await gate;
        return "[]";
      },
    });
    store.create(createInput("s1", "prl"));
    store.setWorkflow("s1", "prl");
    const signal = new AbortController().signal;
    const deps = primaryConsultDepsOf(runtime)("s1", signal);
    // 旧调用发起时取 plan 令牌，模拟真实 decompose 的 per-call 令牌。
    // 一个留给晚到的成功结果，一个留给晚到的失败记录。
    const oldPlanToken = deps.beginPlan?.("decompose");
    const oldFailToken = deps.beginPlan?.("decompose");
    assert.ok(oldPlanToken);
    assert.ok(oldFailToken);

    const pending = deps.consult({
      kind: "decompose",
      systemPrompt: "",
      prompt: "",
      signal,
    });
    await waitUntil(() => consulted);
    // 模型调用期间用户 stop 并开了新一轮 prl。
    store.stop("s1", "用户停止");
    store.setWorkflow("s1", "prl");
    const newStartedAt = store.require("s1").workflow?.startedAt;
    release();
    await pending;

    // 旧拆解清单在 await 之后才交回，必须被丢弃，不能写进新一轮。
    deps.rememberUnits?.(
      [{ index: 1, title: "旧单元", files: ["src/old.ts"] }],
      oldPlanToken,
    );
    assert.equal(store.require("s1").workflow?.startedAt, newStartedAt);
    assert.equal(store.require("s1").workflow?.prl?.units, undefined);
    assert.equal(deps.filesForUnit?.(1), undefined);
    // 同一份晚到的拆解也不能追加成新一轮的计划。
    const beforePlan = store.require("s1").messages.length;
    deps.recordPlan({ text: "旧计划", token: oldPlanToken });
    assert.equal(store.require("s1").messages.length, beforePlan);
    assert.equal(
      store.require("s1").messages.some((item) => item.kind === "plan"),
      false,
    );
    // 旧 decompose 晚到的失败同样要按 plan 令牌丢弃，不能写进新一轮对话。
    const beforeFailure = store.require("s1").messages.length;
    deps.recordFailure?.({ kind: "decompose", text: "旧拆解失败", token: oldFailToken });
    assert.equal(store.require("s1").messages.length, beforeFailure);
    assert.equal(
      store.require("s1").messages.some((item) => item.kind === "plan"),
      false,
    );
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：重叠两次 decompose 的 per-call 令牌互不覆盖", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = consultRuntime(store);
    store.create(createInput("s1", "prl"));
    store.setWorkflow("s1", "prl");
    const signal = new AbortController().signal;
    const deps = primaryConsultDepsOf(runtime)("s1", signal);

    // 第一次 decompose 发起后用户 stop 并开了新一轮，第二次 decompose 才完成。
    const tokenA = deps.beginPlan?.("decompose");
    assert.ok(tokenA);
    store.stop("s1", "用户停止");
    // startedAt 是毫秒级时间戳；等一格确保新一轮与旧轮可区分。
    await new Promise((resolve) => setTimeout(resolve, 2));
    store.setWorkflow("s1", "prl");
    const tokenB = deps.beginPlan?.("decompose");
    assert.ok(tokenB);
    assert.notEqual(tokenA, tokenB);

    // B 属于当前轮：正常写清单和计划。
    deps.rememberUnits?.(
      [{ index: 1, title: "B 单元", files: ["src/b.ts"] }],
      tokenB,
    );
    deps.recordPlan({ text: "B 计划", token: tokenB });
    assert.deepEqual(store.require("s1").workflow?.prl?.units, {
      "1": ["src/b.ts"],
    });
    assert.deepEqual(
      store.require("s1").messages.filter((item) => item.kind === "plan").map((item) => item.text),
      ["B 计划"],
    );

    // A 晚到：即使它的令牌还在表里，也不能覆盖 B 的清单或计划。
    deps.rememberUnits?.(
      [{ index: 1, title: "A 单元", files: ["src/a.ts"] }],
      tokenA,
    );
    deps.recordPlan({ text: "A 计划", token: tokenA });
    assert.deepEqual(store.require("s1").workflow?.prl?.units, {
      "1": ["src/b.ts"],
    });
    assert.deepEqual(
      store.require("s1").messages.filter((item) => item.kind === "plan").map((item) => item.text),
      ["B 计划"],
    );
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：decompose 失败或空返回后释放 plan 令牌", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    let mode: "empty" | "throw" = "empty";
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
      consultant: async () => {
        if (mode === "throw") throw new Error("模型失败");
        return "";
      },
    });
    store.create(createInput("s1", "prl"));
    store.setWorkflow("s1", "prl");
    const signal = new AbortController().signal;
    const deps = primaryConsultDepsOf(runtime)("s1", signal);
    // 令牌表是运行时内部状态，这里直接检查它是否被兜底清理。
    const planTokens = () =>
      (runtime as unknown as { prlPlanTokens: Map<string, unknown> }).prlPlanTokens;

    const empty = await runPrimaryConsult({ kind: "decompose", context: "简报" }, deps);
    assert.equal(empty.isError, true);
    assert.equal(planTokens().size, 0, "空返回后不能残留 plan 令牌");

    mode = "throw";
    const failed = await runPrimaryConsult({ kind: "decompose", context: "简报" }, deps);
    assert.equal(failed.isError, true);
    assert.equal(planTokens().size, 0, "模型失败后不能残留 plan 令牌");
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：stop 后晚到的 decompose 不写计划也不写单元", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    let consulted = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
      consultant: async () => {
        consulted = true;
        await gate;
        return JSON.stringify([
          { index: 1, title: "旧单元", files: ["src/old.ts"] },
        ]);
      },
    });
    store.create(createInput("s1", "prl"));
    store.setWorkflow("s1", "prl");
    const signal = new AbortController().signal;
    const deps = primaryConsultDepsOf(runtime)("s1", signal);

    const pending = runPrimaryConsult({ kind: "decompose", context: "代码简报" }, deps);
    await waitUntil(() => consulted);
    // 模型调用期间用户 stop：工作流写入 endedAt，但 startedAt 没变。
    store.stop("s1", "用户停止");
    release();
    await pending;

    const workflow = store.require("s1").workflow;
    assert.ok(workflow?.endedAt);
    assert.equal(workflow?.prl?.units, undefined);
    assert.equal(workflow?.prl?.unitCount, undefined);
    assert.equal(
      store.require("s1").messages.some((item) => item.kind === "plan"),
      false,
    );
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：review_unit 缺 unitIndex 不写 review_unit:0", () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = consultRuntime(store);
    store.create(createInput("s1", "prl"));
    store.setWorkflow("s1", "prl");
    type WithRounds = PrimaryConsultDeps & {
      nextReviewRound: (input: {
        kind: "review_unit" | "review_integration";
        unitIndex?: number;
      }) => number;
    };
    const deps = primaryConsultDepsOf(runtime)(
      "s1",
      new AbortController().signal,
    ) as WithRounds;

    assert.equal(deps.nextReviewRound({ kind: "review_unit" }), 1);
    assert.equal(deps.nextReviewRound({ kind: "review_unit" }), 1);
    // 恢复侧不认 review_unit:0，不能留下这个 key。
    assert.equal(store.require("s1").workflow?.prl?.rounds, undefined);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：两个单元并发递增互不串轮次", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = consultRuntime(store);
    store.create(createInput("s1", "prl"));
    store.setWorkflow("s1", "prl");
    type RoundResult = number | { round: number; token?: string; limit?: number };
    type WithRounds = PrimaryConsultDeps & {
      nextReviewRound: (input: {
        kind: "review_unit" | "review_integration";
        unitIndex?: number;
      }) => RoundResult;
    };
    const deps = primaryConsultDepsOf(runtime)(
      "s1",
      new AbortController().signal,
    ) as WithRounds;

    // 模拟并行 review_unit：两个单元的预留互相穿插，但各自从 1 连续递增。
    const values = await Promise.all([
      Promise.resolve().then(() => deps.nextReviewRound({ kind: "review_unit", unitIndex: 1 })),
      Promise.resolve().then(() => deps.nextReviewRound({ kind: "review_unit", unitIndex: 2 })),
      Promise.resolve().then(() => deps.nextReviewRound({ kind: "review_unit", unitIndex: 1 })),
      Promise.resolve().then(() => deps.nextReviewRound({ kind: "review_unit", unitIndex: 2 })),
      Promise.resolve().then(() => deps.nextReviewRound({ kind: "review_unit", unitIndex: 1 })),
    ]);
    const results = values.map((value) => (typeof value === "number" ? value : value.round));
    assert.deepEqual(results, [1, 1, 2, 2, 3]);
    // 预留不落盘；只有评审成功返回后由 recordReview 提交。
    assert.equal(store.require("s1").workflow?.prl?.rounds, undefined);
    const commit = (
      unit: { index: number; title: string },
      value: RoundResult,
    ) => deps.recordReview({
      text: "结论：PASS",
      toolName: "单元评审",
      unit,
      round: typeof value === "number" ? value : value.round,
      verdict: "pass",
      ...(typeof value === "number" || !value.token ? {} : { token: value.token }),
    });
    commit({ index: 1, title: "单元一" }, values[4]!);
    commit({ index: 2, title: "单元二" }, values[3]!);
    assert.deepEqual(store.require("s1").workflow?.prl?.rounds, {
      "review_unit:1": 3,
      "review_unit:2": 2,
    });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：结构化拆解把单元文件与契约传给开发、审核和集成", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "先看背景：现有校验在 a.ts"));
    store.addUserMessage("s1", "实现空值校验");
    const prompts: Record<string, string[]> = {
      explore: [],
      develop: [],
      review: [],
      integration: [],
    };
    const runtime = makeRoleRuntime(store, async (request) => {
      if (request.role === "executor" && request.prompt.includes("请先只读探索工作区")) {
        prompts.explore!.push(request.prompt);
        return { text: "代码简报：a.ts 是校验入口", tools: [] };
      }
      if (request.role === "orchestrator") {
        return {
          text: JSON.stringify([{
            title: "补空值校验",
            files: ["src/a.ts"],
            contract: "空值返回 400",
            acceptance: "空值用例通过",
            avoid: "不要改 src/b.ts",
          }]),
          tools: [],
        };
      }
      if (request.role === "executor") {
        prompts.develop!.push(request.prompt);
        return { text: "改了 src/a.ts，测试通过", tools: ["Edit"] };
      }
      if (request.role === "sub-reviewer") {
        prompts.review!.push(request.prompt);
        return { text: "结论：PASS", tools: [] };
      }
      prompts.integration!.push(request.prompt);
      return { text: "结论：PASS", tools: [] };
    });

    store.prepareRoleRun("s1", roleTeam);
    runtime.startRoleRun("s1", roleTeam);
    await waitUntil(() => store!.require("s1").roleRun?.phase === "completed");

    const session = store.require("s1");
    assert.deepEqual(session.roleRun?.units[0], {
      index: 1,
      title: "补空值校验",
      phase: "passed",
      round: 1,
      verdict: "pass",
      issues: "结论：PASS",
      executorSummary: "改了 src/a.ts，测试通过",
      files: ["src/a.ts"],
      contract: "空值返回 400",
      acceptance: "空值用例通过",
      avoid: "不要改 src/b.ts",
    });

    // 开发阶段拿到对话上下文、探索简报和结构化字段。
    const develop = prompts.develop![0] ?? "";
    assert.match(develop, /现有校验在 a\.ts/);
    assert.match(develop, /代码简报：a\.ts 是校验入口/);
    assert.match(develop, /src\/a\.ts/);
    assert.match(develop, /空值返回 400/);
    assert.match(develop, /空值用例通过/);
    assert.match(develop, /不要改 src\/b\.ts/);

    // 子审核拿到同样的背景，diff 段说明已按单元文件清单过滤。
    const review = prompts.review![0] ?? "";
    assert.match(review, /现有校验在 a\.ts/);
    assert.match(review, /已按本单元文件清单过滤/);

    // 非 git 工作区没有 diff：审核看到执行者自述，但明确不得降低标准。
    assert.match(review, /以下为执行者自述/);
    assert.match(review, /不得据此降低评审标准/);

    // 集成审核也带上上下文和简报。
    assert.match(prompts.integration![0] ?? "", /现有校验在 a\.ts/);
    assert.match(prompts.integration![0] ?? "", /代码简报：a\.ts 是校验入口/);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：只读探索失败时写入可见说明并继续编排", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "改一处校验"));
    const runtime = makeRoleRuntime(store, async (request) => {
      if (request.role === "executor" && request.prompt.includes("请先只读探索工作区")) {
        throw new Error("无法读取工作区文件");
      }
      if (request.role === "orchestrator") return { text: '["单元一"]', tools: [] };
      if (request.role === "executor") return { text: "完成", tools: [] };
      return { text: "结论：PASS", tools: [] };
    });

    store.prepareRoleRun("s1", roleTeam);
    runtime.startRoleRun("s1", roleTeam);
    await waitUntil(() => store!.require("s1").roleRun?.phase === "completed");

    const session = store.require("s1");
    assert.equal(session.roleRun?.phase, "completed");
    // 探索失败写一条可见的执行者消息，正文说明原因并标注已继续编排。
    const notes = session.messages.filter((item) => item.roleRun?.exploring);
    assert.equal(notes.length, 1);
    assert.match(notes[0]?.text ?? "", /只读探索失败/);
    assert.match(notes[0]?.text ?? "", /无法读取工作区文件/);
    assert.match(notes[0]?.text ?? "", /已继续编排/);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：纯文本角色的进度说明写入 activeMessage", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "改一处校验"));
    let sawMessage = false;
    const runtime = makeRoleRuntime(store, async (request) => {
      if (request.role === "executor" && request.prompt.includes("请先只读探索工作区")) {
        request.onProgress?.({ message: "调用执行中" });
        await waitUntil(() => store!.require("s1").roleRun?.activeMessage === "调用执行中");
        sawMessage = true;
        return { text: "代码简报", tools: [] };
      }
      if (request.role === "orchestrator") return { text: '["单元一"]', tools: [] };
      if (request.role === "executor") return { text: "完成", tools: [] };
      return { text: "结论：PASS", tools: [] };
    });

    store.prepareRoleRun("s1", roleTeam);
    runtime.startRoleRun("s1", roleTeam);
    await waitUntil(() => store!.require("s1").roleRun?.phase === "completed");

    assert.equal(sawMessage, true);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：真实 git 仓库下子审核按单元文件过滤 diff，集成审核保持全量", async () => {
  const dataDir = tempDir();
  const repo = tempDir();
  let store: Store | undefined;
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src/a.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(repo, "src/b.ts"), "export const b = 1;\n");
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"]);

    store = new Store(dataDir);
    store.create({
      ...createInput("s1", "改 a 和 b"),
      projectPath: repo,
      cwd: repo,
      git: true,
    });
    const reviews: Record<string, string> = {};
    const integrations: string[] = [];
    // 子审核用纯文本接口，验证没 Read 时未跟踪文件内容也按单元过滤。
    const agyTeam = {
      ...roleTeam,
      subReviewer: {
        providerId: "agy",
        providerName: "Antigravity",
        model: "agy-model",
        effort: "medium" as const,
      },
    };
    const runtime = new Runtime(store, {
      maxConcurrent: 2,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerKindOf: (providerId) => (providerId === "agy" ? "agy" : "anthropic"),
      roleAgent: async (request) => {
        if (request.role === "executor" && request.prompt.includes("请先只读探索工作区")) {
          return { text: "代码简报", tools: [] };
        }
        if (request.role === "orchestrator") {
          return {
            text: JSON.stringify([
              { title: "改 a", files: ["src/a.ts", "src/new-a.ts"] },
              { title: "改 b" },
            ]),
            tools: [],
          };
        }
        const second = request.prompt.includes("（第 2 个）");
        if (request.role === "executor") {
          if (second) {
            fs.writeFileSync(path.join(repo, "src/b.ts"), "export const b = 2;\n");
          } else {
            fs.writeFileSync(path.join(repo, "src/a.ts"), "export const a = 2;\n");
            fs.writeFileSync(path.join(repo, "src/new-a.ts"), "export const fresh = true;\n");
            fs.writeFileSync(path.join(repo, "src/other.ts"), "export const other = true;\n");
          }
          return { text: "完成", tools: ["Edit"] };
        }
        if (request.role === "sub-reviewer") {
          reviews[second ? "b" : "a"] = request.prompt;
          return { text: "结论：PASS", tools: [] };
        }
        integrations.push(request.prompt);
        return { text: "结论：PASS", tools: [] };
      },
    });

    store.prepareRoleRun("s1", agyTeam);
    await runtime.startRoleRun("s1", agyTeam);
    await waitUntil(() => store!.require("s1").roleRun?.phase === "completed");

    // 单元 1 只带 src/a.ts 和 src/new-a.ts：不含 b 的改动，也不含其它未跟踪文件。
    assert.match(reviews.a ?? "", /src\/a\.ts/);
    assert.match(reviews.a ?? "", /\+export const a = 2/);
    assert.match(reviews.a ?? "", /未跟踪文件 src\/new-a\.ts/);
    assert.doesNotMatch(reviews.a ?? "", /src\/b\.ts/);
    assert.doesNotMatch(reviews.a ?? "", /src\/other\.ts/);
    assert.match(reviews.a ?? "", /已按本单元文件清单过滤/);

    // 单元 2 没有文件清单：退回整个工作区的 diff，包含 a/b 和未跟踪文件内容。
    assert.match(reviews.b ?? "", /当前工作区的改动/);
    assert.match(reviews.b ?? "", /\+export const b = 2/);
    assert.match(reviews.b ?? "", /未跟踪文件 src\/other\.ts/);

    // 集成审核始终全量：两个单元的已跟踪改动都在。
    assert.match(integrations[0] ?? "", /\+export const a = 2/);
    assert.match(integrations[0] ?? "", /\+export const b = 2/);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：prl 未创建单元工作区时 diff 回退会话工作区", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rc-runtime-unit-fallback-"));
  const cwd = path.join(base, "work");
  const dataDir = path.join(base, "data");
  fs.mkdirSync(cwd);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  try {
    execFileSync("git", ["init", "-q", "-b", "main", cwd], { encoding: "utf8" });
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    fs.mkdirSync(path.join(cwd, "src"));
    fs.writeFileSync(path.join(cwd, "src", "owned.ts"), "export const a = 1;\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    fs.writeFileSync(path.join(cwd, "src", "owned.ts"), "export const a = 2;\n");
    fs.writeFileSync(path.join(cwd, "src", "extra.ts"), "export const b = 1;\n");

    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
      dataDir,
    });
    store.create({ ...createInput("s1"), cwd, projectPath: cwd, git: true });
    store.setWorkflow("s1", "prl");
    store.patchWorkflow("s1", { prl: { decomposed: true, unitCount: 1 } });
    const deps = primaryConsultDepsOf(runtime)("s1", new AbortController().signal);

    // 单元序号有值但没创建工作区：回退会话工作区 diff，不标记 isolated。
    const result = await deps.diff(["src/owned.ts"], { unitIndex: 1 });
    assert.equal(typeof result, "object");
    if (typeof result !== "object") throw new Error("expected object diff");
    assert.equal(result.isolated, undefined);
    assert.deepEqual(result.uncovered, ["src/extra.ts"]);

    // 对未创建的工作区直接 diff 明确报错。
    const missing = await deps.unitWorkspace!.diff({ unitIndex: 1, files: ["src/owned.ts"] });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /还没有创建独立工作区/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：unit_workspace create→diff→merge 接线与依赖门禁", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rc-runtime-unit-"));
  const cwd = path.join(base, "work");
  const dataDir = path.join(base, "data");
  fs.mkdirSync(cwd);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  try {
    execFileSync("git", ["init", "-q", "-b", "main", cwd], { encoding: "utf8" });
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(cwd, "initial.txt"), "init\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    const initial = git("rev-parse", "HEAD").trim();

    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
      dataDir,
    });
    store.create({ ...createInput("s1"), cwd, projectPath: cwd, git: true });
    store.setWorkflow("s1", "prl");
    // 单元 2 依赖单元 1；先不通过单元 1，验证 merge 门禁。
    // unit.ts 同时是共享文件，用来验证「共享文件在 files 内也会被识别」。
    store.patchWorkflow("s1", {
      prl: {
        decomposed: true,
        unitCount: 2,
        unitDeps: { "2": [1] },
        sharedFiles: ["unit.ts"],
      },
    });
    const deps = primaryConsultDepsOf(runtime)("s1", new AbortController().signal);

    const created = await deps.unitWorkspace!.create({
      unitIndex: 2,
      baseCommit: initial,
    });
    assert.equal(created.isError, undefined);
    const state = store.require("s1").workflow?.prl;
    const ws = state?.unitWorkspaces?.["2"];
    assert.ok(ws, "create 应把单元工作区写进状态");
    assert.equal(ws.baseCommit, initial);
    assert.ok(fs.existsSync(ws.cwd));

    // 在工作区里新增文件，diff 应读到内容且标记 isolated。
    fs.writeFileSync(path.join(ws.cwd, "unit.ts"), "export const unit = 2;\n");
    const unitDiff = await deps.unitWorkspace!.diff({
      unitIndex: 2,
      files: ["unit.ts"],
    });
    assert.equal(unitDiff.isError, undefined);
    assert.match(unitDiff.text, /unit\.ts/);
    assert.match(unitDiff.text, /export const unit = 2/);

    // 单元工作区的 review diff 会识别共享文件违规，即使该文件在 files 清单内。
    const reviewDiff = await deps.diff(["unit.ts"], { unitIndex: 2 });
    assert.equal(typeof reviewDiff, "object");
    if (typeof reviewDiff !== "object") throw new Error("expected object diff");
    assert.equal(reviewDiff.isolated, true);
    assert.deepEqual(reviewDiff.sharedViolations, ["unit.ts"]);
    assert.deepEqual(reviewDiff.uncovered ?? [], []);

    // 依赖门禁：单元 1 还没 pass，不能合并。
    const blocked = await deps.unitWorkspace!.merge({ unitIndex: 2 });
    assert.equal(blocked.isError, true);
    assert.match(blocked.text, /单元 1/);
    assert.match(blocked.text, /尚未通过评审/);

    // 只通过前置单元、当前单元未 pass 时仍不能合并。
    const onlyDepsPass = store.require("s1").workflow!.prl!;
    store.patchWorkflow("s1", {
      prl: { ...onlyDepsPass, verdicts: { "1": "pass" } },
    });
    const ownBlocked = await deps.unitWorkspace!.merge({ unitIndex: 2 });
    assert.equal(ownBlocked.isError, true);
    assert.match(ownBlocked.text, /最近一次评审结论不是 pass/);

    // 单元 1、2 都 pass 后合并成功，并把改动落到会话工作区。顺带放入 stale /
    // rounds / allowance，验证 remove 会清理该单元的全部复审状态。
    const current = store.require("s1").workflow!.prl!;
    store.patchWorkflow("s1", {
      prl: {
        ...current,
        verdicts: { "1": "pass", "2": "pass" },
        stale: ["2"],
        rounds: { "review_unit:2": 3 },
        allowance: { "review_unit:2": 1 },
      },
    });
    const merged = await deps.unitWorkspace!.merge({ unitIndex: 2 });
    assert.equal(merged.isError, undefined);
    assert.match(merged.text, /已合入会话工作区/);
    assert.ok(fs.existsSync(path.join(cwd, "unit.ts")));

    // 清理后状态里不再有该工作区。
    const removed = await deps.unitWorkspace!.remove({ unitIndex: 2 });
    assert.equal(removed.isError, undefined);
    assert.equal(
      store.require("s1").workflow?.prl?.unitWorkspaces?.["2"],
      undefined,
    );
    assert.equal(fs.existsSync(ws.cwd), false);
    const afterRemove = store.require("s1").workflow?.prl;
    assert.notEqual(afterRemove?.verdicts?.["2"], "pass");
    // remove 同时清掉该单元的 stale（rounds/allowance 由 create 重建时重置）。
    assert.ok(!(afterRemove?.stale ?? []).includes("2"));

    // PASS → remove → 再 create 同一单元：旧 pass 不能再放行未经复审的新改动。
    const recreated = await deps.unitWorkspace!.create({
      unitIndex: 2,
      baseCommit: initial,
    });
    assert.equal(recreated.isError, undefined);
    const afterRecreate = store.require("s1").workflow?.prl;
    assert.notEqual(afterRecreate?.verdicts?.["2"], "pass");
    assert.ok(!(afterRecreate?.stale ?? []).includes("2"));
    assert.equal(afterRecreate?.rounds?.["review_unit:2"], undefined);
    assert.equal(afterRecreate?.allowance?.["review_unit:2"], undefined);
    const remerge = await deps.unitWorkspace!.merge({ unitIndex: 2 });
    assert.equal(remerge.isError, true);
    assert.match(remerge.text, /最近一次评审结论不是 pass/);
    // 未合并的新工作区不能直接清理：分支上的提交是唯一副本。
    const removeRefused = await deps.unitWorkspace!.remove({ unitIndex: 2 });
    assert.equal(removeRefused.isError, true);
    assert.match(removeRefused.text, /还没有合并/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：create 等待期间的重新拆解/并行写入按最新状态处理", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rc-runtime-unit-race-"));
  const cwd = path.join(base, "work");
  const dataDir = path.join(base, "data");
  fs.mkdirSync(cwd);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  try {
    execFileSync("git", ["init", "-q", "-b", "main", cwd], { encoding: "utf8" });
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(cwd, "initial.txt"), "init\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    const initial = git("rev-parse", "HEAD").trim();

    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
      dataDir,
    });
    for (const id of ["s1", "s2", "s3", "s4", "s5"]) {
      store.create({ ...createInput(id), cwd, projectPath: cwd, git: true });
      store.setWorkflow(id, "prl");
      store.patchWorkflow(id, { prl: { decomposed: true, unitCount: 1 } });
    }
    const internal = runtime as unknown as {
      unitWorkspaces: Map<string, Map<number, unknown>>;
    };

    // 场景 1：create 等待期间重新拆解（planCalls 变化）→ 丢弃新工作区。
    const deps1 = primaryConsultDepsOf(runtime)("s1", new AbortController().signal);
    const creating1 = deps1.unitWorkspace!.create({
      unitIndex: 1,
      baseCommit: initial,
    });
    deps1.nextPlanCall!({ kind: "decompose" });
    const discarded = await creating1;
    assert.equal(discarded.isError, true);
    assert.match(discarded.text, /重新拆解/);
    assert.equal(
      store.require("s1").workflow?.prl?.unitWorkspaces?.["1"],
      undefined,
    );
    assert.ok(!internal.unitWorkspaces.get("s1")?.has(1));
    assert.equal(
      fs.existsSync(path.join(dataDir, "unit-worktrees", "p1", "s1", "unit-1")),
      false,
    );

    // 场景 2：create 等待期间并行写入 fieldGuide → 不能被旧 state 覆盖。
    const deps2 = primaryConsultDepsOf(runtime)("s2", new AbortController().signal);
    const creating2 = deps2.unitWorkspace!.create({
      unitIndex: 1,
      baseCommit: initial,
    });
    const before = store.require("s2").workflow!.prl!;
    store.patchWorkflow("s2", {
      prl: { ...before, fieldGuide: "并行写入的共享决策" },
    });
    const created = await creating2;
    assert.equal(created.isError, undefined);
    const after = store.require("s2").workflow?.prl;
    assert.equal(after?.fieldGuide, "并行写入的共享决策");
    assert.ok(after?.unitWorkspaces?.["1"], "create 结果应合并进最新 state");
    // 未合并的工作区不能由工具直接清理，避免删除唯一副本。
    const refused = await deps2.unitWorkspace!.remove({ unitIndex: 1 });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /还没有合并/);

    // 场景 3：create 等待期间用户停止（workflow.endedAt 写入）→ 同样丢弃。
    const deps3 = primaryConsultDepsOf(runtime)("s3", new AbortController().signal);
    const creating3 = deps3.unitWorkspace!.create({
      unitIndex: 1,
      baseCommit: initial,
    });
    store.patchWorkflow("s3", { endedAt: new Date().toISOString() });
    const stopped = await creating3;
    assert.equal(stopped.isError, true);
    assert.match(stopped.text, /工作流已结束/);
    assert.equal(
      store.require("s3").workflow?.prl?.unitWorkspaces?.["1"],
      undefined,
    );
    assert.equal(
      fs.existsSync(path.join(dataDir, "unit-worktrees", "p1", "s3", "unit-1")),
      false,
    );

    // 场景 4：同 session+unit 的并发 create 被串行化，重复调用直接报错。
    const deps4 = primaryConsultDepsOf(runtime)("s4", new AbortController().signal);
    const first4 = deps4.unitWorkspace!.create({
      unitIndex: 1,
      baseCommit: initial,
    });
    const second4 = await deps4.unitWorkspace!.create({
      unitIndex: 1,
      baseCommit: initial,
    });
    assert.equal(second4.isError, true);
    assert.match(second4.text, /正在创建/);
    const first4Result = await first4;
    assert.equal(first4Result.isError, undefined);
    await deps4.unitWorkspace!.remove({ unitIndex: 1 });

    // 场景 5：create 等待期间 rememberUnits 重写了 units（planCalls 不变），
    // 旧计划的工作区同样不能落入新计划。
    const deps5 = primaryConsultDepsOf(runtime)("s5", new AbortController().signal);
    const creating5 = deps5.unitWorkspace!.create({
      unitIndex: 1,
      baseCommit: initial,
    });
    deps5.rememberUnits!([{ index: 1, title: "新计划", files: ["a.ts"] }]);
    const discarded5 = await creating5;
    assert.equal(discarded5.isError, true);
    assert.match(discarded5.text, /重新拆解/);
    assert.equal(
      store.require("s5").workflow?.prl?.unitWorkspaces?.["1"],
      undefined,
    );
    assert.equal(
      fs.existsSync(path.join(dataDir, "unit-worktrees", "p1", "s5", "unit-1")),
      false,
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：重新 rememberUnits 清空旧状态并清理旧单元工作区", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rc-runtime-unit-redecompose-"));
  const dataDir = path.join(base, "data");
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
      dataDir,
    });
    store.create(createInput("s1"));
    store.setWorkflow("s1", "prl");
    store.patchWorkflow("s1", {
      prl: {
        decomposed: true,
        unitCount: 1,
        verdicts: { "1": "changes" },
        stale: ["1"],
        rounds: { "review_unit:1": 2 },
        allowance: { "review_unit:1": 1 },
        unitWorkspaces: {
          "1": {
            id: "p1/s1/unit-1",
            cwd: path.join(base, "old-unit"),
            branch: "qubius/s1-unit-1",
            baseCommit: "abcdef1",
            startedAt: "old-started-at",
            dataDir,
          },
        },
      },
    });
    const deps = primaryConsultDepsOf(runtime)("s1", new AbortController().signal);
    deps.rememberUnits!([
      // 正向依赖（指向后面的单元）必须丢弃，否则按编号串行时永远等不到。
      { index: 1, title: "新一", files: ["src/a.ts"], dependsOn: [2] },
      {
        index: 2,
        title: "新二",
        files: ["src/b.ts"],
        // 1 是合法前置，2 是自依赖；只保留 1。
        dependsOn: [1, 2],
        shared: ["src/shared.ts"],
        tier: "cheap",
      },
    ]);

    const prl = store.require("s1").workflow?.prl;
    assert.equal(prl?.unitCount, 2);
    assert.deepEqual(prl?.verdicts, {});
    assert.deepEqual(prl?.stale, []);
    assert.deepEqual(prl?.rounds, {});
    assert.deepEqual(prl?.allowance, {});
    // 旧工作区句柄在同一 patch 里清空。
    assert.deepEqual(prl?.unitWorkspaces, {});
    // 依赖去自身、按位置归一；模型建议和共享文件同步写入。
    assert.deepEqual(prl?.unitDeps, { "2": [1] });
    assert.deepEqual(prl?.unitTiers, { "2": "cheap" });
    assert.deepEqual(prl?.sharedFiles, ["src/shared.ts"]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：重启后孤儿单元工作区可被扫描清理，create 可重建", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rc-runtime-orphan-"));
  const cwd = path.join(base, "work");
  const dataDir = path.join(base, "data");
  fs.mkdirSync(cwd);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  try {
    execFileSync("git", ["init", "-q", "-b", "main", cwd], { encoding: "utf8" });
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(cwd, "initial.txt"), "init\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    const initial = git("rev-parse", "HEAD").trim();

    const store = new Store(dataDir);
    const runtimeDeps = {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default" as const,
      secrets: () => [],
      providerExists: () => true,
      dataDir,
    };
    const runtime1 = new Runtime(store, runtimeDeps);
    store.create({ ...createInput("s1"), cwd, projectPath: cwd, git: true });
    store.setWorkflow("s1", "prl");
    store.patchWorkflow("s1", { prl: { decomposed: true, unitCount: 1 } });
    const deps1 = primaryConsultDepsOf(runtime1)("s1", new AbortController().signal);
    const created = await deps1.unitWorkspace!.create({ unitIndex: 1, baseCommit: initial });
    assert.equal(created.isError, undefined);
    const ws = store.require("s1").workflow?.prl?.unitWorkspaces?.["1"];
    assert.ok(ws);
    assert.ok(fs.existsSync(ws.cwd));

    // 模拟重启：新 Runtime 实例内存表为空；新消息 previewWorkflow 又把整个
    // workflow 替换成 {skill,startedAt}，旧 unitWorkspaces state 丢失。
    const runtime2 = new Runtime(store, runtimeDeps);
    // 新消息的 previewWorkflow/applyWorkflow 会写入新的 {skill,startedAt}，旧
    // state 随之丢失；这里直接替换 prl state 模拟同一结果。
    store.patchWorkflow("s1", { prl: { decomposed: true, unitCount: 1 } });
    assert.equal(store.require("s1").workflow?.prl?.unitWorkspaces?.["1"], undefined);

    const internal2 = runtime2 as unknown as {
      cleanupOrphanUnitWorkspaces: (id: string) => Promise<void>;
    };
    await internal2.cleanupOrphanUnitWorkspaces("s1");
    assert.equal(fs.existsSync(ws.cwd), false);
    assert.equal(
      execFileSync("git", ["-C", cwd, "branch", "--list", "qubius/s1-unit-1"], {
        encoding: "utf8",
      }).trim(),
      "",
    );

    // 清理后可重新创建同一单元工作区（旧目录/分支不再冲突）。
    const deps2 = primaryConsultDepsOf(runtime2)("s1", new AbortController().signal);
    const recreated = await deps2.unitWorkspace!.create({
      unitIndex: 1,
      baseCommit: initial,
    });
    assert.equal(recreated.isError, undefined);
    await deps2.unitWorkspace!.remove({ unitIndex: 1 });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：field_guide 只在 prl 工作流可用", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
      dataDir,
    });
    store.create(createInput("s1"));
    store.setWorkflow("s1", "ser");
    const deps = primaryConsultDepsOf(runtime)("s1", new AbortController().signal);
    assert.equal(deps.fieldGuide!.read(), "");
    const appended = deps.fieldGuide!.append({ decision: "统一接口" });
    assert.equal(appended.isError, true);
    assert.match(appended.text, /只在 prl/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("cleanupUnitWorkspaces：workflow 已落定也把已删句柄写回 state", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rc-runtime-cleanup-ended-"));
  const dataDir = path.join(base, "data");
  try {
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => "default",
      secrets: () => [],
      providerExists: () => true,
      dataDir,
    });
    store.create(createInput("s1"));
    store.setWorkflow("s1", "prl");
    store.patchWorkflow("s1", {
      endedAt: "2026-01-01T00:00:00.000Z",
      prl: {
        unitCount: 1,
        unitWorkspaces: {
          "1": {
            id: "p1/s1/unit-1",
            cwd: path.join(base, "gone-unit"),
            branch: "qubius/s1-unit-1",
            baseCommit: "abcdef1",
            startedAt: store.require("s1").workflow!.startedAt,
            dataDir,
          },
        },
      },
    });
    const internal = runtime as unknown as {
      cleanupUnitWorkspaces: (id: string) => Promise<void>;
    };
    await internal.cleanupUnitWorkspaces("s1");
    const workflow = store.require("s1").workflow;
    assert.ok(workflow?.endedAt);
    assert.deepEqual(workflow?.prl?.unitWorkspaces, {});
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("primaryConsultDeps：只读（plan）权限拒绝工作区写操作，读取类 action 放行", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rc-runtime-plan-perm-"));
  const cwd = path.join(base, "work");
  const dataDir = path.join(base, "data");
  fs.mkdirSync(cwd);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  try {
    execFileSync("git", ["init", "-q", "-b", "main", cwd], { encoding: "utf8" });
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(cwd, "initial.txt"), "init\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    const initial = git("rev-parse", "HEAD").trim();

    let permission: "default" | "plan" = "default";
    const store = new Store(dataDir);
    const runtime = new Runtime(store, {
      maxConcurrent: 1,
      fake: true,
      credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
      permission: () => permission,
      secrets: () => [],
      providerExists: () => true,
      dataDir,
    });
    store.create({ ...createInput("s1"), cwd, projectPath: cwd, git: true });
    store.setWorkflow("s1", "prl");
    store.patchWorkflow("s1", { prl: { decomposed: true, unitCount: 1 } });
    const deps = primaryConsultDepsOf(runtime)("s1", new AbortController().signal);
    const created = await deps.unitWorkspace!.create({ unitIndex: 1, baseCommit: initial });
    assert.equal(created.isError, undefined);
    const state = store.require("s1").workflow!.prl!;
    store.patchWorkflow("s1", { prl: { ...state, verdicts: { "1": "pass" } } });

    permission = "plan";
    const merge = await deps.unitWorkspace!.merge({ unitIndex: 1 });
    assert.equal(merge.isError, true);
    assert.match(merge.text, /只读（plan）/);
    const remove = await deps.unitWorkspace!.remove({ unitIndex: 1 });
    assert.equal(remove.isError, true);
    assert.match(remove.text, /只读（plan）/);
    const recreate = await deps.unitWorkspace!.create({ unitIndex: 1, baseCommit: initial });
    assert.equal(recreate.isError, true);
    assert.match(recreate.text, /只读（plan）/);
    const append = deps.fieldGuide!.append({ decision: "写决策" });
    assert.equal(append.isError, true);
    assert.match(append.text, /只读（plan）/);

    // 只读 action 不受影响。
    const diff = await deps.unitWorkspace!.diff({ unitIndex: 1, files: ["initial.txt"] });
    assert.equal(diff.isError, undefined);
    assert.equal(deps.fieldGuide!.read(), "");

    permission = "default";
    // plan 限制解除后仍然不能直接删掉未合并的单元工作区（会丢提交）。
    const cleaned = await deps.unitWorkspace!.remove({ unitIndex: 1 });
    assert.equal(cleaned.isError, true);
    assert.match(cleaned.text, /还没有合并/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
