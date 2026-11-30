import assert from "node:assert/strict";
import test from "node:test";
import type { Session, Transcript } from "./api";
import {
  appendOptimistic,
  beginOptimisticSend,
  dropOptimistic,
  isOptimistic,
  optimisticUserMessage,
  reconcileOptimistic,
} from "./optimistic";

function transcript(id: string, text: string, role: Transcript["role"] = "assistant"): Transcript {
  return { id, role, text };
}

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: "11111111-1111-1111-1111-111111111111",
    projectId: "chat",
    title: "测试会话",
    providerId: "provider",
    providerName: "Provider",
    model: "model",
    effort: "high",
    phase: "running",
    summary: "",
    git: false,
    cwd: "/tmp/work",
    isolated: false,
    subagentDone: 0,
    subagentTotal: 0,
    subagents: [],
    pending: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

test("乐观用户消息带 sending 状态和本地图片预览", () => {
  const message = optimisticUserMessage("你好", [
    { mediaType: "image/png", data: "AAAA", name: "a.png" },
  ], "2026-01-01T00:00:01.000Z");

  assert.equal(message.role, "user");
  assert.equal(message.text, "你好");
  assert.equal(message.status, "sending");
  assert.equal(message.at, "2026-01-01T00:00:01.000Z");
  assert.equal(message.images, undefined, "上传前不能伪造服务端图片 id");
  assert.deepEqual(message.pendingImages, [
    { mediaType: "image/png", data: "AAAA", name: "a.png" },
  ]);
  assert.ok(message.id.startsWith("local-"));
  assert.ok(isOptimistic(message));
});

test("两次发送的乐观消息 id 不同", () => {
  const a = optimisticUserMessage("一");
  const b = optimisticUserMessage("一");
  assert.notEqual(a.id, b.id);
});

test("appendOptimistic 接到末尾，同 id 不重复追加", () => {
  const base = session({ messages: [transcript("a", "历史")] });
  const item = optimisticUserMessage("新消息");

  const once = appendOptimistic(base, item);
  assert.deepEqual(once.messages?.map((message) => message.id), ["a", item.id]);
  assert.equal(appendOptimistic(once, item), once);
});

test("没有 messages 时也能先渲染一条", () => {
  const merged = appendOptimistic(session(), optimisticUserMessage("新消息"));
  assert.equal(merged.messages?.length, 1);
});

test("dropOptimistic 只删指定条目，不存在时原样返回", () => {
  const item = optimisticUserMessage("新消息");
  const base = session({ messages: [transcript("a", "历史"), item] });

  const dropped = dropOptimistic(base, item.id);
  assert.deepEqual(dropped.messages?.map((message) => message.id), ["a"]);
  assert.equal(dropOptimistic(dropped, item.id), dropped);
});

test("服务端总数增长后，用服务端消息替换乐观条目", () => {
  const item = optimisticUserMessage("新消息");
  const pending = { item, baseCount: 1 };
  const confirmed = session({
    messageCount: 2,
    messages: [transcript("a", "历史"), transcript("real", "新消息", "user")],
    // 帧里已经带上真实条目时，本地临时条目不应再出现。
  });
  // 客户端在合并时仍保留着乐观条目，需要 reconcile 把它清掉。
  const withLocal = appendOptimistic(confirmed, item);

  const reconciled = reconcileOptimistic(withLocal, pending);
  assert.deepEqual(reconciled.messages?.map((message) => message.id), ["a", "real"]);
});

test("旧帧把消息冲掉时，把乐观条目接回去", () => {
  const item = optimisticUserMessage("新消息");
  const pending = { item, baseCount: 1 };
  // 比发送更旧的帧：总数没涨，messages 里也没有新条目。
  const stale = session({ messageCount: 1, messages: [transcript("a", "历史")] });

  const reconciled = reconcileOptimistic(stale, pending);
  assert.deepEqual(reconciled.messages?.map((message) => message.id), ["a", item.id]);
});

test("分页加载时用服务端总数作为计数基线", () => {
  const item = optimisticUserMessage("新消息");
  const base = session({ messageCount: 300, messages: [transcript("a", "一页历史")] });
  const pending = beginOptimisticSend(base, "新消息");
  assert.equal(pending.baseCount, 300);
  assert.equal(pending.item.text, "新消息");
});

test("运行中插话时 assistant 输出让计数增长，不提前删掉临时条目", () => {
  // 基线 2 条；插话后 assistant 先流式输出，总数涨到 3，但用户消息还没落库。
  const item = optimisticUserMessage("继续");
  const pending = { item, baseCount: 2 };
  const streaming = session({
    messageCount: 3,
    messages: [
      transcript("u-old", "继续", "user"),
      transcript("a-old", "上一轮回答"),
      transcript("a-stream", "流式输出中"),
    ],
  });

  const reconciled = reconcileOptimistic(streaming, pending);

  assert.deepEqual(
    reconciled.messages?.map((message) => message.id),
    ["u-old", "a-old", "a-stream", item.id],
  );
});

