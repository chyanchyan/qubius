import assert from "node:assert/strict";
import test from "node:test";
import {
  AGY_ADVISOR_SERVER_NAME,
  AGY_ADVISOR_SYSTEM_PROMPT,
  agyAdvisorErrorMessage,
  agyAdvisorPrompt,
  consultAgyAdvisor,
  createAgyAdvisorServer,
} from "./agy-advisor.js";
import type { AgyRunInput, AgyRunResult, AgyRunner } from "./agy.js";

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

test("agyAdvisorPrompt：有背景时拼接背景和问题", () => {
  assert.equal(agyAdvisorPrompt("怎么改？"), "怎么改？");
  assert.equal(
    agyAdvisorPrompt("怎么改？", "  相关代码……  "),
    "背景：\n相关代码……\n\n问题：\n怎么改？",
  );
});

test("consultAgyAdvisor：用 agy 纯文本调用并返回结论", async () => {
  let captured: AgyRunInput | undefined;
  const text = await consultAgyAdvisor({
    findAgy: () => "/opt/agy",
    runner: runner({
      stdout: stdoutOf([{ event: "result", result: { status: "SUCCESS", response: "建议先补测试" } }]),
    }, (value) => {
      captured = value;
    }),
  }, {
    model: "gemini-4-neon-high",
    question: "这个方案有什么风险？",
    context: "diff：……",
    timeoutMs: 1234,
    signal: new AbortController().signal,
  });

  assert.equal(text, "建议先补测试");
  assert.ok(captured);
  assert.deepEqual(captured.argv.slice(1), [
    "--mode", "plan",
    "--disable-slash-commands",
    "--settings", JSON.stringify({
      permissions: {
        allow: [],
        ask: [],
        deny: [
          "read_file(*)",
          "write_file(*)",
          "read_url(*)",
          "execute_url(*)",
          "command(*)",
          "mcp(*)",
          "unsandboxed(*)",
        ],
      },
    }),
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--model", "gemini-4-neon-high",
  ]);
  const payload = JSON.parse(captured.stdin) as { message: { content: string } };
  assert.equal(
    payload.message.content,
    `${AGY_ADVISOR_SYSTEM_PROMPT}\n\n背景：\ndiff：……\n\n问题：\n这个方案有什么风险？`,
  );
});

test("consultAgyAdvisor：agy 失败时把错误抛给调用方", async () => {
  await assert.rejects(
    consultAgyAdvisor({
      findAgy: () => "/opt/agy",
      runner: runner({
        stdout: stdoutOf([{ event: "result", result: { status: "FAILED", error: "配额用尽" } }]),
      }),
    }, {
      model: "gemini-4-neon-high",
      question: "分析一下",
      timeoutMs: 1234,
      signal: new AbortController().signal,
    }),
    /调用失败.*配额用尽/,
  );
});

test("consultAgyAdvisor：已经中止的 signal 不再启动 agy", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    consultAgyAdvisor({ findAgy: () => "/opt/agy", runner: runner({}) }, {
      model: "gemini-4-neon-high",
      question: "分析一下",
      timeoutMs: 1234,
      signal: controller.signal,
    }),
    /已停止/,
  );
});

test("agyAdvisorErrorMessage：错误信息可脱敏", () => {
  assert.equal(
    agyAdvisorErrorMessage(new Error("请求失败 key=sk-secret-123"), (text) => text.replace("sk-secret-123", "[redacted]")),
    "agy 参谋调用失败：请求失败 key=[redacted]",
  );
  assert.equal(
    agyAdvisorErrorMessage("字符串错误"),
    "agy 参谋调用失败：字符串错误",
  );
});

test("createAgyAdvisorServer：MCP server 名称固定", () => {
  const server = createAgyAdvisorServer({ model: "gemini-4-neon-high" });
  assert.equal(server.name, AGY_ADVISOR_SERVER_NAME);
});
