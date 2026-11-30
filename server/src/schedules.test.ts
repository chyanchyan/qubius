import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ScheduleRunner,
  ScheduleStore,
  type CreateScheduleInput,
  type Schedule,
} from "./schedules.js";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "remote-coder-schedules-"));
}

interface Clock {
  now: () => Date;
  set: (iso: string) => void;
  advance: (ms: number) => void;
}

function clock(iso: string): Clock {
  let current = new Date(iso);
  return {
    now: () => current,
    set: (value) => {
      current = new Date(value);
    },
    advance: (ms) => {
      current = new Date(current.getTime() + ms);
    },
  };
}

function input(overrides: Partial<CreateScheduleInput> = {}): CreateScheduleInput {
  return {
    projectId: "p1",
    prompt: "检查依赖更新",
    providerId: "prov",
    model: "sonnet",
    effort: "high",
    intervalMinutes: 5,
    ...overrides,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("等待超时");
    await sleep(5);
  }
}

test("创建日程时校验输入并立即落盘", () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);

  assert.throws(() => store.create(input({ prompt: "   " })), /prompt 不能为空/);
  assert.throws(() => store.create(input({ prompt: "x".repeat(5001) })), /prompt 太长/);
  assert.throws(() => store.create(input({ intervalMinutes: 4 })), /间隔/);
  assert.throws(() => store.create(input({ intervalMinutes: 10_081 })), /间隔/);
  assert.throws(() => store.create(input({ intervalMinutes: 5.5 })), /间隔/);
  assert.throws(() => store.create(input({ effort: "fatal" as CreateScheduleInput["effort"] })), /effort/);
  assert.throws(() => store.create(input({ providerId: "  " })), /providerId 不能为空/);
  assert.throws(() => store.create(input({ model: "" })), /model 不能为空/);
  assert.throws(() => store.create(input({ projectId: " " })), /projectId 不能为空/);
  assert.throws(() => store.create(input({ enabled: "yes" as unknown as boolean })), /enabled 必须是布尔值/);

  const created = store.create(input());
  assert.equal(created.enabled, true);
  assert.equal(created.prompt, "检查依赖更新");
  assert.equal(created.createdAt, "2026-01-01T00:00:00.000Z");
  assert.equal(created.updatedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(created.nextRunAt, "2026-01-01T00:05:00.000Z");
  assert.equal(created.lastRunAt, undefined);
  assert.equal(created.lastError, undefined);

  const reloaded = new ScheduleStore(dir, time.now);
  assert.deepEqual(reloaded.list(), [created]);
});

test("update 先校验后写入，被拒绝的补丁不会留下半截状态", () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const created = store.create(input({ prompt: "原始 prompt", intervalMinutes: 60 }));

  assert.throws(() => store.update(created.id, { prompt: "新的 prompt", intervalMinutes: 4 }), /间隔/);
  assert.throws(
    () => store.update(created.id, { prompt: "新的 prompt", enabled: "yes" as unknown as boolean }),
    /enabled 必须是布尔值/,
  );

  const inMemory = store.list()[0]!;
  assert.equal(inMemory.prompt, "原始 prompt");
  assert.equal(inMemory.intervalMinutes, 60);
  assert.equal(inMemory.enabled, true);
  assert.deepEqual(new ScheduleStore(dir, time.now).list(), [inMemory]);
});

test("写盘失败时回滚内存并重新抛出", () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const existing = store.create(input());
  const mutableFs = fs as unknown as { renameSync: typeof fs.renameSync };
  const original = mutableFs.renameSync;
  mutableFs.renameSync = () => {
    throw new Error("模拟写盘失败");
  };
  try {
    assert.throws(() => store.create(input({ prompt: "新日程" })), /模拟写盘失败/);
    assert.throws(() => store.update(existing.id, { prompt: "改过的 prompt" }), /模拟写盘失败/);
    assert.throws(() => store.remove(existing.id), /模拟写盘失败/);
    assert.throws(
      () => store.markRun(existing.id, { lastRunAt: time.now(), nextRunAt: time.now() }),
      /模拟写盘失败/,
    );
  } finally {
    mutableFs.renameSync = original;
  }

  const inMemory = store.list();
  assert.equal(inMemory.length, 1);
  assert.equal(inMemory[0]!.prompt, existing.prompt);
  assert.equal(inMemory[0]!.lastRunAt, undefined);
  assert.deepEqual(new ScheduleStore(dir, time.now).list(), inMemory);
});

test("列表按创建时间升序，并可按项目过滤", () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const a = store.create(input({ projectId: "p1", prompt: "A" }));
  time.advance(60_000);
  const b = store.create(input({ projectId: "p2", prompt: "B" }));
  time.advance(60_000);
  const c = store.create(input({ projectId: "p1", prompt: "C" }));

  assert.deepEqual(store.list().map((item) => item.id), [a.id, b.id, c.id]);
  assert.deepEqual(store.list("p1").map((item) => item.id), [a.id, c.id]);
  assert.deepEqual(store.list("nope"), []);

  // 返回的是副本，改它不会影响存储。
  const first = store.list()[0]!;
  first.prompt = "被改了";
  assert.equal(store.list()[0]!.prompt, "A");
});

