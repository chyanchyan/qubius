import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Store, type CreateSessionInput } from "./store.js";
import type { AnalyticsEvent, AnalyticsRecorder } from "./analytics/types.js";

/** 捕获型记录器：只把事件推进数组，不涉及真实入库。 */
function capture(): { events: AnalyticsEvent[]; recorder: AnalyticsRecorder } {
  const events: AnalyticsEvent[] = [];
  return { events, recorder: { record: (event) => events.push(event) } };
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "rc-analytics-"));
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
  };
}

async function cleanup(store: Store, dir: string): Promise<void> {
  await store.flush().catch(() => undefined);
  fs.rmSync(dir, { recursive: true, force: true });
}

function eventsOf(events: AnalyticsEvent[], type: AnalyticsEvent["eventType"]): AnalyticsEvent[] {
  return events.filter((event) => event.eventType === type);
}

test("assistant 只有 tool_use、没有正文时仍记录 model_call 和正确用量", async () => {
  const dir = tempDir();
  const { events, recorder } = capture();
  const store = new Store(dir, recorder);
  store.create(createInput("s1", "跑个命令"));
  store.beginTurn("s1");
  const applied = store.apply("s1", {
    type: "assistant",
    uuid: "a1",
    timestamp: "2026-01-01T00:00:01.000Z",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } }],
      usage: {
        input_tokens: 12,
        output_tokens: 7,
        cache_read_input_tokens: 3,
        cache_creation_input_tokens: 2,
      },
    },
  });
  assert.equal(applied, true);

  const call = eventsOf(events, "model_call").find((event) => event.eventId === "model:s1:a1");
  assert.ok(call, "即使没有正文也应产生 model_call");
  assert.equal(call.inputTokens, 12);
  assert.equal(call.outputTokens, 7);
  assert.equal(call.cacheReadTokens, 3);
  assert.equal(call.cacheWriteTokens, 2);
  assert.equal(call.role, "primary");
  assert.equal(call.model, "model-x");
  assert.equal(call.detail?.toolUseCount, 1);
  assert.equal(call.detail?.textChars, 0);
  assert.equal(typeof call.turnId, "string");
  await cleanup(store, dir);
});

test("子 agent 的 assistant 记录 role=subagent 和 subagentId", async () => {
  const dir = tempDir();
  const { events, recorder } = capture();
  const store = new Store(dir, recorder);
  store.create(createInput("s2", "拆解"));
  store.beginTurn("s2");
  store.apply("s2", {
    type: "assistant",
    uuid: "sub-1",
    agent_id: "agent-9",
    timestamp: "2026-01-01T00:00:02.000Z",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "子任务完成" }],
      usage: { input_tokens: 5, output_tokens: 4 },
    },
  });

  const call = eventsOf(events, "model_call").find((event) => event.eventId === "model:s2:sub-1");
  assert.ok(call);
  assert.equal(call.role, "subagent");
  assert.equal(call.subagentId, "agent-9");
  await cleanup(store, dir);
});

test("tool_result 产生 tool_call，耗时来自已有工具条目", async () => {
  const dir = tempDir();
  const { events, recorder } = capture();
  const store = new Store(dir, recorder);
  store.create(createInput("s3", "执行"));
  store.beginTurn("s3");
  store.apply("s3", {
    type: "assistant",
    uuid: "a1",
    timestamp: "2026-01-01T00:00:00.000Z",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id: "toolu_9", name: "Bash", input: { command: "ls" } }],
    },
  });
  store.apply("s3", {
    type: "user",
    uuid: "u1",
    timestamp: "2026-01-01T00:00:02.000Z",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_9", content: "hello output" }],
    },
  });

  const tool = eventsOf(events, "tool_call").find((event) => event.eventId === "tool:s3:toolu_9");
  assert.ok(tool, "tool_result 应用后应产生 tool_call");
  assert.equal(tool.toolName, "Bash");
  assert.equal(tool.status, "ok");
  assert.equal(tool.durationMs, 2000);
  const input = tool.detail?.input as { text: string; truncated: boolean };
  const result = tool.detail?.result as { text: string; truncated: boolean };
  assert.equal(input.text, '{"command":"ls"}');
  assert.equal(input.truncated, false);
  assert.equal(result.text, "hello output");
  assert.equal(tool.detail?.toolUseId, "toolu_9");
  await cleanup(store, dir);
});

