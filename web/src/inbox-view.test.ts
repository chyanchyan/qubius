import assert from "node:assert/strict";
import test from "node:test";
import type { InboxItem } from "./api-inbox";
import { groupInboxItems, inboxOpenPath, snoozeUntil } from "./inbox-view";

function item(partial: Partial<InboxItem> & Pick<InboxItem, "id" | "kind">): InboxItem {
  return {
    priority: 1,
    title: partial.id,
    detail: "",
    eventAt: "2026-01-01T00:00:00.000Z",
    unread: true,
    ...partial,
  };
}

test("待处理与最近完成分组：completed 单独成组，其余进入待处理", () => {
  const groups = groupInboxItems([
    item({ id: "session:d", kind: "completed", priority: 3 }),
    item({ id: "session:a", kind: "needs_input", priority: 0 }),
    item({ id: "schedule:s", kind: "schedule_failed", priority: 2 }),
    item({ id: "batch:b", kind: "batch_paused", priority: 1 }),
  ]);
  assert.deepEqual(groups.map((group) => group.id), ["pending", "done"]);
  assert.deepEqual(
    groups[0].items.map((entry) => entry.id),
    ["session:a", "batch:b", "schedule:s"],
  );
  assert.deepEqual(groups[1].items.map((entry) => entry.id), ["session:d"]);
});

test("组内按 priority 升序，同优先级按 eventAt 倒序", () => {
  const groups = groupInboxItems([
    item({ id: "session:old", kind: "failed", priority: 1, eventAt: "2026-01-01T00:00:00.000Z" }),
    item({ id: "session:new", kind: "failed", priority: 1, eventAt: "2026-01-02T00:00:00.000Z" }),
    item({ id: "session:urgent", kind: "needs_input", priority: 0, eventAt: "2025-12-01T00:00:00.000Z" }),
  ]);
  assert.deepEqual(
    groups[0].items.map((entry) => entry.id),
    ["session:urgent", "session:new", "session:old"],
  );
});

test("空列表仍返回两组，但各组的 items 为空（组件据此跳过空组）", () => {
  const groups = groupInboxItems([]);
  assert.equal(groups.length, 2);
  assert.ok(groups.every((group) => group.items.length === 0));
});

test("打开路径优先会话，其次项目，两者都没有时为空", () => {
  const session = item({
    id: "session:a",
    kind: "needs_input",
    sessionId: "s1",
    projectId: "p1",
  });
  assert.equal(inboxOpenPath(session), "/sessions/s1?from=inbox");
  const batch = item({ id: "batch:b", kind: "batch_paused", projectId: "p 1" });
  assert.equal(inboxOpenPath(batch), "/projects/p%201?from=inbox&focus=batch");
  const schedule = item({ id: "schedule:s", kind: "schedule_failed", projectId: "p2" });
  assert.equal(inboxOpenPath(schedule), "/projects/p2?from=inbox&focus=schedule");
  const other = item({ id: "session:f", kind: "failed", projectId: "p3" });
  assert.equal(inboxOpenPath(other), "/projects/p3?from=inbox");
  assert.equal(inboxOpenPath(item({ id: "schedule:s", kind: "schedule_failed" })), "");
});

test("稍后一小时：正好晚 60 分钟", () => {
  const now = new Date(2026, 0, 10, 22, 30, 0, 0);
  const until = new Date(snoozeUntil(now, "hour"));
  assert.equal(until.getTime() - now.getTime(), 60 * 60 * 1000);
});

test("稍后明天：次日 9:00（本地时间），跨月也正确", () => {
  const now = new Date(2026, 0, 31, 23, 10, 0, 0);
  const until = new Date(snoozeUntil(now, "tomorrow"));
  assert.equal(until.getFullYear(), 2026);
  assert.equal(until.getMonth(), 1, "1 月 31 日的次日在 2 月");
  assert.equal(until.getDate(), 1);
  assert.equal(until.getHours(), 9);
  assert.equal(until.getMinutes(), 0);
  assert.ok(until.getTime() > now.getTime());
});