test("整份文件损坏会报错", () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, "schedules.json"), "{不是 JSON");
  assert.throws(() => new ScheduleStore(dir), /无法读取日程文件/);

  const other = tempDir();
  fs.writeFileSync(path.join(other, "schedules.json"), JSON.stringify({ schedule: [] }));
  assert.throws(() => new ScheduleStore(other), /无法读取日程文件/);
});

test("单条坏数据跳过并告警，全部坏掉则为空", () => {
  const dir = tempDir();
  const now = "2026-01-01T00:00:00.000Z";
  const valid = {
    id: "good",
    projectId: "p1",
    prompt: "正常的",
    providerId: "prov",
    model: "sonnet",
    effort: "high",
    intervalMinutes: 5,
    enabled: true,
    createdAt: now,
    updatedAt: now,
    nextRunAt: now,
  };
  fs.writeFileSync(path.join(dir, "schedules.json"), JSON.stringify([valid, { id: "bad" }, 42]));
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((item) => String(item)).join(" "));
  };
  try {
    assert.deepEqual(new ScheduleStore(dir).list().map((item) => item.id), ["good"]);
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warnings.length, 2);

  fs.writeFileSync(path.join(dir, "schedules.json"), JSON.stringify([{ id: "bad" }, 42]));
  const silent = console.warn;
  console.warn = () => undefined;
  try {
    assert.deepEqual(new ScheduleStore(dir).list(), []);
  } finally {
    console.warn = silent;
  }
});

test("due 只返回启用且到点的日程，markRun 推进并落盘", () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const active = store.create(input({ intervalMinutes: 5 }));
  const paused = store.create(input({ prompt: "暂停的", intervalMinutes: 5 }));
  store.update(paused.id, { enabled: false });

  assert.deepEqual(store.due(new Date("2026-01-01T00:04:59.000Z")), []);
  const due = store.due(new Date("2026-01-01T00:05:00.000Z"));
  assert.deepEqual(due.map((item) => item.id), [active.id]);

  store.markRun(active.id, {
    lastRunAt: new Date("2026-01-01T00:05:00.000Z"),
    nextRunAt: new Date("2026-01-01T00:10:00.000Z"),
    lastError: "boom",
  });
  assert.deepEqual(store.due(new Date("2026-01-01T00:09:59.000Z")), []);
  assert.deepEqual(store.due(new Date("2026-01-01T00:10:00.000Z")).map((item) => item.id), [active.id]);

  const reloaded = new ScheduleStore(dir, time.now);
  const stored = reloaded.list().find((item) => item.id === active.id)!;
  assert.equal(stored.lastRunAt, "2026-01-01T00:05:00.000Z");
  assert.equal(stored.nextRunAt, "2026-01-01T00:10:00.000Z");
  assert.equal(stored.lastError, "boom");

  reloaded.markRun(active.id, {
    lastRunAt: new Date("2026-01-01T00:10:00.000Z"),
    nextRunAt: new Date("2026-01-01T00:15:00.000Z"),
  });
  const after = new ScheduleStore(dir, time.now).list().find((item) => item.id === active.id)!;
  assert.equal("lastError" in after, false);
});

test("update 从关到开、改间隔都会重算 nextRunAt", () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const created = store.create(input({ intervalMinutes: 60 }));
  assert.equal(created.nextRunAt, "2026-01-01T01:00:00.000Z");

  time.set("2026-01-01T00:10:00.000Z");
  const off = store.update(created.id, { enabled: false, prompt: "  新 prompt  " });
  assert.equal(off.enabled, false);
  assert.equal(off.prompt, "新 prompt");
  assert.equal(off.nextRunAt, "2026-01-01T01:00:00.000Z");

  const on = store.update(created.id, { enabled: true });
  assert.equal(on.enabled, true);
  assert.equal(on.nextRunAt, "2026-01-01T01:10:00.000Z");

  time.set("2026-01-01T00:20:00.000Z");
  const shorter = store.update(created.id, { intervalMinutes: 30 });
  assert.equal(shorter.intervalMinutes, 30);
  assert.equal(shorter.nextRunAt, "2026-01-01T00:50:00.000Z");

  assert.throws(() => store.update(created.id, { intervalMinutes: 2 }), /间隔/);
  assert.throws(() => store.update(created.id, { prompt: " " }), /prompt/);
  assert.throws(() => store.update("missing", { enabled: true }), /找不到定时任务/);
});

test("remove 删除并落盘", () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const created = store.create(input());
  assert.equal(store.remove(created.id), true);
  assert.equal(store.remove(created.id), false);
  assert.deepEqual(new ScheduleStore(dir, time.now).list(), []);
});

test("runner 到点调用 createSession 并推进 nextRunAt", async () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const created = store.create(input({ intervalMinutes: 5 }));
  time.set("2026-01-01T00:06:00.000Z");

  const seen: Schedule[] = [];
  const runner = new ScheduleRunner({
    store,
    now: time.now,
    createSession: async (schedule) => {
      seen.push(schedule);
      return { id: "sess-1" };
    },
  });

  const results = await runner.runDue();
  assert.deepEqual(results, [{ scheduleId: created.id, ok: true, sessionId: "sess-1" }]);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.prompt, created.prompt);
  assert.equal(seen[0]!.effort, "high");

  const stored = store.list().find((item) => item.id === created.id)!;
  assert.equal(stored.lastRunAt, "2026-01-01T00:06:00.000Z");
  assert.equal(stored.nextRunAt, "2026-01-01T00:11:00.000Z");
  assert.equal(stored.lastError, undefined);
});

