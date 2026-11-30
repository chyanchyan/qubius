import assert from "node:assert/strict";
import test from "node:test";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  entriesFromSdkMessages,
  findUserMessageIndex,
  recoverForkPoints,
  remapForks,
  ROOT_FORK_POINT,
  sliceBefore,
  sliceThrough,
} from "./session-rewind.js";
import type { TranscriptItem } from "./types.js";

/** 构造一条 SDK transcript 消息；内容默认包成 user/assistant 的 message.content。 */
function sdk(
  type: SessionMessage["type"],
  uuid: string,
  content: unknown,
  extras: Partial<SessionMessage> = {},
): SessionMessage {
  return {
    type,
    uuid,
    session_id: "sdk-session",
    message: { role: type, content },
    parent_tool_use_id: null,
    parent_agent_id: null,
    ...extras,
  };
}

function user(uuid: string, content: unknown, extras: Partial<SessionMessage> = {}): SessionMessage {
  return sdk("user", uuid, content, extras);
}

test("entriesFromSdkMessages：字符串 user 是 prompt，多个 text 块用换行连接", () => {
  const entries = entriesFromSdkMessages([
    user("u1", "第一问"),
    user("u2", [
      { type: "text", text: "指令前缀" },
      { type: "text", text: "真正的请求" },
    ]),
  ]);
  assert.deepEqual(entries, [
    {
      uuid: "u1",
      kind: "user",
      prompt: true,
      text: "第一问",
      texts: ["第一问"],
      hasImages: false,
    },
    {
      uuid: "u2",
      kind: "user",
      prompt: true,
      text: "指令前缀\n真正的请求",
      texts: ["指令前缀", "真正的请求"],
      hasImages: false,
    },
  ]);
});

test("entriesFromSdkMessages：纯 tool_result 不是 prompt，图片 prompt 标记 hasImages", () => {
  const entries = entriesFromSdkMessages([
    user("t1", [{ type: "tool_result", tool_use_id: "x", content: "结果" }]),
    user("img", [
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } },
    ]),
  ]);
  assert.equal(entries[0]?.prompt, false);
  assert.equal(entries[0]?.text, "");
  assert.deepEqual(entries[0]?.texts, []);
  assert.equal(entries[1]?.prompt, true);
  assert.equal(entries[1]?.hasImages, true);
  assert.equal(entries[1]?.text, "");
  assert.deepEqual(entries[1]?.texts, []);
});

test("entriesFromSdkMessages：跳过子 agent 条目，assistant/system 只是 chain 条目", () => {
  const entries = entriesFromSdkMessages([
    user("u1", "你好"),
    user("sub", "子任务输入", { parent_tool_use_id: "tool-1" }),
    sdk("assistant", "a1", [{ type: "text", text: "回答" }]),
    sdk("system", "c1", {}),
  ]);
  assert.deepEqual(entries.map((item) => item.uuid), ["u1", "a1", "c1"]);
  assert.deepEqual(entries.map((item) => item.prompt), [true, false, false]);
  assert.deepEqual(entries.map((item) => item.kind), ["user", "assistant", "system"]);
  assert.deepEqual(entries[1]?.texts, []);
  assert.deepEqual(entries[2]?.texts, []);
});

test("remapForks：按顺序配对，forkPoint 指向前一条 chain 条目", () => {
  const entries = entriesFromSdkMessages([
    user("u1", "第一问"),
    sdk("assistant", "a1", [{ type: "text", text: "第一个回答" }]),
    user("u2", "第二问"),
    sdk("assistant", "a2", [{ type: "text", text: "第二个回答" }]),
  ]);
  const messages: TranscriptItem[] = [
    { id: "m1", role: "user", text: "第一问", sdkUuid: "stale", forkPoint: "stale-point" },
    { id: "m2", role: "assistant", text: "第一个回答" },
    { id: "m3", role: "user", text: "第二问" },
    { id: "m4", role: "assistant", text: "第二个回答" },
  ];
  const result = remapForks(messages, entries);
  assert.equal(result.messages[0]?.sdkUuid, "u1");
  assert.equal(result.messages[0]?.forkPoint, ROOT_FORK_POINT);
  assert.equal(result.messages[2]?.sdkUuid, "u2");
  assert.equal(result.messages[2]?.forkPoint, "a1");
  assert.equal(result.lastSdkUuid, "a2");
  // 非用户条目原样复用。
  assert.equal(result.messages[1], messages[1]);
});

