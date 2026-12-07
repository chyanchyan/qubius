import assert from "node:assert/strict";
import test from "node:test";
import { forEachConcurrent } from "./concurrency";

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

test("有界并发：全部执行且同时运行数不超过上限", async () => {
  const items = Array.from({ length: 12 }, (_, index) => index);
  const seen: number[] = [];
  let running = 0;
  let peak = 0;
  await forEachConcurrent(items, 3, async (item) => {
    running += 1;
    peak = Math.max(peak, running);
    await tick();
    seen.push(item);
    running -= 1;
  });
  assert.equal(peak, 3);
  assert.deepEqual([...seen].sort((a, b) => a - b), items);
});

test("空列表直接完成", async () => {
  let calls = 0;
  await forEachConcurrent([], 3, async () => {
    calls += 1;
  });
  assert.equal(calls, 0);
});

test("上限大于任务数时按任务数并发", async () => {
  let peak = 0;
  let running = 0;
  await forEachConcurrent([1, 2], 8, async () => {
    running += 1;
    peak = Math.max(peak, running);
    await tick();
    running -= 1;
  });
  assert.equal(peak, 2);
});

test("任务抛错后停止领取新任务，等在途任务结束后抛错", async () => {
  const items = [0, 1, 2, 3, 4, 5];
  const started: number[] = [];
  const finished: number[] = [];
  await assert.rejects(
    forEachConcurrent(items, 2, async (item) => {
      started.push(item);
      await tick();
      if (item === 0) throw new Error("boom");
      finished.push(item);
    }),
    /boom/,
  );
  // 0 失败后 1 已经开跑；2 及之后的都不应再开始。
  assert.deepEqual(started, [0, 1]);
  assert.deepEqual(finished, [1]);
});