test("runner 失败时写 lastError、nextRunAt 仍前进，且不影响其他日程", async () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const bad = store.create(input({ prompt: "bad", intervalMinutes: 5 }));
  time.advance(1_000);
  const good = store.create(input({ prompt: "good", intervalMinutes: 5 }));
  time.set("2026-01-01T00:06:00.000Z");

  const longMessage = "x".repeat(800);
  const runner = new ScheduleRunner({
    store,
    now: time.now,
    createSession: async (schedule) => {
      if (schedule.prompt === "bad") throw new Error(longMessage);
      return { id: "ok-sess" };
    },
  });

  const results = await runner.runDue();
  assert.deepEqual(results.map((item) => item.scheduleId), [bad.id, good.id]);
  assert.equal(results[0]!.ok, false);
  assert.equal(results[0]!.error?.length, 500);
  assert.equal(results[1]!.ok, true);
  assert.equal(results[1]!.sessionId, "ok-sess");

  const storedBad = store.list().find((item) => item.id === bad.id)!;
  assert.equal(storedBad.lastError?.length, 500);
  assert.equal(storedBad.lastRunAt, "2026-01-01T00:06:00.000Z");
  assert.equal(storedBad.nextRunAt, "2026-01-01T00:11:00.000Z");

  // 下次成功后清掉之前的错误。
  time.set("2026-01-01T00:11:00.000Z");
  const retry = new ScheduleRunner({
    store,
    now: time.now,
    createSession: async () => ({ id: "recovered" }),
  });
  const recovered = await retry.runDue();
  assert.equal(recovered.length, 2);
  const recoveredBad = store.list().find((item) => item.id === bad.id)!;
  assert.equal(recoveredBad.lastError, undefined);
});

test("runDue 中标记失败也不影响后面的日程", async () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const first = store.create(input({ prompt: "first" }));
  time.advance(1_000);
  const second = store.create(input({ prompt: "second" }));
  time.set("2026-01-01T00:06:00.000Z");

  const mutableStore = store as unknown as { markRun: typeof store.markRun };
  const originalMarkRun = store.markRun.bind(store);
  mutableStore.markRun = (id, result) => {
    if (id === first.id) throw new Error("写入失败");
    return originalMarkRun(id, result);
  };

  const created: string[] = [];
  const runner = new ScheduleRunner({
    store,
    now: time.now,
    createSession: async (schedule) => {
      created.push(schedule.id);
      return { id: `sess-${schedule.id}` };
    },
  });
  try {
    const results = await runner.runDue();
    assert.deepEqual(created, [first.id, second.id]);
    assert.equal(results.length, 2);
    assert.equal(results[0]!.ok, false);
    assert.match(results[0]!.error ?? "", /写入失败/);
    assert.equal(results[1]!.ok, true);
    assert.equal(results[1]!.sessionId, `sess-${second.id}`);
  } finally {
    mutableStore.markRun = originalMarkRun;
  }

  const storedSecond = store.list().find((item) => item.id === second.id)!;
  assert.equal(storedSecond.lastRunAt, "2026-01-01T00:06:00.000Z");
});

test("运行期间被删除或停用的日程不会创建会话", async () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const first = store.create(input({ prompt: "first" }));
  time.advance(1_000);
  const removed = store.create(input({ prompt: "removed" }));
  time.advance(1_000);
  const paused = store.create(input({ prompt: "paused" }));
  time.set("2026-01-01T00:06:00.000Z");

  const created: string[] = [];
  const runner = new ScheduleRunner({
    store,
    now: time.now,
    createSession: async (schedule) => {
      created.push(schedule.id);
      if (schedule.id === first.id) {
        store.remove(removed.id);
        store.update(paused.id, { enabled: false });
      }
      return { id: `sess-${schedule.id}` };
    },
  });

  const results = await runner.runDue();
  assert.deepEqual(created, [first.id]);
  assert.deepEqual(results.map((item) => item.scheduleId), [first.id]);
  assert.equal(store.list().some((item) => item.id === removed.id), false);
  assert.equal(store.list().find((item) => item.id === paused.id)?.enabled, false);
});

test("慢任务运行期间 X 被 runNow 跑掉后，旧快照不会重复执行", async () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const slow = store.create(input({ prompt: "slow" }));
  time.advance(1_000);
  const x = store.create(input({ prompt: "x" }));
  time.set("2026-01-01T00:06:00.000Z");

  let releaseSlow = (): void => {};
  const slowGate = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  const created: string[] = [];
  const runner = new ScheduleRunner({
    store,
    now: time.now,
    createSession: async (schedule) => {
      created.push(schedule.id);
      if (schedule.id === slow.id) await slowGate;
      return { id: `sess-${schedule.id}` };
    },
  });

  const dueRun = runner.runDue();
  await waitFor(() => created.includes(slow.id));
  assert.deepEqual(await runner.runNow(x.id), { ok: true, sessionId: `sess-${x.id}` });
  releaseSlow();

  const results = await dueRun;
  assert.deepEqual(results.map((item) => item.scheduleId), [slow.id]);
  assert.equal(created.filter((id) => id === x.id).length, 1);
  const storedX = store.list().find((item) => item.id === x.id)!;
  assert.equal(storedX.nextRunAt, "2026-01-01T00:11:00.000Z");
});

