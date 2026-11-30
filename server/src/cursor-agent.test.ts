import assert from "node:assert/strict";
import test from "node:test";
import {
  runCursorAgentTurn,
  type CursorAgentRunner,
  type CursorAgentRunnerInput,
  type CursorAgentTurnInput,
} from "./cursor-agent.js";

function input(overrides: Partial<CursorAgentTurnInput> = {}): CursorAgentTurnInput {
  return {
    cwd: "/tmp/workspace",
    model: "grok-4.7",
    prompt: "修一下 bug",
    timeoutMs: 1000,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function runner(
  lines: Array<unknown>,
  result: Partial<Awaited<ReturnType<CursorAgentRunner>>> = {},
  onCall?: (value: CursorAgentRunnerInput) => void,
): CursorAgentRunner {
  return async (value) => {
    onCall?.(value);
    for (const line of lines) value.onLine?.(JSON.stringify(line));
    return {
      stdout: "",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      aborted: false,
      ...result,
    };
  };
}

test("runCursorAgentTurn：agent 模式 argv，流式正文、工具和 usage 都能解析", async () => {
  let called: CursorAgentRunnerInput | undefined;
  const events: string[] = [];
  const deps = {
    findCursor: () => "/usr/bin/cursor-agent",
    env: {},
    runner: runner([
      { type: "system", subtype: "init", session_id: "chat-1" },
      { type: "thinking", subtype: "delta", text: "先想一下" },
      { type: "thinking", subtype: "completed" },
      // 带 timestamp_ms、没有 model_call_id：流式增量。
      { type: "assistant", timestamp_ms: 1, message: { role: "assistant", content: [{ type: "text", text: "我" }] } },
      { type: "assistant", timestamp_ms: 2, message: { role: "assistant", content: [{ type: "text", text: "先读" }] } },
      // 同一模型调用的完整消息：带 model_call_id，不能重复追加。
      {
        type: "assistant",
        timestamp_ms: 3,
        model_call_id: "call-1",
        message: { role: "assistant", content: [{ type: "text", text: "我先读" }] },
      },
      // 最后的完整回显：没有 timestamp_ms，同样不能重复。
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "我先读" }] } },
      {
        type: "tool_call",
        subtype: "started",
        call_id: "t1",
        tool_call: { readToolCall: { toolCallId: "t1", args: { path: "a.txt" } } },
      },
      {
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
      },
      { type: "assistant", timestamp_ms: 4, message: { role: "assistant", content: [{ type: "text", text: "hello" }] } },
      {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "我先读hello",
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 0 },
      },
    ], {}, (value) => {
      called = value;
    }),
  };
  const turn = await runCursorAgentTurn(deps, input({
    onEvent: (event) => events.push(event.kind),
  }));

  assert.ok(called);
  assert.equal(called!.cwd, "/tmp/workspace");
  assert.ok(called!.argv.includes("--trust"));
  assert.ok(called!.argv.includes("--stream-partial-output"));
  assert.ok(!called!.argv.includes("--mode"));
  assert.deepEqual(called!.argv.slice(called!.argv.indexOf("--model"), called!.argv.indexOf("--model") + 2), ["--model", "grok-4.7"]);
  assert.equal(called!.argv.at(-1), "修一下 bug");

  assert.equal(turn.text, "我先读hello");
  assert.deepEqual(turn.toolNames, ["Read"]);
  assert.deepEqual(turn.usage, { input: 10, output: 5, cacheRead: 3, cacheWrite: 0 });
  assert.equal(turn.error, undefined);
  assert.equal(turn.sessionId, "chat-1");
  assert.deepEqual(events, [
    "thinking",
    "thinking-done",
    "text",
    "text",
    "tool-start",
    "tool-end",
    "text",
  ]);
});

test("runCursorAgentTurn：force / plan 映射到 --force 与 --mode plan", async () => {
  const argvOf = async (overrides: Partial<CursorAgentTurnInput>): Promise<string[]> => {
    let argv: string[] = [];
    await runCursorAgentTurn({
      findCursor: () => "/usr/bin/cursor-agent",
      env: {},
      runner: runner([{ type: "result", subtype: "success", result: "ok" }], {}, (value) => {
        argv = value.argv;
      }),
    }, input(overrides));
    return argv;
  };
  const forced = await argvOf({ force: true });
  assert.ok(forced.includes("--force"));
  assert.ok(!forced.includes("--mode"));
  const planned = await argvOf({ plan: true });
  assert.deepEqual(planned.slice(planned.indexOf("--mode"), planned.indexOf("--mode") + 2), ["--mode", "plan"]);
  assert.ok(!planned.includes("--force"));
});

test("runCursorAgentTurn：API key 通过 CURSOR_API_KEY 传入", async () => {
  let env: NodeJS.ProcessEnv | undefined;
  await runCursorAgentTurn({
    findCursor: () => "/usr/bin/cursor-agent",
    env: {},
    runner: runner([{ type: "result", subtype: "success", result: "ok" }], {}, (value) => {
      env = value.env;
    }),
  }, input({ apiKey: "cursor-key" }));
  assert.equal(env?.CURSOR_API_KEY, "cursor-key");
  assert.equal(env?.NO_COLOR, undefined);
});

test("runCursorAgentTurn：超时和停止分别报错/返回中止", async () => {
  await assert.rejects(
    runCursorAgentTurn({
      findCursor: () => "/usr/bin/cursor-agent",
      env: {},
      runner: runner([], { timedOut: true }),
    }, input()),
    /长时间没有输出/,
  );
  const stopped = await runCursorAgentTurn({
    findCursor: () => "/usr/bin/cursor-agent",
    env: {},
    runner: runner([], { aborted: true }),
  }, input());
  assert.equal(stopped.aborted, true);
});

test("runCursorAgentTurn：result 失败和未登录给出可定位提示", async () => {
  const failed = await runCursorAgentTurn({
    findCursor: () => "/usr/bin/cursor-agent",
    env: {},
    runner: runner([{ type: "result", subtype: "error", is_error: true, error: "not logged in" }]),
  }, input());
  assert.equal(failed.aborted, false);
  assert.match(failed.error ?? "", /not logged in/);
  assert.match(failed.error ?? "", /本机 CLI 登录/);
});

test("runCursorAgentTurn：成功但没有正文按成功处理，失败时报错", async () => {
  const empty = await runCursorAgentTurn({
    findCursor: () => "/usr/bin/cursor-agent",
    env: {},
    runner: runner([{ type: "result", subtype: "success", result: "" }]),
  }, input());
  assert.equal(empty.text, "");
  assert.equal(empty.error, undefined);

  await assert.rejects(
    runCursorAgentTurn({
      findCursor: () => "/usr/bin/cursor-agent",
      env: {},
      runner: runner([], { exitCode: 1, stderr: "boom" }),
    }, input()),
    /没有返回内容/,
  );
  await assert.rejects(
    runCursorAgentTurn({ findCursor: () => undefined, env: {} }, input()),
    /找不到 cursor-agent/,
  );
});
