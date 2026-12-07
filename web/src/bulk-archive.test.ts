import assert from "node:assert/strict";
import test from "node:test";
import type { Session } from "./api";
import { BULK_ARCHIVE_CONCURRENCY, createBulkArchiveStore } from "./bulk-archive";

function session(id: string, phase: Session["phase"] = "completed", title = id): Session {
  return {
    id,
    projectId: "p",
    title,
    summary: "",
    providerId: "x",
    providerName: "X",
    model: "m",
    effort: "high",
    phase,
    git: true,
    cwd: `/tmp/${id}`,
    isolated: false,
    subagentDone: 0,
    subagentTotal: 0,
    subagents: [],
    pending: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function target(id: string, title = id) {
  return { id, title };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function waitUntil(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await tick();
  }
  throw new Error("等待条件超时");
}

test("批量归档逐项推进并汇总结果", async () => {
  const sessions = ["a", "b", "c", "d"].map((id) => session(id));
  const deleted: string[] = [];
  let running = 0;
  let peak = 0;
  const store = createBulkArchiveStore({
    listSessions: async () => ({ sessions }),
    deleteSession: async (id) => {
      running += 1;
      peak = Math.max(peak, running);
      await tick();
      deleted.push(id);
      running -= 1;
      return { ok: true };
    },
  });

  const states: number[] = [];
  store.subscribe(() => {
    const state = store.getState();
    if (state) states.push(state.processed);
  });

  const result = await store.start({
    projectId: "p",
    archiveEnabled: true,
    targets: sessions.map((item) => target(item.id)),
  });
  assert.ok(result);
  assert.equal(result.status, "done");
  assert.equal(result.total, 4);
  assert.equal(result.processed, 4);
  assert.equal(result.archived, 4);
  assert.deepEqual(result.failed, []);
  assert.deepEqual([...deleted].sort(), ["a", "b", "c", "d"]);
  assert.ok(peak <= BULK_ARCHIVE_CONCURRENCY);

  const final = store.getState();
  assert.equal(final?.status, "done");
  assert.equal(final?.archived, 4);
  assert.equal(final?.active.length, 0);
  // 进度至少出现过一次中间值，而不是只在结束时更新。
  assert.ok(states.includes(1) || states.includes(2) || states.includes(3));
  assert.equal(store.busy(), false);
});

test("删除前按最新列表复查：运行中的会话跳过，已不存在的计入 missing", async () => {
  const sessions = [
    session("running", "running", "正在跑的"),
    session("ready", "completed", "可以删的"),
  ];
  const deleted: string[] = [];
  const store = createBulkArchiveStore({
    listSessions: async () => ({ sessions }),
    deleteSession: async (id) => {
      deleted.push(id);
      return { ok: true };
    },
  });

  const result = await store.start({
    projectId: "p",
    archiveEnabled: false,
    targets: [target("running", "旧的标题"), target("ready", "可以删的"), target("gone", "已经没了")],
  });
  assert.ok(result);
  assert.equal(result.status, "done");
  assert.deepEqual(deleted, ["ready"]);
  assert.deepEqual(result.skippedRunning, ["正在跑的"]);
  assert.equal(result.missing, 1);
  assert.equal(result.archived, 1);
  assert.equal(result.processed, 3);
});

test("终止后不再领取新目标，等在途请求结束后落定为 cancelled", async () => {
  const targets = ["a", "b", "c", "d", "e", "f"].map((id) => target(id));
  const sessions = targets.map((item) => session(item.id));
  const started: string[] = [];
  const deleted: string[] = [];
  const gates: Array<() => void> = [];
  const store = createBulkArchiveStore({
    listSessions: async () => ({ sessions }),
    deleteSession: (id) => {
      started.push(id);
      return new Promise((resolve) => {
        gates.push(() => {
          deleted.push(id);
          resolve({ ok: true });
        });
      });
    },
  });

  const task = store.start({ projectId: "p", archiveEnabled: true, targets });
  assert.ok(task);
  // 并发上限个数组已经进入删除。
  await waitUntil(() => started.length === BULK_ARCHIVE_CONCURRENCY);
  store.cancel();
  assert.equal(store.getState()?.status, "cancelling");
  // 释放已经在途的请求；它们完成后不应再开始新的目标。
  for (const gate of [...gates]) gate();
  await waitUntil(() => gates.length === BULK_ARCHIVE_CONCURRENCY && started.length === BULK_ARCHIVE_CONCURRENCY);
  const result = await task;
  assert.equal(result.status, "cancelled");
  assert.equal(result.processed, BULK_ARCHIVE_CONCURRENCY);
  assert.equal(result.archived, BULK_ARCHIVE_CONCURRENCY);
  assert.equal(started.length, BULK_ARCHIVE_CONCURRENCY);
  assert.deepEqual([...deleted].sort(), started.slice().sort());
  const final = store.getState();
  assert.equal(final?.status, "cancelled");
  assert.equal(final?.total, 6);
});

test("任务运行中不能再启动；结果条运行中不能关闭，结束后可关闭", async () => {
  let release: (() => void) | undefined;
  const store = createBulkArchiveStore({
    listSessions: async () => ({ sessions: [session("a")] }),
    deleteSession: () => new Promise((resolve) => {
      release = () => resolve({ ok: true });
    }),
  });

  const task = store.start({ projectId: "p", archiveEnabled: true, targets: [target("a")] });
  assert.ok(task);
  assert.equal(store.start({ projectId: "p", archiveEnabled: true, targets: [target("a")] }), null);
  assert.equal(store.busy(), true);
  store.dismiss();
  assert.notEqual(store.getState(), null);

  await waitUntil(() => release !== undefined);
  release?.();
  await task;
  assert.equal(store.busy(), false);
  assert.equal(store.getState()?.status, "done");
  store.dismiss();
  assert.equal(store.getState(), null);
});

test("已在其它流程处理中的目标不进入任务", async () => {
  const store = createBulkArchiveStore({
    listSessions: async () => ({ sessions: [session("a"), session("b")] }),
    deleteSession: async () => ({ ok: true }),
  });
  const result = await store.start({
    projectId: "p",
    archiveEnabled: true,
    targets: [target("a"), target("b")],
    excludedIds: new Set(["a"]),
  });
  assert.ok(result);
  assert.equal(result.total, 1);
  assert.equal(result.archived, 1);
});