test("真实用户条目落库后才删除临时条目（按文本匹配，排除发送前的同文本消息）", () => {
  const item = optimisticUserMessage("继续");
  const pending = { item, baseCount: 2 };
  // 历史里已有同样正文的“继续”，但它位于 baseCount 之前，不能当作回执。
  const stale = session({
    messageCount: 3,
    messages: [
      transcript("u-earlier", "继续", "user"),
      transcript("a-old", "上一轮回答"),
      transcript("a-stream", "流式输出中"),
    ],
  });
  assert.equal(reconcileOptimistic(stale, pending).messages?.at(-1)?.id, item.id);

  // 发送后新增的相同正文用户条目才是这次发送的回执。
  const confirmed = session({
    messageCount: 4,
    messages: [
      transcript("u-earlier", "继续", "user"),
      transcript("a-old", "上一轮回答"),
      transcript("a-stream", "流式输出中"),
      transcript("real", "继续", "user"),
    ],
  });
  assert.equal(reconcileOptimistic(confirmed, pending).messages?.at(-1)?.id, "real");
});

test("窗口化历史里按 historyStart 判断新增条目", () => {
  const item = optimisticUserMessage("新消息");
  const pending = { item, baseCount: 3000 };
  const windowed = (extra: Transcript) => session({
    historyStart: 2800,
    messageCount: 3001,
    messages: [...Array.from({ length: 200 }, (_, index) => transcript(`m${2800 + index}`, "历史")), extra],
  });

  // assistant 增量：没有匹配的用户条目，临时条目保留在末尾。
  const streaming = windowed(transcript("a-stream", "输出"));
  assert.equal(reconcileOptimistic(streaming, pending).messages?.at(-1)?.id, item.id);

  // 真实用户条目下标 3000，正好是发送后的第一条。
  const confirmed = windowed(transcript("real", "新消息", "user"));
  assert.equal(reconcileOptimistic(confirmed, pending).messages?.at(-1)?.id, "real");
});

test("纯图片消息按图片数量匹配真实条目", () => {
  const item = optimisticUserMessage("", [
    { mediaType: "image/png", data: "AAAA", name: "a.png" },
  ]);
  const pending = { item, baseCount: 1 };
  const imageOnly = (images: number) => session({
    messageCount: 2,
    messages: [
      transcript("u-old", "历史", "user"),
      { id: "real", role: "user", text: "", images: Array.from({ length: images }, (_, index) => ({ id: `img${index}`, mediaType: "image/png" as const })) },
    ],
  });

  assert.equal(reconcileOptimistic(imageOnly(0), pending).messages?.at(-1)?.id, item.id);
  assert.equal(reconcileOptimistic(imageOnly(1), pending).messages?.at(-1)?.id, "real");
});

test("首尾空白按服务端 trim 语义匹配真实条目", () => {
  // 服务端落库前会 trim prompt；客户端乐观条目保留原始输入。
  const item = optimisticUserMessage("  继续\n");
  const pending = { item, baseCount: 1 };
  const confirmed = session({
    messageCount: 2,
    messages: [transcript("a", "历史"), transcript("real", "继续", "user")],
  });

  assert.equal(reconcileOptimistic(confirmed, pending).messages?.at(-1)?.id, "real");
});

test("纯图片 + 空白正文按 trim 后的空串匹配", () => {
  const item = optimisticUserMessage(" \n ", [
    { mediaType: "image/png", data: "AAAA", name: "a.png" },
  ]);
  const pending = { item, baseCount: 1 };
  const confirmed = session({
    messageCount: 2,
    messages: [
      transcript("a", "历史"),
      { id: "real", role: "user", text: "", images: [{ id: "img", mediaType: "image/png" }] },
    ],
  });

  assert.equal(reconcileOptimistic(confirmed, pending).messages?.at(-1)?.id, "real");
});

test("插话场景：带首尾空白的文本先保留临时条目，trim 后的真实条目落库再删除", () => {
  const item = optimisticUserMessage("  插话内容 \n");
  const pending = { item, baseCount: 2 };
  // assistant 先流式输出，总数增长但用户消息还没落库：不能提前删临时条目。
  const streaming = session({
    messageCount: 3,
    messages: [
      transcript("u-old", "上一问", "user"),
      transcript("a-old", "上一答"),
      transcript("a-stream", "流式输出中"),
    ],
  });
  assert.equal(reconcileOptimistic(streaming, pending).messages?.at(-1)?.id, item.id);

  // 真实条目落库（服务端已 trim）：删除临时条目，只剩真实气泡。
  const confirmed = session({
    messageCount: 4,
    messages: [
      transcript("u-old", "上一问", "user"),
      transcript("a-old", "上一答"),
      transcript("a-stream", "流式输出中"),
      transcript("real", "插话内容", "user"),
    ],
  });
  assert.equal(reconcileOptimistic(confirmed, pending).messages?.at(-1)?.id, "real");
});
