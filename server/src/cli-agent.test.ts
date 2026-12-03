import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  buildCliArgv,
  callCliText,
  findCliExecutable,
  mapCliUsage,
  runCliAgentTurn,
  type CliAgentEvent,
  type CliRunInput,
  type CliRunner,
  type CliTurnInput,
} from "./cli-agent.js";
import type { ProviderCliConfig } from "./types.js";

const CODEX_ARGS = [
  "exec",
  "--json",
  "--skip-git-repo-check",
  "--model",
  "{model}",
  "{prompt}",
];

function codexConfig(overrides: Partial<ProviderCliConfig> = {}): ProviderCliConfig {
  return {
    command: "codex",
    args: [...CODEX_ARGS],
    outputFormat: "jsonl",
    preset: "codex",
    ...overrides,
  };
}

function turnInput(overrides: Partial<CliTurnInput> = {}): CliTurnInput {
  return {
    config: codexConfig(),
    cwd: "/tmp/workspace",
    model: "gpt-5-codex",
    prompt: "修一下 bug",
    timeoutMs: 1000,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function runner(
  lines: Array<unknown>,
  result: Partial<Awaited<ReturnType<CliRunner>>> = {},
  onCall?: (value: CliRunInput) => void,
): CliRunner {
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

test("buildCliArgv：Codex 预设替换占位符并按授权补沙箱参数", () => {
  const normal = buildCliArgv(codexConfig(), {
    model: "gpt-5-codex",
    prompt: "你好",
    cwd: "/tmp/workspace",
  });
  assert.deepEqual(normal.slice(0, 6), [
    "exec", "--json", "--skip-git-repo-check", "--model", "gpt-5-codex", "--sandbox",
  ]);
  assert.deepEqual(normal.slice(6, 7), ["workspace-write"]);
  assert.equal(normal.at(-1), "你好");

  const planned = buildCliArgv(codexConfig(), {
    model: "gpt-5-codex",
    prompt: "只读",
    cwd: "/tmp/workspace",
    plan: true,
  });
  assert.equal(planned[planned.indexOf("--sandbox") + 1], "read-only");
  assert.equal(planned.at(-1), "只读");

  const forced = buildCliArgv(codexConfig(), {
    model: "gpt-5-codex",
    prompt: "全自动",
    cwd: "/tmp/workspace",
    force: true,
  });
  assert.ok(forced.includes("--dangerously-bypass-approvals-and-sandbox"));
  assert.ok(!forced.includes("--sandbox"));

  const textOnly = buildCliArgv(codexConfig(), {
    model: "gpt-5-codex",
    prompt: "标题",
    cwd: "/tmp/workspace",
    textOnly: true,
    force: true,
  });
  assert.equal(textOnly[textOnly.indexOf("--sandbox") + 1], "read-only");
});

test("buildCliArgv：提示词里的 $ 模式不会被当成替换语法", () => {
  const prompt = "fix $& bug and $'quote' and $`tick` and $$";
  const argv = buildCliArgv({
    command: "my-cli",
    args: ["{prompt}"],
    outputFormat: "text",
    preset: "generic",
  }, { model: "m", prompt, cwd: "/tmp/w" });
  assert.equal(argv.at(-1), prompt);
});

test("buildCliArgv：没有 {prompt} 时追加提示词，并保留用户自己的沙箱参数", () => {
  const argv = buildCliArgv(codexConfig({
    args: ["exec", "--json", "--model", "{model}"],
  }), { model: "m", prompt: "提示", cwd: "/tmp/w" });
  assert.equal(argv.at(-1), "提示");
  assert.equal(argv[argv.indexOf("--model") + 1], "m");
  assert.ok(argv.includes("--skip-git-repo-check"));
  assert.equal(argv[argv.indexOf("--sandbox") + 1], "workspace-write");

  const custom = buildCliArgv(codexConfig({
    args: ["exec", "--json", "--sandbox", "danger-full-access", "{prompt}"],
  }), { model: "m", prompt: "提示", cwd: "/tmp/w", plan: true });
  assert.equal(custom.filter((arg) => arg === "--sandbox").length, 1);
  assert.equal(custom[custom.indexOf("--sandbox") + 1], "danger-full-access");
});

test("runCliAgentTurn：解析 Codex JSONL 的正文、思考、工具和 usage", async () => {
  let called: CliRunInput | undefined;
  const events: CliAgentEvent[] = [];
  const deps = {
    findCommand: (command: string) => (command === "codex" ? "/usr/bin/codex" : undefined),
    env: { PATH: "/usr/bin", OPENAI_API_KEY: "service-key" },
    runner: runner([
      { type: "thread.started", thread_id: "thread-1" },
      { type: "item.completed", item: { id: "r1", type: "reasoning", text: "先想一下" } },
      {
        type: "item.started",
        item: { id: "c1", type: "command_execution", command: "ls" },
      },
      {
        type: "item.completed",
        item: {
          id: "c1",
          type: "command_execution",
          command: "ls",
          aggregated_output: "a.txt\n",
          exit_code: 0,
        },
      },
      { type: "item.completed", item: { id: "a1", type: "agent_message", text: "完成" } },
      {
        type: "turn.completed",
        usage: { input_tokens: 10, cached_input_tokens: 3, output_tokens: 5 },
      },
    ], {}, (value) => {
      called = value;
    }),
  };
  const turn = await runCliAgentTurn(deps, turnInput({
    config: codexConfig({ env: { OPENAI_API_KEY: "cli-key" } }),
    onEvent: (event) => events.push(event),
  }));

  assert.ok(called);
  assert.equal(called!.cwd, "/tmp/workspace");
  assert.equal(called!.env.OPENAI_API_KEY, "cli-key");
  // 沙箱参数按默认权限加在提示词之前。
  assert.equal(called!.argv[called!.argv.indexOf("--sandbox") + 1], "workspace-write");
  assert.equal(called!.argv.at(-1), "修一下 bug");

  assert.equal(turn.text, "完成");
  assert.deepEqual(turn.toolNames, ["Bash"]);
  assert.equal(turn.sessionId, "thread-1");
  assert.deepEqual(turn.usage, { input: 10, output: 5, cacheRead: 3, cacheWrite: 0 });
  assert.equal(turn.error, undefined);
  assert.deepEqual(events.map((event) => event.kind), [
    "thinking",
    "thinking-done",
    "tool-start",
    "tool-end",
    "text",
  ]);
  const toolEnd = events.find((event) => event.kind === "tool-end");
  assert.ok(toolEnd && toolEnd.kind === "tool-end" && toolEnd.ok);
  assert.match(String(toolEnd && "output" in toolEnd ? toolEnd.output : ""), /a\.txt/);
});

test("runCliAgentTurn：纯文本输出按行流式回调", async () => {
  const events: CliAgentEvent[] = [];
  const textRunner: CliRunner = async (value) => {
    for (const line of ["hello", "world"]) value.onLine?.(line);
    return { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false };
  };
  const deps = {
    findCommand: () => "/usr/bin/my-cli",
    env: {},
    runner: textRunner,
  };
  const turn = await runCliAgentTurn(deps, turnInput({
    config: {
      command: "my-cli",
      args: ["{prompt}"],
      outputFormat: "text",
      preset: "generic",
    },
    onEvent: (event) => events.push(event),
  }));
  assert.equal(turn.text, "hello\nworld");
  assert.deepEqual(events, [
    { kind: "text", text: "hello\n" },
    { kind: "text", text: "world\n" },
  ]);
});

test("runCliAgentTurn：text 模式保留空行", async () => {
  const events: CliAgentEvent[] = [];
  const textRunner: CliRunner = async (value) => {
    for (const line of ["para1", "", "para2"]) value.onLine?.(line);
    return { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false };
  };
  const turn = await runCliAgentTurn({
    findCommand: () => "/usr/bin/my-cli",
    env: {},
    runner: textRunner,
  }, turnInput({
    config: {
      command: "my-cli",
      args: ["{prompt}"],
      outputFormat: "text",
      preset: "generic",
    },
    onEvent: (event) => events.push(event),
  }));
  assert.equal(turn.text, "para1\n\npara2");
  assert.deepEqual(events, [
    { kind: "text", text: "para1\n" },
    { kind: "text", text: "\n" },
    { kind: "text", text: "para2\n" },
  ]);
});

test("runCliAgentTurn：找不到可执行文件时给出安装提示", async () => {
  await assert.rejects(
    runCliAgentTurn({
      findCommand: () => undefined,
      env: {},
      runner: runner([]),
    }, turnInput()),
    /找不到 CLI agent 可执行文件「codex」.*安装/,
  );
});

test("runCliAgentTurn：非零退出且没有正文时返回可读错误", async () => {
  const turn = await runCliAgentTurn({
    findCommand: () => "/usr/bin/codex",
    env: {},
    runner: runner([], { exitCode: 2, stderr: "not logged in" }),
  }, turnInput());
  assert.equal(turn.text, "");
  assert.match(turn.error ?? "", /退出码 2/);
  assert.match(turn.error ?? "", /未登录或密钥无效/);
});

test("callCliText：Codex 预设强制只读沙箱，在临时目录运行并清理", async () => {
  let called: CliRunInput | undefined;
  const result = await callCliText({
    findCommand: () => "/usr/bin/codex",
    env: { HOME: "/home/tester" },
    runner: runner([
      { type: "item.completed", item: { type: "agent_message", text: "计划如下" } },
      { type: "turn.completed", usage: { input_tokens: 4, output_tokens: 2 } },
    ], {}, (value) => {
      called = value;
    }),
  }, {
    config: codexConfig({ env: { OPENAI_API_KEY: "k" } }),
    model: "gpt-5-codex",
    systemPrompt: "你是规划模型",
    prompt: "给出计划",
    timeoutMs: 1000,
    signal: new AbortController().signal,
  });

  assert.ok(called);
  assert.notEqual(called!.cwd, "/tmp/workspace");
  assert.equal(called!.env.OPENAI_API_KEY, "k");
  assert.equal(called!.argv[called!.argv.indexOf("--sandbox") + 1], "read-only");
  assert.ok(called!.argv.at(-1)?.includes("你是规划模型"));
  assert.equal(result.text, "计划如下");
  assert.deepEqual(result.usage, { input: 4, output: 2, cacheRead: 0, cacheWrite: 0 });
  // runner 返回后临时目录已经清掉。
  assert.equal(fs.existsSync(called!.cwd), false);
});

test("findCliExecutable：支持绝对路径和 PATH 查找", () => {
  const dir = fs.mkdtempSync("/tmp/qubius-cli-test-");
  const file = `${dir}/my-agent`;
  try {
    fs.writeFileSync(file, "#!/bin/sh\necho hi\n", { mode: 0o755 });
    assert.equal(findCliExecutable(file, {}), file);
    assert.equal(findCliExecutable("my-agent", { PATH: dir }), file);
    assert.equal(findCliExecutable("missing-agent", { PATH: dir }), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mapCliUsage：兼容 snake_case 与 Codex 的 cached_input_tokens", () => {
  assert.deepEqual(
    mapCliUsage({ input_tokens: 7, output_tokens: 3, cached_input_tokens: 2 }),
    { input: 7, output: 3, cacheRead: 2, cacheWrite: 0 },
  );
  assert.deepEqual(
    mapCliUsage({ inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 }),
    { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
  );
  assert.equal(mapCliUsage({}), undefined);
});
