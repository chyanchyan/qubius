import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AGY_TEXT_ONLY_DENY_RULES,
  agyTextOnlySettings,
  callAgyText,
  defaultFindAgy,
  mapAgyUsage,
  parseAgyStream,
  prepareAgyTextOnlyWorkspace,
  type AgyRunInput,
  type AgyRunResult,
  type AgyRunner,
  type AgyTextInput,
} from "./agy.js";

function signal(): AbortSignal {
  return new AbortController().signal;
}

function input(overrides: Partial<AgyTextInput> = {}): AgyTextInput {
  return {
    model: "antigravity-pro",
    systemPrompt: "你是审阅者",
    prompt: "结论：PASS",
    timeoutMs: 1000,
    signal: signal(),
    ...overrides,
  };
}

function runner(
  result: Partial<AgyRunResult>,
  onCall?: (value: AgyRunInput) => void,
): AgyRunner {
  return async (value) => {
    onCall?.(value);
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

/** 用一组 NDJSON 事件拼出 stdout；result 事件用给定 envelope。 */
function stdoutOf(events: Array<unknown>): string {
  return events.map((event) => JSON.stringify(event)).join("\n") + "\n";
}

test("parseAgyStream：累计 agent_response 的 text_delta，以最后一个 result 为准", () => {
  const stdout = stdoutOf([
    { event: "init", init: { model: "antigravity-pro" } },
    { event: "step_update", step_update: { step_type: "agent_response", text_delta: "第一段" } },
    "这不是 JSON 行",
    { event: "step_update", step_update: { step_type: "agent_response", text_delta: "第二段" } },
    { event: "result", result: { status: "SUCCESS", response: "最终答案" } },
  ]);
  const parsed = parseAgyStream(stdout);
  assert.equal(parsed.accumulated, "第一段第二段");
  assert.deepEqual(parsed.result, { status: "SUCCESS", response: "最终答案" });
});

test("parseAgyStream：忽略非 agent_response 的 step_update 与工具输出", () => {
  const stdout = stdoutOf([
    { event: "step_update", step_update: { step_type: "tool_use", text_delta: "工具输出" } },
    { event: "step_update", step_update: { text_delta: "没有 step_type 的增量" } },
    { event: "step_update", step_update: { step_type: "agent_response", text_delta: "正文" } },
  ]);
  assert.equal(parseAgyStream(stdout).accumulated, "正文");
});

test("parseAgyStream：非 JSON 行被忽略，result 缺失时返回 undefined", () => {
  const stdout = stdoutOf([
    { event: "init" },
    { event: "step_update", step_update: { step_type: "agent_response", text_delta: "只有过程" } },
  ]) + "not-json\n";
  const parsed = parseAgyStream(stdout);
  assert.equal(parsed.accumulated, "只有过程");
  assert.equal(parsed.result, undefined);
});

test("mapAgyUsage：snake_case 映射，cacheWrite 恒为 0", () => {
  assert.deepEqual(
    mapAgyUsage({ input_tokens: 10, output_tokens: 20, cache_read_tokens: 30 }),
    { input: 10, output: 20, cacheRead: 30, cacheWrite: 0 },
  );
  assert.deepEqual(mapAgyUsage({}), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(mapAgyUsage(undefined), undefined);
});

test("callAgyText：拼接 system prompt，argv 带 --model，stdin 是 stream-json 单行", async () => {
  let captured: AgyRunInput | undefined;
  const result = await callAgyText(
    {
      findAgy: () => "/opt/agy",
      runner: runner({
        stdout: stdoutOf([{ event: "result", result: { status: "SUCCESS", response: "好" } }]),
      }, (value) => {
        captured = value;
      }),
    },
    input(),
  );

  assert.equal(result.text, "好");
  assert.ok(captured);
  assert.deepEqual(captured.argv.slice(1), [
    "--mode", "plan",
    "--disable-slash-commands",
    "--settings", agyTextOnlySettings(),
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--model", "antigravity-pro",
  ]);
  const payload = JSON.parse(captured.stdin) as { event: string; message: { content: string } };
  assert.equal(payload.event, "user");
  assert.equal(payload.message.content, "你是审阅者\n\n结论：PASS");
});

test("callAgyText：子进程环境去掉服务端凭据，保留 PATH/HOME", async () => {
  let captured: AgyRunInput | undefined;
  await callAgyText(
    {
      findAgy: () => "/opt/agy",
      env: {
        PATH: "/usr/bin",
        HOME: "/home/test",
        QUBIUS_AUTH_TOKEN: "qubius-token-value",
        ANTHROPIC_API_KEY: "anthropic-key-value",
        GITEA_TOKEN: "gitea-token-value",
      },
      runner: runner({
        stdout: stdoutOf([{ event: "result", result: { status: "SUCCESS", response: "好" } }]),
      }, (value) => {
        captured = value;
      }),
    },
    input(),
  );
  assert.ok(captured);
  assert.equal(captured.env.PATH, "/usr/bin");
  assert.equal(captured.env.HOME, "/home/test");
  for (const name of ["QUBIUS_AUTH_TOKEN", "ANTHROPIC_API_KEY", "GITEA_TOKEN"]) {
    assert.equal(captured.env[name], undefined, name);
  }
});

test("agyTextOnlySettings：拒绝文件、命令、网络和 MCP 操作", () => {
  const parsed = JSON.parse(agyTextOnlySettings()) as {
    permissions: { allow: string[]; ask: string[]; deny: string[] };
  };
  assert.deepEqual(parsed.permissions.allow, []);
  assert.deepEqual(parsed.permissions.ask, []);
  assert.deepEqual(parsed.permissions.deny, [...AGY_TEXT_ONLY_DENY_RULES]);
  assert.ok(parsed.permissions.deny.includes("command(*)"));
  assert.ok(parsed.permissions.deny.includes("read_file(*)"));
  assert.ok(parsed.permissions.deny.includes("mcp(*)"));
});

test("prepareAgyTextOnlyWorkspace：写 PreToolUse 拒绝 hook，脚本无条件 deny", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "qubius-agy-test-"));
  try {
    prepareAgyTextOnlyWorkspace(cwd);
    const agents = path.join(cwd, ".agents");
    const hooks = JSON.parse(fs.readFileSync(path.join(agents, "hooks.json"), "utf8")) as {
      "qubius-text-only": {
        PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }>;
      };
    };
    const group = hooks["qubius-text-only"].PreToolUse[0]!;
    assert.equal(group.matcher, "*");
    assert.match(group.hooks[0]!.command, /deny-all\.mjs/);
    const output = execFileSync(process.execPath, [path.join(agents, "deny-all.mjs")], {
      input: JSON.stringify({ hookEventName: "PreToolUse" }),
      encoding: "utf8",
    });
    const decision = JSON.parse(output) as { decision: string; reason: string };
    assert.equal(decision.decision, "deny");
    assert.match(decision.reason, /纯文本/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("callAgyText：response 为空时退回累计的 step_update.text_delta", async () => {
  const result = await callAgyText(
    {
      findAgy: () => "/opt/agy",
      runner: runner({
        stdout: stdoutOf([
          { event: "step_update", step_update: { step_type: "agent_response", text_delta: "结论：" } },
          { event: "step_update", step_update: { step_type: "agent_response", text_delta: "CHANGES" } },
          { event: "result", result: { status: "SUCCESS", response: "" } },
        ]),
      }),
    },
    input(),
  );
  assert.equal(result.text, "结论：CHANGES");
});

test("callAgyText：找不到 agy 报错", async () => {
  await assert.rejects(
    callAgyText({ findAgy: () => undefined, runner: runner({}) }, input()),
    /找不到 agy/,
  );
});

test("callAgyText：未登录报错", async () => {
  await assert.rejects(
    callAgyText({
      findAgy: () => "/opt/agy",
      runner: runner({ stderr: "authentication failed or timed out\n" }),
    }, input()),
    /未登录/,
  );
});

test("callAgyText：status 非 SUCCESS 报错并带 result.error", async () => {
  await assert.rejects(
    callAgyText({
      findAgy: () => "/opt/agy",
      runner: runner({
        stdout: stdoutOf([{ event: "result", result: { status: "FAILED", error: "配额用尽" } }]),
      }),
    }, input()),
    /调用失败.*配额用尽/,
  );
});

test("callAgyText：空回答报错", async () => {
  await assert.rejects(
    callAgyText({
      findAgy: () => "/opt/agy",
      runner: runner({
        stdout: stdoutOf([{ event: "result", result: { status: "SUCCESS", response: "" } }]),
      }),
    }, input()),
    /没有返回内容/,
  );
});

test("callAgyText：空回答带 denied_actions 时说明被拒绝的操作", async () => {
  await assert.rejects(
    callAgyText({
      findAgy: () => "/opt/agy",
      runner: runner({
        stdout: stdoutOf([{
          event: "result",
          result: { status: "SUCCESS", response: "", denied_actions: ["shell", "edit"] },
        }]),
      }),
    }, input()),
    /被拒绝的操作：shell、edit/,
  );
});

test("callAgyText：超时报错", async () => {
  await assert.rejects(
    callAgyText({
      findAgy: () => "/opt/agy",
      runner: runner({ timedOut: true }),
    }, input()),
    /超时/,
  );
});

test("callAgyText：中止报错", async () => {
  await assert.rejects(
    callAgyText({
      findAgy: () => "/opt/agy",
      runner: runner({ aborted: true }),
    }, input()),
    /已停止/,
  );
});

test("callAgyText：usage 从 result 映射", async () => {
  const result = await callAgyText(
    {
      findAgy: () => "/opt/agy",
      runner: runner({
        stdout: stdoutOf([{
          event: "result",
          result: {
            status: "SUCCESS",
            response: "好",
            usage: { input_tokens: 7, output_tokens: 9, cache_read_tokens: 2 },
          },
        }]),
      }),
    },
    input(),
  );
  assert.deepEqual(result.usage, { input: 7, output: 9, cacheRead: 2, cacheWrite: 0 });
});

test("defaultFindAgy：AGY_BIN 优先于 PATH 和家目录", () => {
  const found = defaultFindAgy({ ...process.env, AGY_BIN: "/custom/agy" });
  assert.equal(found, "/custom/agy");
});
