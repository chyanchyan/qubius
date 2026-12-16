import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  agyAgentModeArgs,
  createAgyAgentSession,
  runAgyAgentTurn,
  type AgyAgentDeps,
  type AgyAgentEvent,
  type AgyAgentProcess,
  type AgyAgentRunner,
  type AgyAgentRunnerInput,
  type AgyAgentTurnInput,
} from "./agy-agent.js";

function input(overrides: Partial<AgyAgentTurnInput> = {}): AgyAgentTurnInput {
  return {
    cwd: "/tmp/workspace",
    model: "Gemini 4 Neon (High)",
    prompt: "修一下 bug",
    permission: "acceptEdits",
    timeoutMs: 1000,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function runner(
  lines: Array<unknown>,
  result: Partial<Awaited<ReturnType<AgyAgentRunner>>> = {},
  onCall?: (value: AgyAgentRunnerInput) => void,
): AgyAgentRunner {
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

test("agyAgentModeArgs：项目权限映射到 agy 执行参数", () => {
  assert.deepEqual(agyAgentModeArgs("plan"), ["--mode", "plan"]);
  assert.deepEqual(agyAgentModeArgs("acceptEdits"), ["--mode", "accept-edits"]);
  assert.deepEqual(agyAgentModeArgs("auto"), ["--mode", "auto"]);
  assert.deepEqual(agyAgentModeArgs("bypassPermissions"), ["--mode", "auto", "--dangerously-skip-permissions"]);
  assert.deepEqual(agyAgentModeArgs("default"), []);
  assert.deepEqual(agyAgentModeArgs(undefined), []);
});

test("runAgyAgentTurn：无头 agent argv、stdin 和流式事件解析", async () => {
  let called: AgyAgentRunnerInput | undefined;
  const events: AgyAgentEvent[] = [];
  const deps = {
    findAgy: () => "/opt/agy",
    env: {
      PATH: "/usr/bin",
      HOME: "/home/test",
      QUBIUS_AUTH_TOKEN: "qubius-token-value",
      ANTHROPIC_API_KEY: "anthropic-key-value",
    },
    runner: runner([
      { event: "init", conversation_id: "conv-1", init: { model: "Gemini 4 Neon (High)", permission_mode: "always-proceed" } },
      { event: "step_update", step_update: { conversation_id: "conv-1", step_index: 0, state: "DONE", step_type: "user_input" } },
      {
        event: "step_update",
        step_update: {
          conversation_id: "conv-1",
          step_index: 1,
          state: "DONE",
          step_type: "agent_response",
          duration_seconds: 1.2,
          usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 5 },
        },
      },
      {
        event: "step_update",
        step_update: {
          conversation_id: "conv-1",
          step_index: 2,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "run_command",
          tool_info: { name: "run_command", parameters: { CommandLine: "echo hi" } },
        },
      },
      {
        event: "step_update",
        step_update: {
          conversation_id: "conv-1",
          step_index: 2,
          state: "DONE",
          step_type: "tool",
          tool_name: "run_command",
          tool_info: {
            name: "run_command",
            parameters: { CommandLine: "echo hi" },
            output: "hi\n",
          },
        },
      },
      { event: "step_update", step_update: { conversation_id: "conv-1", step_index: 3, state: "ACTIVE", step_type: "agent_response", text_delta: "完成" } },
      { event: "step_update", step_update: { conversation_id: "conv-1", step_index: 3, state: "DONE", step_type: "agent_response", text_delta: "了" } },
      {
        event: "result",
        result: {
          conversation_id: "conv-1",
          status: "SUCCESS",
          response: "完成了",
          usage: { input_tokens: 120, output_tokens: 25, cache_read_tokens: 5 },
        },
      },
    ], {}, (value) => {
      called = value;
    }),
  };

  const turn = await runAgyAgentTurn(deps, input({
    onEvent: (event) => events.push(event),
  }));

  assert.ok(called);
  assert.equal(called!.cwd, "/tmp/workspace");
  assert.deepEqual(called!.argv.slice(1), [
    "--mode", "accept-edits",
    "--disable-slash-commands",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--model", "Gemini 4 Neon (High)",
  ]);
  const payload = JSON.parse(called!.stdin) as { event: string; message: { content: string } };
  assert.equal(payload.event, "user");
  assert.equal(payload.message.content, "修一下 bug");
  assert.equal(called!.env.PATH, "/usr/bin");
  assert.equal(called!.env.HOME, "/home/test");
  assert.equal(called!.env.QUBIUS_AUTH_TOKEN, undefined);
  assert.equal(called!.env.ANTHROPIC_API_KEY, undefined);

  assert.equal(turn.text, "完成了");
  assert.equal(turn.conversationId, "conv-1");
  assert.deepEqual(turn.toolNames, ["run_command"]);
  assert.deepEqual(turn.usage, { input: 120, output: 25, cacheRead: 5, cacheWrite: 0 });
  assert.equal(turn.error, undefined);
  assert.deepEqual(events, [
    { kind: "tool-start", id: "agy-step-2", name: "run_command", input: { CommandLine: "echo hi" } },
    { kind: "tool-end", id: "agy-step-2", ok: true, output: "hi\n" },
    { kind: "text", text: "完成" },
    { kind: "text", text: "了" },
  ]);
});

test("runAgyAgentTurn：工具 ERROR 回填失败信息和 is_error", async () => {
  const events: AgyAgentEvent[] = [];
  const turn = await runAgyAgentTurn({
    findAgy: () => "/opt/agy",
    runner: runner([
      {
        event: "step_update",
        step_update: {
          step_index: 3,
          state: "ERROR",
          step_type: "tool",
          tool_name: "run_command",
          tool_info: {
            name: "run_command",
            parameters: { CommandLine: "false" },
            error: { type: "TOOL_ERROR", message: "命令失败" },
          },
        },
      },
      { event: "result", result: { status: "SUCCESS", response: "执行了", usage: { input_tokens: 1, output_tokens: 1 } } },
    ]),
  }, input({ onEvent: (event) => events.push(event) }));
  assert.equal(turn.text, "执行了");
  assert.deepEqual(events, [
    { kind: "tool-start", id: "agy-step-3", name: "run_command", input: { CommandLine: "false" } },
    { kind: "tool-end", id: "agy-step-3", ok: false, output: "命令失败" },
  ]);
});

test("runAgyAgentTurn：只有工具调用没有正文按成功处理", async () => {
  const turn = await runAgyAgentTurn({
    findAgy: () => "/opt/agy",
    runner: runner([
      {
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "DONE",
          step_type: "tool",
          tool_name: "write_to_file",
          tool_info: { name: "write_to_file", parameters: { Path: "a.txt" }, output: "ok" },
        },
      },
      { event: "result", result: { status: "SUCCESS", response: "", usage: { input_tokens: 3, output_tokens: 4 } } },
    ]),
  }, input());
  assert.equal(turn.text, "");
  assert.equal(turn.error, undefined);
  assert.deepEqual(turn.toolNames, ["write_to_file"]);
  assert.deepEqual(turn.usage, { input: 3, output: 4, cacheRead: 0, cacheWrite: 0 });
});

test("runAgyAgentTurn：result 没有 usage 时回退累加 agent_response 步骤用量", async () => {
  const turn = await runAgyAgentTurn({
    findAgy: () => "/opt/agy",
    runner: runner([
      { event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "agent_response", usage: { input_tokens: 10, output_tokens: 2, cache_read_tokens: 3 } } },
      { event: "step_update", step_update: { step_index: 2, state: "ACTIVE", step_type: "agent_response", text_delta: "好" } },
      { event: "step_update", step_update: { step_index: 2, state: "DONE", step_type: "agent_response", usage: { input_tokens: 20, output_tokens: 4, cache_read_tokens: 1 } } },
      { event: "result", result: { status: "SUCCESS", response: "好" } },
    ]),
  }, input());
  assert.deepEqual(turn.usage, { input: 30, output: 6, cacheRead: 4, cacheWrite: 0 });
});

