import assert from "node:assert/strict";
import test from "node:test";
import {
  ARCHIVE_BATCH_CONCURRENCY,
  ArchiveBatchBusyError,
  ArchiveBatchRunner,
  type ArchiveBatchState,
} from "./archive-batch.js";
import type { SessionCore } from "./types.js";

function session(id: string, phase: SessionCore["phase"] = "completed", title = id): SessionCore {
  return {
    id,
    projectId: "p1",
    projectPath: "/tmp/project",
    title,
    providerId: "prov",
    providerName: "服务商",
    model: "model-x",
    effort: "high",
    phase,
    cwd: `/tmp/${id}`,
    git: false,
    messages: [],
    subagents: [],
  } as unknown as SessionCore;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function waitForDone(runner: ArchiveBatchRunner): Promise<ArchiveBatchState> {
  for (let index = 0; index < 500; index += 1) {
    const state = runner.get();
    if (state && (state.status === "done" || state.status === "cancelled")) return state;
    await tick();
  }
  throw new Error("批量任务没有落定");
}

test("批量归档逐项推进并按最新状态跳过运行中的会话", async () => {
  const sessions = new Map([
    ["a", session("a")],
    ["b", session("b")],
    ["running", session("running", "running", "正在跑")],
  ]);
  const deleted: string[] = [];
  const runner = new ArchiveBatchRunner({
    getSession: (id) => sessions.get(id),
    deleteSession: async (id) => {
      deleted.push(id);
      await tick();
      sessions.delete(id);
    },
  });

  const started = runner.start({
    projectId: "p1",
    archiveEnabled: true,
    ids: ["a", "b", "running", "gone"],
  });
  assert.equal(started.status, "running");
  assert.equal(started.total, 4);

  const done = await waitForDone(runner);
  assert.equal(done.status, "done");
  assert.equal(done.processed, 4);
  assert.equal(done.archived, 2);
  assert.equal(done.missing, 1);
  assert.deepEqual(done.skippedRunning, ["正在跑"]);
  assert.deepEqual(done.failed, []);
  assert.equal(done.active.length, 0);
  assert.deepEqual(deleted.sort(), ["a", "b"]);
});

test("终止后不再领取新目标，等在途删除结束后落定为 cancelled", async () => {
  const ids = Array.from({ length: 6 }, (_, index) => `s${index}`);
  const sessions = new Map(ids.map((id) => [id, session(id)]));
  const started: string[] = [];
  const gates: Array<() => void> = [];
  const runner = new ArchiveBatchRunner({
    getSession: (id) => sessions.get(id),
    deleteSession: (id) => {
      started.push(id);
      return new Promise((resolve) => {
        gates.push(() => {
          sessions.delete(id);
          resolve();
        });
      });
    },
  });

  runner.start({ projectId: "p1", archiveEnabled: true, ids });
  for (let index = 0; index < 200 && started.length < ARCHIVE_BATCH_CONCURRENCY; index += 1) {
    await tick();
  }
  assert.equal(started.length, ARCHIVE_BATCH_CONCURRENCY);
  const cancelling = runner.cancel();
  assert.equal(cancelling?.status, "cancelling");
  for (const gate of [...gates]) gate();

  const done = await waitForDone(runner);
  assert.equal(done.status, "cancelled");
  assert.equal(done.processed, ARCHIVE_BATCH_CONCURRENCY);
  assert.equal(done.archived, ARCHIVE_BATCH_CONCURRENCY);
  assert.equal(started.length, ARCHIVE_BATCH_CONCURRENCY);
});

test("任务运行中不能重复启动，结束后可以关闭结果", async () => {
  let release: (() => void) | undefined;
  const sessions = new Map([["a", session("a")]]);
  const runner = new ArchiveBatchRunner({
    getSession: (id) => sessions.get(id),
    deleteSession: () => new Promise((resolve) => {
      release = () => resolve();
    }),
  });
  runner.start({ projectId: "p1", archiveEnabled: true, ids: ["a"] });
  assert.throws(
    () => runner.start({ projectId: "p1", archiveEnabled: true, ids: ["a"] }),
    ArchiveBatchBusyError,
  );
  assert.equal(runner.dismiss(), false);
  for (let index = 0; index < 200 && release === undefined; index += 1) await tick();
  release?.();
  const done = await waitForDone(runner);
  assert.equal(done.status, "done");
  assert.equal(runner.dismiss(), true);
  assert.equal(runner.get(), null);
});

test("删除时发现会话已经不存在按 missing 处理", async () => {
  const sessions = new Map([["a", session("a")]]);
  const runner = new ArchiveBatchRunner({
    getSession: (id) => sessions.get(id),
    deleteSession: async (id) => {
      sessions.delete(id);
      const error = new Error("找不到对话") as Error & { status?: number };
      error.status = 404;
      throw error;
    },
  });
  runner.start({ projectId: "p1", archiveEnabled: false, ids: ["a"] });
  const done = await waitForDone(runner);
  assert.equal(done.missing, 1);
  assert.equal(done.failed.length, 0);
  assert.equal(done.archived, 0);
});