test("停用后重新启用的日程，旧快照不会提前跑", async () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const slow = store.create(input({ prompt: "slow" }));
  time.advance(1_000);
  const revived = store.create(input({ prompt: "revived" }));
  time.set("2026-01-01T00:06:00.000Z");

  let releaseSlow = (): void => {};
  const slowGate = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  const created: string[] = [];
  const runner = new ScheduleRunner({
    store,
    now: time.now,
    createSession: async (schedule) => {
      created.push(schedule.id);
      if (schedule.id === slow.id) {
        // 模拟运行期间有人先停用再启用；重新启用会把 nextRunAt 推到未来。
        store.update(revived.id, { enabled: false });
        store.update(revived.id, { enabled: true });
        await slowGate;
      }
      return { id: `sess-${schedule.id}` };
    },
  });

  const dueRun = runner.runDue();
  await waitFor(() => created.includes(slow.id));
  const revivedNow = store.list().find((item) => item.id === revived.id)!;
  assert.equal(revivedNow.nextRunAt, "2026-01-01T00:11:00.000Z");
  releaseSlow();

  const results = await dueRun;
  assert.deepEqual(results.map((item) => item.scheduleId), [slow.id]);
  assert.equal(created.filter((id) => id === revived.id).length, 0);
});

test("runNow 运行期间日程被删除时返回错误而不抛异常", async () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const created = store.create(input());

  const runner = new ScheduleRunner({
    store,
    now: time.now,
    createSession: async () => {
      store.remove(created.id);
      return { id: "sess" };
    },
  });

  assert.deepEqual(await runner.runNow(created.id), { ok: false, error: "定时任务已被删除" });
});

test("runNow 对停用的日程返回提示", async () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const created = store.create(input({ enabled: false }));
  let calls = 0;
  const runner = new ScheduleRunner({
    store,
    now: time.now,
    createSession: async () => {
      calls += 1;
      return { id: "sess" };
    },
  });
  assert.deepEqual(await runner.runNow(created.id), { ok: false, error: "定时任务已停用" });
  assert.equal(calls, 0);
});

test("now 返回 Invalid Date 时不忙循环", async () => {
  const dir = tempDir();
  const store = new ScheduleStore(dir, () => new Date("2026-01-01T00:00:00.000Z"));
  store.create(input({ intervalMinutes: 5 }));

  let dueCalls = 0;
  const mutableStore = store as unknown as { due: typeof store.due };
  const originalDue = store.due.bind(store);
  mutableStore.due = (now: Date) => {
    dueCalls += 1;
    return originalDue(now);
  };

  let calls = 0;
  const runner = new ScheduleRunner({
    store,
    now: () => new Date(Number.NaN),
    tickMs: 20,
    createSession: async () => {
      calls += 1;
      return { id: "sess" };
    },
  });
  const originalError = console.error;
  console.error = () => undefined;
  try {
    runner.start();
    await sleep(120);
    runner.stop();
  } finally {
    mutableStore.due = originalDue;
    console.error = originalError;
  }

  assert.equal(calls, 0);
  // 20ms 上限下 120ms 最多 ~6 次；若 NaN 被 setTimeout 当成 1ms 会远大于此。
  assert.ok(dueCalls <= 12, `dueCalls=${dueCalls}`);
});

test("now 抛错时调度不中断，恢复后继续触发", async () => {
  const dir = tempDir();
  const store = new ScheduleStore(dir, () => new Date());
  const created = store.create(input({ intervalMinutes: 5 }));
  store.markRun(created.id, {
    lastRunAt: new Date(),
    nextRunAt: new Date(Date.now() + 10),
  });

  let throws = 2;
  const now = (): Date => {
    if (throws > 0) {
      throws -= 1;
      throw new Error("clock boom");
    }
    return new Date();
  };

  let calls = 0;
  const runner = new ScheduleRunner({
    store,
    now,
    tickMs: 20,
    createSession: async () => {
      calls += 1;
      return { id: "sess" };
    },
  });
  const originalError = console.error;
  console.error = () => undefined;
  try {
    runner.start();
    await waitFor(() => calls >= 1, 2_000);
  } finally {
    runner.stop();
    console.error = originalError;
  }
  assert.equal(calls, 1);
});

test("start 按最近 nextRunAt 触发，而不是等满 tickMs", async () => {
  const dir = tempDir();
  const store = new ScheduleStore(dir, () => new Date());
  const created = store.create(input({ intervalMinutes: 5 }));
  // 手动把 nextRunAt 提前到 ~40ms 后；tickMs 是 5s。
  store.markRun(created.id, {
    lastRunAt: new Date(),
    nextRunAt: new Date(Date.now() + 40),
  });

  let calls = 0;
  const runner = new ScheduleRunner({
    store,
    now: () => new Date(),
    tickMs: 5_000,
    createSession: async () => {
      calls += 1;
      return { id: "sess-early" };
    },
  });
  try {
    runner.start();
    // 若仍按固定 tickMs 轮询，这里要 5s 才会触发。
    await waitFor(() => calls >= 1, 2_000);
  } finally {
    runner.stop();
  }
  assert.equal(calls, 1);
});