test("remapForks：工作流前缀（额外 text 块）用结尾文本配对", () => {
  const entries = entriesFromSdkMessages([
    user("u1", [
      { type: "text", text: "本消息选择了 prl 工作流（并行开发 + 一对一评审）。请先调用 prl skill。" },
      { type: "text", text: "实现登录" },
    ]),
    sdk("assistant", "a1", []),
  ]);
  const result = remapForks([{ id: "m1", role: "user", text: "实现登录" }], entries);
  assert.equal(result.messages[0]?.sdkUuid, "u1");
  assert.equal(result.messages[0]?.forkPoint, ROOT_FORK_POINT);
});

test("remapForks：额外提醒 block 不影响精确块匹配，但块内结尾相同不会误配", () => {
  // 真实 prompt 后面跟随一个独立的提醒 block：精确命中第一个块。
  const withReminder = entriesFromSdkMessages([
    sdk("assistant", "a0", []),
    user("u1", [
      { type: "text", text: "实现登录" },
      { type: "text", text: "系统提醒：请注意上下文可能被裁剪" },
    ]),
  ]);
  const matched = remapForks([{ id: "m1", role: "user", text: "实现登录" }], withReminder);
  assert.equal(matched.messages[0]?.sdkUuid, "u1");
  assert.equal(matched.messages[0]?.forkPoint, "a0");

  // 单个 block 只是以本地文本结尾（"实现登录" vs "登录"）不再算匹配：
  // 旧的 endsWith 规则会把这条不相关的本地消息错配过去。
  const suffix = entriesFromSdkMessages([
    sdk("assistant", "a0", []),
    user("u2", [{ type: "text", text: "实现登录" }]),
  ]);
  const wrong = remapForks(
    [{ id: "m2", role: "user", text: "登录", sdkUuid: "old", forkPoint: "old-point" }],
    suffix,
  );
  assert.equal(wrong.messages[0]?.sdkUuid, undefined);
  assert.equal(wrong.messages[0]?.forkPoint, undefined);
});

test("remapForks：图片 prompt（本地文本为空）靠 hasImages 配对", () => {
  const entries = entriesFromSdkMessages([
    sdk("assistant", "a0", []),
    user("u1", [
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } },
    ]),
  ]);
  const images = [{ id: "img1", mediaType: "image/png" as const }];
  const result = remapForks([{ id: "m1", role: "user", text: "", images }], entries);
  assert.equal(result.messages[0]?.sdkUuid, "u1");
  assert.equal(result.messages[0]?.forkPoint, "a0");
});

test("remapForks：没有对应 SDK 条目的用户消息清掉旧指针", () => {
  const entries = entriesFromSdkMessages([user("u1", "保留")]);
  const messages: TranscriptItem[] = [
    { id: "m1", role: "user", text: "保留", sdkUuid: "u1", forkPoint: ROOT_FORK_POINT },
    { id: "m2", role: "user", text: "本地独有", sdkUuid: "gone", forkPoint: "gone-point" },
  ];
  const result = remapForks(messages, entries);
  assert.equal(result.messages[1]?.sdkUuid, undefined);
  assert.equal(result.messages[1]?.forkPoint, undefined);
  // 配对上的条目保留新指针。
  assert.equal(result.messages[0]?.sdkUuid, "u1");
});

test("remapForks：空 transcript 返回空 lastSdkUuid 并清掉全部旧指针", () => {
  const result = remapForks(
    [{ id: "m1", role: "user", text: "旧消息", sdkUuid: "old", forkPoint: "old-point" }],
    [],
  );
  assert.equal(result.lastSdkUuid, undefined);
  assert.equal(result.messages[0]?.sdkUuid, undefined);
  assert.equal(result.messages[0]?.forkPoint, undefined);
});

