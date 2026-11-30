import assert from "node:assert/strict";
import test from "node:test";
import type { query } from "@anthropic-ai/claude-agent-sdk";
import {
  createPlannerConsult,
  executorPlanFailureInstruction,
  executorPlanInstruction,
  plannerErrorMessage,
  plannerPrompt,
  PLANNER_SYSTEM_PROMPT,
} from "./planner.js";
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

test("plannerPrompt：拼接上下文和当前请求", () => {
  assert.equal(
    plannerPrompt("怎么改？"),
    "当前用户请求：\n怎么改？\n\n请给出执行计划。",
  );
  assert.equal(
    plannerPrompt("怎么改？", "  用户：上次的方案  "),
    [
      "以下是此前的对话记录（可能省略了更早的部分）：",
      "用户：上次的方案",
      "当前用户请求：\n怎么改？",
      "请给出执行计划。",
    ].join("\n\n"),
  );
  assert.match(plannerPrompt("", "用户：你好"), /用户只发送了图片/);
});

test("createPlannerConsult：agy 接口走严格纯文本 CLI", async () => {
  let captured: AgyRunInput | undefined;
  const consult = createPlannerConsult({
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
        stdout: stdoutOf([{ event: "result", result: { status: "SUCCESS", response: "先补测试再改实现" } }]),
      }, (value) => {
        captured = value;
      }),
    },
  });

  const { text } = await consult({
    systemPrompt: PLANNER_SYSTEM_PROMPT,
    prompt: "这个方案有什么风险？",
    signal: signal(),
  });

  assert.equal(text, "先补测试再改实现");
  assert.ok(captured);
  assert.deepEqual(captured.argv.slice(-2), ["--model", "gemini-4-neon-high"]);
  const payload = JSON.parse(captured.stdin) as { message: { content: string } };
  assert.equal(payload.message.content, `${PLANNER_SYSTEM_PROMPT}\n\n这个方案有什么风险？`);
});

test("createPlannerConsult：agy 返回的用量随结果带回", async () => {
  const consult = createPlannerConsult({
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
        stdout: stdoutOf([{
          event: "result",
          result: {
            status: "SUCCESS",
            response: "先补测试再改实现",
            usage: { input_tokens: 1200, output_tokens: 340, cache_read_tokens: 50 },
          },
        }]),
      }),
    },
  });

  const result = await consult({
    systemPrompt: PLANNER_SYSTEM_PROMPT,
    prompt: "这个方案有什么风险？",
    signal: signal(),
  });

  assert.equal(result.text, "先补测试再改实现");
  assert.deepEqual(result.usage, { input: 1200, output: 340, cacheRead: 50, cacheWrite: 0 });
});

test("createPlannerConsult：cursor 接口走 cursor-agent 纯文本调用", async () => {
  let captured: CursorRunInput | undefined;
  const consult = createPlannerConsult({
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
          stdout: JSON.stringify({ type: "result", subtype: "success", result: "Cursor 计划" }) + "\n",
          stderr: "",
          exitCode: 0,
          timedOut: false,
          aborted: false,
        };
      },
    },
  });

  const { text } = await consult({
    systemPrompt: PLANNER_SYSTEM_PROMPT,
    prompt: "这个方案有什么风险？",
    signal: signal(),
  });

  assert.equal(text, "Cursor 计划");
  assert.equal(captured?.env.CURSOR_API_KEY, "cr-secret");
  assert.deepEqual(captured?.argv.slice(1, -1), [
    "-p",
    "--mode", "ask",
    "--output-format", "stream-json",
    "--trust",
    "--model", "gpt-5",
  ]);
});

test("createPlannerConsult：普通接口走一次无工具的 SDK 调用", async () => {
  let captured: { prompt: unknown; options: Record<string, unknown> } | undefined;
  const consult = createPlannerConsult({
    providerId: "prov1",
    providerName: "服务商",
    model: "model-x",
    effort: "high",
    cwd: "/tmp/session",
    providerKindOf: () => "anthropic",
    credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
    queryFn: fakeQuery("SDK 计划", (value) => {
      captured = value;
    }),
  });

  const { text } = await consult({
    systemPrompt: PLANNER_SYSTEM_PROMPT,
    prompt: "这个方案有什么风险？",
    signal: signal(),
  });

  assert.equal(text, "SDK 计划");
  assert.ok(captured);
  assert.equal(captured.prompt, "这个方案有什么风险？");
  assert.equal(captured.options.tools !== undefined, true);
  assert.deepEqual(captured.options.tools, []);
  assert.equal(captured.options.maxTurns, 1);
  assert.deepEqual(captured.options.settingSources, []);
  assert.equal(captured.options.model, "model-x");
});

test("createPlannerConsult：agy 失败时把错误抛给调用方", async () => {
  const consult = createPlannerConsult({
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
    consult({ systemPrompt: PLANNER_SYSTEM_PROMPT, prompt: "分析一下", signal: signal() }),
    /调用失败.*配额用尽/,
  );
});

test("createPlannerConsult：已经中止的 signal 不再启动 agy", async () => {
  const controller = new AbortController();
  controller.abort();
  const consult = createPlannerConsult({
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
    consult({ systemPrompt: PLANNER_SYSTEM_PROMPT, prompt: "分析一下", signal: controller.signal }),
    /已停止/,
  );
});

test("plannerErrorMessage：错误信息可脱敏", () => {
  assert.equal(
    plannerErrorMessage(new Error("请求失败 key=sk-secret-123"), (text) => text.replace("sk-secret-123", "[redacted]")),
    "主模型规划失败：请求失败 key=[redacted]",
  );
  assert.equal(
    plannerErrorMessage("字符串错误"),
    "主模型规划失败：字符串错误",
  );
});

test("executorPlanInstruction：标出主模型并给出执行要求", () => {
  const text = executorPlanInstruction("先读 a.ts，再改 b.ts", {
    providerName: "Antigravity",
    model: "gemini-4-neon-high",
  });
  assert.match(text, /主模型执行计划（Antigravity \/ gemini-4-neon-high）/);
  assert.match(text, /先读 a\.ts，再改 b\.ts/);
  assert.match(text, /你是执行模型/);

  const failed = executorPlanFailureInstruction("配额用尽");
  assert.match(failed, /主模型规划失败/);
  assert.match(failed, /直接按用户请求/);
});
