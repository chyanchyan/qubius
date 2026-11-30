import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { BatchWatchView } from "./batch-watch.js";
import {
  collectInbox,
  emptyInboxState,
  InboxError,
  InboxStore,
  normalizeInboxIds,
  type InboxStateView,
} from "./inbox.js";
import type { Schedule } from "./schedules.js";
import type { PendingRequest, SessionSummary } from "./types.js";

const NOW = new Date("2026-03-01T12:00:00.000Z");

function session(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
  return {
    projectId: "p1",
    title: "示例会话",
    providerId: "prov",
    providerName: "接口",
    model: "m",
    effort: "high",
    phase: "completed",
    summary: "",
    git: true,
    cwd: "/tmp/p1",
    isolated: false,
    subagentDone: 0,
    subagentTotal: 0,
    subagents: [],
    mainAgentRunning: false,
    pending: null,
    createdAt: "2026-03-01T10:00:00.000Z",
    updatedAt: "2026-03-01T11:00:00.000Z",
    lastUserMessageAt: "2026-03-01T10:00:00.000Z",
    ...overrides,
  };
}

function pending(overrides: Partial<PendingRequest> = {}): PendingRequest {
  return {
    requestId: "r1",
    kind: "permission",
    toolName: "Bash",
    inputPreview: "ls",
    inputText: "ls",
    inputTruncated: false,
    requiresExpand: false,
    ...overrides,
  };
}

function watchView(overrides: Partial<BatchWatchView> & { id: string }): BatchWatchView {
  return {
    projectId: "p1",
    targets: [{ sessionId: "s1", title: "子会话" }],
    providerId: "prov",
    providerName: "接口",
    model: "m",
    effort: "high",
    actions: {} as BatchWatchView["actions"],
    status: "paused",
    createdAt: "2026-03-01T10:00:00.000Z",
    updatedAt: "2026-03-01T11:30:00.000Z",
    targetViews: [],
    ...overrides,
  };
}

function schedule(overrides: Partial<Schedule> & { id: string }): Schedule {
  return {
    projectId: "p1",
    prompt: "每天跑一次",
    providerId: "prov",
    model: "m",
    effort: "high",
    intervalMinutes: 60,
    enabled: true,
    createdAt: "2026-03-01T09:00:00.000Z",
    updatedAt: "2026-03-01T10:00:00.000Z",
    nextRunAt: "2026-03-01T13:00:00.000Z",
    ...overrides,
  };
}

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "rc-inbox-"));
}

test("收件箱聚合：按优先级排序，运行中和排队的会话不进列表", () => {
  const result = collectInbox({
    sessions: [
      session({ id: "done", phase: "completed", runEndedAt: "2026-03-01T11:50:00.000Z" }),
      session({ id: "run", phase: "running" }),
      session({ id: "queued", phase: "queued" }),
      session({ id: "stop", phase: "stopped", runEndedAt: "2026-03-01T11:40:00.000Z" }),
      session({
        id: "ask",
        phase: "needs_input",
        pending: pending({ kind: "question", questions: [{ question: "要继续吗？", options: [], multiSelect: false }] }),
        updatedAt: "2026-03-01T11:10:00.000Z",
      }),
      session({ id: "bad", phase: "failed", lastError: "命令退出码 1", runEndedAt: "2026-03-01T11:20:00.000Z" }),
      session({ id: "setup", phase: "setup", updatedAt: "2026-03-01T11:05:00.000Z" }),
    ],
    now: NOW,
  });
  assert.deepEqual(result.items.map((item) => item.id), [
    "session:ask",
    "session:bad",
    "session:setup",
    "session:stop",
    "session:done",
  ]);
  assert.deepEqual(result.counts, { unread: 5, total: 5 });
  const ask = result.items[0]!;
  assert.equal(ask.kind, "needs_input");
  assert.equal(ask.priority, 0);
  assert.equal(ask.detail, "要继续吗？");
  assert.equal(ask.sessionId, "ask");
  assert.equal(ask.projectId, "p1");
  // needs_input 没有 runEndedAt，eventAt 退回 updatedAt。
  assert.equal(ask.eventAt, "2026-03-01T11:10:00.000Z");
  assert.equal(result.items[1]!.detail, "命令退出码 1");
  // completed 有 runEndedAt 时优先用它。
  assert.equal(result.items[4]!.eventAt, "2026-03-01T11:50:00.000Z");
});

test("收件箱聚合：等待确认没有问题文本时用工具名兜底", () => {
  const result = collectInbox({
    sessions: [session({ id: "s1", phase: "needs_input", pending: pending({ toolName: "Write" }) })],
    now: NOW,
  });
  assert.equal(result.items[0]!.detail, "等待允许 Write");
});

