import assert from "node:assert/strict";
import test from "node:test";
import type { query } from "@anthropic-ai/claude-agent-sdk";
import {
  ADVISOR_SERVER_NAME,
  ADVISOR_SYSTEM_PROMPT,
  advisorErrorMessage,
  advisorPrompt,
  createAdvisorConsult,
  createAdvisorServer,
} from "./advisor.js";
import type { AgyRunInput, AgyRunResult, AgyRunner } from "./agy.js";
import type { CursorRunInput } from "./cursor.js";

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

function stdoutOf(events: Array<unknown>): string {
  return events.map((event) => JSON.stringify(event)).join("\n") + "\n";
}

function signal(): AbortSignal {
  return new AbortController().signal;
}

/** 假的一次性 SDK query：返回一条成功 result，并记录 options。 */
function fakeQuery(
  text: string,
  onCall?: (value: { prompt: unknown; options: Record<string, unknown> }) => void,
): typeof query {
  return ((value: { prompt: unknown; options: Record<string, unknown> }) => {
    onCall?.(value);
    const stream = (async function* () {
      yield { type: "result", subtype: "success", is_error: false, result: text };
    })() as unknown as AsyncIterable<unknown> & { close: () => void };
    stream.close = () => {};
    return stream;
  }) as unknown as typeof query;
}

test("advisorPrompt：有背景时拼接背景和问题", () => {
  assert.equal(advisorPrompt("怎么改？"), "怎么改？");
  assert.equal(
    advisorPrompt("怎么改？", "  相关代码……  "),
    "背景：\n相关代码……\n\n问题：\n怎么改？",
  );
});

test("createAdvisorConsult：agy 接口走严格纯文本 CLI", async () => {
  let captured: AgyRunInput | undefined;
  const consult = createAdvisorConsult({
    providerId: "agy1",
    providerName: "Antigravity",
    model: "gemini-4-neon-high",
    effort: "high",
    cwd: "/tmp/session",
    providerKindOf: () => "agy",
    credential: () => ({ apiKey: "", baseUrl: "" }),
    agy: {
      findAgy: () => "/opt/agy",
      runner: runner({
        stdout: stdoutOf([{ event: "result", result: { status: "SUCCESS", response: "建议先补测试" } }]),
      }, (value) => {
        captured = value;
      }),
    },
  });

  const text = await consult({
    systemPrompt: ADVISOR_SYSTEM_PROMPT,
    prompt: "这个方案有什么风险？",
    signal: signal(),
  });

  assert.equal(text, "建议先补测试");
  assert.ok(captured);
  assert.deepEqual(captured.argv.slice(-2), ["--model", "gemini-4-neon-high"]);
  const payload = JSON.parse(captured.stdin) as { message: { content: string } };
  assert.equal(payload.message.content, `${ADVISOR_SYSTEM_PROMPT}\n\n这个方案有什么风险？`);
});

test("createAdvisorConsult：cursor 接口走 cursor-agent 纯文本调用", async () => {
  let captured: CursorRunInput | undefined;
  const consult = createAdvisorConsult({
    providerId: "cursor1",
    providerName: "Cursor",
    model: "gpt-5",
    effort: "high",
    cwd: "/tmp/session",
    providerKindOf: () => "cursor",
    credential: () => {
      throw new Error("cursor 不应该走 SDK 凭据");
    },
    apiKey: "cr-secret",
    cursor: {
      findCursor: () => "/opt/cursor-agent",
      env: {},
      runner: async (value) => {
        captured = value;
        return {
          stdout: JSON.stringify({ type: "result", subtype: "success", result: "Cursor 参谋结论" }) + "\n",
          stderr: "",
          exitCode: 0,
          timedOut: false,
          aborted: false,
        };
      },
    },
  });

  const text = await consult({
    systemPrompt: ADVISOR_SYSTEM_PROMPT,
    prompt: "这个方案有什么风险？",
    signal: signal(),
  });

  assert.equal(text, "Cursor 参谋结论");
  assert.equal(captured?.env.CURSOR_API_KEY, "cr-secret");
  assert.deepEqual(captured?.argv.slice(1, -1), [
    "-p",
    "--mode", "ask",
    "--output-format", "stream-json",
    "--trust",
    "--model", "gpt-5",
  ]);
});

test("createAdvisorConsult：普通接口走一次无工具的 SDK 调用", async () => {
  let captured: { prompt: unknown; options: Record<string, unknown> } | undefined;
  const consult = createAdvisorConsult({
    providerId: "prov1",
    providerName: "服务商",
    model: "model-x",
    effort: "high",
    cwd: "/tmp/session",
    providerKindOf: () => "anthropic",
    credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
    queryFn: fakeQuery("SDK 参谋结论", (value) => {
      captured = value;
    }),
  });

  const text = await consult({
    systemPrompt: ADVISOR_SYSTEM_PROMPT,
    prompt: "这个方案有什么风险？",
    signal: signal(),
  });

  assert.equal(text, "SDK 参谋结论");
  assert.ok(captured);
  assert.equal(captured.prompt, "这个方案有什么风险？");
  assert.equal(captured.options.tools !== undefined, true);
  assert.deepEqual(captured.options.tools, []);
  assert.equal(captured.options.maxTurns, 1);
  assert.deepEqual(captured.options.settingSources, []);
  assert.equal(captured.options.model, "model-x");
});

test("createAdvisorConsult：agy 失败时把错误抛给调用方", async () => {
  const consult = createAdvisorConsult({
    providerId: "agy1",
    providerName: "Antigravity",
    model: "gemini-4-neon-high",
    effort: "high",
    cwd: "/tmp/session",
    providerKindOf: () => "agy",
    credential: () => ({ apiKey: "", baseUrl: "" }),
    agy: {
      findAgy: () => "/opt/agy",
      runner: runner({
        stdout: stdoutOf([{ event: "result", result: { status: "FAILED", error: "配额用尽" } }]),
      }),
    },
  });

  await assert.rejects(
    consult({ systemPrompt: ADVISOR_SYSTEM_PROMPT, prompt: "分析一下", signal: signal() }),
    /调用失败.*配额用尽/,
  );
});

test("createAdvisorConsult：已经中止的 signal 不再启动 agy", async () => {
  const controller = new AbortController();
  controller.abort();
  const consult = createAdvisorConsult({
    providerId: "agy1",
    providerName: "Antigravity",
    model: "gemini-4-neon-high",
    effort: "high",
    cwd: "/tmp/session",
    providerKindOf: () => "agy",
    credential: () => ({ apiKey: "", baseUrl: "" }),
    agy: { findAgy: () => "/opt/agy", runner: runner({}) },
  });

  await assert.rejects(
    consult({ systemPrompt: ADVISOR_SYSTEM_PROMPT, prompt: "分析一下", signal: controller.signal }),
    /已停止/,
  );
});

test("advisorErrorMessage：错误信息可脱敏", () => {
  assert.equal(
    advisorErrorMessage(new Error("请求失败 key=sk-secret-123"), (text) => text.replace("sk-secret-123", "[redacted]")),
    "参谋调用失败：请求失败 key=[redacted]",
  );
  assert.equal(
    advisorErrorMessage("字符串错误"),
    "参谋调用失败：字符串错误",
  );
});

test("createAdvisorServer：MCP server 名称固定", () => {
  const server = createAdvisorServer({
    consult: async () => "结论",
  });
  assert.equal(server.name, ADVISOR_SERVER_NAME);
});