test("result 产生 turn 事件，且不重复累加 assistant 的 token", async () => {
  const dir = tempDir();
  const { events, recorder } = capture();
  const store = new Store(dir, recorder);
  store.create(createInput("s4", "回答"));
  store.beginTurn("s4");
  store.apply("s4", {
    type: "assistant",
    uuid: "a1",
    timestamp: "2026-01-01T00:00:01.000Z",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "你好" }],
      usage: { input_tokens: 10, output_tokens: 5 },
    },
  });
  const applied = store.apply("s4", {
    type: "result",
    uuid: "r1",
    subtype: "success",
    timestamp: new Date().toISOString(),
    usage: { input_tokens: 10, output_tokens: 5 },
    duration_ms: 1234,
    duration_api_ms: 1000,
    num_turns: 2,
    total_cost_usd: 0.01,
  });
  assert.equal(applied, true);

  // assistant 已经记过一次，result 不再补兜底 model_call。
  assert.equal(eventsOf(events, "model_call").length, 1);
  const turn = eventsOf(events, "turn").find((event) => event.eventId === "turn:s4:r1"
    || event.eventId.startsWith("turn:s4:"));
  assert.ok(turn, "result 应产生 turn 事件");
  assert.equal(turn.status, "ok");
  assert.equal(typeof turn.durationMs, "number");
  assert.ok((turn.durationMs ?? -1) >= 0);
  assert.equal(turn.detail?.duration_ms, 1234);
  assert.equal(turn.detail?.duration_api_ms, 1000);
  assert.equal(turn.detail?.num_turns, 2);
  assert.equal(turn.detail?.total_cost_usd, 0.01);
  await cleanup(store, dir);
});

test("没有 assistant 记录时，result 用量补一条 primary model_call", async () => {
  const dir = tempDir();
  const { events, recorder } = capture();
  const store = new Store(dir, recorder);
  store.create(createInput("s5", "回答"));
  store.beginTurn("s5");
  store.apply("s5", {
    type: "result",
    uuid: "r5",
    subtype: "success",
    timestamp: new Date().toISOString(),
    usage: { input_tokens: 20, output_tokens: 9 },
  });

  const calls = eventsOf(events, "model_call");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.eventId, "model:s5:result:r5");
  assert.equal(calls[0]!.role, "primary");
  assert.equal(calls[0]!.inputTokens, 20);
  assert.equal(calls[0]!.outputTokens, 9);
  await cleanup(store, dir);
});

test("prompt 事件在 create / addUserMessage / addLocalUserMessage 产生", async () => {
  const dir = tempDir();
  const { events, recorder } = capture();
  const store = new Store(dir, recorder);
  const prompt = "帮我看下代码";
  store.create(createInput("s6", prompt));
  store.addUserMessage("s6", "第二条消息");
  store.addLocalUserMessage("s6", "本地触发");

  const prompts = eventsOf(events, "prompt");
  assert.equal(prompts.length, 3);
  const first = prompts[0]!;
  assert.equal(first.promptChars, prompt.length);
  assert.equal((first.detail?.prompt as { text: string }).text, prompt);
  assert.equal(first.detail?.images, 0);
  assert.equal(first.detail?.local, false);
  assert.equal(first.projectId, "p1");
  assert.equal(prompts[2]!.detail?.local, true);
  await cleanup(store, dir);
});