test("收件箱聚合：batch-watch 暂停/失败进列表，其它状态不进", () => {
  const result = collectInbox({
    sessions: [],
    batchWatches: [
      watchView({ id: "w1", status: "paused", pauseReason: "会话 A 等待确认" }),
      watchView({ id: "w2", status: "failed", lastError: "启动整合会话失败", updatedAt: "2026-03-01T11:45:00.000Z" }),
      watchView({ id: "w3", status: "waiting" }),
      watchView({ id: "w4", status: "completed" }),
    ],
    now: NOW,
  });
  assert.deepEqual(result.items.map((item) => item.id), ["batch:w2", "batch:w1"]);
  assert.equal(result.items[0]!.kind, "batch_paused");
  assert.equal(result.items[0]!.priority, 1);
  assert.equal(result.items[0]!.detail, "启动整合会话失败");
  assert.equal(result.items[1]!.detail, "会话 A 等待确认");
  assert.equal(result.items[0]!.sessionId, undefined);
});

test("收件箱聚合：只有带 lastError 的定时任务进列表，eventAt 用 lastRunAt", () => {
  const result = collectInbox({
    sessions: [],
    schedules: [
      schedule({ id: "a", lastError: "创建会话失败", lastRunAt: "2026-03-01T11:00:00.000Z" }),
      schedule({ id: "b" }),
      // 没跑过却带错误时退回 updatedAt，不至于掉出列表。
      schedule({ id: "c", lastError: "接口不存在", updatedAt: "2026-03-01T10:30:00.000Z" }),
    ],
    now: NOW,
  });
  assert.deepEqual(result.items.map((item) => item.id), ["schedule:a", "schedule:c"]);
  assert.equal(result.items[0]!.kind, "schedule_failed");
  assert.equal(result.items[0]!.priority, 2);
  assert.equal(result.items[0]!.eventAt, "2026-03-01T11:00:00.000Z");
  assert.equal(result.items[1]!.eventAt, "2026-03-01T10:30:00.000Z");
});

test("收件箱可见性：已读按事件时间算，新事件重新变未读", () => {
  const state: InboxStateView = {
    ...emptyInboxState(),
    readAt: { "session:s1": "2026-03-01T11:30:00.000Z", "session:s2": "2026-03-01T11:30:00.000Z" },
  };
  const result = collectInbox({
    sessions: [
      session({ id: "s1", runEndedAt: "2026-03-01T11:00:00.000Z" }),
      session({ id: "s2", runEndedAt: "2026-03-01T11:45:00.000Z" }),
      session({ id: "s3", runEndedAt: "2026-03-01T11:10:00.000Z" }),
    ],
    state,
    now: NOW,
  });
  const unread = new Map(result.items.map((item) => [item.id, item.unread]));
  assert.equal(unread.get("session:s1"), false);
  assert.equal(unread.get("session:s2"), true);
  assert.equal(unread.get("session:s3"), true);
  assert.deepEqual(result.counts, { unread: 2, total: 3 });
});

test("收件箱可见性：稍后处理在到点前隐藏，到点后重新出现", () => {
  const sessions = [session({ id: "s1", runEndedAt: "2026-03-01T11:00:00.000Z" })];
  const state: InboxStateView = {
    ...emptyInboxState(),
    snoozedAt: { "session:s1": "2026-03-01T11:30:00.000Z" },
    snoozedUntil: { "session:s1": "2026-03-01T13:00:00.000Z" },
  };
  assert.equal(collectInbox({ sessions, state, now: NOW }).items.length, 0);
  const later = collectInbox({ sessions, state, now: new Date("2026-03-01T13:00:01.000Z") });
  assert.equal(later.items.length, 1);
});

test("收件箱可见性：needs_input 等待介入的新事件会提前唤醒，已完成不会", () => {
  const state: InboxStateView = {
    ...emptyInboxState(),
    snoozedAt: {
      "session:ask": "2026-03-01T11:00:00.000Z",
      "session:done": "2026-03-01T11:00:00.000Z",
      "batch:w1": "2026-03-01T11:00:00.000Z",
      "schedule:a": "2026-03-01T11:00:00.000Z",
    },
    snoozedUntil: {
      "session:ask": "2026-03-01T18:00:00.000Z",
      "session:done": "2026-03-01T18:00:00.000Z",
      "batch:w1": "2026-03-01T18:00:00.000Z",
      "schedule:a": "2026-03-01T18:00:00.000Z",
    },
  };
  const result = collectInbox({
    sessions: [
      // 都是点「稍后」之后发生的新事件。
      session({ id: "ask", phase: "needs_input", pending: pending(), updatedAt: "2026-03-01T11:30:00.000Z" }),
      session({ id: "done", phase: "completed", runEndedAt: "2026-03-01T11:30:00.000Z" }),
    ],
    batchWatches: [watchView({ id: "w1", pauseReason: "又暂停了", updatedAt: "2026-03-01T11:30:00.000Z" })],
    schedules: [schedule({ id: "a", lastError: "又失败了", lastRunAt: "2026-03-01T11:30:00.000Z" })],
    state,
    now: NOW,
  });
  // needs_input / batch_paused / schedule_failed 提前唤醒；completed 继续安静等到点。
  assert.deepEqual(result.items.map((item) => item.id), ["session:ask", "batch:w1", "schedule:a"]);
});