test("runAgyAgentTurn：status 非 SUCCESS 返回错误并识别未登录", async () => {
  const failed = await runAgyAgentTurn({
    findAgy: () => "/opt/agy",
    runner: runner([
      { event: "result", result: { status: "ERROR", response: "", error: "authentication required" } },
    ]),
  }, input());
  assert.equal(failed.aborted, false);
  assert.match(failed.error ?? "", /authentication required/);
  assert.match(failed.error ?? "", /未登录/);
});

test("runAgyAgentTurn：空回答带 denied_actions 时说明被拒绝的操作", async () => {
  const denied = await runAgyAgentTurn({
    findAgy: () => "/opt/agy",
    runner: runner([
      {
        event: "result",
        result: {
          status: "SUCCESS",
          response: "",
          denied_actions: [
            { action: "command", display_name: "run_command" },
            "write_file",
          ],
        },
      },
    ]),
  }, input());
  assert.match(denied.error ?? "", /被拒绝的操作.*command run_command.*write_file/);
});

test("runAgyAgentTurn：超时和停止分别报错/返回中止", async () => {
  await assert.rejects(
    runAgyAgentTurn({
      findAgy: () => "/opt/agy",
      runner: runner([], { timedOut: true }),
    }, input()),
    /长时间没有输出/,
  );
  const stopped = await runAgyAgentTurn({
    findAgy: () => "/opt/agy",
    runner: runner([], { aborted: true }),
  }, input());
  assert.equal(stopped.aborted, true);
});

