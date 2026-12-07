import assert from "node:assert/strict";
import test from "node:test";
import type { ArchiveBatchState } from "./api";
import { createBulkArchiveStore, type BulkArchiveDeps } from "./bulk-archive";

function batch(patch: Partial<ArchiveBatchState> = {}): ArchiveBatchState {
  return {
    id: "job-1",
    projectId: "p",
    archiveEnabled: true,
    status: "running",
    total: 3,
    processed: 0,
    archived: 0,
    failed: [],
    skippedRunning: [],
    missing: 0,
    active: [],
    startedAt: "2026-01-01T00:00:00.000Z",
    ...patch,
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function waitUntil(check: () => boolean): Promise<void> {
  for (let index = 0; index < 500; index += 1) {
    if (check()) return;
    await tick();
  }
  throw new Error("等待条件超时");
}

interface FakeServer {
  deps: Partial<BulkArchiveDeps>;
  current: ArchiveBatchState | null;
  dismissed: boolean;
  startedIds: string[] | null;
}

function fakeServer(): FakeServer {
  const server: FakeServer = {
    current: null,
    dismissed: false,
    startedIds: null,
    deps: {
      pollIntervalMs: 1,
      fetchState: async () => server.current,
      start: async (body) => {
        server.startedIds = body.ids;
        server.current = batch({ total: body.ids.length, processed: 0 });
        return server.current;
      },
      cancel: async () => {
        if (!server.current) return null;
        server.current = { ...server.current, status: "cancelling" };
        return server.current;
      },
      dismiss: async () => {
        server.dismissed = true;
        server.current = null;
      },
    },
  };
  return server;
}

test("启动任务后轮询到结束，返回最终结果", async () => {
  const server = fakeServer();
  const store = createBulkArchiveStore(server.deps);
  const task = store.start({
    projectId: "p",
    targets: [{ id: "a", title: "A" }, { id: "b", title: "B" }],
  });
  assert.ok(task);
  await waitUntil(() => store.getState()?.status === "running");
  assert.equal(store.busy(), true);
  assert.deepEqual(server.startedIds, ["a", "b"]);

  server.current = batch({ total: 2, processed: 2, archived: 2, status: "done" });
  const result = await task;
  assert.equal(result?.status, "done");
  assert.equal(result?.archived, 2);
  assert.equal(store.busy(), false);
});

test("整页刷新后 sync 能恢复运行中的任务和进度", async () => {
  const server = fakeServer();
  server.current = batch({ total: 5, processed: 2, archived: 2, active: [{ id: "c", title: "C" }] });
  const store = createBulkArchiveStore(server.deps);

  await store.sync();
  assert.equal(store.getState()?.total, 5);
  assert.equal(store.getState()?.processed, 2);
  assert.equal(store.getState()?.active[0]?.title, "C");
  assert.equal(store.busy(), true);

  server.current = batch({ total: 5, processed: 5, archived: 5, status: "done" });
  await waitUntil(() => store.getState()?.status === "done");
  assert.equal(store.busy(), false);
});

test("已有任务在跑时启动返回 null", async () => {
  const server = fakeServer();
  server.deps.start = async () => {
    const error = new Error("已有归档任务在进行") as Error & { status?: number };
    error.status = 409;
    throw error;
  };
  const store = createBulkArchiveStore(server.deps);
  const result = await store.start({ projectId: "p", targets: [{ id: "a", title: "A" }] });
  assert.equal(result, null);
  assert.equal(store.getState(), null);
});

test("终止后状态变为 cancelling，服务端落定后停止轮询", async () => {
  const server = fakeServer();
  server.current = batch({ total: 3, processed: 1, archived: 1 });
  const store = createBulkArchiveStore(server.deps);
  await store.sync();
  await store.cancel();
  assert.equal(store.getState()?.status, "cancelling");
  assert.equal(store.busy(), true);

  server.current = batch({ total: 3, processed: 2, archived: 2, status: "cancelled" });
  await waitUntil(() => store.getState()?.status === "cancelled");
  assert.equal(store.busy(), false);
});

test("关闭结果条会通知服务端并清空本地状态", async () => {
  const server = fakeServer();
  server.current = batch({ total: 2, processed: 2, archived: 2, status: "done" });
  const store = createBulkArchiveStore(server.deps);
  await store.sync();
  assert.equal(store.getState()?.status, "done");
  await store.dismiss();
  assert.equal(server.dismissed, true);
  assert.equal(store.getState(), null);
});

test("服务端任务意外消失时按已终止落定，不会永远停在运行中", async () => {
  const server = fakeServer();
  server.current = batch({ total: 4, processed: 1, archived: 1 });
  const store = createBulkArchiveStore(server.deps);
  await store.sync();
  assert.equal(store.busy(), true);
  server.current = null;
  await waitUntil(() => store.getState()?.status === "cancelled");
  assert.equal(store.busy(), false);
  assert.equal(store.getState()?.archived, 1);
});

test("已在其它流程处理中的目标不提交给服务端", async () => {
  const server = fakeServer();
  const store = createBulkArchiveStore(server.deps);
  const task = store.start({
    projectId: "p",
    targets: [{ id: "a", title: "A" }, { id: "b", title: "B" }],
    excludedIds: new Set(["a"]),
  });
  assert.ok(task);
  await waitUntil(() => server.startedIds !== null);
  assert.deepEqual(server.startedIds, ["b"]);
  server.current = batch({ total: 1, processed: 1, archived: 1, status: "done" });
  await task;
});