test("失败的日程不会在同一时刻重试：nextRunAt 已后推", async () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const created = store.create(input({ intervalMinutes: 5 }));
  time.set("2026-01-01T00:06:00.000Z");

  let calls = 0;
  const runner = new ScheduleRunner({
    store,
    now: time.now,
    createSession: async () => {
      calls += 1;
      throw new Error("boom");
    },
  });

  const first = await runner.runDue();
  assert.equal(first[0]!.ok, false);
  assert.equal(store.getById(created.id)!.nextRunAt, "2026-01-01T00:11:00.000Z");
  // 同一时刻再跑不会立刻重试失败任务。
  assert.deepEqual(await runner.runDue(), []);
  assert.equal(calls, 1);
});

test("start 按 tick 运行，stop 后不再执行", async () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  store.create(input({ intervalMinutes: 5 }));
  time.set("2026-01-01T00:06:00.000Z");

  // 不推进 nextRunAt，让日程一直处于到点状态，便于观察 tick 是否还在跑。
  const mutableStore = store as unknown as { markRun: typeof store.markRun };
  const originalMarkRun = store.markRun.bind(store);
  mutableStore.markRun = () => undefined;

  let calls = 0;
  const runner = new ScheduleRunner({
    store,
    now: time.now,
    tickMs: 5,
    createSession: async () => {
      calls += 1;
      return { id: "sess" };
    },
  });
  try {
    runner.start();
    await waitFor(() => calls >= 2);
    runner.stop();
    const stoppedAt = calls;
    await sleep(40);
    assert.equal(calls, stoppedAt);
  } finally {
    runner.stop();
    mutableStore.markRun = originalMarkRun;
  }
});

test("同一条日程不会重入", async () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  store.create(input({ intervalMinutes: 5 }));
  time.set("2026-01-01T00:06:00.000Z");

  let calls = 0;
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runner = new ScheduleRunner({
    store,
    now: time.now,
    createSession: async () => {
      calls += 1;
      await gate;
      return { id: "sess" };
    },
  });

  const first = runner.runDue();
  const second = await runner.runDue();
  assert.deepEqual(second, []);
  release();
  const firstResults = await first;
  assert.equal(calls, 1);
  assert.equal(firstResults[0]!.ok, true);
});

test("runNow 立刻运行未到点的日程并从现在重新计时", async () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const created = store.create(input({ intervalMinutes: 60 }));
  time.set("2026-01-01T00:10:00.000Z");

  const runner = new ScheduleRunner({
    store,
    now: time.now,
    createSession: async () => ({ id: "now-sess" }),
  });

  const result = await runner.runNow(created.id);
  assert.deepEqual(result, { ok: true, sessionId: "now-sess" });
  const stored = store.list()[0]!;
  assert.equal(stored.lastRunAt, "2026-01-01T00:10:00.000Z");
  assert.equal(stored.nextRunAt, "2026-01-01T01:10:00.000Z");
});

test("runNow 找不到日程或执行失败时返回错误", async () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const created = store.create(input({ intervalMinutes: 5 }));

  const missing = new ScheduleRunner({
    store,
    now: time.now,
    createSession: async () => ({ id: "unused" }),
  });
  assert.deepEqual(await missing.runNow("missing"), { ok: false, error: "找不到定时任务" });

  const failing = new ScheduleRunner({
    store,
    now: time.now,
    createSession: async () => {
      throw new Error("创建失败");
    },
  });
  assert.deepEqual(await failing.runNow(created.id), { ok: false, error: "创建失败" });
  const stored = store.list()[0]!;
  assert.equal(stored.lastError, "创建失败");
  assert.equal(stored.lastRunAt, "2026-01-01T00:00:00.000Z");
  assert.equal(stored.nextRunAt, "2026-01-01T00:05:00.000Z");
});

test("runNow 与到点运行共用防重入，正在跑时返回错误", async () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const created = store.create(input({ intervalMinutes: 5 }));
  time.set("2026-01-01T00:06:00.000Z");

  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runner = new ScheduleRunner({
    store,
    now: time.now,
    createSession: async () => {
      await gate;
      return { id: "sess" };
    },
  });

  const running = runner.runDue();
  const duplicate = await runner.runNow(created.id);
  assert.deepEqual(duplicate, { ok: false, error: "定时任务正在运行" });
  release();
  const results = await running;
  assert.equal(results[0]!.ok, true);
});