test("runAgyAgentTurn：找不到 agy 或没有 result 时报错", async () => {
  await assert.rejects(
    runAgyAgentTurn({ findAgy: () => undefined, env: {}, runner: runner([]) }, input()),
    /找不到 agy/,
  );
  await assert.rejects(
    runAgyAgentTurn({
      findAgy: () => "/opt/agy",
      runner: runner([], { exitCode: 1, stderr: "boom" }),
    }, input()),
    /没有返回结果.*boom/,
  );
});

test("runAgyAgentTurn：bypassPermissions 传 --dangerously-skip-permissions", async () => {
  let argv: string[] = [];
  await runAgyAgentTurn({
    findAgy: () => "/opt/agy",
    runner: runner([
      { event: "result", result: { status: "SUCCESS", response: "ok" } },
    ], {}, (value) => {
      argv = value.argv;
    }),
  }, input({ permission: "bypassPermissions" }));
  assert.deepEqual(argv.slice(1, 4), ["--mode", "auto", "--dangerously-skip-permissions"]);
});

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** 模拟一个常驻 agy 子进程：记录 stdin 写入，允许测试往 stdout/stderr 推事件。 */
function fakeAgyProcess() {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const writes: string[] = [];
  stdin.write = ((chunk: string | Uint8Array) => {
    writes.push(String(chunk));
    return true;
  }) as typeof stdin.write;
  let killed = 0;
  const proc = Object.assign(emitter, {
    pid: 4321,
    stdin,
    stdout,
    stderr,
    kill: () => {
      killed += 1;
      return true;
    },
  }) as unknown as AgyAgentProcess;
  return {
    proc,
    writes,
    lines(events: unknown[]) {
      stdout.write(events.map((event) => JSON.stringify(event)).join("\n") + "\n");
    },
    stderrText(text: string) {
      stderr.write(text);
    },
    exit() {
      emitter.emit("close", 0, null);
    },
    get killed() {
      return killed;
    },
  };
}

function okResult(response: string, usage = { input_tokens: 1, output_tokens: 2 }) {
  return { event: "result", result: { status: "SUCCESS", response, usage } };
}

test("AgyAgentSession：同一进程连续处理多轮，进程退出后下一轮重建", async () => {
  const spawned: Array<ReturnType<typeof fakeAgyProcess>> = [];
  const spawnInputs: Array<{ argv: string[]; cwd: string; env: NodeJS.ProcessEnv }> = [];
  const deps: AgyAgentDeps = {
    findAgy: () => "/opt/agy",
    env: { PATH: "/usr/bin", HOME: "/home/test", QUBIUS_AUTH_TOKEN: "secret" },
    spawnProcess: (input) => {
      spawnInputs.push(input);
      const fake = fakeAgyProcess();
      spawned.push(fake);
      return fake.proc;
    },
  };
  const session = createAgyAgentSession(deps, {
    cwd: "/tmp/workspace",
    model: "Gemini 4 Neon (High)",
    permission: "acceptEdits",
  });
  try {
    const first = session.runTurn({ prompt: "第一轮", timeoutMs: 2000, signal: new AbortController().signal });
    await flushMicrotasks();
    assert.equal(spawned.length, 1);
    assert.equal(spawnInputs[0]!.cwd, "/tmp/workspace");
    assert.deepEqual(spawnInputs[0]!.argv.slice(1), [
      "--mode", "accept-edits",
      "--disable-slash-commands",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--model", "Gemini 4 Neon (High)",
    ]);
    assert.equal(spawnInputs[0]!.env.QUBIUS_AUTH_TOKEN, undefined);
    assert.equal(spawnInputs[0]!.env.NO_COLOR, "1");
    assert.equal(spawned[0]!.writes.length, 1);
    assert.equal(JSON.parse(spawned[0]!.writes[0]!)!.message.content, "第一轮");
    spawned[0]!.lines([okResult("第一轮完成")]);
    assert.equal((await first).text, "第一轮完成");
    assert.equal(spawned[0]!.killed, 0);

    const second = session.runTurn({ prompt: "第二轮", timeoutMs: 2000, signal: new AbortController().signal });
    await flushMicrotasks();
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0]!.writes.length, 2);
    assert.equal(JSON.parse(spawned[0]!.writes[1]!)!.message.content, "第二轮");
    spawned[0]!.lines([okResult("第二轮完成", { input_tokens: 3, output_tokens: 4 })]);
    const secondResult = await second;
    assert.equal(secondResult.text, "第二轮完成");
    assert.deepEqual(secondResult.usage, { input: 3, output: 4, cacheRead: 0, cacheWrite: 0 });

    // 进程异常退出后，下一轮自动换新进程。
    spawned[0]!.exit();
    const third = session.runTurn({ prompt: "第三轮", timeoutMs: 2000, signal: new AbortController().signal });
    await flushMicrotasks();
    assert.equal(spawned.length, 2);
    spawned[1]!.lines([okResult("第三轮完成")]);
    assert.equal((await third).text, "第三轮完成");
  } finally {
    session.close();
  }
  assert.equal(spawned[1]!.killed, 1);
});

