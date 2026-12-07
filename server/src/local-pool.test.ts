import assert from "node:assert/strict";
import test from "node:test";
import {
  assignmentCounts,
  pickPoolMember,
  poolConversationKey,
  prunePoolAssignments,
  type PoolAssignment,
} from "./local-pool.js";

test("对话前缀键在追加消息后保持稳定，不同对话分开", () => {
  const base = poolConversationKey("model", "system", [
    { role: "user", content: "做一个任务" },
  ]);
  const later = poolConversationKey("model", "system", [
    { role: "user", content: "做一个任务" },
    { role: "assistant", content: "好的" },
    { role: "user", content: "工具结果" },
  ]);
  assert.equal(base, later);
  assert.notEqual(base, poolConversationKey("model", "system", [
    { role: "user", content: "另一个任务" },
  ]));
  assert.notEqual(base, poolConversationKey("model", "另一个 system", [
    { role: "user", content: "做一个任务" },
  ]));
  assert.notEqual(base, poolConversationKey("另一个 model", "system", [
    { role: "user", content: "做一个任务" },
  ]));
});

test("system 数组和 content block 也能生成稳定键", () => {
  const a = poolConversationKey("m", [{ type: "text", text: "sys" }], [
    { role: "user", content: [{ type: "text", text: "task" }] },
  ]);
  const b = poolConversationKey("m", "sys", [{ role: "user", content: "task" }]);
  assert.equal(a, b);
});

test("纯图片 / 非文本首条消息也能区分不同对话", () => {
  const image = (data: string) => ({
    role: "user",
    content: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }],
  });
  const a = poolConversationKey("m", "sys", [image("aaaa")]);
  const b = poolConversationKey("m", "sys", [image("bbbb")]);
  assert.notEqual(a, b);
  assert.equal(a, poolConversationKey("m", "sys", [image("aaaa")]));
});

test("pickPoolMember 优先没有缓存对话的实例，再按负载", () => {
  const members = [{ id: "a" }, { id: "b" }, { id: "c" }];
  assert.equal(pickPoolMember(members, new Map(), new Map(), new Map())?.id, "a");
  assert.equal(
    pickPoolMember(members, new Map([["a", 1]]), new Map(), new Map())?.id,
    "b",
  );
  // c 有一个进行中的会话，a/b 只是缓存了闲置对话；优先没有在途工作的 a。
  assert.equal(
    pickPoolMember(
      members,
      new Map([["a", 1], ["b", 1]]),
      new Map([["c", 1]]),
      new Map(),
    )?.id,
    "a",
  );
  // 在途请求比缓存对话重要：a 缓存了 2 个，但 b 正在推理，优先 a。
  assert.equal(
    pickPoolMember(
      members.slice(0, 2),
      new Map([["a", 2]]),
      new Map(),
      new Map([["b", 1]]),
    )?.id,
    "a",
  );
  // 在途请求也算负载。
  assert.equal(
    pickPoolMember(members, new Map(), new Map(), new Map([["a", 1]]))?.id,
    "b",
  );
});

test("assignmentCounts 按成员统计缓存对话", () => {
  const assignments = new Map<string, PoolAssignment>([
    ["k1", { memberId: "a", lastSeen: 1 }],
    ["k2", { memberId: "b", lastSeen: 1 }],
    ["k3", { memberId: "a", lastSeen: 1 }],
  ]);
  assert.deepEqual(Object.fromEntries(assignmentCounts(assignments)), { a: 2, b: 1 });
});

test("prunePoolAssignments 只清理超过 TTL 的对话", () => {
  const now = 1_000_000;
  const assignments = new Map<string, PoolAssignment>([
    ["fresh", { memberId: "a", lastSeen: now - 1_000 }],
    ["stale", { memberId: "b", lastSeen: now - 10 * 60 * 1000 }],
  ]);
  const removed = prunePoolAssignments(assignments, now, 5 * 60 * 1000);
  assert.deepEqual(removed, ["b"]);
  assert.equal(assignments.has("fresh"), true);
  assert.equal(assignments.has("stale"), false);
});