test("旧数据没有 cron/history 等新字段也能照常加载并运行", () => {
  const dir = tempDir();
  const at = "2026-01-01T00:00:00.000Z";
  const legacy = {
    id: "legacy",
    projectId: "p1",
    prompt: "旧日程",
    providerId: "prov",
    model: "sonnet",
    effort: "high",
    intervalMinutes: 5,
    enabled: true,
    createdAt: at,
    updatedAt: at,
    nextRunAt: "2026-01-01T00:05:00.000Z",
  };
  fs.writeFileSync(path.join(dir, "schedules.json"), JSON.stringify([legacy]));
  const time = clock(at);
  const store = new ScheduleStore(dir, time.now);
  const loaded = store.list()[0]!;
  assert.equal(loaded.id, "legacy");
  assert.equal(loaded.intervalMinutes, 5);
  assert.equal(loaded.cron, undefined);
  assert.equal(loaded.history, undefined);
  assert.equal(loaded.skipIfRunning, undefined);
  assert.equal(loaded.autoPauseAfter, undefined);

  // 旧数据第一次运行后才出现 history；其它新字段按缺省语义处理。
  store.markRun(loaded.id, {
    lastRunAt: new Date("2026-01-01T00:05:00.000Z"),
    nextRunAt: new Date("2026-01-01T00:10:00.000Z"),
  });
  const after = new ScheduleStore(dir, time.now).list()[0]!;
  assert.equal(after.history?.length, 1);
  assert.equal(after.history?.[0]?.ok, true);
  assert.equal(after.nextRunAt, "2026-01-01T00:10:00.000Z");
});

test("cron 日程优先于固定间隔，并校验表达式和时区", () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);

  const created = store.create(input({ intervalMinutes: 60, cron: "*/15 * * * *", cronTimezone: "UTC" }));
  assert.equal(created.cron, "*/15 * * * *");
  assert.equal(created.cronTimezone, "UTC");
  assert.equal(created.nextRunAt, "2026-01-01T00:15:00.000Z");
  assert.equal(created.autoPauseAfter, 5);
  assert.equal(created.skipIfRunning, false);
  assert.deepEqual(created.history, []);

  // 只给 cron 时不需要 intervalMinutes。
  const cronOnly = store.create(input({
    prompt: "cron only",
    intervalMinutes: undefined,
    cron: "0 9 * * *",
    cronTimezone: "Asia/Shanghai",
  }));
  assert.equal(cronOnly.intervalMinutes, undefined);
  assert.equal(cronOnly.nextRunAt, "2026-01-01T01:00:00.000Z");

  assert.throws(() => store.create(input({ cron: "60 * * * *" })), /分字段.*超出范围/);
  assert.throws(
    () => store.create(input({ cron: "0 0 * * *", cronTimezone: "Mars/Olympus" })),
    /无效的时区/,
  );
  assert.throws(() => store.create(input({ intervalMinutes: undefined })), /需要间隔或 cron/);
  assert.throws(() => store.create(input({ autoPauseAfter: 0 })), /自动暂停次数/);
  assert.throws(() => store.create(input({ autoPauseAfter: 21 })), /自动暂停次数/);
});

test("update 切换 cron/固定间隔会重算 nextRunAt", () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const created = store.create(input({ intervalMinutes: 60 }));
  assert.equal(created.nextRunAt, "2026-01-01T01:00:00.000Z");

  time.set("2026-01-01T00:20:00.000Z");
  const withCron = store.update(created.id, { cron: "30 0 * * *", cronTimezone: "UTC" });
  assert.equal(withCron.cron, "30 0 * * *");
  assert.equal(withCron.nextRunAt, "2026-01-01T00:30:00.000Z");

  const back = store.update(created.id, { cron: null });
  assert.equal(back.cron, undefined);
  assert.equal(back.cronTimezone, undefined);
  assert.equal(back.nextRunAt, "2026-01-01T01:20:00.000Z");

  assert.throws(() => store.update(created.id, { cron: "bad" }), /5 段/);
  assert.throws(() => store.update(created.id, { autoPauseAfter: 21 }), /自动暂停次数/);
  assert.throws(() => store.update(created.id, { skipIfRunning: "yes" as unknown as boolean }), /skipIfRunning/);
});

test("重新启用 cron 日程时从当前时间重算，避免补跑", () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const created = store.create(input({
    intervalMinutes: undefined,
    cron: "0 0 * * *",
    cronTimezone: "UTC",
  }));
  assert.equal(created.nextRunAt, "2026-01-02T00:00:00.000Z");

  store.update(created.id, { enabled: false });
  time.set("2026-01-05T12:00:00.000Z");
  const on = store.update(created.id, { enabled: true });
  assert.equal(on.enabled, true);
  assert.equal(on.nextRunAt, "2026-01-06T00:00:00.000Z");
});

test("markRun 维护连续失败、自动暂停和历史条数", () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const created = store.create(input({ intervalMinutes: 5, autoPauseAfter: 2 }));
  const fail = () => store.markRun(created.id, {
    lastRunAt: time.now(),
    nextRunAt: new Date(time.now().getTime() + 5 * 60_000),
    lastError: "boom",
  })!;

  const first = fail();
  assert.equal(first.consecutiveFailures, 1);
  assert.equal(first.enabled, true);
  const second = fail();
  assert.equal(second.consecutiveFailures, 2);
  assert.equal(second.enabled, false);
  assert.match(second.pausedReason ?? "", /连续失败 2 次，已自动暂停/);
  assert.equal(second.history?.length, 2);
  assert.equal(second.history?.[1]?.ok, false);
  assert.equal(second.lastError, "boom");

  // 重新启用清零失败计数和暂停原因。
  const revived = store.update(created.id, { enabled: true });
  assert.equal(revived.consecutiveFailures, 0);
  assert.equal(revived.pausedReason, undefined);

  const recovered = store.markRun(created.id, {
    lastRunAt: time.now(),
    nextRunAt: new Date(time.now().getTime() + 5 * 60_000),
  })!;
  assert.equal(recovered.consecutiveFailures, 0);
  assert.equal(recovered.lastError, undefined);
  assert.equal(recovered.history?.at(-1)?.ok, true);
});