test("AgyAgentSession：中止会杀掉进程树并返回 aborted，下一轮重建进程", async () => {
  const spawned: Array<ReturnType<typeof fakeAgyProcess>> = [];
  const session = createAgyAgentSession({
    findAgy: () => "/opt/agy",
    env: {},
    spawnProcess: () => {
      const fake = fakeAgyProcess();
      spawned.push(fake);
      return fake.proc;
    },
  }, { cwd: "/tmp/workspace", model: "m" });
  try {
    const abort = new AbortController();
    const turn = session.runTurn({ prompt: "做点事", timeoutMs: 2000, signal: abort.signal });
    await flushMicrotasks();
    abort.abort();
    const result = await turn;
    assert.equal(result.aborted, true);
    assert.equal(spawned[0]!.killed, 1);

    const next = session.runTurn({ prompt: "继续", timeoutMs: 2000, signal: new AbortController().signal });
    await flushMicrotasks();
    assert.equal(spawned.length, 2);
    spawned[1]!.lines([okResult("好")]);
    assert.equal((await next).text, "好");
  } finally {
    session.close();
  }
});

test("AgyAgentSession：空转超时报错并杀掉进程", async () => {
  const spawned: Array<ReturnType<typeof fakeAgyProcess>> = [];
  const session = createAgyAgentSession({
    findAgy: () => "/opt/agy",
    env: {},
    spawnProcess: () => {
      const fake = fakeAgyProcess();
      spawned.push(fake);
      return fake.proc;
    },
  }, { cwd: "/tmp/workspace", model: "m" });
  try {
    await assert.rejects(
      session.runTurn({ prompt: "卡住", timeoutMs: 20, signal: new AbortController().signal }),
      /长时间没有输出/,
    );
    assert.equal(spawned[0]!.killed, 1);
  } finally {
    session.close();
  }
});

test("AgyAgentSession：进程没有 result 就退出时报错并带 stderr", async () => {
  const spawned: Array<ReturnType<typeof fakeAgyProcess>> = [];
  const session = createAgyAgentSession({
    findAgy: () => "/opt/agy",
    env: {},
    spawnProcess: () => {
      const fake = fakeAgyProcess();
      spawned.push(fake);
      return fake.proc;
    },
  }, { cwd: "/tmp/workspace", model: "m" });
  try {
    const turn = session.runTurn({ prompt: "跑一下", timeoutMs: 2000, signal: new AbortController().signal });
    await flushMicrotasks();
    spawned[0]!.stderrText("boom");
    spawned[0]!.exit();
    await assert.rejects(turn, /没有返回结果.*boom/);
  } finally {
    session.close();
  }
});

test("runAgyAgentTurn：未注入 runner 时通过持久会话执行并关闭进程", async () => {
  const spawned: Array<ReturnType<typeof fakeAgyProcess>> = [];
  const turn = runAgyAgentTurn({
    findAgy: () => "/opt/agy",
    env: {},
    spawnProcess: () => {
      const fake = fakeAgyProcess();
      spawned.push(fake);
      return fake.proc;
    },
  }, input());
  await flushMicrotasks();
  assert.equal(spawned.length, 1);
  spawned[0]!.lines([okResult("完成了")]);
  const result = await turn;
  assert.equal(result.text, "完成了");
  assert.equal(spawned[0]!.killed, 1);
});