test("收件箱可见性：稍后期间旧事件不唤醒；没有 snoozedAt 时不唤醒", () => {
  const sessions = [session({
    id: "ask",
    phase: "needs_input",
    pending: pending(),
    updatedAt: "2026-03-01T10:00:00.000Z",
  })];
  const withSnoozedAt: InboxStateView = {
    ...emptyInboxState(),
    snoozedAt: { "session:ask": "2026-03-01T11:00:00.000Z" },
    snoozedUntil: { "session:ask": "2026-03-01T18:00:00.000Z" },
  };
  assert.equal(collectInbox({ sessions, state: withSnoozedAt, now: NOW }).items.length, 0);
  const missingSnoozedAt: InboxStateView = {
    ...emptyInboxState(),
    snoozedUntil: { "session:ask": "2026-03-01T18:00:00.000Z" },
  };
  assert.equal(collectInbox({ sessions, state: missingSnoozedAt, now: NOW }).items.length, 0);
});

test("收件箱可见性：归档只隐藏归档时点之前的事件，之后的新事件重新出现", () => {
  const state: InboxStateView = {
    ...emptyInboxState(),
    archivedAt: { "session:s1": "2026-03-01T11:30:00.000Z" },
  };
  // 事件早于归档时间：隐藏。
  assert.equal(
    collectInbox({
      sessions: [session({ id: "s1", runEndedAt: "2026-03-01T11:00:00.000Z" })],
      state,
      now: NOW,
    }).items.length,
    0,
  );
  // 事件时间正好等于归档时间：也隐藏（归档的就是这次事件）。
  assert.equal(
    collectInbox({
      sessions: [session({ id: "s1", runEndedAt: "2026-03-01T11:30:00.000Z" })],
      state,
      now: NOW,
    }).items.length,
    0,
  );
  // 归档之后又失败：重新出现。
  const revived = collectInbox({
    sessions: [session({
      id: "s1",
      phase: "failed",
      lastError: "新的失败",
      runEndedAt: "2026-03-01T11:40:00.000Z",
    })],
    state,
    now: NOW,
  });
  assert.deepEqual(revived.items.map((item) => item.id), ["session:s1"]);
  // 被隐藏的条目仍然留在 ids 里，prune 才不会把它们的状态当成垃圾删掉。
  assert.deepEqual(
    collectInbox({
      sessions: [session({ id: "s1", runEndedAt: "2026-03-01T11:00:00.000Z" })],
      state,
      now: NOW,
    }).ids,
    ["session:s1"],
  );
});