test("markRun 的 history 最多保留 20 条", () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const created = store.create(input({ intervalMinutes: 5 }));
  for (let index = 0; index < 25; index++) {
    store.markRun(created.id, {
      lastRunAt: new Date(time.now().getTime() + index * 60_000),
      nextRunAt: new Date(time.now().getTime() + (index + 5) * 60_000),
    });
  }
  const schedule = store.getById(created.id)!;
  assert.equal(schedule.history?.length, 20);
});

test("skipped 运行只写历史，不累加失败次数", () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const created = store.create(input({ intervalMinutes: 5, autoPauseAfter: 2 }));

  store.markRun(created.id, {
    lastRunAt: time.now(),
    nextRunAt: new Date(time.now().getTime() + 5 * 60_000),
    lastError: "boom",
  });
  const skipped = store.markRun(created.id, {
    lastRunAt: time.now(),
    nextRunAt: new Date(time.now().getTime() + 5 * 60_000),
    skipped: true,
  })!;
  assert.equal(skipped.consecutiveFailures, 1);
  assert.equal(skipped.enabled, true);
  assert.equal(skipped.lastError, "boom");
  assert.deepEqual(skipped.history?.at(-1), {
    at: time.now().toISOString(),
    ok: true,
    skipped: true,
  });
});

test("启动时过期超过 5 分钟的 cron 日程会重算到下一次", () => {
  const dir = tempDir();
  const stored = {
    id: "cron-overdue",
    projectId: "p1",
    prompt: "过期 cron",
    providerId: "prov",
    model: "sonnet",
    effort: "high",
    cron: "0 9 * * *",
    cronTimezone: "UTC",
    enabled: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    nextRunAt: "2026-01-01T09:00:00.000Z",
  };
  fs.writeFileSync(path.join(dir, "schedules.json"), JSON.stringify([stored]));
  const time = clock("2026-01-03T12:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  assert.equal(store.list()[0]!.nextRunAt, "2026-01-04T09:00:00.000Z");

  // 重算结果已经写回磁盘，重启不会再次补跑错过的次数。
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, "schedules.json"), "utf8")) as Array<{ nextRunAt: string }>;
  assert.equal(onDisk[0]!.nextRunAt, "2026-01-04T09:00:00.000Z");
});

test("runner 在 skipIfRunning 且上次会话仍活跃时跳过并记录 skipped", async () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const created = store.create(input({ intervalMinutes: 5, skipIfRunning: true }));
  time.set("2026-01-01T00:05:00.000Z");

  let calls = 0;
  const runner = new ScheduleRunner({
    store,
    now: time.now,
    sessionActive: (id) => id === "sess-1",
    createSession: async () => {
      calls += 1;
      return { id: "sess-1" };
    },
  });

  const first = await runner.runDue();
  assert.deepEqual(first, [{ scheduleId: created.id, ok: true, sessionId: "sess-1" }]);
  assert.equal(store.getById(created.id)!.lastSessionId, "sess-1");
  assert.equal(store.getById(created.id)!.nextRunAt, "2026-01-01T00:10:00.000Z");

  time.set("2026-01-01T00:10:00.000Z");
  const second = await runner.runDue();
  assert.deepEqual(second, [{ scheduleId: created.id, ok: true, skipped: true }]);
  assert.equal(calls, 1);
  const after = store.getById(created.id)!;
  assert.equal(after.nextRunAt, "2026-01-01T00:15:00.000Z");
  assert.deepEqual(after.history?.at(-1), {
    at: "2026-01-01T00:10:00.000Z",
    ok: true,
    skipped: true,
  });
});

test("skipIfRunning 为假或上次会话已结束时照常运行", async () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  store.create(input({ prompt: "no-skip", intervalMinutes: 5, skipIfRunning: false }));
  const withSkip = store.create(input({ prompt: "ended", intervalMinutes: 5, skipIfRunning: true }));
  time.set("2026-01-01T00:05:00.000Z");

  let calls = 0;
  const runner = new ScheduleRunner({
    store,
    now: time.now,
    // 会话已经结束：不应跳过。
    sessionActive: () => false,
    createSession: async () => {
      calls += 1;
      return { id: "sess" };
    },
  });
  const results = await runner.runDue();
  assert.equal(results.length, 2);
  assert.ok(results.every((item) => item.ok && !item.skipped));
  assert.equal(calls, 2);
  assert.equal(store.getById(withSkip.id)!.lastSessionId, "sess");
});