test("prompt 上限 32768：20000 原样保留，40000 截断并标记", async () => {
  const dir = tempDir();
  const { events, recorder } = capture();
  const store = new Store(dir, recorder);
  const shortPrompt = "a".repeat(20_000);
  const longPrompt = "b".repeat(40_000);
  store.create(createInput("s-short", shortPrompt));
  store.create(createInput("s-long", longPrompt));

  const prompts = eventsOf(events, "prompt");
  const short = prompts.find((event) => event.sessionId === "s-short")!;
  const long = prompts.find((event) => event.sessionId === "s-long")!;
  const shortText = short.detail?.prompt as { text: string; truncated: boolean };
  const longText = long.detail?.prompt as { text: string; truncated: boolean };
  assert.equal(short.promptChars, 20_000);
  assert.equal(shortText.text.length, 20_000);
  assert.equal(shortText.truncated, false);
  assert.equal(long.promptChars, 40_000);
  assert.equal(longText.text.length, 32_768);
  assert.equal(longText.truncated, true);
  await cleanup(store, dir);
});

test("message_start 到首个 delta 记录 durationMs / ttftMs", async () => {
  const dir = tempDir();
  const { events, recorder } = capture();
  const store = new Store(dir, recorder);
  store.create(createInput("s-turn", "流式"));
  store.beginTurn("s-turn");
  store.apply("s-turn", {
    type: "stream_event",
    timestamp: "2026-01-01T00:00:00.000Z",
    event: { type: "message_start" },
  });
  store.apply("s-turn", {
    type: "stream_event",
    event: { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } },
  });
  store.apply("s-turn", {
    type: "assistant",
    uuid: "a-stream",
    timestamp: "2026-01-01T00:00:01.000Z",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
      usage: { input_tokens: 4, output_tokens: 2 },
    },
  });

  const call = eventsOf(events, "model_call").find(
    (event) => event.eventId === "model:s-turn:a-stream",
  );
  assert.ok(call);
  assert.equal(call.durationMs, 1000);
  assert.equal(typeof call.ttftMs, "number");
  assert.ok((call.ttftMs ?? -1) >= 0);
  assert.equal(call.detail?.durationSource, "stream");
  await cleanup(store, dir);
});

test("cursor_usage：有 token 才记录，无 token 不编造，eventId 用 turnId 兜底", async () => {
  const dir = tempDir();
  const { events, recorder } = capture();
  const store = new Store(dir, recorder);
  store.create(createInput("s-cursor", "cursor"));
  store.beginTurn("s-cursor");
  // 先记一次 assistant，拿到本轮 turnId。
  store.apply("s-cursor", {
    type: "assistant",
    uuid: "a1",
    timestamp: "2026-01-01T00:00:01.000Z",
    message: { role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1 } },
  });
  const turnId = eventsOf(events, "model_call")[0]!.turnId;
  assert.equal(typeof turnId, "string");

  store.apply("s-cursor", {
    type: "system",
    subtype: "cursor_usage",
    usage: { input_tokens: 6, output_tokens: 3 },
  });
  store.apply("s-cursor", {
    type: "system",
    subtype: "cursor_usage",
    usage: { total_tokens: 99, tool_uses: 2, duration_ms: 10 },
  });
  // 同一轮第二次有效 cursor 调用：轮内序号保证 eventId 不冲突。
  store.apply("s-cursor", {
    type: "system",
    subtype: "cursor_usage",
    usage: { input_tokens: 8, output_tokens: 4 },
  });

  const cursorCalls = eventsOf(events, "model_call").filter(
    (event) => event.eventId.startsWith("model:s-cursor:cursor:"),
  );
  assert.equal(cursorCalls.length, 2, "无可用 token 时不记录 cursor_usage");
  assert.equal(cursorCalls[0]!.eventId, `model:s-cursor:cursor:${turnId}:1`);
  assert.equal(cursorCalls[0]!.inputTokens, 6);
  assert.equal(cursorCalls[0]!.outputTokens, 3);
  assert.equal(cursorCalls[1]!.eventId, `model:s-cursor:cursor:${turnId}:2`);
  assert.notEqual(cursorCalls[0]!.eventId, cursorCalls[1]!.eventId);
  await cleanup(store, dir);
});