test("recoverForkPoints：按 sdkUuid 从 transcript 补回缺失的截断点", () => {
  const entries = entriesFromSdkMessages([
    user("u1", "第一问"),
    sdk("assistant", "a1", [{ type: "text", text: "回答" }]),
    user("u2", "第二问"),
  ]);
  const messages: TranscriptItem[] = [
    // 第一条在 transcript 开头，补 root。
    { id: "m1", role: "user", text: "第一问", sdkUuid: "u1" },
    { id: "m2", role: "assistant", text: "回答" },
    // 第二条取前一条 chain 条目。
    { id: "m3", role: "user", text: "第二问", sdkUuid: "u2" },
    // 已经有指针的条目不再返回（回声可能比修复晚到，不能覆盖）。
    { id: "m4", role: "user", text: "第三问", sdkUuid: "u2", forkPoint: "keep" },
    // 插话后立即停止：还没被 agent 取走，截断点取 transcript 末尾。
    { id: "m5", role: "user", text: "没发出去", sdkUuid: "gone" },
  ];
  assert.deepEqual(recoverForkPoints(messages, entries), [
    { id: "m1", forkPoint: ROOT_FORK_POINT },
    { id: "m3", forkPoint: "a1" },
    { id: "m5", forkPoint: "u2" },
  ]);
});

test("recoverForkPoints：transcript 里完全没有对应消息时不做后缀猜测", () => {
  const entries = entriesFromSdkMessages([
    user("u1", "第一问"),
    sdk("assistant", "a1", [{ type: "text", text: "回答" }]),
    user("u2", "第二问"),
  ]);
  const messages: TranscriptItem[] = [
    // 在已匹配消息之前却找不到条目：可能是 compact 掉了，不能猜。
    { id: "m1", role: "user", text: "被压缩掉的旧消息", sdkUuid: "gone" },
    { id: "m2", role: "user", text: "第一问", sdkUuid: "u1" },
  ];
  assert.deepEqual(recoverForkPoints(messages, entries), [
    { id: "m2", forkPoint: ROOT_FORK_POINT },
  ]);
});

test("recoverForkPoints：tool_result 条目不是 prompt，不会被当成回显", () => {
  const entries = entriesFromSdkMessages([
    user("u1", "问题"),
    user("t1", [{ type: "tool_result", tool_use_id: "x", content: "结果" }]),
  ]);
  const messages: TranscriptItem[] = [
    { id: "m1", role: "user", text: "问题", sdkUuid: "t1" },
  ];
  assert.deepEqual(recoverForkPoints(messages, entries), []);
});

test("findUserMessageIndex 只认用户消息", () => {
  const messages: TranscriptItem[] = [
    { id: "a1", role: "assistant", text: "回答" },
    { id: "u1", role: "user", text: "问题" },
    { id: "t1", role: "tool", text: "工具" },
  ];
  assert.equal(findUserMessageIndex(messages, "u1"), 1);
  assert.equal(findUserMessageIndex(messages, "a1"), -1);
  assert.equal(findUserMessageIndex(messages, "missing"), -1);
});

test("sliceBefore / sliceThrough 按目标消息切分并处理越界", () => {
  const messages: TranscriptItem[] = [
    { id: "m1", role: "user", text: "一" },
    { id: "m2", role: "assistant", text: "二" },
    { id: "m3", role: "user", text: "三" },
  ];
  assert.deepEqual(sliceBefore(messages, 1).map((item) => item.id), ["m1"]);
  assert.deepEqual(sliceThrough(messages, 1).map((item) => item.id), ["m1", "m2"]);
  assert.deepEqual(sliceBefore(messages, 0), []);
  assert.deepEqual(sliceThrough(messages, -1), []);
  assert.deepEqual(sliceThrough(messages, 99).map((item) => item.id), ["m1", "m2", "m3"]);
});