test("手动 runNow 不受 skipIfRunning 限制", async () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const created = store.create(input({ intervalMinutes: 5, skipIfRunning: true }));

  let calls = 0;
  const runner = new ScheduleRunner({
    store,
    now: time.now,
    sessionActive: () => true,
    createSession: async () => {
      calls += 1;
      return { id: `sess-${calls}` };
    },
  });

  assert.deepEqual(await runner.runNow(created.id), { ok: true, sessionId: "sess-1" });
  assert.deepEqual(await runner.runNow(created.id), { ok: true, sessionId: "sess-2" });
  assert.equal(calls, 2);
});

test("闰日 cron 跑完后会停用日程，不会反复创建会话", async () => {
  const dir = tempDir();
  const time = clock("2027-03-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  // 2027-03-01 到 2028-02-29 在 366 天内，创建成功。
  const created = store.create(input({
    intervalMinutes: undefined,
    cron: "0 0 29 2 *",
    cronTimezone: "UTC",
  }));
  assert.equal(created.nextRunAt, "2028-02-29T00:00:00.000Z");

  time.set("2028-02-29T00:00:10.000Z");
  let calls = 0;
  const runner = new ScheduleRunner({
    store,
    now: time.now,
    createSession: async () => {
      calls += 1;
      return { id: `sess-${calls}` };
    },
  });

  // 下一次闰日在 2032 年，超出 366 天；必须仍落盘失败历史并停用。
  const first = await runner.runDue();
  assert.equal(first.length, 1);
  assert.equal(first[0]!.ok, false);
  assert.equal(calls, 1);
  const paused = store.getById(created.id)!;
  assert.equal(paused.enabled, false);
  assert.match(paused.pausedReason ?? "", /无法计算下一次运行时间/);
  assert.equal(paused.history?.length, 1);
  assert.equal(paused.history?.[0]?.ok, false);
  assert.ok(paused.lastError);
  // 兜底时间足够远，due() 不会再命中。
  assert.ok(Date.parse(paused.nextRunAt) > Date.parse("2029-01-01T00:00:00.000Z"));

  const second = await runner.runDue();
  assert.deepEqual(second, []);
  assert.equal(calls, 1);
});

test("markRun 落盘失败后冷却，连续两次 runDue 只创建一次会话", async () => {
  const dir = tempDir();
  const time = clock("2026-01-01T00:00:00.000Z");
  const store = new ScheduleStore(dir, time.now);
  const created = store.create(input({ intervalMinutes: 5 }));
  time.set("2026-01-01T00:06:00.000Z");

  // 模拟数据目录只读 / 磁盘满：rename 失败会让 markRun 回滚并抛错。
  const mutableFs = fs as unknown as { renameSync: typeof fs.renameSync };
  const originalRename = mutableFs.renameSync;
  mutableFs.renameSync = () => {
    throw new Error("只读文件系统");
  };
  let calls = 0;
  const runner = new ScheduleRunner({
    store,
    now: time.now,
    createSession: async () => {
      calls += 1;
      return { id: `sess-${calls}` };
    },
  });
  const originalError = console.error;
  console.error = () => undefined;
  try {
    const first = await runner.runDue();
    assert.equal(first.length, 1);
    assert.equal(first[0]!.ok, false);
    assert.equal(calls, 1);

    // 冷却期内 due() 仍然为真，但 runner 必须跳过，不再创建第二个会话。
    const second = await runner.runDue();
    assert.deepEqual(second, []);
    assert.equal(calls, 1);

    // 冷却结束后会再尝试一次（盘仍只读，仍然失败），不会每个 tick 都建会话。
    time.advance(6 * 60_000);
    const third = await runner.runDue();
    assert.equal(third.length, 1);
    assert.equal(third[0]!.ok, false);
    assert.equal(calls, 2);
  } finally {
    mutableFs.renameSync = originalRename;
    console.error = originalError;
  }
  // 落盘失败回滚了内存：nextRunAt 没有前进、history 也没有假装写入成功。
  const stored = store.getById(created.id)!;
  assert.equal(stored.nextRunAt, "2026-01-01T00:05:00.000Z");
  assert.deepEqual(stored.history, []);
});

test("单条坏 history 只丢弃该条，日程仍能加载", () => {
  const dir = tempDir();
  const at = "2026-01-01T00:00:00.000Z";
  const stored = {
    id: "history-tolerant",
    projectId: "p1",
    prompt: "历史容错",
    providerId: "prov",
    model: "sonnet",
    effort: "high",
    intervalMinutes: 5,
    enabled: true,
    createdAt: at,
    updatedAt: at,
    nextRunAt: "2026-01-01T00:05:00.000Z",
    history: [
      { at: "2026-01-01T00:05:00.000Z", ok: true },
      { at: "不是时间", ok: true },
      { at, ok: "yes" },
      42,
    ],
  };
  fs.writeFileSync(path.join(dir, "schedules.json"), JSON.stringify([stored]));
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((item) => String(item)).join(" "));
  };
  try {
    const store = new ScheduleStore(dir, clock(at).now);
    assert.equal(store.list().length, 1);
    assert.deepEqual(store.list()[0]!.history, [{ at: "2026-01-01T00:05:00.000Z", ok: true }]);
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warnings.length, 3);
});
