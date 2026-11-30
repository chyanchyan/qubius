import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CURSOR_TEXT_ONLY_CONFIG,
  callCursorText,
  defaultFindCursor,
  mapCursorUsage,
  parseCursorStream,
  prepareCursorTextOnlyConfig,
  type CursorRunInput,
  type CursorRunResult,
  type CursorRunner,
  type CursorTextInput,
} from "./cursor.js";

function signal(): AbortSignal {
  return new AbortController().signal;
}

function input(overrides: Partial<CursorTextInput> = {}): CursorTextInput {
  return {
    model: "gpt-5",
    systemPrompt: "你是审阅者",
    prompt: "结论：PASS",
    timeoutMs: 1000,
    signal: signal(),
    ...overrides,
  };
}

function runner(
  result: Partial<CursorRunResult>,
  onCall?: (value: CursorRunInput) => void,
): CursorRunner {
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

function stdoutOf(events: Array<unknown>): string {
  return events.map((event) => JSON.stringify(event)).join("\n") + "\n";
}

test("defaultFindCursor：CURSOR_BIN 优先于 PATH 和 home", () => {
  const found = defaultFindCursor({ ...process.env, CURSOR_BIN: "/custom/cursor-agent" });
  assert.equal(found, "/custom/cursor-agent");
});

test("prepareCursorTextOnlyConfig：写隔离配置，拒绝所有工具命名空间", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qubius-cursor-test-"));
  try {
    prepareCursorTextOnlyConfig(dir);
    const config = JSON.parse(fs.readFileSync(path.join(dir, "cli-config.json"), "utf8")) as {
      version: number;
      approvalMode: string;
      permissions: { allow: string[]; deny: string[] };
    };
    assert.equal(config.version, 1);
    assert.equal(config.approvalMode, "allowlist");
    assert.deepEqual(config.permissions.allow, []);
    assert.deepEqual(config.permissions.deny, CURSOR_TEXT_ONLY_CONFIG.permissions.deny);
    assert.ok(config.permissions.deny.includes("Read(**)"));
    assert.ok(config.permissions.deny.includes("Shell(*)"));
    assert.ok(config.permissions.deny.includes("Mcp(*:*)"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("callCursorText：argv 带 ask/stream-json/trust/model，提示词最后传入", async () => {
  let captured: CursorRunInput | undefined;
  const result = await callCursorText(
    {
      findCursor: () => "/opt/cursor-agent",
      env: {},
      runner: runner({
        stdout: stdoutOf([{ type: "result", subtype: "success", result: "好" }]),
      }, (value) => {
        captured = value;
      }),
    },
    input(),
  );

  assert.equal(result.text, "好");
  assert.ok(captured);
  assert.deepEqual(captured.argv.slice(1), [
    "-p",
    "--mode", "ask",
    "--output-format", "stream-json",
    "--trust",
    "--model", "gpt-5",
    "你是审阅者\n\n结论：PASS",
  ]);
});

test("callCursorText：配置里的 API key 通过 CURSOR_API_KEY 传入", async () => {
  let captured: CursorRunInput | undefined;
  await callCursorText(
    {
      findCursor: () => "/opt/cursor-agent",
      env: { PATH: "/usr/bin" },
      runner: runner({
        stdout: stdoutOf([{ type: "result", subtype: "success", result: "好" }]),
      }, (value) => {
        captured = value;
      }),
    },
    input({ apiKey: "cr-secret" }),
  );
  assert.equal(captured?.env.CURSOR_API_KEY, "cr-secret");
});

test("callCursorText：子进程环境去掉服务端凭据，CURSOR_API_KEY 单独注入", async () => {
  let captured: CursorRunInput | undefined;
  await callCursorText(
    {
      findCursor: () => "/opt/cursor-agent",
      env: {
        PATH: "/usr/bin",
        QUBIUS_AUTH_TOKEN: "qubius-token-value",
        ANTHROPIC_API_KEY: "anthropic-key-value",
        CURSOR_API_KEY: "env-cursor-key",
      },
      runner: runner({
        stdout: stdoutOf([{ type: "result", subtype: "success", result: "好" }]),
      }, (value) => {
        captured = value;
      }),
    },
    input(),
  );
  assert.ok(captured);
  assert.equal(captured.env.PATH, "/usr/bin");
  assert.equal(captured.env.QUBIUS_AUTH_TOKEN, undefined);
  assert.equal(captured.env.ANTHROPIC_API_KEY, undefined);
  // Cursor 自己的业务密钥在过滤后仍要传给子进程。
  assert.equal(captured.env.CURSOR_API_KEY, "env-cursor-key");
});

test("callCursorText：超长提示词会截断到安全长度", async () => {
  let captured: CursorRunInput | undefined;
  const long = "a".repeat(200_000);
  await callCursorText(
    {
      findCursor: () => "/opt/cursor-agent",
      env: {},
      runner: runner({
        stdout: stdoutOf([{ type: "result", subtype: "success", result: "好" }]),
      }, (value) => {
        captured = value;
      }),
    },
    input({ systemPrompt: "", prompt: long }),
  );
  const prompt = captured?.argv.at(-1) ?? "";
  assert.ok(prompt.length < long.length);
  assert.match(prompt, /内容过长，中间部分已省略/);
});

test("parseCursorStream：兼容 assistant / stream_event / result", () => {
  const parsed = parseCursorStream(stdoutOf([
    { type: "assistant", message: { content: [{ type: "text", text: "第一段" }] } },
    { type: "stream_event", event: { type: "content_block_delta", delta: { text: "第二段" } } },
    { type: "result", subtype: "success", result: "最终答案" },
  ]));
  assert.equal(parsed.accumulated, "第一段第二段");
  assert.equal(parsed.result?.result, "最终答案");
  assert.equal(parsed.error, undefined);
});

test("parseCursorStream：错误事件和非 JSON 行", () => {
  const parsed = parseCursorStream(stdoutOf([
    { type: "error", message: "quota exceeded" },
  ]) + "not-json\n");
  assert.equal(parsed.error, "quota exceeded");
});

test("mapCursorUsage：兼容 snake_case 和 camelCase", () => {
  assert.deepEqual(mapCursorUsage({ input_tokens: 10, output_tokens: 20 }), {
    input: 10,
    output: 20,
    cacheRead: 0,
    cacheWrite: 0,
  });
  assert.deepEqual(mapCursorUsage({ inputTokens: 1, outputTokens: 2 }), {
    input: 1,
    output: 2,
    cacheRead: 0,
    cacheWrite: 0,
  });
});

test("callCursorText：未登录/API key 无效时给出可定位提示", async () => {
  await assert.rejects(
    callCursorText({
      findCursor: () => "/opt/cursor-agent",
      env: {},
      runner: runner({ stderr: "unauthorized: invalid API key\n", exitCode: 1 }),
    }, input()),
    /未登录|API key/,
  );
});

test("callCursorText：空回答报错", async () => {
  await assert.rejects(
    callCursorText({
      findCursor: () => "/opt/cursor-agent",
      env: {},
      runner: runner({ stdout: stdoutOf([{ type: "result", subtype: "success", result: "" }]) }),
    }, input()),
    /没有返回内容/,
  );
});

test("callCursorText：超时和中止报错", async () => {
  await assert.rejects(
    callCursorText({
      findCursor: () => "/opt/cursor-agent",
      env: {},
      runner: runner({ timedOut: true }),
    }, input()),
    /超时/,
  );
  await assert.rejects(
    callCursorText({
      findCursor: () => "/opt/cursor-agent",
      env: {},
      runner: runner({ aborted: true }),
    }, input()),
    /已停止/,
  );
});

test("callCursorText：找不到 cursor-agent 报错", async () => {
  await assert.rejects(
    callCursorText({ findCursor: () => undefined, runner: runner({}) }, input()),
    /找不到 cursor-agent/,
  );
});