test("执行模型 role=executor，同名但不同接口时仍是 primary", async () => {
  const dir = tempDir();
  const { events, recorder } = capture();
  const store = new Store(dir, recorder);
  store.create({
    ...createInput("s-exec", "执行"),
    executor: { providerId: "prov-exec", providerName: "执行接口", model: "exec-model" },
  });
  store.beginTurn("s-exec");
  store.apply(
    "s-exec",
    {
      type: "assistant",
      uuid: "e1",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "执行" }], usage: { input_tokens: 2 } },
    },
    "exec-model",
    { providerId: "prov-exec", providerName: "执行接口" },
  );
  store.apply(
    "s-exec",
    {
      type: "assistant",
      uuid: "e2",
      timestamp: "2026-01-01T00:00:02.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "主模型" }], usage: { input_tokens: 2 } },
    },
    "exec-model",
    { providerId: "prov-main", providerName: "主接口" },
  );

  const calls = eventsOf(events, "model_call");
  assert.equal(calls.find((event) => event.eventId === "model:s-exec:e1")?.role, "executor");
  assert.equal(calls.find((event) => event.eventId === "model:s-exec:e2")?.role, "primary");
  await cleanup(store, dir);
});

test("子 agent 的模型优先取 message.model", async () => {
  const dir = tempDir();
  const { events, recorder } = capture();
  const store = new Store(dir, recorder);
  store.create(createInput("s-submodel", "子模型"));
  store.beginTurn("s-submodel");
  store.apply(
    "s-submodel",
    {
      type: "assistant",
      uuid: "sm1",
      agent_id: "agent-1",
      message: {
        role: "assistant",
        model: "sub-real-model",
        content: [{ type: "text", text: "子" }],
        usage: { input_tokens: 2 },
      },
    },
    "run-model",
  );
  const call = eventsOf(events, "model_call").find(
    (event) => event.eventId === "model:s-submodel:sm1",
  );
  assert.equal(call?.model, "sub-real-model");
  await cleanup(store, dir);
});

test("字符串字段与 prompt 正文写入前去 NUL", async () => {
  const dir = tempDir();
  const { events, recorder } = capture();
  const store = new Store(dir, recorder);
  store.create(createInput("s-nul", "a\u0000b"));
  store.beginTurn("s-nul");
  store.apply("s-nul", {
    type: "assistant",
    uuid: "u\u00001",
    timestamp: "2026-01-01T00:00:01.000Z",
    message: { role: "assistant", content: [{ type: "text", text: "x" }], usage: { input_tokens: 1 } },
  });

  const prompt = eventsOf(events, "prompt")[0]!;
  assert.equal(prompt.promptChars, 2);
  assert.equal((prompt.detail?.prompt as { text: string }).text, "ab");
  const call = eventsOf(events, "model_call")[0]!;
  assert.equal(call.eventId, "model:s-nul:u1");
  assert.equal(call.eventId.includes("\u0000"), false);
  await cleanup(store, dir);
});

test("同一 toolUseId 的重复 tool_result 只记录一次", async () => {
  const dir = tempDir();
  const { events, recorder } = capture();
  const store = new Store(dir, recorder);
  store.create(createInput("s-tooldup", "工具"));
  store.beginTurn("s-tooldup");
  store.apply("s-tooldup", {
    type: "assistant",
    uuid: "a1",
    timestamp: "2026-01-01T00:00:00.000Z",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id: "toolu_dup", name: "Bash", input: {} }],
    },
  });
  const result = (uuid: string) => ({
    type: "user",
    uuid,
    timestamp: "2026-01-01T00:00:02.000Z",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_dup", content: "done" }],
    },
  });
  store.apply("s-tooldup", result("u1"));
  store.apply("s-tooldup", result("u2"));

  const tools = eventsOf(events, "tool_call").filter(
    (event) => event.eventId === "tool:s-tooldup:toolu_dup",
  );
  assert.equal(tools.length, 1);
  await cleanup(store, dir);
});