test("remapForks：跳过 local 消息，不抢占同文真实消息的 uuid", () => {
  const entries = entriesFromSdkMessages([
    user("u1", "第一问"),
    sdk("assistant", "a1", [{ type: "text", text: "回答一" }]),
    user("u2", "第二问"),
    sdk("assistant", "a2", [{ type: "text", text: "回答二" }]),
  ]);
  const messages: TranscriptItem[] = [
    { id: "m1", role: "user", text: "第一问", sdkUuid: "old-1", forkPoint: "old-p1" },
    { id: "m2", role: "user", text: "第二问", sdkUuid: "old-2", forkPoint: "old-p2" },
    // 讨论触发消息与上一条真实消息同文；它从不进入 transcript。
    { id: "m3", role: "user", text: "第二问", local: true, sdkUuid: "local-sdk", forkPoint: "old-p3" },
  ];
  const result = remapForks(messages, entries);
  // 真实消息按自己的顺序配对，不被后面的 local 消息抢走。
  assert.equal(result.messages[0]?.sdkUuid, "u1");
  assert.equal(result.messages[0]?.forkPoint, ROOT_FORK_POINT);
  assert.equal(result.messages[1]?.sdkUuid, "u2");
  assert.equal(result.messages[1]?.forkPoint, "a1");
  // local 消息保留自己的合成 sdkUuid；截断点重算为 transcript 末尾。
  assert.equal(result.messages[2]?.sdkUuid, "local-sdk");
  assert.equal(result.messages[2]?.forkPoint, "a2");
  assert.equal(result.lastSdkUuid, "a2");
});

test("remapForks：local 消息的截断点取右侧最近真实 prompt 之前的 chain 条目", () => {
  const entries = entriesFromSdkMessages([
    user("u1", "第一问"),
    sdk("assistant", "a1", [{ type: "text", text: "回答一" }]),
    user("u2", "第二问"),
    sdk("assistant", "a2", [{ type: "text", text: "回答二" }]),
  ]);
  const messages: TranscriptItem[] = [
    { id: "m1", role: "user", text: "第一问" },
    { id: "m2", role: "user", text: "开始讨论", local: true, sdkUuid: "local-sdk", forkPoint: "old" },
    { id: "m3", role: "user", text: "第二问" },
  ];
  const result = remapForks(messages, entries);
  assert.equal(result.messages[0]?.sdkUuid, "u1");
  assert.equal(result.messages[0]?.forkPoint, ROOT_FORK_POINT);
  // 回滚到 local 消息时应保留第一条真实 prompt 及其回答，截止在 u2 之前。
  assert.equal(result.messages[1]?.forkPoint, "a1");
  assert.equal(result.messages[2]?.sdkUuid, "u2");
  assert.equal(result.messages[2]?.forkPoint, "a1");
});

test("remapForks：没有 transcript 时 local 消息也清掉旧指针", () => {
  const result = remapForks([
    { id: "m1", role: "user", text: "开始讨论", local: true, sdkUuid: "local-sdk", forkPoint: "old" },
  ], []);
  assert.equal(result.messages[0]?.sdkUuid, undefined);
  assert.equal(result.messages[0]?.forkPoint, undefined);
  assert.equal(result.lastSdkUuid, undefined);
});

test("remapForks：local 消息位于首个真实 prompt 之前时截断点为 ROOT", () => {
  const entries = entriesFromSdkMessages([
    user("u1", "第一问"),
    sdk("assistant", "a1", [{ type: "text", text: "回答一" }]),
  ]);
  const messages: TranscriptItem[] = [
    { id: "m1", role: "user", text: "开始讨论", local: true, sdkUuid: "local-sdk", forkPoint: "old" },
    { id: "m2", role: "user", text: "第一问" },
  ];
  const result = remapForks(messages, entries);
  // 右侧最近的已配对 prompt 是 transcript 的第一条，local 之前没有 chain 条目。
  assert.equal(result.messages[0]?.forkPoint, ROOT_FORK_POINT);
  assert.equal(result.messages[0]?.sdkUuid, "local-sdk");
  assert.equal(result.messages[1]?.sdkUuid, "u1");
  assert.equal(result.messages[1]?.forkPoint, ROOT_FORK_POINT);
});