test("收件箱状态：已读/未读落盘并能重新加载，文件权限 0600", () => {
  const dir = tmpDir();
  try {
    const store = new InboxStore(dir, () => NOW);
    store.markRead(["session:a", "session:b"]);
    store.markUnread(["session:b"]);
    const file = path.join(dir, "inbox.json");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const reloaded = new InboxStore(dir, () => NOW).snapshot();
    assert.deepEqual(Object.keys(reloaded.readAt), ["session:a"]);
    assert.equal(reloaded.readAt["session:a"], NOW.toISOString());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("收件箱状态：snapshot 是副本，后续写操作不会改掉已取出的快照", () => {
  const dir = tmpDir();
  try {
    const store = new InboxStore(dir, () => NOW);
    const before = store.snapshot();
    store.markRead(["session:a"]);
    assert.deepEqual(before.readAt, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("收件箱状态：稍后记录 until 与 snoozedAt，取消时一起清掉", () => {
  const dir = tmpDir();
  try {
    const store = new InboxStore(dir, () => NOW);
    store.snooze("session:a", "2026-03-01T13:00:00.000Z");
    let state = store.snapshot();
    assert.equal(state.snoozedUntil["session:a"], "2026-03-01T13:00:00.000Z");
    assert.equal(state.snoozedAt["session:a"], NOW.toISOString());
    store.snooze("session:a", null);
    state = store.snapshot();
    assert.equal(state.snoozedUntil["session:a"], undefined);
    assert.equal(state.snoozedAt["session:a"], undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("收件箱状态：稍后的时间必须合法且晚于现在", () => {
  const dir = tmpDir();
  try {
    const store = new InboxStore(dir, () => NOW);
    assert.throws(() => store.snooze("session:a", "不是时间"), (error: unknown) =>
      error instanceof InboxError && error.status === 400);
    assert.throws(() => store.snooze("session:a", "2026-03-01T11:00:00.000Z"), (error: unknown) =>
      error instanceof InboxError && error.status === 400);
    assert.deepEqual(store.snapshot().snoozedUntil, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("收件箱状态：归档同时标已读，取消归档只清归档时间", () => {
  const dir = tmpDir();
  try {
    const store = new InboxStore(dir, () => NOW);
    store.archive("session:a");
    let state = store.snapshot();
    assert.equal(state.archivedAt["session:a"], NOW.toISOString());
    assert.equal(state.readAt["session:a"], NOW.toISOString());
    store.archive("session:a", false);
    state = store.snapshot();
    assert.equal(state.archivedAt["session:a"], undefined);
    assert.equal(state.readAt["session:a"], NOW.toISOString());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("收件箱状态：prune 删掉 90 天前的状态和已经消失的条目，保留未到期的稍后", () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, "inbox.json");
    fs.writeFileSync(file, JSON.stringify({
      readAt: {
        "session:old": "2025-10-01T00:00:00.000Z",
        "session:gone": "2026-02-28T00:00:00.000Z",
        "session:live": "2026-02-28T00:00:00.000Z",
      },
      // snoozedAt 本身很旧，但 snoozedUntil 还在未来：稍后必须继续生效。
      snoozedAt: { "session:live": "2026-02-28T00:00:00.000Z" },
      snoozedUntil: { "session:live": "2026-06-01T00:00:00.000Z" },
    }));
    const store = new InboxStore(dir, () => NOW);
    assert.equal(store.prune(["session:live", "session:old"]), true);
    const state = store.snapshot();
    assert.deepEqual(Object.keys(state.readAt), ["session:live"]);
    assert.equal(state.snoozedUntil["session:live"], "2026-06-01T00:00:00.000Z");
    // 再跑一次没有可删的，返回 false。
    assert.equal(store.prune(["session:live"]), false);
    const onDisk = JSON.parse(fs.readFileSync(file, "utf8")) as { readAt: Record<string, string> };
    assert.deepEqual(Object.keys(onDisk.readAt), ["session:live"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("收件箱状态：损坏的状态文件按空状态启动，之后仍能正常写入", () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, "inbox.json");
    fs.writeFileSync(file, "{ 这不是 JSON");
    const store = new InboxStore(dir, () => NOW);
    assert.deepEqual(store.snapshot(), emptyInboxState());
    store.markRead(["session:a"]);
    assert.equal(new InboxStore(dir, () => NOW).snapshot().readAt["session:a"], NOW.toISOString());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("收件箱状态：数组或非对象的状态文件同样降级为空状态", () => {
  const dir = tmpDir();
  try {
    fs.writeFileSync(path.join(dir, "inbox.json"), JSON.stringify(["session:a"]));
    assert.deepEqual(new InboxStore(dir, () => NOW).snapshot(), emptyInboxState());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("收件箱状态：坏掉的单条时间被跳过，同一张表里的好数据照常加载", () => {
  const dir = tmpDir();
  try {
    fs.writeFileSync(path.join(dir, "inbox.json"), JSON.stringify({
      readAt: { "session:a": "2026-02-28T00:00:00.000Z", "session:b": "坏时间", "session:c": 12345 },
      archivedAt: "这张表本身是字符串",
    }));
    const state = new InboxStore(dir, () => NOW).snapshot();
    assert.deepEqual(Object.keys(state.readAt), ["session:a"]);
    assert.deepEqual(state.archivedAt, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("收件箱 ids 校验：必须是数组、去重、有长度上限", () => {
  assert.deepEqual(normalizeInboxIds(["a", "b", "a"]), ["a", "b"]);
  assert.deepEqual(normalizeInboxIds([]), []);
  assert.throws(() => normalizeInboxIds("a"), (error: unknown) =>
    error instanceof InboxError && error.status === 400);
  assert.throws(() => normalizeInboxIds([1]), (error: unknown) =>
    error instanceof InboxError && error.status === 400);
  assert.throws(() => normalizeInboxIds([" "]), (error: unknown) =>
    error instanceof InboxError && error.status === 400);
  assert.throws(() => normalizeInboxIds(Array.from({ length: 501 }, (_, i) => `s${i}`)), (error: unknown) =>
    error instanceof InboxError && error.status === 400);
});