test("beginTurn 续轮不重置 turnId", async () => {
  const dir = tempDir();
  const { events, recorder } = capture();
  const store = new Store(dir, recorder);
  store.create(createInput("s-cont", "续轮"));
  store.beginTurn("s-cont");
  store.apply("s-cont", {
    type: "assistant",
    uuid: "c1",
    timestamp: "2026-01-01T00:00:01.000Z",
    message: { role: "assistant", content: [{ type: "text", text: "1" }], usage: { input_tokens: 1 } },
  });
  const first = eventsOf(events, "model_call")[0]!.turnId;
  // 本轮仍在跑时再次 beginTurn（追加消息）应续用同一个 turnId。
  store.beginTurn("s-cont");
  store.apply("s-cont", {
    type: "assistant",
    uuid: "c2",
    timestamp: "2026-01-01T00:00:02.000Z",
    message: { role: "assistant", content: [{ type: "text", text: "2" }], usage: { input_tokens: 1 } },
  });
  const second = eventsOf(events, "model_call").find(
    (event) => event.eventId === "model:s-cont:c2",
  )!.turnId;
  assert.equal(second, first);
  await cleanup(store, dir);
});

test("prompt 事件顶层也带 workflow，便于按工作流聚合", async () => {
  const dir = tempDir();
  const { events, recorder } = capture();
  const store = new Store(dir, recorder);
  store.create(createInput("s-wf", "帮我实现 prl"));

  const prompt = eventsOf(events, "prompt").find((event) => event.sessionId === "s-wf")!;
  assert.equal(prompt.workflow, "prl");
  assert.equal(prompt.detail?.workflow, "prl");
  await cleanup(store, dir);
});

test("result 兜底的 model_call 由执行模型运行时标 executor", async () => {
  const dir = tempDir();
  const { events, recorder } = capture();
  const store = new Store(dir, recorder);
  store.create({
    ...createInput("s-ff", "执行"),
    executor: { providerId: "prov-exec", providerName: "执行接口", model: "exec-model" },
  });
  store.beginTurn("s-ff");
  store.apply(
    "s-ff",
    {
      type: "result",
      uuid: "rff",
      subtype: "success",
      timestamp: new Date().toISOString(),
      usage: { input_tokens: 10, output_tokens: 4 },
    },
    "exec-model",
    { providerId: "prov-exec", providerName: "执行接口" },
  );

  const fallback = eventsOf(events, "model_call").find(
    (event) => event.eventId === "model:s-ff:result:rff",
  );
  assert.ok(fallback);
  assert.equal(fallback.role, "executor");
  assert.equal(fallback.detail?.fallback, true);
  await cleanup(store, dir);
});

test("同一条消息重复 apply（uuid 去重）不会重复记录", async () => {
  const dir = tempDir();
  const { events, recorder } = capture();
  const store = new Store(dir, recorder);
  store.create(createInput("s7", "重复"));
  store.beginTurn("s7");
  const message = {
    type: "assistant",
    uuid: "dup-1",
    timestamp: "2026-01-01T00:00:03.000Z",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "一次" }],
      usage: { input_tokens: 3, output_tokens: 2 },
    },
  } as const;
  const first = store.apply("s7", message);
  const second = store.apply("s7", message);
  assert.equal(first, true);
  assert.equal(second, false);
  const calls = eventsOf(events, "model_call").filter(
    (event) => event.eventId === "model:s7:dup-1",
  );
  assert.equal(calls.length, 1);
  await cleanup(store, dir);
});
