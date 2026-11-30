import assert from "node:assert/strict";
import test from "node:test";
import { query, type Options, type Query } from "@anthropic-ai/claude-agent-sdk";
import { createSdkDiscussant, discussantText, type DiscussantRequest } from "./discussion.js";

function request(signal = new AbortController().signal): DiscussantRequest {
  return {
    participant: {
      name: "gemini-4-neon",
      providerId: "prov1",
      providerName: "gemini",
      model: "gemini-4-neon",
      effort: "high",
    },
    kind: "answer",
    round: 1,
    systemPrompt: "系统提示",
    prompt: "讨论题目",
    cwd: "/tmp",
    signal,
  };
}

/** 模拟 SDK 子进程：abortController 中止后抛它真实的「aborted by user」错误。 */
function abortingQuery(options: Options): Query {
  const controller = options.abortController!;
  const stream = (async function* () {
    await new Promise<void>((_resolve, reject) => {
      const fail = () => reject(new Error("Claude Code process aborted by user"));
      if (controller.signal.aborted) {
        fail();
        return;
      }
      controller.signal.addEventListener("abort", fail, { once: true });
    });
  })();
  return Object.assign(stream, { close: () => {} }) as unknown as Query;
}

/** 直接返回一条 result 的假 query，同样带上 close()。 */
function resultQuery(result: string): Query {
  const stream = (async function* () {
    yield { type: "result", subtype: "success", is_error: false, result };
  })();
  return Object.assign(stream, { close: () => {} }) as unknown as Query;
}

const fakeQuery = (factory: (options: Options) => Query) =>
  ((args: { prompt: string; options: Options }) => factory(args.options)) as typeof query;

/**
 * 讨论调用的超时定时器是 unref 的（生产里有 HTTP 服务撑着事件循环）；
 * 单测里要自己留一个引用中的定时器，否则进程会在断言前退出。
 */
async function holdEventLoop<T>(pending: Promise<T>): Promise<T> {
  const hold = setInterval(() => {}, 1_000);
  try {
    return await pending;
  } finally {
    clearInterval(hold);
  }
}

test("createSdkDiscussant：调用超时换成包含模型名的中文提示", async () => {
  const discussant = createSdkDiscussant({
    credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
    timeoutMs: 20,
    queryFn: fakeQuery(abortingQuery),
  });
  await assert.rejects(
    holdEventLoop(discussant(request())),
    /gemini-4-neon 超过 1 秒没有响应/,
  );
});

test("createSdkDiscussant：用户停止时保留原始中止错误，由上层记为已停止", async () => {
  const outer = new AbortController();
  const discussant = createSdkDiscussant({
    credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
    timeoutMs: 60_000,
    queryFn: fakeQuery(abortingQuery),
  });
  const pending = holdEventLoop(discussant(request(outer.signal)));
  outer.abort();
  await assert.rejects(pending, /aborted by user/);
});

test("createSdkDiscussant：正常返回 result 正文", async () => {
  const discussant = createSdkDiscussant({
    credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
    queryFn: fakeQuery(() => resultQuery("讨论结论")),
  });
  assert.equal(discussantText(await holdEventLoop(discussant(request()))), "讨论结论");
});
