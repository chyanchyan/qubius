import assert from "node:assert/strict";
import test from "node:test";
import type { InboxItem } from "./api-inbox";
import {
  isUnreadPhase,
  projectUnreadSummary,
  summarizeUnread,
  unreadBySessionId,
  unreadByWatchId,
  unreadKindCapsule,
  unreadScheduleIds,
} from "./unread";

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

test("项目未读汇总只统计未读条目，标签显示数量，提示按类型列出分布", () => {
  const summary = projectUnreadSummary([
    item({ id: "session:a", kind: "needs_input", projectId: "p1" }),
    item({ id: "session:b", kind: "failed", projectId: "p1" }),
    item({ id: "session:b2", kind: "failed", projectId: "p1" }),
    item({ id: "session:read", kind: "completed", projectId: "p1", unread: false }),
    item({ id: "session:other", kind: "completed", projectId: "p2" }),
  ], "p1");
  assert.ok(summary);
  assert.equal(summary.count, 3);
  assert.equal(summary.label, "3 未读");
  assert.equal(summary.title, "3 条未读：1 等待确认、2 失败");
  assert.equal(summary.tone, "bad", "有失败时用最严重的红色调");
});

test("项目没有未读条目时返回 null", () => {
  assert.equal(projectUnreadSummary([], "p1"), null);
  assert.equal(
    projectUnreadSummary([item({ id: "session:a", kind: "completed", projectId: "p1", unread: false })], "p1"),
    null,
  );
});

test("汇总色调：等待确认取 wait，仅已完成取 ok", () => {
  assert.equal(summarizeUnread([item({ id: "a", kind: "needs_input" })])?.tone, "wait");
  assert.equal(summarizeUnread([item({ id: "a", kind: "completed" })])?.tone, "ok");
  assert.equal(summarizeUnread([item({ id: "a", kind: "stopped" })])?.tone, "stop");
});

test("会话未读按会话 id 索引，只保留未读项", () => {
  const map = unreadBySessionId([
    item({ id: "session:a", kind: "failed", sessionId: "a" }),
    item({ id: "session:b", kind: "completed", sessionId: "b", unread: false }),
    item({ id: "batch:w", kind: "batch_paused" }),
  ]);
  assert.deepEqual([...map.keys()], ["a"]);
  assert.equal(map.get("a")?.kind, "failed");
});

test("监听未读按监听 id 索引", () => {
  const map = unreadByWatchId([
    item({ id: "batch:w1", kind: "batch_paused" }),
    item({ id: "batch:w2", kind: "batch_paused", unread: false }),
  ]);
  assert.deepEqual([...map.keys()], ["w1"]);
});

test("定时任务未读只取当前项目的失败条目", () => {
  const ids = unreadScheduleIds([
    item({ id: "schedule:a", kind: "schedule_failed", projectId: "p1" }),
    item({ id: "schedule:b", kind: "schedule_failed", projectId: "p2" }),
    item({ id: "schedule:c", kind: "schedule_failed", projectId: "p1", unread: false }),
  ], "p1");
  assert.deepEqual(ids, ["schedule:a"]);
});

test("会话未读胶囊文案带「未读」和类型名", () => {
  assert.equal(unreadKindCapsule("needs_input"), "未读 · 等待确认");
  assert.equal(unreadKindCapsule("failed"), "未读 · 失败");
});

test("会生成未读条目的阶段与队列/进行中区分开", () => {
  for (const phase of ["needs_input", "setup", "failed", "stopped", "completed"] as const) {
    assert.equal(isUnreadPhase(phase), true, phase);
  }
  assert.equal(isUnreadPhase("queued"), false);
  assert.equal(isUnreadPhase("running"), false);
});
