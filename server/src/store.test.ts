import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { mock } from "node:test";
import { ROOT_FORK_POINT } from "./session-rewind.js";
import { PROVISIONAL_TITLE } from "./session-title.js";
import { Store, type CreateSessionInput, type SessionEvent } from "./store.js";
import type {
  BackgroundTask,
  Effort,
  RoleTeam,
  SessionCore,
  Subagent,
  TranscriptItem,
} from "./types.js";

/**
 * 只测落盘的离散行为（flush / 删除 / 启动清理），不触碰 1 秒防抖和
 * 5 秒 max-wait 的真实等待，避免测试变慢和不稳定。
 */

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "rc-store-"));
}

function createInput(id: string, prompt: string): CreateSessionInput {
  return {
    id,
    projectId: "p1",
    projectPath: "/tmp/project",
    title: "标题",
    providerId: "prov1",
    providerName: "服务商",
    model: "model-x",
    effort: "high",
    cwd: "/tmp/project",
    git: false,
    prompt,
  };
}

function sessionsDir(dataDir: string): string {
  return path.join(dataDir, "sessions");
}

function sessionFile(dataDir: string, id: string): string {
  return path.join(sessionsDir(dataDir), `${id}.json`);
}

function readSession(dataDir: string, id: string): SessionCore {
  return JSON.parse(fs.readFileSync(sessionFile(dataDir, id), "utf8")) as SessionCore;
}

function tmpFiles(dir: string): string[] {
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")) : [];
}

function minimalSession(id: string): SessionCore {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    id,
    projectId: "p1",
    projectPath: "/tmp/project",
    title: "旧会话",
    providerId: "prov1",
    providerName: "服务商",
    model: "model-x",
    effort: "high",
    cwd: "/tmp/project",
    git: false,
    summary: "",
    phase: "queued",
    turnActive: false,
    queued: false,
    subagents: [],
    messages: [],
    pending: null,
    seen: [],
    createdAt: now,
    updatedAt: now,
  };
}

/** 直接把会话写进 sessions 目录，用来构造固定 createdAt 的旧数据。 */function writeSessionFile(dataDir: string, session: SessionCore): void {
  const dir = sessionsDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${session.id}.json`), JSON.stringify(session));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("create 后 flush，会话文件存在且是最新快照", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    store.create(createInput("s1", "第一问"));
    await store.flush();

    const file = sessionFile(dataDir, "s1");
    assert.equal(fs.existsSync(file), true);

    const saved = readSession(dataDir, "s1");
    assert.equal(saved.id, "s1");
    assert.equal(saved.summary, "第一问");
    assert.equal(saved.messages.length, 1);
    assert.equal(saved.messages[0]?.text, "第一问");
    // 内存与磁盘一致（undefined 字段经 JSON 往返后同样被丢弃）。
    assert.deepEqual(saved, JSON.parse(JSON.stringify(store.get("s1"))) as SessionCore);
    assert.deepEqual(tmpFiles(sessionsDir(dataDir)), []);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("summary 用 cwd 是否落在项目目录外标记 isolated", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    store.create({ ...createInput("s1", "普通对话"), cwd: "/tmp/project/s1" });
    store.create(createInput("s2", "项目对话"));
    store.create({ ...createInput("s3", "worktree"), cwd: "/tmp/project/s3", git: true });
    await store.flush();

    assert.equal(store.summary("s1").isolated, true);
    assert.equal(store.summary("s2").isolated, false);
    assert.equal(store.summary("s3").isolated, false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("连续 commit 在防抖窗口内只落最新快照，flush 后无残留 tmp", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    store.create(createInput("s1", "起点"));
    await store.flush();

    const file = sessionFile(dataDir, "s1");
    assert.equal(readSession(dataDir, "s1").messages.length, 1);

    store.addUserMessage("s1", "二");
    store.addUserMessage("s1", "三");
    store.addUserMessage("s1", "四");

    // 防抖窗口是 1 秒；同步代码执行期间计时器不可能触发，磁盘上仍是旧快照。
    assert.equal(readSession(dataDir, "s1").messages.length, 1);

    await store.flush();
    const saved = readSession(dataDir, "s1");
    assert.deepEqual(saved.messages.map((item) => item.text), ["起点", "二", "三", "四"]);
    assert.equal(saved.summary, "四");
    assert.equal(saved.updatedAt, store.get("s1")?.updatedAt);
    assert.deepEqual(tmpFiles(sessionsDir(dataDir)), []);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("remove 后内存与磁盘上的会话都消失", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    store.create(createInput("s1", "待删除"));
    await store.flush();

    const file = sessionFile(dataDir, "s1");
    assert.equal(fs.existsSync(file), true);

    assert.equal(store.remove("s1")?.id, "s1");
    assert.equal(store.get("s1"), undefined);
    assert.equal(fs.existsSync(file), false);
    // 不存在的会话删除是幂等的。
    assert.equal(store.remove("s1"), undefined);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("load 时清掉崩溃残留的 *.tmp，同时正常加载 json", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const dir = sessionsDir(dataDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "orphan.json.42.1.tmp"), "{}");
    fs.writeFileSync(path.join(dir, "stray.tmp"), "{}");
    fs.writeFileSync(path.join(dir, "s1.json"), JSON.stringify(minimalSession("s1")));
    if (process.platform !== "win32") fs.chmodSync(dir, 0o755);

    store = new Store(dataDir);
    assert.deepEqual(tmpFiles(dir), []);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    }
    assert.equal(store.get("s1")?.title, "旧会话");
    assert.equal(store.list().length, 1);
  } finally {
    // load 可能因 recover 排了防抖写；等它完成后再删临时目录，避免定时器把目录重建。
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("emit 只广播 summary，messages 要显式取 detail", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    const events: SessionEvent[] = [];
    const unsubscribe = store.subscribe((event) => events.push(event));
    const session = store.create(createInput("s1", "第一问"));
    unsubscribe();

    assert.equal(events.length, 1);
    assert.equal(events[0]?.id, "s1");
    // 事件不带 messages（全量复制很贵），Board 订阅直接用这份 summary。
    assert.equal(events[0]?.messages, undefined);
    // Detail 订阅才显式取完整 detail。
    assert.deepEqual(store.summary(session.id, true).messages?.map((item) => item.text), ["第一问"]);
    assert.equal(store.summary(session.id, false).messages, undefined);
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("detail 帧保留回答和子任务的 model/effort", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("s1", "第一问"));
    const origin = { providerId: "prov1", providerName: "服务商", effort: "xhigh" as const };
    store.appendPlanMessage("s1", {
      text: "计划",
      providerId: "prov1",
      providerName: "服务商",
      model: "model-x",
      effort: "xhigh",
    });
    store.apply("s1", {
      type: "system",
      subtype: "task_started",
      uuid: "task-start",
      task_id: "a1",
      tool_use_id: "call-1",
      task_type: "local_agent",
      description: "后台子任务",
    }, undefined, origin);
    store.apply("s1", {
      type: "assistant",
      uuid: "sub-answer",
      agent_id: "a1",
      parent_tool_use_id: "call-1",
      message: { model: "model-sub", content: [{ type: "text", text: "子任务回答" }] },
    }, "model-x", origin);

    // strip() 会逐字段挑出下发内容：漏掉 effort 前端就永远看不到。
    const detail = store.summary("s1", true);
    assert.equal(detail.messages?.find((item) => item.kind === "plan")?.effort, "xhigh");
    assert.equal(detail.subagents[0]?.model, "model-sub");
    assert.equal(detail.subagents[0]?.effort, "xhigh");
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("turnEnd 只在本轮落定时增加，后台子 agent 收尾不算新的一轮", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    const events: SessionEvent[] = [];
    store.subscribe((event) => events.push(event));
    store.create(createInput("s1", "跑任务"));
    store.beginTurn("s1");
    store.apply("s1", {
      type: "system",
      subtype: "task_started",
      uuid: "task-start",
      task_id: "a1",
      task_type: "local_agent",
      description: "后台子任务",
    });
    await delay(120);
    assert.equal(events.at(-1)?.turnEnd, 0);

    // result 先到，后台子 agent 还没结束：本轮计数 +1，phase 仍是 running。
    store.apply("s1", { type: "result", subtype: "success", uuid: "result-1" });
    await delay(120);
    const ended = events.at(-1);
    assert.equal(ended?.turnEnd, 1);
    assert.equal(ended?.lastResult, "success");
    assert.equal(ended?.phase, "running");

    // 子 agent 结束只让 phase 落到 completed，轮次计数不变。
    store.apply("s1", {
      type: "system",
      subtype: "task_notification",
      uuid: "task-end",
      task_id: "a1",
      status: "completed",
    });
    await delay(120);
    const settled = events.at(-1);
    assert.equal(settled?.turnEnd, 1);
    assert.equal(settled?.phase, "completed");
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("运行时间：beginTurn 记录开始，落定后记录结束", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("s1", "跑任务"));
    assert.equal(store.summary("s1", false).runStartedAt, undefined);
    assert.equal(store.summary("s1", false).runEndedAt, undefined);

    store.beginTurn("s1");
    const started = store.summary("s1", false).runStartedAt;
    assert.ok(started);
    assert.equal(store.summary("s1", false).runEndedAt, undefined);

    store.apply("s1", { type: "result", subtype: "success", uuid: "r1" });
    const summary = store.summary("s1", false);
    assert.equal(summary.phase, "completed");
    assert.ok(summary.runEndedAt);
    assert.ok(summary.runEndedAt >= (started as string));
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("运行时间：主轮结束后子 agent 还在收尾时继续计时，完全落定才写结束时间", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("s1", "跑任务"));
    store.beginTurn("s1");
    store.apply("s1", {
      type: "system",
      subtype: "task_started",
      uuid: "task-start",
      task_id: "a1",
      task_type: "local_agent",
      description: "后台子任务",
    });
    store.apply("s1", { type: "result", subtype: "success", uuid: "result-1" });
    // 主轮已结束，但子 agent 还没收尾：phase 仍是 running，不能写结束时间。
    assert.equal(store.summary("s1", false).phase, "running");
    assert.equal(store.summary("s1", false).runEndedAt, undefined);

    store.apply("s1", {
      type: "system",
      subtype: "task_notification",
      uuid: "task-end",
      task_id: "a1",
      status: "completed",
    });
    const settled = store.summary("s1", false);
    assert.equal(settled.phase, "completed");
    assert.ok(settled.runEndedAt);
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("运行时间：新一轮重置开始时间并清空结束时间", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("s1", "跑任务"));
    store.beginTurn("s1");
    const first = store.summary("s1", false).runStartedAt;
    store.apply("s1", { type: "result", subtype: "success", uuid: "r1" });
    assert.ok(store.summary("s1", false).runEndedAt);

    await delay(5);
    store.beginTurn("s1");
    const next = store.summary("s1", false);
    assert.ok(next.runStartedAt);
    assert.notEqual(next.runStartedAt, first);
    assert.equal(next.runEndedAt, undefined);
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("运行时间：SDK 仍在跑时不写结束时间，收到 idle 才落定", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("s1", "跑任务"));
    store.beginTurn("s1");
    store.apply("s1", {
      type: "system",
      subtype: "session_state_changed",
      uuid: "state-1",
      state: "running",
    });
    store.apply("s1", {
      type: "system",
      subtype: "task_started",
      uuid: "task-start",
      task_id: "a1",
      task_type: "local_agent",
      description: "后台子任务",
    });
    store.apply("s1", { type: "result", subtype: "success", uuid: "result-1" });
    store.apply("s1", {
      type: "system",
      subtype: "task_notification",
      uuid: "task-end",
      task_id: "a1",
      status: "completed",
    });
    // 子任务和主轮 result 都结束了，但 SDK 还在继续跑（例如整体集成验证）：
    // 不能因为“没有子 agent 在跑”就写结束时间。
    assert.equal(store.summary("s1", false).phase, "running");
    assert.equal(store.summary("s1", false).runEndedAt, undefined);

    store.apply("s1", {
      type: "system",
      subtype: "session_state_changed",
      uuid: "state-2",
      state: "idle",
    });
    const settled = store.summary("s1", false);
    assert.equal(settled.phase, "completed");
    assert.ok(settled.runEndedAt);
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("运行时间：落定后 SDK 继续跑会清掉旧的结束时间", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("s1", "跑任务"));
    store.beginTurn("s1");
    store.apply("s1", { type: "result", subtype: "success", uuid: "r1" });
    assert.ok(store.summary("s1", false).runEndedAt);

    // 后台子 agent 的通知让主 agent 接着跑：phase 回到运行中，旧的结束时间必须作废，
    // 否则列表会一直显示“结束”。
    store.apply("s1", {
      type: "system",
      subtype: "session_state_changed",
      uuid: "state-1",
      state: "running",
    });
    const resumed = store.summary("s1", false);
    assert.equal(resumed.phase, "running");
    assert.equal(resumed.runEndedAt, undefined);
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("停止会清掉 SDK 状态，会话立即落定为已停止", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("s1", "跑任务"));
    store.beginTurn("s1");
    store.apply("s1", {
      type: "system",
      subtype: "session_state_changed",
      uuid: "state-1",
      state: "running",
    });
    store.stop("s1", "已停止");
    const stopped = store.summary("s1", false);
    assert.equal(stopped.phase, "stopped");
    assert.ok(stopped.runEndedAt);
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("启动恢复时丢弃进程级的 SDK 状态", async () => {
  const dataDir = tempDir();
  try {
    // 磁盘上残留 running 的 agentState，但会话其实已经落定；重启后不能继续撑成运行中。
    const settled = minimalSession("settled");
    settled.phase = "completed";
    settled.lastResult = "success";
    settled.turnActive = false;
    settled.agentState = "running";
    settled.updatedAt = "2026-01-01T00:01:00.000Z";
    writeSessionFile(dataDir, settled);

    const store = new Store(dataDir);
    try {
      assert.equal(store.summary("settled", false).phase, "completed");
    } finally {
      await store.flush().catch(() => undefined);
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("运行时间：运行中追加消息不重置本轮起点", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("s1", "跑任务"));
    store.beginTurn("s1");
    const started = store.summary("s1", false).runStartedAt;
    // 运行中再追加一条消息时 runtime 也会调用 beginTurn；起点必须保持不变。
    store.beginTurn("s1");
    assert.equal(store.summary("s1", false).runStartedAt, started);
    assert.equal(store.summary("s1", false).runEndedAt, undefined);
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("activeCount 只统计仍在推进的会话", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("running", "跑任务"));
    store.beginTurn("running");
    store.create(createInput("stopped", "另一个"));
    store.stop("stopped", "已停止");

    assert.equal(store.activeCount(), 1);
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("activeCountsByProvider 统计主模型和执行模型，并按接口去重", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("run", "跑任务"));
    store.beginTurn("run");
    store.updateExecutor("run", { providerId: "prov1", providerName: "服务商", model: "model-x" });
    store.create(createInput("run2", "另一个任务"));
    store.beginTurn("run2");
    store.updateExecutor("run2", { providerId: "prov2", providerName: "执行", model: "model-y" });
    store.create(createInput("stopped", "停止"));
    store.stop("stopped", "已停止");

    const counts = store.activeCountsByProvider();
    assert.equal(counts.get("prov1"), 2);
    assert.equal(counts.get("prov2"), 1);
    assert.equal(counts.get("prov3"), undefined);
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("运行时间：启动恢复时补结束时间，运行中的会话收成失败", async () => {
  const dataDir = tempDir();
  try {
    // 旧数据没有 runEndedAt：落定后按最后一次更新时间补一个近似值。
    const finished = minimalSession("done");
    finished.phase = "completed";
    finished.lastResult = "success";
    finished.updatedAt = "2026-01-01T00:01:00.000Z";
    writeSessionFile(dataDir, finished);

    // 重启时还在跑：收成失败，并保留开始时间、补上结束时间。
    const running = minimalSession("run");
    running.phase = "running";
    running.turnActive = true;
    running.runStartedAt = "2026-01-01T00:01:30.000Z";
    running.updatedAt = "2026-01-01T00:02:00.000Z";
    writeSessionFile(dataDir, running);

    const store = new Store(dataDir);
    try {
      assert.equal(store.summary("done", false).runEndedAt, "2026-01-01T00:01:00.000Z");
      const recovered = store.summary("run", false);
      assert.equal(recovered.phase, "failed");
      assert.equal(recovered.runStartedAt, "2026-01-01T00:01:30.000Z");
      assert.equal(recovered.runEndedAt, "2026-01-01T00:02:00.000Z");
    } finally {
      await store.flush().catch(() => undefined);
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("启动恢复：上一轮结束后才被记成停止的会话恢复为完成", async () => {
  const dataDir = tempDir();
  try {
    // 旧版本重启时把已经完成的会话改写成停止：runEndedAt 比 updatedAt 早 9 分钟。
    const finished = minimalSession("done");
    finished.phase = "stopped";
    finished.lastResult = "stopped";
    finished.lastError = "已停止";
    finished.summary = "已停止";
    finished.runStartedAt = "2026-01-01T00:00:00.000Z";
    finished.runEndedAt = "2026-01-01T00:01:00.000Z";
    finished.updatedAt = "2026-01-01T00:10:00.000Z";
    finished.workflow = {
      skill: "prl",
      startedAt: "2026-01-01T00:00:00.000Z",
      endedAt: "2026-01-01T00:00:30.000Z",
    };
    finished.messages = [{
      id: "m1",
      role: "assistant",
      text: "全部完成。",
      at: "2026-01-01T00:02:00.000Z",
    }];
    writeSessionFile(dataDir, finished);

    // 完成两秒后进程就重启了：同样说明停的是空闲进程，不是这一轮。
    const recent = minimalSession("recent");
    recent.phase = "stopped";
    recent.lastResult = "stopped";
    recent.lastError = "已停止";
    recent.summary = "已停止";
    recent.runEndedAt = "2026-01-01T00:30:00.000Z";
    recent.updatedAt = "2026-01-01T00:30:02.000Z";
    recent.messages = [{ id: "m2", role: "assistant", text: "做完了。", at: "2026-01-01T00:30:00.000Z" }];
    writeSessionFile(dataDir, recent);

    // 同一时刻停止的会话是真的中断了这一轮，保持已停止。
    const stopped = minimalSession("stopped");
    stopped.phase = "stopped";
    stopped.lastResult = "stopped";
    stopped.lastError = "已停止";
    stopped.summary = "已停止";
    stopped.runStartedAt = "2026-01-01T00:20:00.000Z";
    stopped.runEndedAt = "2026-01-01T00:21:00.000Z";
    stopped.updatedAt = "2026-01-01T00:21:00.000Z";
    writeSessionFile(dataDir, stopped);

    const store = new Store(dataDir);
    try {
      const recovered = store.summary("done", false);
      assert.equal(recovered.phase, "completed");
      assert.equal(recovered.lastError, undefined);
      assert.equal(recovered.summary, "全部完成。");
      assert.equal(recovered.runEndedAt, "2026-01-01T00:02:00.000Z");
      assert.equal(recovered.workflow?.endedAt, "2026-01-01T00:02:00.000Z");
      assert.equal(store.summary("recent", false).phase, "completed");
      assert.equal(store.summary("recent", false).summary, "做完了。");

      const interrupted = store.summary("stopped", false);
      assert.equal(interrupted.phase, "stopped");
      assert.equal(interrupted.lastError, "已停止");
      assert.equal(interrupted.summary, "已停止");
    } finally {
      await store.flush().catch(() => undefined);
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("会话目录 0700、会话文件 0600", async () => {
  if (process.platform === "win32") return;
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("s1", "权限"));
    await store.flush();

    assert.equal(fs.statSync(sessionsDir(dataDir)).mode & 0o777, 0o700);
    assert.equal(fs.statSync(sessionFile(dataDir, "s1")).mode & 0o777, 0o600);
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("load 会尽力把已有会话文件权限收紧到 0600", async () => {
  if (process.platform === "win32") return;
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const dir = sessionsDir(dataDir);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "s1.json");
    fs.writeFileSync(file, JSON.stringify(minimalSession("s1")), { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    assert.equal(fs.statSync(file).mode & 0o777, 0o644);

    store = new Store(dataDir);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(store.get("s1")?.title, "旧会话");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("损坏的会话文件被跳过，只提示文件名", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  const warnings: string[] = [];
  const original = console.warn;
  try {
    const dir = sessionsDir(dataDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "broken.json"), "{not json");
    fs.writeFileSync(path.join(dir, "s1.json"), JSON.stringify(minimalSession("s1")));

    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    store = new Store(dataDir);

    assert.equal(store.get("s1")?.title, "旧会话");
    assert.equal(warnings.some((line) => line.includes("broken.json")), true);
    // 不把文件内容打进日志。
    assert.equal(warnings.some((line) => line.includes("not json")), false);
    // 坏文件原样保留，便于人工排查。
    assert.equal(fs.existsSync(path.join(dir, "broken.json")), true);
  } finally {
    console.warn = original;
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("stop 把运行中的会话记为已停止并清空活动状态", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "做点事"));
    store.beginTurn("s1");
    store.apply("s1", {
      type: "system",
      subtype: "task_started",
      uuid: "task",
      task_id: "t1",
      task_type: "local_agent",
      description: "子任务",
    });
    store.apply("s1", {
      type: "stream_event",
      uuid: "delta",
      parent_tool_use_id: null,
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "没写完" } },
    });
    store.setPending("s1", {
      requestId: "r1",
      kind: "permission",
      toolName: "Bash",
      inputPreview: "rm -rf /",
      inputText: "rm -rf /",
      inputTruncated: false,
      requiresExpand: false,
    });

    store.stop("s1", "已停止");

    const session = store.require("s1");
    assert.equal(session.phase, "stopped");
    assert.equal(session.lastResult, "stopped");
    assert.equal(session.lastError, "已停止");
    assert.equal(session.summary, "已停止");
    assert.equal(session.turnActive, false);
    assert.equal(session.queued, false);
    assert.equal(session.pending, null);
    assert.equal(session.subagents[0]?.status, "stopped");
    assert.equal(session.messages.some((item) => item.partial || item.streaming), false);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("停止后再次排队并停止仍会清空排队/确认状态", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "做点事"));
    store.beginTurn("s1");
    store.stop("s1", "已停止");

    // 模拟并发槽已满：新消息只排队，没有进入 beginTurn，lastError 仍是上次的停止原因。
    store.markQueued("s1");
    store.setPending("s1", {
      requestId: "r1",
      kind: "permission",
      toolName: "Bash",
      inputPreview: "rm -rf /",
      inputText: "rm -rf /",
      inputTruncated: false,
      requiresExpand: false,
    });
    assert.equal(store.require("s1").queued, true);

    store.stop("s1", "已停止");

    const session = store.require("s1");
    assert.equal(session.phase, "stopped");
    assert.equal(session.lastResult, "stopped");
    assert.equal(session.queued, false);
    assert.equal(session.pending, null);
    assert.equal(session.turnActive, false);
    assert.equal(session.lastError, "已停止");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("fail 仍把运行中的会话记为失败", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "做点事"));
    store.beginTurn("s1");

    store.fail("s1", "出错了");

    const session = store.require("s1");
    assert.equal(session.phase, "failed");
    assert.equal(session.lastResult, "error");
    assert.equal(session.lastError, "出错了");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("summary detail 保留 assistant 消息的 at 和 usage（strip 路径）", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "记录用量"));
    const at = "2026-02-03T04:05:06.789Z";
    store.apply("s1", {
      type: "assistant",
      uuid: "a1",
      timestamp: at,
      parent_tool_use_id: null,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "回答" }],
        usage: {
          input_tokens: 11,
          output_tokens: 22,
          cache_read_input_tokens: 33,
          cache_creation_input_tokens: 44,
        },
      },
    });

    const item = store.summary("s1", true).messages?.at(-1);
    assert.equal(item?.text, "回答");
    assert.equal(item?.at, at);
    assert.deepEqual(item?.usage, { input: 11, output: 22, cacheRead: 33, cacheWrite: 44 });

    // 落盘并重新载入后字段仍然完整。
    await store.flush();
    const reloaded = new Store(dataDir);
    const persisted = reloaded.summary("s1", true).messages?.at(-1);
    assert.equal(persisted?.at, at);
    assert.deepEqual(persisted?.usage, { input: 11, output: 22, cacheRead: 33, cacheWrite: 44 });
    await reloaded.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("seen 超过 2000 条时只保留最近 2000 条并落盘", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    store.create(createInput("s1", "去重"));

    for (let index = 0; index < 2_005; index += 1) {
      store.apply("s1", { type: "system", uuid: `u${index}` });
    }

    assert.equal(store.get("s1")?.seen.length, 2_000);

    await store.flush();
    const saved = readSession(dataDir, "s1");
    assert.equal(saved.seen.length, 2_000);
    assert.equal(saved.seen[0], "u5");
    assert.equal(saved.seen.at(-1), "u2004");
    assert.deepEqual(tmpFiles(sessionsDir(dataDir)), []);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("listAll 置顶优先、没有用户消息时按 createdAt 降序，重启后保持", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    writeSessionFile(dataDir, { ...minimalSession("a"), createdAt: "2026-01-01T00:00:01.000Z" });
    writeSessionFile(dataDir, { ...minimalSession("b"), createdAt: "2026-01-01T00:00:02.000Z" });
    writeSessionFile(dataDir, { ...minimalSession("c"), createdAt: "2026-01-01T00:00:03.000Z" });

    store = new Store(dataDir);
    assert.deepEqual(store.listAll().map((item) => item.id), ["c", "b", "a"]);
    // 非置顶会话始终给布尔值，而不是 undefined。
    assert.deepEqual(store.listAll().map((item) => item.pinned), [false, false, false]);
    // 按项目列表复用同一套排序。
    assert.deepEqual(store.list("p1").map((item) => item.id), ["c", "b", "a"]);

    store.updateMeta("b", { pinned: true });
    const all = store.listAll();
    assert.deepEqual(all.map((item) => item.id), ["b", "c", "a"]);
    assert.equal(all[0]?.pinned, true);
    assert.equal(all[0]?.messages, undefined);
    assert.deepEqual(store.list("p1").map((item) => item.id), ["b", "c", "a"]);
    assert.deepEqual(store.list().map((item) => item.id), ["b", "c", "a"]);
    await store.flush();

    const reloaded = new Store(dataDir);
    assert.deepEqual(reloaded.listAll().map((item) => item.id), ["b", "c", "a"]);
    assert.equal(reloaded.summary("b").pinned, true);
    assert.equal(readSession(dataDir, "b").pinned, true);
    await reloaded.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("列表按最近一条用户消息排序，给旧会话发消息后浮到第一", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    const withUserMessage = (id: string, at: string): SessionCore => ({
      ...minimalSession(id),
      messages: [{ id: `m-${id}`, role: "user", text: "问", at }],
    });
    // createdAt 相同，排序只能由最近用户消息时间决定。
    writeSessionFile(dataDir, withUserMessage("a", "2026-01-01T00:00:01.000Z"));
    writeSessionFile(dataDir, withUserMessage("b", "2026-01-03T00:00:00.000Z"));
    writeSessionFile(dataDir, withUserMessage("c", "2026-01-02T00:00:00.000Z"));

    store = new Store(dataDir);
    assert.deepEqual(store.listAll().map((item) => item.id), ["b", "c", "a"]);
    assert.equal(store.listAll()[0]?.lastUserMessageAt, "2026-01-03T00:00:00.000Z");

    // 给最旧的会话发一条消息，它立即浮到最前面。
    store.addUserMessage("a", "继续");
    assert.deepEqual(store.listAll().map((item) => item.id), ["a", "b", "c"]);
    assert.notEqual(store.summary("a").lastUserMessageAt, "2026-01-01T00:00:01.000Z");

    // 置顶仍然优先于最近用户消息时间。
    store.updateMeta("c", { pinned: true });
    assert.deepEqual(store.listAll().map((item) => item.id), ["c", "a", "b"]);

    await store.flush();
    const reloaded = new Store(dataDir);
    assert.deepEqual(reloaded.listAll().map((item) => item.id), ["c", "a", "b"]);
    await reloaded.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("历史 transcript 里插话排在排队消息前时，取用户消息 at 的最大值", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    // 0.10.x 曾把插话插到排队消息之前：数组顺序不是时间顺序。
    writeSessionFile(dataDir, {
      ...minimalSession("s1"),
      messages: [
        { id: "m1", role: "user", text: "插话", at: "2026-01-02T00:00:00.000Z" },
        { id: "m2", role: "user", text: "排队", at: "2026-01-01T00:00:00.000Z" },
        { id: "m3", role: "assistant", text: "回复", at: "2026-01-02T00:00:05.000Z" },
      ],
    });
    store = new Store(dataDir);
    assert.equal(store.summary("s1").lastUserMessageAt, "2026-01-02T00:00:00.000Z");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("search 命中标题、摘要、消息正文且不区分大小写", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create({ ...createInput("s1", "hello world"), title: "Alpha Project" });
    store.create({ ...createInput("s2", "UNIQUE Needle here"), title: "Beta" });
    store.create({ ...createInput("s3", "start"), title: "Gamma" });
    store.apply("s3", {
      type: "assistant",
      uuid: "a1",
      parent_tool_use_id: null,
      message: { role: "assistant", content: [{ type: "text", text: "SecretAssistantBody" }] },
    });

    assert.deepEqual(store.search("alpha").map((item) => item.id), ["s1"]);
    assert.deepEqual(store.search("needle").map((item) => item.id), ["s2"]);
    // 正文命中（assistant 消息不在 summary 里）。
    assert.deepEqual(store.search("SECRETassistantbody").map((item) => item.id), ["s3"]);
    // 列表不带 messages。
    assert.equal(store.search("alpha")[0]?.messages, undefined);

    const allIds = store.listAll().map((item) => item.id);
    assert.deepEqual(store.search("").map((item) => item.id), allIds);
    assert.deepEqual(store.search("   ").map((item) => item.id), allIds);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("updateMeta 改名/置顶会广播 summary 并落盘", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    const events: SessionEvent[] = [];
    store.subscribe((event) => events.push(event));
    store.create({ ...createInput("s1", "第一问"), title: "原标题" });
    events.length = 0;

    store.updateMeta("s1", { title: "  新标题  ", pinned: true });
    // 内存立即生效；落盘要等 flush。
    assert.equal(store.require("s1").title, "新标题");
    assert.equal(store.require("s1").pinned, true);

    // emit 有 50ms 合并窗口，等它把最新 summary 广播出来。
    await delay(120);
    const last = events.at(-1);
    assert.equal(last?.id, "s1");
    assert.equal(last?.title, "新标题");
    assert.equal(last?.pinned, true);
    assert.equal(last?.messages, undefined);

    await store.flush();
    const saved = readSession(dataDir, "s1");
    assert.equal(saved.title, "新标题");
    assert.equal(saved.pinned, true);

    assert.throws(() => store?.updateMeta("s1", { title: "   " }), /标题不能为空/);
    assert.throws(
      () => store?.updateMeta("s1", { pinned: 1 as unknown as boolean }),
      /pinned 必须是布尔值/,
    );
    // 失败调用不改动会话。
    assert.equal(store.require("s1").title, "新标题");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("updateRunConfig 改 provider/model/effort 后 summary 与落盘都更新", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "跑起来"));

    const updated = store.updateRunConfig("s1", {
      providerId: "prov2",
      providerName: "新服务商",
      model: "model-y",
      effort: "max",
    });
    assert.equal(updated.providerId, "prov2");
    assert.equal(updated.model, "model-y");
    assert.equal(updated.effort, "max");

    const summary = store.summary("s1");
    assert.equal(summary.providerId, "prov2");
    assert.equal(summary.providerName, "新服务商");
    assert.equal(summary.model, "model-y");
    assert.equal(summary.effort, "max");

    await store.flush();
    const saved = readSession(dataDir, "s1");
    assert.equal(saved.providerId, "prov2");
    assert.equal(saved.providerName, "新服务商");
    assert.equal(saved.model, "model-y");
    assert.equal(saved.effort, "max");

    assert.throws(
      () => store?.updateRunConfig("s1", {
        providerId: "prov2",
        providerName: "新服务商",
        model: "  ",
        effort: "max",
      }),
      /模型不能为空/,
    );
    assert.throws(
      () => store?.updateRunConfig("s1", {
        providerId: "prov2",
        providerName: "新服务商",
        model: "model-z",
        effort: "ultra" as unknown as Effort,
      }),
      /无效的 effort/,
    );
    // 校验失败不落半截改动。
    assert.equal(store.require("s1").model, "model-y");
    assert.equal(store.require("s1").providerId, "prov2");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("updateExecutor 设置/清除执行模型后 summary 与落盘都更新", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "跑起来"));

    const updated = store.updateExecutor("s1", {
      providerId: "prov1",
      providerName: "服务商",
      model: "model-y",
    });
    assert.deepEqual(updated.executor, {
      providerId: "prov1",
      providerName: "服务商",
      model: "model-y",
    });
    assert.deepEqual(store.summary("s1").executor, updated.executor);

    await store.flush();
    assert.deepEqual(readSession(dataDir, "s1").executor, updated.executor);

    // 重新加载后仍保留；然后清除。
    const reloaded = new Store(dataDir);
    assert.deepEqual(reloaded.require("s1").executor, updated.executor);
    reloaded.updateExecutor("s1", null);
    assert.equal(reloaded.summary("s1").executor, undefined);

    assert.throws(
      () => reloaded.updateExecutor("s1", { providerId: "prov1", providerName: "服务商", model: "  " }),
      /执行模型不能为空/,
    );
    // 校验失败不落半截改动（此时执行模型已经被清除）。
    assert.equal(reloaded.require("s1").executor, undefined);
    await reloaded.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("appendReviewMessage：评审阶段和工具随 detailSlice 下发", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "评审"));
    store.appendReviewMessage("s1", {
      text: "建议先确认文件内容",
      phase: "before",
      toolName: "Edit",
      providerId: "prov1",
      providerName: "服务商",
      model: "model-x",
    });
    const slice = store.detailSlice("s1", 0);
    const review = slice?.messages.find((item) => item.kind === "review");
    assert.equal(review?.review?.phase, "before");
    assert.equal(review?.review?.toolName, "Edit");
    assert.equal(review?.model, "model-x");
    await store.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("updateMeta 接受任意长度标题，只拒绝空标题", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "边界"));

    const long = "字".repeat(200);
    assert.equal(store.updateMeta("s1", { title: long }).title, long);
    assert.throws(() => store?.updateMeta("s1", { title: "   " }), /标题不能为空/);
    // 失败调用不改动已有标题。
    assert.equal(store.require("s1").title, long);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("setGeneratedTitle 只替换待生成的占位标题，之后不再覆盖", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create({ ...createInput("s1", "修一下登录"), title: PROVISIONAL_TITLE, titlePending: true });

    const updated = store.setGeneratedTitle("s1", " 修复登录接口超时 ");
    assert.equal(updated?.title, "修复登录接口超时");
    // 标记清除后，后续总结不能改标题；空标题也不接受。
    assert.equal(store.require("s1").titlePending, undefined);
    assert.equal(store.setGeneratedTitle("s1", "别的标题"), undefined);
    assert.equal(store.setGeneratedTitle("s1", "   "), undefined);
    assert.equal(store.require("s1").title, "修复登录接口超时");

    await store.flush();
    const saved = readSession(dataDir, "s1");
    assert.equal(saved.title, "修复登录接口超时");
    assert.equal(saved.titlePending, undefined);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("用户手动改名后，后台总结不能覆盖", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create({ ...createInput("s1", "修一下登录"), title: PROVISIONAL_TITLE, titlePending: true });

    store.updateMeta("s1", { title: "我自己起的标题" });
    assert.equal(store.require("s1").titlePending, undefined);
    assert.equal(store.setGeneratedTitle("s1", "agent 总结的标题"), undefined);
    assert.equal(store.require("s1").title, "我自己起的标题");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("没有占位标记的旧会话不会被自动总结覆盖", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    writeSessionFile(dataDir, { ...minimalSession("s1"), title: "旧标题" });
    store = new Store(dataDir);

    assert.equal(store.setGeneratedTitle("s1", "agent 总结的标题"), undefined);
    assert.equal(store.require("s1").title, "旧标题");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("search 能命中 user 与 tool 角色的消息正文", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    // 标题/摘要都不含关键字，只能靠 messages 命中。
    writeSessionFile(dataDir, {
      ...minimalSession("s1"),
      title: "旧标题",
      summary: "无关摘要",
      messages: [
        { id: "m1", role: "user", text: "HiddenUserBody" },
        { id: "m2", role: "tool", text: "HiddenToolBody" },
        { id: "m3", role: "assistant", text: "AssistantOnly" },
      ],
    });

    store = new Store(dataDir);
    assert.deepEqual(store.search("hiddenuserbody").map((item) => item.id), ["s1"]);
    assert.deepEqual(store.search("HIDDENtoolbody").map((item) => item.id), ["s1"]);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("cancelQueued 清掉撤回后的排队状态，按历史结果回到对应阶段", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);

    // 新建会话撤回排队：没有历史结果，显示已停止。
    store.create(createInput("new", "起点"));
    store.markQueued("new");
    assert.equal(store.require("new").queued, true);
    store.cancelQueued("new");
    assert.equal(store.require("new").queued, false);
    assert.equal(store.require("new").phase, "stopped");
    assert.equal(store.require("new").lastResult, "stopped");
    assert.equal(store.require("new").lastError, "已停止");

    // 已完成会话再次排队后撤回：保留成功结果，回到 completed。
    store.create(createInput("done", "做完"));
    store.beginTurn("done");
    store.apply("done", { type: "result", subtype: "success", uuid: "r1" });
    assert.equal(store.require("done").phase, "completed");
    store.markQueued("done");
    assert.equal(store.require("done").phase, "queued");
    store.cancelQueued("done");
    assert.equal(store.require("done").queued, false);
    assert.equal(store.require("done").phase, "completed");
    assert.equal(store.require("done").lastResult, "success");

    // 正在跑的轮次不处理撤回。
    store.create(createInput("running", "跑着"));
    store.beginTurn("running");
    store.cancelQueued("running");
    assert.equal(store.require("running").turnActive, true);
    assert.equal(store.require("running").phase, "running");
    assert.equal(store.require("running").queued, false);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("search 缓存不受流式消息替换影响，能搜到最新正文", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "start"));
    store.apply("s1", {
      type: "stream_event",
      uuid: "d1",
      parent_tool_use_id: null,
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "Alpha" } },
    });
    // 第一次搜索会把小写正文缓存到消息对象上。
    assert.deepEqual(store.search("alpha").map((item) => item.id), ["s1"]);

    // 追加增量后消息对象被替换，缓存必须跟着失效。
    store.apply("s1", {
      type: "stream_event",
      uuid: "d2",
      parent_tool_use_id: null,
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "Beta" } },
    });
    assert.deepEqual(store.search("beta").map((item) => item.id), ["s1"]);
    assert.deepEqual(store.search("alphabeta").map((item) => item.id), ["s1"]);

    // 完整消息替换流式片段后，旧正文搜不到、新正文能搜到。
    store.apply("s1", {
      type: "assistant",
      uuid: "a1",
      parent_tool_use_id: null,
      message: { role: "assistant", content: [{ type: "text", text: "OmegaFinal" }] },
    });
    assert.deepEqual(store.search("omegafinal").map((item) => item.id), ["s1"]);
    assert.deepEqual(store.search("alphabeta"), []);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("usageReport 缓存按会话更新，报告对象互不共享且新用量生效", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "统计用量"));
    store.apply("s1", {
      type: "assistant",
      uuid: "a1",
      parent_tool_use_id: null,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "第一轮" }],
        usage: { input_tokens: 10, output_tokens: 20 },
      },
    });

    const providers = [{ id: "prov1", name: "服务商", pricing: { input: 1, output: 1 } }];
    const first = store.usageReport(providers);
    assert.deepEqual(first.totals, { calls: 1, input: 10, output: 20, cacheRead: 0, cacheWrite: 0 });
    assert.ok(Math.abs(first.cost - (10 + 20) / 1_000_000) < 1e-12);

    // 改写上一次报告的每会话 totals，不应污染缓存或下一次报告（必须返回独立副本）。
    const firstSession = first.bySession[0];
    assert.ok(firstSession);
    firstSession.totals.input = 9_999;
    first.totals.output = 9_999;
    const second = store.usageReport(providers);
    assert.deepEqual(second.totals, { calls: 1, input: 10, output: 20, cacheRead: 0, cacheWrite: 0 });
    assert.deepEqual(second.bySession[0]?.totals, {
      calls: 1,
      input: 10,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
    });
    assert.notEqual(second.totals, first.totals);
    assert.notEqual(second.bySession[0]?.totals, first.bySession[0]?.totals);

    // 新助手消息带来新用量：updatedAt/条数变化后缓存失效并重新汇总。
    store.apply("s1", {
      type: "assistant",
      uuid: "a2",
      parent_tool_use_id: null,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "第二轮" }],
        usage: { input_tokens: 5, output_tokens: 0, cache_read_input_tokens: 3 },
      },
    });
    const third = store.usageReport(providers);
    assert.deepEqual(third.totals, {
      calls: 2,
      input: 15,
      output: 20,
      cacheRead: 3,
      cacheWrite: 0,
    });

    // 改价格后成本重新计算，但 token 汇总仍正确。
    const repriced = store.usageReport([{ id: "prov1", name: "服务商", pricing: { input: 2, output: 0.5 } }]);
    assert.deepEqual(repriced.totals, third.totals);
    assert.ok(Math.abs(repriced.cost - (15 * 2 + 20 * 0.5) / 1_000_000) < 1e-12);

    // 删除会话后缓存随之清理，重新报告不再包含它。
    store.remove("s1");
    const afterRemove = store.usageReport(providers);
    assert.equal(afterRemove.bySession.length, 0);
    assert.deepEqual(afterRemove.totals, { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("同一毫秒内流式条目被带 usage 的完整消息接管时用量缓存失效", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    // 固定时间：流式条目替换前后 updatedAt 完全相同，只能靠消息集合变化失效。
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-03-01T00:00:00.000Z") });
    store = new Store(dataDir);
    store.create(createInput("s1", "统计"));
    store.apply("s1", {
      type: "stream_event",
      uuid: "d1",
      parent_tool_use_id: null,
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "草稿" } },
    });
    const providers = [{ id: "prov1", name: "服务商" }];
    const before = store.usageReport(providers);
    assert.equal(before.totals.calls, 0);
    assert.equal(store.require("s1").messages.length, 2);

    // 完整消息接管流式片段：条数仍是 2，updatedAt 仍是同一毫秒。
    store.apply("s1", {
      type: "assistant",
      uuid: "a1",
      parent_tool_use_id: null,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "最终" }],
        usage: { input_tokens: 7, output_tokens: 3 },
      },
    });
    const session = store.require("s1");
    assert.equal(session.messages.length, 2);
    assert.equal(session.updatedAt, "2026-03-01T00:00:00.000Z");

    const after = store.usageReport(providers);
    assert.deepEqual(after.totals, { calls: 1, input: 7, output: 3, cacheRead: 0, cacheWrite: 0 });
  } finally {
    mock.timers.reset();
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("旧 JSON 缺少 pinned 或为非法值时，summary 统一为 false 并落盘清洗", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    writeSessionFile(dataDir, minimalSession("s1"));
    writeSessionFile(dataDir, {
      ...minimalSession("s2"),
      pinned: "yes",
    } as unknown as SessionCore);

    store = new Store(dataDir);
    assert.equal(store.summary("s1").pinned, false);
    assert.equal(store.summary("s2").pinned, false);
    assert.deepEqual(store.listAll().map((item) => item.pinned), [false, false]);

    await store.flush();
    assert.equal(readSession(dataDir, "s1").pinned, false);
    assert.equal(readSession(dataDir, "s2").pinned, false);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("看板摘要只带 backgroundTasks 计数，详情摘要带完整数组，运行中的后台任务不影响 phase", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("s1", "下载模型"));
    // 看板帧不携带完整数组，始终给零计数而不是省略字段。
    assert.equal(store.summary("s1", false).backgroundTasks, undefined);
    assert.deepEqual(store.summary("s1", false).backgroundTaskCounts, {
      running: 0,
      completed: 0,
      failed: 0,
      stopped: 0,
      total: 0,
    });
    assert.equal(store.list()[0]?.backgroundTasks, undefined);
    assert.equal(store.list()[0]?.backgroundTaskCounts?.total, 0);

    store.beginTurn("s1");
    store.apply("s1", {
      type: "system",
      subtype: "task_started",
      uuid: "bg-start",
      task_id: "shell-1",
      task_type: "local_bash",
      description: "下载模型权重",
    });
    const running = store.summary("s1", false);
    assert.equal(running.backgroundTasks, undefined);
    assert.equal(running.backgroundTaskCounts?.running, 1);
    assert.equal(running.backgroundTaskCounts?.total, 1);
    const runningDetail = store.summary("s1", true);
    assert.equal(runningDetail.backgroundTasks?.length, 1);
    assert.equal(runningDetail.backgroundTasks?.[0]?.status, "running");
    assert.equal(runningDetail.backgroundTasks?.[0]?.taskType, "local_bash");
    assert.equal(runningDetail.backgroundTaskCounts, undefined);

    // 主轮结束、后台下载还在跑：会话应显示已完成，而不是一直“进行中”。
    store.apply("s1", { type: "result", subtype: "success", uuid: "result-1" });
    const settled = store.summary("s1", false);
    assert.equal(settled.phase, "completed");
    assert.equal(settled.mainAgentRunning, false);
    assert.equal(settled.backgroundTaskCounts?.running, 1);
    assert.equal(store.summary("s1", true).backgroundTasks?.[0]?.status, "running");
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("启动恢复把 running 的后台任务收敛成 stopped，缺字段归一化为 []", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    // 已落定的会话里残留一个 running 的后台任务：重启后不可能还在跑。
    const settled = minimalSession("bg");
    settled.phase = "completed";
    settled.lastResult = "success";
    settled.backgroundTasks = [{
      taskId: "shell-1",
      taskType: "local_bash",
      description: "下载",
      status: "running",
      isBackgrounded: true,
      startedAt: "2026-01-01T00:00:00.000Z",
    }];
    writeSessionFile(dataDir, settled);
    // 旧数据没有 backgroundTasks 字段。
    const legacy = minimalSession("old");
    legacy.phase = "completed";
    legacy.lastResult = "success";
    writeSessionFile(dataDir, legacy);
    // 已结束的旧任务条目缺 taskType/description/isBackgrounded：启动时补默认值并回写。
    const oldTask = minimalSession("old-task");
    oldTask.phase = "completed";
    oldTask.lastResult = "success";
    oldTask.backgroundTasks = [{
      taskId: "shell-old",
      status: "completed",
      startedAt: "2026-01-01T00:00:00.000Z",
    } as unknown as BackgroundTask];
    writeSessionFile(dataDir, oldTask);

    store = new Store(dataDir);
    const tasks = store.summary("bg", true).backgroundTasks;
    assert.equal(tasks?.length, 1);
    assert.equal(tasks?.[0]?.status, "stopped");
    assert.equal(tasks?.[0]?.summary, "服务已重启");
    // 恢复时也要补结束时间，否则任务栏会把用时一直累加。
    assert.equal(tasks?.[0]?.endedAt, settled.updatedAt);
    assert.deepEqual(store.summary("old", true).backgroundTasks, []);
    const normalized = store.summary("old-task", true).backgroundTasks?.[0];
    assert.equal(normalized?.taskType, "local_bash");
    // 缺失说明归一化为空字符串，不用占位文本。
    assert.equal(normalized?.description, "");
    assert.equal(normalized?.isBackgrounded, true);

    // 收敛/归一化后的状态会回写磁盘。
    await store.flush();
    const saved = readSession(dataDir, "bg");
    assert.equal(saved.backgroundTasks?.[0]?.status, "stopped");
    const savedTask = readSession(dataDir, "old-task").backgroundTasks?.[0];
    assert.equal(savedTask?.taskType, "local_bash");
    assert.equal(savedTask?.description, "");
    assert.equal(savedTask?.isBackgrounded, true);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("remove 的 tombstone 只看板计数、不带完整任务数组", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    const events: SessionEvent[] = [];
    store.subscribe((event) => events.push(event));
    store.create(createInput("s1", "待删除"));
    events.length = 0;

    store.remove("s1");
    // remove 同步广播 tombstone；前端据此清理列表和后台任务区域。
    const tombstone = events.find((event) => event.removed === true);
    assert.ok(tombstone);
    assert.equal(tombstone?.backgroundTasks, undefined);
    assert.deepEqual(tombstone?.backgroundTaskCounts, {
      running: 0,
      completed: 0,
      failed: 0,
      stopped: 0,
      total: 0,
    });
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("stop/fail 把 running 的后台任务收敛成 stopped 并保留摘要", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);

    store.create(createInput("stopped", "下载"));
    store.beginTurn("stopped");
    store.apply("stopped", {
      type: "system",
      subtype: "task_started",
      uuid: "bg-1",
      task_id: "shell-1",
      task_type: "local_bash",
      description: "下载",
    });
    store.apply("stopped", {
      type: "system",
      subtype: "task_updated",
      uuid: "bg-2",
      task_id: "shell-1",
      patch: { status: "running", error: "失败原因 A" },
    });
    assert.equal(store.require("stopped").backgroundTasks?.[0]?.status, "running");
    store.stop("stopped", "已停止");
    const stoppedTask = store.require("stopped").backgroundTasks?.[0];
    assert.equal(stoppedTask?.status, "stopped");
    // 停止时补结束时间，前端用时不再继续累加。
    assert.ok(Number.isFinite(Date.parse(stoppedTask?.endedAt ?? "")));
    // 已有的摘要不会被停止原因覆盖。
    assert.equal(stoppedTask?.summary, "失败原因 A");

    store.create(createInput("failed", "下载"));
    store.beginTurn("failed");
    store.apply("failed", {
      type: "system",
      subtype: "task_started",
      uuid: "bg-3",
      task_id: "shell-2",
      task_type: "local_bash",
      description: "下载",
    });
    store.fail("failed", "出错了");
    assert.equal(store.require("failed").backgroundTasks?.[0]?.status, "stopped");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("stopBackgroundTasks 把 running 收敛成 stopped，保留已有摘要和结束时间", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("bg-stop", "下载"));
    store.beginTurn("bg-stop");
    store.apply("bg-stop", {
      type: "system",
      subtype: "task_started",
      uuid: "bg-1",
      task_id: "shell-1",
      task_type: "local_bash",
      description: "下载",
    });
    store.apply("bg-stop", {
      type: "system",
      subtype: "task_updated",
      uuid: "bg-2",
      task_id: "shell-1",
      patch: { status: "running", error: "进度 50%" },
    });
    store.apply("bg-stop", {
      type: "system",
      subtype: "task_started",
      uuid: "bg-3",
      task_id: "shell-done",
      task_type: "local_bash",
      description: "已完成",
    });
    store.apply("bg-stop", {
      type: "system",
      subtype: "task_notification",
      uuid: "bg-4",
      task_id: "shell-done",
      status: "completed",
      summary: "完成",
    });

    const before = store.require("bg-stop").updatedAt;
    await delay(2);
    store.stopBackgroundTasks("bg-stop", "对话进程已结束");

    const tasks = store.require("bg-stop").backgroundTasks ?? [];
    assert.equal(tasks[0]?.status, "stopped");
    // 已有摘要优先，不被进程结束说明覆盖。
    assert.equal(tasks[0]?.summary, "进度 50%");
    assert.ok(tasks[0]?.endedAt);
    // 已完成的任务不受影响。
    assert.equal(tasks[1]?.status, "completed");
    assert.ok(tasks[1]?.endedAt);
    assert.notEqual(store.require("bg-stop").updatedAt, before);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("stopBackgroundTasks 只补空摘要，没有 running 任务时不改 updatedAt", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("bg-idle", "下载"));
    store.beginTurn("bg-idle");
    store.apply("bg-idle", {
      type: "system",
      subtype: "task_started",
      uuid: "bg-1",
      task_id: "shell-done",
      task_type: "local_bash",
      description: "已完成",
    });
    store.apply("bg-idle", {
      type: "system",
      subtype: "task_notification",
      uuid: "bg-2",
      task_id: "shell-done",
      status: "completed",
      summary: "完成",
    });

    const before = store.require("bg-idle").updatedAt;
    await delay(2);
    store.stopBackgroundTasks("bg-idle", "对话进程已结束");
    assert.equal(store.require("bg-idle").updatedAt, before);

    // running 且没有摘要：补传入说明；已有 endedAt 保留。
    store.create(createInput("bg-empty-summary", "下载"));
    store.beginTurn("bg-empty-summary");
    store.apply("bg-empty-summary", {
      type: "system",
      subtype: "task_started",
      uuid: "bg-3",
      task_id: "shell-2",
      task_type: "local_bash",
      description: "下载",
    });
    const runningTask = store.require("bg-empty-summary").backgroundTasks?.[0];
    assert.ok(runningTask);
    runningTask.endedAt = "2026-01-01T00:05:00.000Z";
    store.stopBackgroundTasks("bg-empty-summary", "对话进程已结束");
    const task = store.require("bg-empty-summary").backgroundTasks?.[0];
    assert.equal(task?.status, "stopped");
    assert.equal(task?.summary, "对话进程已结束");
    assert.equal(task?.endedAt, "2026-01-01T00:05:00.000Z");
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("流式增量计入实时输出速度：子 agent 增量同样计入，重放帧不重复", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "做点事"));
    store.apply("s1", {
      type: "stream_event",
      uuid: "d1",
      parent_tool_use_id: null,
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "你好世界" } },
    });
    // 4 个 CJK 字符 / 2 秒窗口 = 2 tokens/s。
    assert.equal(store.summary("s1").tokensPerSecond, 2);

    // 子 agent 的输出不写 transcript，但同样消耗输出 token，要计入顶栏速度。
    const subagent = {
      type: "stream_event" as const,
      uuid: "d2",
      parent_tool_use_id: "tool-1",
      event: { type: "content_block_delta" as const, delta: { type: "thinking_delta" as const, thinking: "分析" } },
    };
    store.apply("s1", subagent);
    assert.equal(store.summary("s1").tokensPerSecond, 3);
    // 同一 uuid 的重放帧已被去重，不能重复计数。
    store.apply("s1", subagent);
    assert.equal(store.summary("s1").tokensPerSecond, 3);
    // 已经收到子 agent 的流式增量后，同一块的完整消息不能再算一遍。
    store.apply("s1", {
      type: "assistant",
      uuid: "d3",
      parent_tool_use_id: "tool-1",
      agent_id: "task-1",
      message: { role: "assistant", content: [{ type: "thinking", thinking: "分析" }] },
    });
    assert.equal(store.summary("s1").tokensPerSecond, 3);

    // 速度只是内存里的显示数据，不落盘。
    await store.flush();
    const saved = readSession(dataDir, "s1") as SessionCore & { tokensPerSecond?: number };
    assert.equal(saved.tokensPerSecond, undefined);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("规划状态进入摘要，落盘后重启加载会清除", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "做点事"));
    store.beginPlanning("s1", { providerId: "p1", providerName: "主模型", model: "m1" });
    const planner = { providerId: "p1", providerName: "主模型", model: "m1" };
    store.setPlannings("s1", [
      { startedAt: "2026-01-01T00:00:00.000Z", ...planner, stage: "review_unit", unitIndex: 1 },
      { startedAt: "2026-01-01T00:00:05.000Z", ...planner, stage: "review_unit", unitIndex: 2 },
    ], "consult");
    const summary = store.summary("s1");
    assert.equal(summary.planning?.providerName, "主模型");
    assert.equal(summary.planning?.model, "m1");
    assert.equal(summary.plannings?.length, 2);
    await store.flush();

    // 进程重启后那次规划调用已经不存在：加载时清掉运行时状态并落盘。
    const reopened = new Store(dataDir);
    assert.equal(reopened.summary("s1").planning, undefined);
    assert.equal(reopened.summary("s1").plannings, undefined);
    await reopened.flush();
    const saved = readSession(dataDir, "s1") as SessionCore;
    assert.equal(saved.planning, undefined);
    assert.equal(saved.plannings, undefined);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("setPlannings：写入整段等待栈、planning 取最后一项，清空时按 owner 隔离", () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    store.create(createInput("s1", "做点事"));
    const planner = { providerId: "p1", providerName: "主模型", model: "m1" };
    const first = {
      startedAt: "2026-01-01T00:00:00.000Z",
      ...planner,
      stage: "review_unit" as const,
      unitIndex: 1,
    };
    const second = {
      startedAt: "2026-01-01T00:00:05.000Z",
      ...planner,
      stage: "review_unit" as const,
      unitIndex: 2,
    };

    // 写入：plannings 是整个列表，planning 是最后一项。
    store.setPlannings("s1", [first, second], "consult");
    let summary = store.summary("s1");
    assert.deepEqual(summary.plannings, [first, second]);
    assert.deepEqual(summary.planning, second);

    // 更新：列表变短后 planning 跟着变。
    store.setPlannings("s1", [first], "consult");
    summary = store.summary("s1");
    assert.deepEqual(summary.plannings, [first]);
    assert.deepEqual(summary.planning, first);

    // 清空且 owner 不匹配：只删 plannings，保留别的流程仍在用的 planning。
    store.beginPlanning("s1", planner, undefined, undefined, "prompt");
    store.setPlannings("s1", [], "consult");
    summary = store.summary("s1");
    assert.equal(summary.plannings, undefined);
    assert.equal(summary.planning?.providerId, "p1");
    assert.equal(summary.planning?.stage, undefined);

    // owner 相符：planning 和 owner 一并清掉。
    store.setPlannings("s1", [], "prompt");
    summary = store.summary("s1");
    assert.equal(summary.plannings, undefined);
    assert.equal(summary.planning, undefined);

    // 不传 owner 保持旧行为：无条件清掉。
    store.setPlannings("s1", [first], "prompt");
    store.setPlannings("s1", []);
    summary = store.summary("s1");
    assert.equal(summary.plannings, undefined);
    assert.equal(summary.planning, undefined);

    // ① consult 非空 → 动作评审覆盖 planning → consult 清空只删自己的
    // 列表，保留仍在进行的动作评审 planning。
    store.setPlannings("s1", [first], "consult");
    store.beginPlanning("s1", planner, { stage: "review" }, undefined, "review:1");
    store.setPlannings("s1", [], "consult");
    summary = store.summary("s1");
    assert.equal(summary.plannings, undefined);
    assert.equal(summary.planning?.stage, "review");
    store.endPlanning("s1", "review:1");
    assert.equal(store.summary("s1").planning, undefined);

    // ② 动作评审先起 → consult 非空覆盖 planning → consult 清空后
    // 不留孤立 plannings（planning 已被 consult 接管，一并清掉）。
    store.beginPlanning("s1", planner, { stage: "review" }, undefined, "review:2");
    store.setPlannings("s1", [first, second], "consult");
    summary = store.summary("s1");
    assert.deepEqual(summary.plannings, [first, second]);
    assert.equal(summary.planning?.stage, "review_unit");
    store.setPlannings("s1", [], "consult");
    summary = store.summary("s1");
    assert.equal(summary.plannings, undefined);
    assert.equal(summary.planning, undefined);

    // 非空且未传 owner：重置旧 owner，之后用别的 owner 清空不会误删这份
    // planning（说明公共方法没有留下过期写入方）。
    store.setPlannings("s1", [first]);
    store.setPlannings("s1", [], "consult");
    summary = store.summary("s1");
    assert.equal(summary.plannings, undefined);
    assert.deepEqual(summary.planning, first);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("子 agent 的完整输出按生成区间计入速度，主线程完整消息不重复计数", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s2", "做点事"));
    store.apply("s2", {
      type: "system",
      subtype: "task_started",
      uuid: "t1",
      task_id: "task-1",
      task_type: "local_agent",
      description: "开发",
      timestamp: new Date(Date.now() - 4_000).toISOString(),
    });
    const output = {
      type: "assistant" as const,
      uuid: "a1",
      parent_tool_use_id: "tool-1",
      agent_id: "task-1",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "你好世界" },
          { type: "tool_use", id: "tool-2", name: "Edit", input: { file: "a.ts" } },
        ],
      },
    };
    store.apply("s2", output);
    // 约 8 个 token 在最近 4 秒内生成，2 秒窗口只摊到一半：约 2 tokens/s。
    const rate = store.summary("s2").tokensPerSecond ?? 0;
    assert.ok(rate === 1 || rate === 2, `unexpected rate ${rate}`);

    // 重放的完整消息已被 uuid 去重；主线程的完整消息和流式增量重复，也不能计数。
    store.apply("s2", output);
    store.apply("s2", {
      type: "assistant",
      uuid: "a2",
      parent_tool_use_id: null,
      message: { role: "assistant", content: [{ type: "text", text: "你好世界" }] },
    });
    assert.equal(store.summary("s2").tokensPerSecond, rate);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("reconcileProjects 按当前配置修正会话路径，派生的 cwd 一起平移", async () => {
  const dataDir = tempDir();
  try {
    const oldRoot = path.join(dataDir, "old-project");
    const newRoot = path.join(dataDir, "new-project");
    const store = new Store(dataDir);
    // git 会话的 cwd 在 dataDir/worktrees 下，不随项目目录变化。
    store.create({
      ...createInput("git-1", "x"),
      projectPath: oldRoot,
      git: true,
      cwd: path.join(dataDir, "worktrees", "p1", "git-1"),
    });
    // 隔离的非 git 会话：cwd 是 <项目目录>/<会话 id>。
    store.create({
      ...createInput("iso-1", "x"),
      projectPath: oldRoot,
      cwd: path.join(oldRoot, "iso-1"),
    });
    // 非隔离的非 git 会话：cwd 就是项目目录。
    store.create({
      ...createInput("plain-1", "x"),
      projectPath: oldRoot,
      cwd: oldRoot,
    });
    // 配置里已没有的项目、路径没变的项目都不动。
    store.create({ ...createInput("gone-1", "x"), projectId: "gone", projectPath: "/gone" });
    store.create({ ...createInput("same-1", "x"), projectId: "p2", projectPath: "/same" });

    const changed = store.reconcileProjects([
      { id: "p1", path: newRoot },
      { id: "p2", path: "/same" },
    ]);
    assert.equal(changed, 3);
    assert.equal(store.require("git-1").projectPath, newRoot);
    assert.equal(store.require("git-1").cwd, path.join(dataDir, "worktrees", "p1", "git-1"));
    assert.equal(store.require("iso-1").projectPath, newRoot);
    assert.equal(store.require("iso-1").cwd, path.join(newRoot, "iso-1"));
    assert.equal(store.require("plain-1").cwd, newRoot);
    assert.equal(store.require("gone-1").projectPath, "/gone");

    // 修正后的路径要落盘，重启后继续生效。
    await store.flush();
    const reloaded = new Store(dataDir);
    assert.equal(reloaded.require("git-1").projectPath, newRoot);
    assert.equal(reloaded.require("iso-1").cwd, path.join(newRoot, "iso-1"));
    assert.equal(reloaded.require("plain-1").cwd, newRoot);
    assert.equal(reloaded.require("gone-1").projectPath, "/gone");
    await reloaded.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("create/addUserMessage 保存 sdkUuid，并给用户消息写入 at", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    store.create({ ...createInput("s1", "第一问"), sdkUuid: "sdk-1" });
    const first = store.get("s1")?.messages[0];
    assert.equal(first?.sdkUuid, "sdk-1");
    assert.equal(typeof first?.at, "string");
    assert.equal(Number.isFinite(Date.parse(first!.at!)), true);

    store.addUserMessage("s1", "第二问", [], "sdk-2");
    const second = store.get("s1")?.messages.at(-1);
    assert.equal(second?.sdkUuid, "sdk-2");
    assert.equal(typeof second?.at, "string");
    assert.equal(Number.isFinite(Date.parse(second!.at!)), true);

    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("setForkPoints 只补缺失的 forkPoint，不覆盖已有值也不改 updatedAt", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    store.create({ ...createInput("s1", "第一问"), sdkUuid: "sdk-1" });
    store.addUserMessage("s1", "第二问", [], "sdk-2");
    const before = store.require("s1");
    const [first, second] = before.messages;
    assert.ok(first && second);
    const updatedAt = before.updatedAt;
    // 回声没到：两条用户消息都没有 forkPoint。
    assert.equal(first.forkPoint, undefined);
    assert.equal(second.forkPoint, undefined);

    assert.equal(store.setForkPoints("s1", [
      { id: first.id, forkPoint: "root" },
      { id: second.id, forkPoint: "a1" },
    ]), true);
    const after = store.require("s1");
    assert.equal(after.messages[0]?.forkPoint, "root");
    assert.equal(after.messages[1]?.forkPoint, "a1");
    // 补指针不是用户操作，列表排序用的 updatedAt 不能被顶到当前时间。
    assert.equal(after.updatedAt, updatedAt);

    // 已写上的值不会被后来的修复覆盖；没有可补条目时返回 false。
    assert.equal(store.setForkPoints("s1", [{ id: first.id, forkPoint: "other" }]), false);
    assert.equal(store.require("s1").messages[0]?.forkPoint, "root");

    await store.flush();
    const reloaded = new Store(dataDir);
    assert.equal(reloaded.require("s1").messages[0]?.forkPoint, "root");
    assert.equal(reloaded.require("s1").messages[1]?.forkPoint, "a1");
    await reloaded.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("排队消息固定排在末尾，会立即执行的消息插到它前面", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    store.create(createInput("s1", "第一问"));
    store.addUserMessage("s1", "排队", [], "q1", { queued: true });
    // 排队期间插话：要排在排队消息之前，因为它是当前轮的一部分。
    store.addUserMessage("s1", "插话", [], "q2");
    const users = store.get("s1")!.messages.filter((item) => item.role === "user");
    assert.deepEqual(users.map((item) => item.text), ["第一问", "插话", "排队"]);
    assert.equal(users[2]?.queued, true);
    assert.equal(users[1]?.queued, undefined);

    // agent 取走后标记清除，后续消息正常排在它后面。
    store.clearQueuedMessage("s1", store.get("s1")!.messages.find((item) => item.text === "排队")!.id);
    assert.equal(store.get("s1")!.messages.some((item) => item.queued === true), false);
    store.addUserMessage("s1", "后续", [], "q3");
    assert.deepEqual(
      store.get("s1")!.messages.filter((item) => item.role === "user").map((item) => item.text),
      ["第一问", "插话", "排队", "后续"],
    );

    // 停止会话时把剩余排队标记一起清掉。
    store.addUserMessage("s1", "又一条排队", [], "q4", { queued: true });
    store.clearQueuedMessages("s1");
    assert.equal(store.get("s1")!.messages.some((item) => item.queued === true), false);

    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("applyRewind 在 newSdkSession 且没有新 SDK 会话 id 时抛错", () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    store.create(createInput("s1", "问题"));
    // 不能悄悄回退到 session.id：那通常正是旧 transcript 的 id。
    assert.throws(
      () => store.applyRewind("s1", { messages: [], newSdkSession: true }),
      /新的 SDK 会话 id/,
    );
    // 抛错时不能改动会话。
    assert.equal(store.get("s1")?.messages.length, 1);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("applyRewind 收敛运行状态、按 cutAt 过滤子 agent/后台任务并重写指针", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    store.create(createInput("s1", "第一问"));
    const session = store.get("s1")!;
    session.messages = [
      { id: "u1", role: "user", text: "第一问", at: "2026-01-01T00:00:00.000Z" },
      { id: "a1", role: "assistant", text: "回答", at: "2026-01-01T00:00:05.000Z" },
      { id: "u2", role: "user", text: "第二问", at: "2026-01-01T00:00:10.000Z" },
    ];
    session.subagents = [
      { taskId: "s-old", description: "旧", status: "completed", startedAt: "2026-01-01T00:00:01.000Z" },
      { taskId: "s-new", description: "新", status: "running", startedAt: "2026-01-01T00:00:20.000Z" },
    ];
    session.backgroundTasks = [
      {
        taskId: "b-old",
        taskType: "local_bash",
        description: "旧命令",
        status: "completed",
        isBackgrounded: true,
        startedAt: "2026-01-01T00:00:02.000Z",
      },
      {
        taskId: "b-new",
        taskType: "local_bash",
        description: "新命令",
        status: "running",
        isBackgrounded: true,
        startedAt: "2026-01-01T00:00:21.000Z",
      },
    ];
    session.pending = {
      requestId: "r1",
      kind: "permission",
      toolName: "Bash",
      inputPreview: "rm",
      inputText: "rm",
      inputTruncated: false,
      requiresExpand: false,
    };
    session.queued = true;
    session.turnActive = true;
    session.agentState = "running";
    session.workflow = { skill: "prl", startedAt: "2026-01-01T00:00:00.000Z" };
    session.lastResult = "error";
    session.lastError = "旧错误";
    session.seen = ["seen-1", "seen-2"];
    session.forkedSdkIds = ["fork-1"];

    const rewound = store.applyRewind("s1", {
      messages: session.messages.slice(0, 2),
      claudeSessionId: "new-sdk",
      newSdkSession: true,
      forkedSdkId: "fork-2",
      lastSdkUuid: "a1",
      cutAt: "2026-01-01T00:00:10.000Z",
    });

    assert.deepEqual(rewound.messages.map((item) => item.id), ["u1", "a1"]);
    assert.equal(rewound.pending, null);
    assert.equal(rewound.queued, false);
    assert.equal(rewound.turnActive, false);
    assert.equal(rewound.agentState, undefined);
    assert.equal(rewound.workflow, undefined);
    assert.equal(rewound.lastResult, "success");
    assert.equal(rewound.lastError, undefined);
    assert.equal(rewound.summary, "已回滚，可以继续");
    // 回滚不是一次真实运行：旧的起点/终点都作废，列表不再按旧起点算用时。
    assert.equal(rewound.runStartedAt, undefined);
    assert.equal(rewound.runEndedAt, undefined);
    assert.equal(rewound.claudeSessionId, "new-sdk");
    assert.equal(rewound.newSdkSession, true);
    assert.equal(rewound.lastSdkUuid, "a1");
    assert.deepEqual(rewound.forkedSdkIds, ["fork-1", "fork-2"]);
    assert.deepEqual(rewound.seen, ["seen-1", "seen-2"]);
    assert.deepEqual(rewound.subagents.map((item) => item.taskId), ["s-old"]);
    assert.deepEqual(rewound.backgroundTasks?.map((item) => item.taskId), ["b-old"]);
    assert.equal(rewound.phase, "completed");

    // 去重：再次追加同一个 fork id 不会重复；同时把被清掉的旧 SDK id 记入
    // forkedSdkIds，供后续 DELETE/归档/retention 兜底清理。
    const again = store.applyRewind("s1", {
      messages: rewound.messages,
      forkedSdkId: "fork-2",
      summary: "自定义摘要",
    });
    assert.deepEqual(again.forkedSdkIds, ["fork-1", "fork-2", "new-sdk"]);
    // 未传 cutAt：子 agent/后台任务全部丢弃。
    assert.deepEqual(again.subagents, []);
    assert.deepEqual(again.backgroundTasks, []);
    // 未传的字段被清空。
    assert.equal(again.claudeSessionId, undefined);
    assert.equal(again.newSdkSession, undefined);
    assert.equal(again.lastSdkUuid, undefined);
    assert.equal(again.summary, "自定义摘要");

    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("createBranch 建立不排队的分叉会话并立即落盘广播", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const events: SessionEvent[] = [];
    store.subscribe((event) => events.push(event));
    const messages = [
      { id: "u1", role: "user" as const, text: "第一问", sdkUuid: "u1", forkPoint: ROOT_FORK_POINT },
      { id: "a1", role: "assistant" as const, text: "回答" },
    ];
    const branch = store.createBranch({
      id: "f1",
      projectId: "p1",
      projectPath: "/tmp/project",
      title: "分叉对话",
      providerId: "prov1",
      providerName: "服务商",
      model: "model-x",
      effort: "high",
      executor: { providerId: "prov1", providerName: "服务商", model: "model-y" },
      cwd: "/tmp/project",
      git: false,
      messages,
      claudeSessionId: "forked-sdk",
      lastSdkUuid: "u1",
      summary: "分叉对话",
    });

    assert.equal(store.get("f1"), branch);
    assert.equal(branch.queued, false);
    assert.equal(branch.turnActive, false);
    assert.equal(branch.pending, null);
    assert.deepEqual(branch.seen, []);
    assert.deepEqual(branch.subagents, []);
    assert.deepEqual(branch.backgroundTasks, []);
    assert.equal(branch.workflow, undefined);
    assert.equal(branch.lastResult, "success");
    assert.equal(branch.phase, "completed");
    assert.equal(branch.claudeSessionId, "forked-sdk");
    assert.equal(branch.lastSdkUuid, "u1");
    assert.equal(branch.createdAt, branch.updatedAt);
    assert.equal(branch.runStartedAt, undefined);
    assert.equal(branch.runEndedAt, undefined);
    assert.deepEqual(branch.messages, messages);
    assert.equal(branch.summary, "分叉对话");
    assert.deepEqual(branch.executor, {
      providerId: "prov1",
      providerName: "服务商",
      model: "model-y",
    });
    assert.equal(events.some((event) => event.id === "f1"), true);

    await store.flush();
    const saved = readSession(dataDir, "f1");
    assert.equal(saved.messages.length, 2);
    assert.deepEqual(saved.executor, branch.executor);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("createBranch 继承父会话的标题待生成标记", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const branch = store.createBranch({
      id: "f1",
      projectId: "p1",
      projectPath: "/tmp/project",
      title: `${PROVISIONAL_TITLE}（分叉）`,
      titlePending: true,
      providerId: "prov1",
      providerName: "服务商",
      model: "model-x",
      effort: "high",
      cwd: "/tmp/project",
      git: false,
      messages: [{ id: "u1", role: "user", text: "第一问", sdkUuid: "u1", forkPoint: ROOT_FORK_POINT }],
      claudeSessionId: "forked-sdk",
      summary: "第一问",
    });

    assert.equal(branch.titlePending, true);
    await store.flush();
    assert.equal(readSession(dataDir, "f1").titlePending, true);
    assert.equal(store.setGeneratedTitle("f1", "总结后的标题")?.title, "总结后的标题");
    assert.equal(store.get("f1")?.titlePending, undefined);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("applyRewind 把被替换或清掉的旧 claudeSessionId 记入 forkedSdkIds", () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    store.create(createInput("s1", "问题"));
    const session = store.get("s1")!;
    session.claudeSessionId = "old-sdk";
    session.forkedSdkIds = ["existing"];

    // 换成新 id：旧 id 追加到 forkedSdkIds。
    const rewound = store.applyRewind("s1", {
      messages: session.messages,
      claudeSessionId: "new-sdk",
    });
    assert.equal(rewound.claudeSessionId, "new-sdk");
    assert.deepEqual(rewound.forkedSdkIds, ["existing", "old-sdk"]);

    // 新旧 id 相同：不重复记录。
    const same = store.applyRewind("s1", {
      messages: rewound.messages,
      claudeSessionId: "new-sdk",
    });
    assert.deepEqual(same.forkedSdkIds, ["existing", "old-sdk"]);

    // 新值为 undefined：旧 id 也要记下来，交给后续清理兜底。
    const cleared = store.applyRewind("s1", { messages: same.messages });
    assert.equal(cleared.claudeSessionId, undefined);
    assert.deepEqual(cleared.forkedSdkIds, ["existing", "old-sdk", "new-sdk"]);

    // 已经清空后不再追加。
    const final = store.applyRewind("s1", { messages: cleared.messages });
    assert.deepEqual(final.forkedSdkIds, ["existing", "old-sdk", "new-sdk"]);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("recover 归一化损坏的回滚字段并回写", async () => {
  const dataDir = tempDir();
  try {
    const mixed = minimalSession("mixed") as SessionCore & Record<string, unknown>;
    mixed.forkedSdkIds = ["keep", 42, "", "keep", null] as unknown as string[];
    mixed.lastSdkUuid = 1234 as unknown as string;
    mixed.newSdkSession = "yes" as unknown as boolean;
    writeSessionFile(dataDir, mixed);

    const notArray = minimalSession("not-array") as SessionCore & Record<string, unknown>;
    notArray.forkedSdkIds = "oops" as unknown as string[];
    notArray.lastSdkUuid = "" as string;
    notArray.newSdkSession = true;
    writeSessionFile(dataDir, notArray);

    const store = new Store(dataDir);
    const loaded = store.get("mixed")!;
    assert.deepEqual(loaded.forkedSdkIds, ["keep"]);
    assert.equal(loaded.lastSdkUuid, undefined);
    assert.equal(loaded.newSdkSession, undefined);

    const cleaned = store.get("not-array")!;
    assert.equal(cleaned.forkedSdkIds, undefined);
    assert.equal(cleaned.lastSdkUuid, undefined);
    // 只接受 true：合法的 true 保留。
    assert.equal(cleaned.newSdkSession, true);

    // 收敛后的结果要落盘，避免下次启动重复处理。
    await store.flush();
    const reloaded = new Store(dataDir);
    assert.deepEqual(reloaded.get("mixed")?.forkedSdkIds, ["keep"]);
    assert.equal(reloaded.get("not-array")?.forkedSdkIds, undefined);
    await reloaded.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("recover 丢弃非法的 effort / model，避免前端渲染崩溃", async () => {
  const dataDir = tempDir();
  try {
    const broken = minimalSession("broken") as SessionCore & Record<string, unknown>;
    broken.messages = [
      { id: "m1", role: "assistant", text: "正常", at: "2026-01-01T00:00:01.000Z", effort: "high" },
      {
        id: "m2",
        role: "assistant",
        text: "脏数据",
        at: "2026-01-01T00:00:02.000Z",
        effort: 1,
        model: { name: "x" },
        providerId: 42,
        providerName: ["x"],
      },
    ] as unknown as TranscriptItem[];
    broken.subagents = [
      { taskId: "t1", description: "正常", status: "completed", effort: "medium", model: "m" },
      {
        taskId: "t2",
        description: "脏数据",
        status: "completed",
        effort: "custom",
        model: 7,
        toolUseId: 9,
      },
    ] as unknown as Subagent[];
    writeSessionFile(dataDir, broken as SessionCore);

    const store = new Store(dataDir);
    const loaded = store.get("broken")!;
    assert.equal(loaded.messages[0]?.effort, "high");
    assert.equal(loaded.messages[0]?.model, undefined);
    const dirty = loaded.messages[1]!;
    assert.equal(dirty.effort, undefined);
    assert.equal(dirty.model, undefined);
    assert.equal(dirty.providerId, undefined);
    assert.equal(dirty.providerName, undefined);
    assert.equal(loaded.subagents[0]?.effort, "medium");
    assert.equal(loaded.subagents[0]?.model, "m");
    assert.equal(loaded.subagents[1]?.effort, undefined);
    assert.equal(loaded.subagents[1]?.model, undefined);
    assert.equal(loaded.subagents[1]?.toolUseId, undefined);
    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("编辑/删除排队中的用户消息会同步列表摘要", async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    store.create({ ...createInput("s1", "第一条"), sdkUuid: "uuid-1" });
    store.addUserMessage("s1", "第二条", [], "uuid-2");
    assert.equal(store.get("s1")?.summary, "第二条");

    // 编辑最后一条用户消息：摘要跟着改。
    store.editUserMessage("s1", "uuid-2", "改过的第二条");
    assert.equal(store.get("s1")?.summary, "改过的第二条");

    // 删除最后一条用户消息：摘要回退到上一条。
    store.removeUserMessage("s1", "uuid-2");
    assert.equal(store.get("s1")?.summary, "第一条");

    // 删除中间的消息不动摘要。
    store.addUserMessage("s1", "第三条", [], "uuid-3");
    assert.equal(store.get("s1")?.summary, "第三条");
    store.removeUserMessage("s1", "uuid-1");
    assert.equal(store.get("s1")?.summary, "第三条");
    assert.ok(!store.get("s1")?.messages.some((item) => item.text === "第一条"));

    await store.flush();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

const roleTeam: RoleTeam = {
  orchestrator: { providerId: "prov1", providerName: "服务商", model: "model-x", effort: "high" },
  executor: { providerId: "prov1", providerName: "服务商", model: "model-x", effort: "high" },
  subReviewer: { providerId: "prov1", providerName: "服务商", model: "model-x", effort: "medium" },
  integrationReviewer: { providerId: "prov1", providerName: "服务商", model: "model-x", effort: "high" },
};

test("prl-role：prepare 停在配置阶段并保留上次团队，begin 占用一轮运行", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("role", "实现角色团队"));
    store.beginTurn("role");

    const prepared = store.prepareRoleRun("role", roleTeam);
    assert.equal(prepared.phase, "setup");
    assert.equal(prepared.turnActive, false);
    assert.equal(prepared.workflow?.skill, "prl-role");
    assert.equal(prepared.roleRun?.phase, "setup");
    assert.equal(prepared.roleRun?.round, 0);
    assert.deepEqual(prepared.roleRun?.units, []);
    assert.ok(prepared.roleRun?.maxRounds && prepared.roleRun.maxRounds >= 1);
    assert.deepEqual(prepared.roleRun?.team, roleTeam);

    // 再次进入配置阶段时保留上一次的团队。
    const again = store.prepareRoleRun("role");
    assert.deepEqual(again.roleRun?.team, roleTeam);

    const begun = store.beginRoleRun("role", roleTeam, 2);
    assert.equal(begun.roleRun?.phase, "running");
    assert.equal(begun.roleRun?.round, 1);
    assert.equal(begun.roleRun?.maxRounds, 2);
    assert.equal(begun.turnActive, true);
    assert.equal(begun.phase, "running");
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：单元进度、发言和落定写入 summary/transcript", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("role", "实现角色团队"));
    store.beginRoleRun("role", roleTeam, 2);
    store.setRoleUnits("role", ["单元一", "单元二"]);
    assert.deepEqual(
      store.get("role")?.roleRun?.units.map((item) => [item.index, item.title, item.phase, item.round]),
      [[1, "单元一", "pending", 0], [2, "单元二", "pending", 0]],
    );

    store.setRoleRunProgress("role", {
      round: 1,
      activeUnit: 1,
      activeRole: "executor",
      activeTool: "Edit",
      activeMessage: "调用执行中",
      integrating: false,
    });
    const progress = store.get("role")?.roleRun;
    assert.equal(progress?.activeRole, "executor");
    assert.equal(progress?.activeUnit, 1);
    assert.equal(progress?.activeTool, "Edit");
    assert.equal(progress?.activeMessage, "调用执行中");
    assert.equal(progress?.round, 1);

    store.appendRoleMessage("role", {
      speaker: "执行 · model-x",
      text: "完成单元一",
      role: "executor",
      round: 1,
      unit: { index: 1, title: "单元一" },
    });
    const message = store.get("role")?.messages.at(-1);
    assert.equal(message?.role, "assistant");
    assert.equal(message?.speaker, "执行 · model-x");
    assert.deepEqual(message?.roleRun, {
      kind: "executor",
      round: 1,
      unit: { index: 1, title: "单元一" },
    });

    store.settleRoleUnit("role", 1, {
      phase: "running",
      round: 1,
      executorSummary: "完成单元一",
    });
    let unit = store.get("role")?.roleRun?.units[0];
    assert.equal(unit?.phase, "running");
    assert.equal(unit?.executorSummary, "完成单元一");
    store.settleRoleUnit("role", 1, { phase: "passed", round: 1, verdict: "pass", issues: "结论：PASS" });
    unit = store.get("role")?.roleRun?.units[0];
    assert.equal(unit?.phase, "passed");
    assert.equal(unit?.verdict, "pass");

    // clearActive 清掉正在调用的角色/单元/工具/进度说明。
    store.setRoleRunProgress("role", { clearActive: true });
    const cleared = store.get("role")?.roleRun;
    assert.equal(cleared?.activeRole, undefined);
    assert.equal(cleared?.activeUnit, undefined);
    assert.equal(cleared?.activeTool, undefined);
    assert.equal(cleared?.activeMessage, undefined);

    const summary = store.summary("role", true);
    assert.equal(summary.roleRun?.phase, "running");
    assert.deepEqual(summary.messages?.at(-1)?.roleRun, {
      kind: "executor",
      round: 1,
      unit: { index: 1, title: "单元一" },
    });

    const settled = store.settleRoleRun("role", { result: "success", agreed: false });
    assert.equal(settled?.roleRun?.phase, "completed");
    assert.equal(settled?.roleRun?.agreed, false);
    assert.ok(settled?.roleRun?.endedAt);
    assert.ok(settled?.workflow?.endedAt);
    assert.equal(settled?.turnActive, false);
    assert.equal(settled?.lastResult, "success");
    assert.equal(settled?.lastError, undefined);

    // 幂等：已经落定后再次调用不会覆盖。
    const again = store.settleRoleRun("role", { result: "error", error: "迟到的错误" });
    assert.equal(again?.roleRun?.phase, "completed");
    assert.equal(again?.lastResult, "success");

    await store.flush();
    const reloaded = new Store(dataDir);
    assert.equal(reloaded.get("role")?.roleRun?.phase, "completed");
    assert.equal(reloaded.get("role")?.workflow?.skill, "prl-role");
    await reloaded.flush();
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：setRoleUnits 接受结构化单元并保留旧字符串格式", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("role", "实现角色团队"));
    store.beginRoleRun("role", roleTeam, 1);
    store.setRoleUnits("role", [
      "旧格式单元",
      {
        title: "结构化单元",
        files: ["src/a.ts", "src/b.ts"],
        contract: "空值返回 400",
        acceptance: "空值用例通过",
        avoid: "不要改 src/c.ts",
      },
      { title: "  " },
    ]);
    const units = store.get("role")?.roleRun?.units;
    assert.equal(units?.length, 2);
    assert.deepEqual(units?.[0], {
      index: 1,
      title: "旧格式单元",
      phase: "pending",
      round: 0,
    });
    assert.deepEqual(units?.[1], {
      index: 2,
      title: "结构化单元",
      phase: "pending",
      round: 0,
      files: ["src/a.ts", "src/b.ts"],
      contract: "空值返回 400",
      acceptance: "空值用例通过",
      avoid: "不要改 src/c.ts",
    });
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：落盘重新加载保留单元 files/contract/acceptance/avoid", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("role", "实现角色团队"));
    store.beginRoleRun("role", roleTeam, 1);
    store.setRoleUnits("role", [{
      title: "结构化单元",
      files: ["src/a.ts", "src/b.ts"],
      contract: "空值返回 400",
      acceptance: "空值用例通过",
      avoid: "不要改 src/c.ts",
    }]);
    store.setRoleRunProgress("role", {
      activeRole: "executor",
      activeTool: "Edit",
      activeMessage: "调用执行中",
    });
    await store.flush();

    const reloaded = new Store(dataDir);
    try {
      assert.deepEqual(reloaded.get("role")?.roleRun?.units[0], {
        index: 1,
        title: "结构化单元",
        phase: "pending",
        round: 0,
        files: ["src/a.ts", "src/b.ts"],
        contract: "空值返回 400",
        acceptance: "空值用例通过",
        avoid: "不要改 src/c.ts",
      });
      // 服务重启时 running 收成 stopped，正在调用的工具和进度说明一起清掉。
      assert.equal(reloaded.get("role")?.roleRun?.activeTool, undefined);
      assert.equal(reloaded.get("role")?.roleRun?.activeMessage, undefined);
    } finally {
      await reloaded.flush().catch(() => undefined);
    }
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：settleRoleRun 和 stop 清理 activeMessage", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("role", "实现角色团队"));
    store.beginRoleRun("role", roleTeam, 1);
    store.setRoleRunProgress("role", {
      activeRole: "executor",
      activeTool: "Edit",
      activeMessage: "调用执行中",
    });
    store.settleRoleRun("role", { result: "success" });
    assert.equal(store.get("role")?.roleRun?.activeTool, undefined);
    assert.equal(store.get("role")?.roleRun?.activeMessage, undefined);

    store.beginRoleRun("role", roleTeam, 1);
    store.setRoleRunProgress("role", {
      activeRole: "executor",
      activeTool: "Edit",
      activeMessage: "调用执行中",
    });
    store.stop("role", "已停止");
    assert.equal(store.get("role")?.roleRun?.activeTool, undefined);
    assert.equal(store.get("role")?.roleRun?.activeMessage, undefined);
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：stop 把运行中的角色团队和单元一起收成已停止", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("role", "实现角色团队"));
    store.beginRoleRun("role", roleTeam, 3);
    store.setRoleUnits("role", ["单元一"]);
    store.settleRoleUnit("role", 1, { phase: "running", round: 1 });

    store.stop("role", "已停止");
    const session = store.get("role");
    assert.equal(session?.roleRun?.phase, "stopped");
    assert.equal(session?.roleRun?.error, "已停止");
    assert.equal(session?.roleRun?.units[0]?.phase, "stopped");
    assert.equal(session?.roleRun?.activeUnit, undefined);
    assert.ok(session?.roleRun?.endedAt);
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：启动恢复把 running 收成 stopped，并校验团队/单元", async () => {
  const dataDir = tempDir();
  try {
    const session = minimalSession("role");
    session.phase = "running";
    session.turnActive = true;
    session.workflow = { skill: "prl-role", startedAt: "2026-01-01T00:00:00.000Z" };
    session.roleRun = {
      phase: "running",
      team: roleTeam,
      units: [
        { index: 1, title: "单元一", phase: "running", round: 1 },
        { index: 2, title: "单元二", phase: "pending", round: 0 },
      ],
      round: 1,
      maxRounds: 3,
      activeRole: "executor",
      activeUnit: 1,
      activeTool: "Edit",
      integrating: true,
      startedAt: "2026-01-01T00:00:00.000Z",
    };
    session.updatedAt = "2026-01-01T00:02:00.000Z";
    writeSessionFile(dataDir, session);

    // 损坏的团队/单元应整段丢弃。
    const broken = minimalSession("broken");
    broken.roleRun = {
      phase: "running",
      team: { orchestrator: { providerId: "", model: "", effort: "high" } },
      units: "not-an-array",
      round: "x",
      maxRounds: -1,
    } as unknown as SessionCore["roleRun"];
    writeSessionFile(dataDir, broken);

    const store = new Store(dataDir);
    try {
      const recovered = store.get("role");
      assert.equal(recovered?.roleRun?.phase, "stopped");
      assert.equal(recovered?.roleRun?.error, "服务已重启，角色团队运行已中断");
      assert.ok(recovered?.roleRun?.endedAt);
      assert.equal(recovered?.roleRun?.activeRole, undefined);
      assert.equal(recovered?.roleRun?.activeUnit, undefined);
      assert.equal(recovered?.roleRun?.activeTool, undefined);
      assert.equal(recovered?.roleRun?.integrating, undefined);
      assert.equal(recovered?.roleRun?.units[0]?.phase, "stopped");
      assert.equal(recovered?.roleRun?.units[1]?.phase, "pending");
      assert.deepEqual(recovered?.roleRun?.team, roleTeam);
      assert.equal(recovered?.workflow?.skill, "prl-role");
      assert.equal(store.summary("role", false).roleRun?.phase, "stopped");

      // 团队缺失但其它字段合法：保留运行状态，只是没有 team。
      assert.equal(store.get("broken")?.roleRun?.phase, "stopped");
      assert.equal(store.get("broken")?.roleRun?.team, undefined);
      await store.flush();
    } finally {
      await store.flush().catch(() => undefined);
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role：列表帧裁剪单元长文本和大字段，detail 帧保留全文", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("role", "实现角色团队"));
    store.beginRoleRun("role", roleTeam, 3);
    store.setRoleUnits("role", [{
      title: "单元一",
      files: ["src/a.ts"],
      contract: "接口契约".repeat(200),
      acceptance: "验收标准".repeat(200),
      avoid: "不要改 src/b.ts",
    }]);
    const issues = "审核原文".repeat(1_500);
    const executorSummary = "执行自述".repeat(700);
    store.settleRoleUnit("role", 1, {
      phase: "running",
      round: 1,
      verdict: "changes",
      issues,
      executorSummary,
    });

    const listUnit = store.summary("role", false).roleRun?.units[0];
    assert.ok((listUnit?.issues?.length ?? 0) <= 200);
    assert.ok((listUnit?.executorSummary?.length ?? 0) <= 200);
    // 列表帧不再携带 files/contract/acceptance/avoid 这些大字段。
    assert.equal(listUnit?.files, undefined);
    assert.equal(listUnit?.contract, undefined);
    assert.equal(listUnit?.acceptance, undefined);
    assert.equal(listUnit?.avoid, undefined);
    // 裁剪不能改写 Store 里的真实状态。
    assert.equal(store.get("role")?.roleRun?.units[0]?.issues, issues);

    const detailUnit = store.summary("role", true).roleRun?.units[0];
    assert.equal(detailUnit?.issues, issues);
    assert.equal(detailUnit?.executorSummary, executorSummary);
    // 详情帧保留全文但不放大字段：files/contract/acceptance/avoid 同样剥离。
    assert.equal(detailUnit?.files, undefined);
    assert.equal(detailUnit?.contract, undefined);
    assert.equal(detailUnit?.acceptance, undefined);
    assert.equal(detailUnit?.avoid, undefined);

    // 详情切片的 summary 和仅元数据帧的 detailSummary 也保留全文、剥离大字段。
    const sliceUnit = store.detailSlice("role", 0)?.summary.roleRun?.units[0];
    assert.equal(sliceUnit?.issues, issues);
    assert.equal(sliceUnit?.files, undefined);
    const metaUnit = store.detailSummary("role").roleRun?.units[0];
    assert.equal(metaUnit?.issues, issues);
    assert.equal(metaUnit?.files, undefined);
    assert.ok((store.summary("role", false).roleRun?.units[0]?.issues?.length ?? 0) <= 200);
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl-role/discuss 切换时互相清掉对方状态，setup 的 roleRun 可被普通消息清掉", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("s1", "切换模式"));
    store.prepareDiscussion("s1");
    assert.equal(store.get("s1")?.discussion?.phase, "setup");

    // 切到角色团队：讨论状态被清掉。
    store.prepareRoleRun("s1", roleTeam);
    assert.equal(store.get("s1")?.roleRun?.phase, "setup");
    assert.equal(store.get("s1")?.discussion, undefined);

    // 切回讨论：角色团队状态被清掉。
    store.prepareDiscussion("s1");
    assert.equal(store.get("s1")?.discussion?.phase, "setup");
    assert.equal(store.get("s1")?.roleRun, undefined);

    // setup 状态下改发普通消息（previewWorkflow）：roleRun 清掉，阶段不再是 setup。
    store.prepareRoleRun("s1", roleTeam);
    store.previewWorkflow("s1", undefined, "普通消息");
    assert.equal(store.get("s1")?.roleRun, undefined);
    assert.notEqual(store.get("s1")?.phase, "setup");

    // prompt 真正被消费时（applyWorkflow）同样清掉 setup 的 roleRun。
    store.prepareRoleRun("s1", roleTeam);
    store.setWorkflow("s1", "ser");
    assert.equal(store.get("s1")?.roleRun, undefined);
    assert.equal(store.get("s1")?.workflow?.skill, "ser");

    // 改回普通对话（skill 缺省）：setup 的 roleRun 和从未开始的 prl-role workflow 一起清掉。
    store.resetDeferredWorkflows("s1");
    store.prepareRoleRun("s1", roleTeam);
    store.setWorkflow("s1", undefined);
    assert.equal(store.get("s1")?.roleRun, undefined);
    assert.equal(store.get("s1")?.workflow, undefined);

    // 已完成的 roleRun 保留展示。
    store.prepareRoleRun("s1", roleTeam);
    store.beginRoleRun("s1", roleTeam, 3);
    store.settleRoleRun("s1", { result: "success", agreed: true });
    store.previewWorkflow("s1", undefined, "普通消息");
    assert.equal(store.get("s1")?.roleRun?.phase, "completed");
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("applyRewind 清掉 setup 的 roleRun，保留已完成的", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("s1", "回滚角色团队"));
    store.prepareRoleRun("s1", roleTeam);
    store.applyRewind("s1", { messages: [], summary: "已回滚" });
    assert.equal(store.get("s1")?.roleRun, undefined);
    assert.equal(store.get("s1")?.workflow, undefined);

    // 已完成的 roleRun 回滚后仍保留展示。
    store.prepareRoleRun("s1", roleTeam);
    store.beginRoleRun("s1", roleTeam, 3);
    store.settleRoleRun("s1", { result: "success", agreed: true });
    store.applyRewind("s1", { messages: [], summary: "已回滚" });
    assert.equal(store.get("s1")?.roleRun?.phase, "completed");
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("updateRunConfig 切换接口后立即刷新 usageReport 归账", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("s1", "切换接口"));
    store.apply("s1", {
      type: "assistant",
      uuid: "a1",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "答复" }],
        usage: { input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    });
    const providers = [
      { id: "prov1", name: "服务商", pricing: { input: 2 } },
      { id: "prov2", name: "服务商二", pricing: { input: 5 } },
    ];
    const before = store.usageReport(providers);
    assert.equal(before.byProvider.find((item) => item.providerId === "prov1")?.totals.calls, 1);
    assert.equal(before.byProvider.find((item) => item.providerId === "prov2")?.totals.calls, 0);

    // 紧接着同一毫秒内切到 prov2：缓存必须失效，归账立即切到 prov2。
    store.updateRunConfig("s1", { providerId: "prov2", providerName: "服务商二", model: "m2", effort: "high" });
    const after = store.usageReport(providers);
    assert.equal(after.byProvider.find((item) => item.providerId === "prov1")?.totals.calls, 0);
    assert.equal(after.byProvider.find((item) => item.providerId === "prov2")?.totals.calls, 1);
    assert.ok(Math.abs(after.cost - 5) < 1e-9);
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});


test("load 跳过 id 缺失或与文件名不一致的会话文件，不再生成 undefined.json", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  const originalWarn = console.warn;
  console.warn = () => undefined;
  try {
    const dir = sessionsDir(dataDir);
    fs.mkdirSync(dir, { recursive: true });
    // 空对象 / id 与文件名不符：都按损坏跳过。
    fs.writeFileSync(path.join(dir, "s1.json"), "{}");
    fs.writeFileSync(path.join(dir, "s2.json"), JSON.stringify(minimalSession("other")));
    fs.writeFileSync(path.join(dir, "s3.json"), JSON.stringify(minimalSession("s3")));

    store = new Store(dataDir);
    assert.deepEqual(store.listAll().map((item) => item.id), ["s3"]);
    assert.equal(store.count(), 1);
    await store.flush();
    // 损坏文件原样保留，但不能以 undefined 为 id 多写出一份会话。
    assert.deepEqual(fs.readdirSync(dir).sort(), ["s1.json", "s2.json", "s3.json"]);
  } finally {
    console.warn = originalWarn;
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("落盘失败后自动按退避重试，无需新的变更；flush 仍会强制重试", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  const originalRename = fs.promises.rename;
  const originalError = console.error;
  let renames = 0;
  const failTarget = `${path.sep}s1.json`;
  (fs.promises as unknown as { rename: typeof fs.promises.rename }).rename = (async (
    from: fs.PathLike,
    to: fs.PathLike,
  ) => {
    if (String(to).endsWith(failTarget)) {
      renames += 1;
      if (renames <= 2) {
        const error = new Error("模拟磁盘错误") as NodeJS.ErrnoException;
        error.code = "EIO";
        throw error;
      }
    }
    return originalRename(from, to);
  }) as typeof fs.promises.rename;
  console.error = () => undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "第一问"));
    // flush 先写一次、失败后强制重试一次；两次都失败时把错误抛给调用方。
    await assert.rejects(store.flush());
    assert.equal(renames, 2);
    assert.equal(fs.existsSync(sessionFile(dataDir, "s1")), false);

    // 退避：连续失败两次后下一次要等 2s；短时间内不能立刻重试（防 ENOSPC 热循环）。
    await delay(300);
    assert.equal(renames, 2);
    assert.equal(fs.existsSync(sessionFile(dataDir, "s1")), false);

    // 没有任何新的 commit：等退避定时器自己把最新快照写下去。
    const deadline = Date.now() + 4_000;
    while (!fs.existsSync(sessionFile(dataDir, "s1")) && Date.now() < deadline) {
      await delay(50);
    }
    assert.equal(readSession(dataDir, "s1").summary, "第一问");
    assert.deepEqual(tmpFiles(sessionsDir(dataDir)), []);
  } finally {
    (fs.promises as unknown as { rename: typeof fs.promises.rename }).rename = originalRename;
    console.error = originalError;
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("落盘写临时文件后会先 fsync 再 rename", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  const originalOpen = fs.promises.open;
  const originalRename = fs.promises.rename;
  let syncedTmp: string | undefined;
  let renameSawSyncedTmp = false;
  const patchedOpen = async (
    file: fs.PathLike,
    flags: string | number,
    mode?: fs.Mode,
  ): Promise<import("node:fs/promises").FileHandle> => {
    const handle = await originalOpen(file, flags, mode);
    if (String(file).endsWith(".tmp")) {
      const originalSync = handle.sync.bind(handle);
      handle.sync = async () => {
        const result = await originalSync();
        syncedTmp = String(file);
        return result;
      };
    }
    return handle;
  };
  (fs.promises as unknown as { open: typeof patchedOpen }).open = patchedOpen;
  (fs.promises as unknown as { rename: typeof fs.promises.rename }).rename = (async (
    from: fs.PathLike,
    to: fs.PathLike,
  ) => {
    // rename 的源文件必须先被 fsync 过，否则断电可能留下空会话文件。
    if (syncedTmp !== undefined && String(from) === syncedTmp) renameSawSyncedTmp = true;
    return originalRename(from, to);
  }) as typeof fs.promises.rename;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "第一问"));
    await store.flush();
    assert.equal(syncedTmp !== undefined, true);
    assert.equal(renameSawSyncedTmp, true);
  } finally {
    (fs.promises as unknown as { open: typeof fs.promises.open }).open = originalOpen;
    (fs.promises as unknown as { rename: typeof fs.promises.rename }).rename = originalRename;
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("监听器抛错不会中断 commit 或影响其它监听器", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  const originalError = console.error;
  console.error = () => undefined;
  try {
    const current = new Store(dataDir);
    store = current;
    const events: SessionEvent[] = [];
    current.subscribe(() => {
      throw new Error("监听器失败");
    });
    current.subscribe((event) => events.push(event));

    assert.doesNotThrow(() => current.create(createInput("s1", "第一问")));
    assert.deepEqual(events.map((event) => event.id), ["s1"]);
    assert.equal(current.get("s1")?.summary, "第一问");

    assert.doesNotThrow(() => current.remove("s1"));
    assert.equal(events.length, 2);
    assert.equal(events[1]?.removed, true);
  } finally {
    console.error = originalError;
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("列表/Board 帧按结束时间裁剪，长任务和失败条目不会丢，详情保持完整", async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  const events: SessionEvent[] = [];
  store.subscribe((event) => events.push(event));
  const startTask = (
    taskId: string,
    uuid: string,
    timestamp: string,
    taskType = "local_agent",
  ): void => {
    store.apply("s1", {
      type: "system",
      subtype: "task_started",
      uuid,
      task_id: taskId,
      task_type: taskType,
      description: taskId,
      timestamp,
    });
  };
  const endTask = (
    taskId: string,
    uuid: string,
    timestamp: string,
    status = "completed",
  ): void => {
    store.apply("s1", {
      type: "system",
      subtype: "task_notification",
      uuid,
      task_id: taskId,
      status,
      summary: "结束",
      timestamp,
    });
  };
  try {
    store.create(createInput("s1", "起点"));
    // 最早启动、最后结束的长任务：数组头部，终态帧必须还能看到它。
    startTask("long", "long-start", "2026-01-01T00:00:00.000Z");
    // 很早失败的任务：按结束时间进不了最近 20 条，但 failed 不能被裁掉。
    startTask("failed", "failed-start", "2026-01-01T00:01:00.000Z");
    endTask("failed", "failed-end", "2026-01-01T00:02:00.000Z", "failed");
    for (let index = 0; index < 22; index += 1) {
      const taskId = `fast-${index}`;
      const at = new Date(Date.parse("2026-01-01T00:10:00.000Z") + index * 1_000).toISOString();
      startTask(taskId, `fast-start-${index}`, at);
      endTask(taskId, `fast-end-${index}`, at);
    }
    // 长任务最后结束（按结束时间是最新的之一）。
    endTask("long", "long-end", "2026-01-01T01:00:00.000Z");
    // 同一个 taskId 续跑：数组位置没变，但结束时间最新，必须保留。
    store.apply("s1", {
      type: "system",
      subtype: "task_started",
      uuid: "fast-rerun-start",
      task_id: "fast-0",
      task_type: "local_agent",
      description: "fast-0 再次运行",
      run_id: "run-2",
      timestamp: "2026-01-01T02:00:00.000Z",
    });
    store.apply("s1", {
      type: "system",
      subtype: "task_notification",
      uuid: "fast-rerun-end",
      task_id: "fast-0",
      run_id: "run-2",
      status: "completed",
      summary: "再次完成",
      timestamp: "2026-01-01T03:00:00.000Z",
    });

    // 详情读取（GET /api/sessions/:id、detailSummary、详情 SSE）保持完整历史。
    const detail = store.summary("s1", true);
    assert.equal(detail.subagents.length, 24);
    assert.equal(store.summary("s1").subagents.length, 24);
    assert.equal(store.detailSummary("s1").subagents.length, 24);
    assert.equal(store.detailSlice("s1", 0)?.summary.subagents.length, 24);
    assert.equal(store.get("s1")?.subagents.length, 24);

    // 列表帧：running 全留、failed 全留、其余按 endedAt 取最近 20。
    const listed = store.list()[0];
    assert.ok(listed);
    assert.equal(listed.subagents.some((item) => item.taskId === "long"), true);
    assert.equal(listed.subagents.some((item) => item.taskId === "failed"), true);
    assert.equal(listed.subagents.some((item) => item.taskId === "fast-0"), true);
    assert.equal(listed.subagents.some((item) => item.taskId === "fast-1"), false);
    assert.equal(listed.subagents.length, 21);
    // 进度计数仍按完整历史统计，不受帧裁剪影响。
    assert.equal(listed.subagentTotal, 24);

    // Board SSE 走真实 emit 路径，终态帧同样能看到长任务、续跑任务和失败条目。
    await delay(120);
    const latest = events.filter((event) => event.id === "s1").at(-1);
    assert.ok(latest);
    assert.equal(latest.subagents.some((item) => item.taskId === "long"), true);
    assert.equal(latest.subagents.some((item) => item.taskId === "failed"), true);
    assert.equal(latest.subagents.some((item) => item.taskId === "fast-0"), true);
    assert.equal(latest.subagents.some((item) => item.taskId === "fast-1"), false);

    // 后台 shell 任务不进列表/Board 帧，只带计数；详情仍完整。
    for (let index = 0; index < 25; index += 1) {
      const taskId = `bg-${index}`;
      startTask(taskId, `bg-start-${index}`, "2026-01-01T04:00:00.000Z", "local_bash");
      endTask(taskId, `bg-end-${index}`, "2026-01-01T04:00:00.000Z");
    }
    const listedWithBackground = store.list()[0];
    assert.ok(listedWithBackground);
    assert.equal(listedWithBackground.backgroundTasks, undefined);
    assert.deepEqual(listedWithBackground.backgroundTaskCounts, {
      running: 0,
      completed: 25,
      failed: 0,
      stopped: 0,
      total: 25,
    });
    assert.equal(store.detailSummary("s1").backgroundTasks?.length, 25);
  } finally {
    await store.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("删除会话会清掉挂起的退避重试", async () => {
  const dataDir = tempDir();
  const originalRename = fs.promises.rename;
  const originalError = console.error;
  console.error = () => undefined;
  (fs.promises as unknown as { rename: typeof fs.promises.rename }).rename = (async () => {
    throw new Error("模拟磁盘错误");
  }) as typeof fs.promises.rename;
  try {
    const store = new Store(dataDir);
    const internals = store as unknown as {
      retryTimers: Map<string, NodeJS.Timeout>;
      retryAttempts: Map<string, number>;
      failures: Map<string, Error>;
    };
    store.create(createInput("s1", "第一问"));
    // 等首次写入失败并排上退避重试。
    const deadline = Date.now() + 2_000;
    while (internals.retryTimers.size === 0 && Date.now() < deadline) await delay(20);
    assert.equal(internals.retryTimers.size, 1);
    assert.equal(internals.retryAttempts.get("s1"), 1);

    store.remove("s1");
    // 删除后不能留着一个迟到定时器去写已被删除的会话。
    assert.equal(internals.retryTimers.size, 0);
    assert.equal(internals.retryAttempts.size, 0);
    assert.equal(internals.failures.size, 0);
    assert.equal(fs.existsSync(sessionFile(dataDir, "s1")), false);
  } finally {
    (fs.promises as unknown as { rename: typeof fs.promises.rename }).rename = originalRename;
    console.error = originalError;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("patchWorkflow：合并 prl 状态，保留 skill/startedAt 并持久化", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "prl"));
    store.setWorkflow("s1", "prl");
    const before = store.require("s1");
    const startedAt = before.workflow!.startedAt;
    // 让 updatedAt 至少前进 1 毫秒，避免同一毫秒内看不出变更。
    await new Promise((resolve) => setTimeout(resolve, 2));

    const patched = store.patchWorkflow("s1", {
      baseCommit: "abcdef1234567890",
      prl: {
        units: { "1": ["src/login.ts", "src/login.test.ts"] },
        rounds: { "review_unit:1": 2, review_integration: 1 },
      },
    });

    assert.equal(patched?.workflow?.skill, "prl");
    assert.equal(patched?.workflow?.startedAt, startedAt);
    assert.equal(patched?.workflow?.baseCommit, "abcdef1234567890");
    assert.deepEqual(patched?.workflow?.prl, {
      units: { "1": ["src/login.ts", "src/login.test.ts"] },
      rounds: { "review_unit:1": 2, review_integration: 1 },
    });
    assert.notEqual(patched?.updatedAt, before.updatedAt);

    await store.flush();
    const reloaded = new Store(dataDir);
    const persisted = reloaded.require("s1");
    assert.equal(persisted.workflow?.startedAt, startedAt);
    assert.equal(persisted.workflow?.baseCommit, "abcdef1234567890");
    assert.deepEqual(persisted.workflow?.prl?.units, {
      "1": ["src/login.ts", "src/login.test.ts"],
    });
    assert.deepEqual(persisted.workflow?.prl?.rounds, {
      "review_unit:1": 2,
      review_integration: 1,
    });
    await reloaded.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl 协作状态：新字段 round-trip，坏数据丢弃", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "prl"));
    store.setWorkflow("s1", "prl");
    store.patchWorkflow("s1", {
      prl: {
        units: { "1": ["src/a.ts"], "2": ["src/b.ts"] },
        rounds: { "review_unit:1": 2, review_integration: 1 },
        decomposed: true,
        unitCount: 2,
        verdicts: { "1": "pass", "2": "changes" },
        stale: ["2"],
      },
    });
    await store.flush();

    const reloaded = new Store(dataDir);
    const prl = reloaded.require("s1").workflow?.prl;
    assert.deepEqual(prl, {
      units: { "1": ["src/a.ts"], "2": ["src/b.ts"] },
      rounds: { "review_unit:1": 2, review_integration: 1 },
      verdicts: { "1": "pass", "2": "changes" },
      stale: ["2"],
      unitCount: 2,
      decomposed: true,
    });
    await reloaded.flush();

    // 直接改磁盘数据，覆盖新字段的非法值：只保留合法的部分。
    const raw = readSession(dataDir, "s1");
    (raw.workflow!.prl as unknown as Record<string, unknown>) = {
      units: { "1": ["src/a.ts"] },
      decomposed: "yes",
      unitCount: 0,
      verdicts: { "1": "pass", "2": "bogus", x: "pass" },
      stale: ["1", "1", "0", "x", 2],
    };
    fs.writeFileSync(sessionFile(dataDir, "s1"), JSON.stringify(raw));
    const repaired = new Store(dataDir).require("s1").workflow?.prl;
    assert.deepEqual(repaired, {
      units: { "1": ["src/a.ts"] },
      verdicts: { "1": "pass" },
      stale: ["1"],
    });

    // 越界的 units/verdicts/stale/rounds 按 unitCount 交叉校验丢弃，保持状态自洽。
    const raw2 = readSession(dataDir, "s1");
    (raw2.workflow!.prl as unknown as Record<string, unknown>) = {
      units: { "1": ["src/a.ts"], "2": ["src/b.ts"], "99": ["src/z.ts"] },
      decomposed: true,
      unitCount: 1,
      verdicts: { "1": "pass", "2": "pass", "99": "pass" },
      rounds: {
        "review_unit:1": 2,
        "review_unit:2": 3,
        "review_unit:99": 2,
        review_integration: 1,
      },
      stale: ["1", "2", "99"],
    };
    fs.writeFileSync(sessionFile(dataDir, "s1"), JSON.stringify(raw2));
    const bounded = new Store(dataDir).require("s1").workflow?.prl;
    assert.deepEqual(bounded, {
      units: { "1": ["src/a.ts"] },
      verdicts: { "1": "pass" },
      rounds: { "review_unit:1": 2, review_integration: 1 },
      stale: ["1"],
      unitCount: 1,
      decomposed: true,
    });

    // 损坏的极大 unitCount 直接丢弃，避免门禁按 1..unitCount 逐项检查阻塞事件循环。
    const raw3 = readSession(dataDir, "s1");
    (raw3.workflow!.prl as unknown as Record<string, unknown>) = {
      units: { "1": ["src/a.ts"] },
      decomposed: true,
      unitCount: 1_000_000,
      verdicts: { "1": "pass" },
    };
    fs.writeFileSync(sessionFile(dataDir, "s1"), JSON.stringify(raw3));
    const capped = new Store(dataDir).require("s1").workflow?.prl;
    assert.deepEqual(capped, {
      units: { "1": ["src/a.ts"] },
      verdicts: { "1": "pass" },
      decomposed: true,
    });

    // summary 不下发 prl 内部状态和 baseCommit，只保留展示用的生命周期字段。
    store.patchWorkflow("s1", {
      baseCommit: "abcdef1234567890",
      prl: { units: { "1": ["src/a.ts"] }, unitCount: 1, decomposed: true },
    });
    const summary = store.summary("s1", true);
    assert.equal(summary.workflow?.skill, "prl");
    assert.ok(summary.workflow?.startedAt);
    assert.equal(summary.workflow?.prl, undefined);
    assert.equal(summary.workflow?.baseCommit, undefined);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("ser 协作状态：随 workflow.ser round-trip，prl 保持为空", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "ser"));
    store.setWorkflow("s1", "ser");
    store.patchWorkflow("s1", {
      ser: {
        units: { "1": ["src/a.ts"], "2": ["src/b.ts"] },
        verdicts: { "1": "pass", "2": "changes" },
        rounds: { "review_unit:1": 2, review_integration: 1 },
        decomposed: true,
        unitCount: 2,
        request: { text: "做 ser", extra: [{ id: "m1", text: "补一句" }] },
      },
    });
    await store.flush();

    const reloaded = new Store(dataDir);
    const workflow = reloaded.require("s1").workflow;
    assert.equal(workflow?.skill, "ser");
    assert.deepEqual(workflow?.ser, {
      units: { "1": ["src/a.ts"], "2": ["src/b.ts"] },
      rounds: { "review_unit:1": 2, review_integration: 1 },
      verdicts: { "1": "pass", "2": "changes" },
      unitCount: 2,
      decomposed: true,
      request: { text: "做 ser", extra: [{ id: "m1", text: "补一句" }] },
    });
    assert.equal(workflow?.prl, undefined);
    await reloaded.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("plan 协作状态：只保存 request 快照并跨重启恢复", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "plan"));
    store.setWorkflow("s1", "plan");
    store.patchWorkflow("s1", {
      plan: { request: { text: "规划", extra: [{ id: "e1", text: "补充" }] } },
    });
    await store.flush();

    const reloaded = new Store(dataDir);
    const workflow = reloaded.require("s1").workflow;
    assert.equal(workflow?.skill, "plan");
    assert.equal(workflow?.plan?.units, undefined);
    assert.equal(workflow?.plan?.rounds, undefined);
    assert.deepEqual(workflow?.plan, {
      request: { text: "规划", extra: [{ id: "e1", text: "补充" }] },
    });
    assert.equal(workflow?.prl, undefined);
    assert.equal(workflow?.ser, undefined);
    await reloaded.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("ser/plan 协作状态与 skill 严格同名，其它残留字段被丢弃", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "ser"));
    store.setWorkflow("s1", "ser");
    // 同一轮里三个字段都写上，模拟磁盘上残留了别的 skill 的状态。
    store.patchWorkflow("s1", {
      prl: { units: { "1": ["src/p.ts"] }, unitCount: 1, decomposed: true },
      ser: { units: { "1": ["src/s.ts"] }, unitCount: 1, decomposed: true },
      plan: { request: { text: "计划" } },
    });
    await store.flush();
    const raw = readSession(dataDir, "s1");
    assert.ok(raw.workflow?.prl);
    assert.ok(raw.workflow?.ser);
    assert.ok(raw.workflow?.plan);

    // skill 为 ser：只恢复 ser，prl/plan 残留被丢弃。
    const asSerStore = new Store(dataDir);
    const asSer = asSerStore.require("s1").workflow;
    assert.equal(asSer?.skill, "ser");
    assert.deepEqual(asSer?.ser, {
      units: { "1": ["src/s.ts"] },
      unitCount: 1,
      decomposed: true,
    });
    assert.equal(asSer?.prl, undefined);
    assert.equal(asSer?.plan, undefined);
    // 先 await flush() 把清洗后的状态写回磁盘，再执行下面的 writeFileSync；
    // 顺序保证磁盘不会被恢复时的异步落盘覆盖。
    await asSerStore.flush();

    // 改掉 skill 再加载：字段与 skill 同名才恢复，ser 残留同样被丢弃。
    raw.workflow!.skill = "plan";
    fs.writeFileSync(sessionFile(dataDir, "s1"), JSON.stringify(raw));
    const asPlanStore = new Store(dataDir);
    const asPlan = asPlanStore.require("s1").workflow;
    assert.equal(asPlan?.skill, "plan");
    assert.deepEqual(asPlan?.plan, { request: { text: "计划" } });
    assert.equal(asPlan?.ser, undefined);
    assert.equal(asPlan?.prl, undefined);
    await asPlanStore.flush();

    // 反过来，skill 为 prl 时只恢复 prl，ser/plan 残留被丢弃。
    raw.workflow!.skill = "prl";
    fs.writeFileSync(sessionFile(dataDir, "s1"), JSON.stringify(raw));
    const asPrlStore = new Store(dataDir);
    const asPrl = asPrlStore.require("s1").workflow;
    assert.equal(asPrl?.skill, "prl");
    assert.deepEqual(asPrl?.prl, {
      units: { "1": ["src/p.ts"] },
      unitCount: 1,
      decomposed: true,
    });
    assert.equal(asPrl?.ser, undefined);
    assert.equal(asPrl?.plan, undefined);
    await asPrlStore.flush();

    // 非 consult 工作流（discuss）不恢复任何协作状态，三个残留字段全丢弃。
    raw.workflow!.skill = "discuss";
    fs.writeFileSync(sessionFile(dataDir, "s1"), JSON.stringify(raw));
    const asDiscussStore = new Store(dataDir);
    const asDiscuss = asDiscussStore.require("s1").workflow;
    assert.equal(asDiscuss?.skill, "discuss");
    assert.equal(asDiscuss?.prl, undefined);
    assert.equal(asDiscuss?.ser, undefined);
    assert.equal(asDiscuss?.plan, undefined);
    await asDiscussStore.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("summary 不下发 ser/plan 内部状态", () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("ser", "ser"));
    store.setWorkflow("ser", "ser");
    store.patchWorkflow("ser", {
      ser: { units: { "1": ["src/s.ts"] }, unitCount: 1, decomposed: true, request: { text: "做" } },
    });
    const serSummary = store.summary("ser", true);
    assert.equal(serSummary.workflow?.skill, "ser");
    assert.ok(serSummary.workflow?.startedAt);
    assert.equal(serSummary.workflow?.ser, undefined);

    store.create(createInput("plan", "plan"));
    store.setWorkflow("plan", "plan");
    store.patchWorkflow("plan", { plan: { request: { text: "计划" } } });
    const planSummary = store.summary("plan", true);
    assert.equal(planSummary.workflow?.skill, "plan");
    assert.ok(planSummary.workflow?.startedAt);
    assert.equal(planSummary.workflow?.plan, undefined);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("ser 协作状态：坏数据/越界仍由恢复逻辑丢弃", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "ser"));
    store.setWorkflow("s1", "ser");
    store.patchWorkflow("s1", {
      ser: { units: { "1": ["src/a.ts"] }, unitCount: 1, decomposed: true },
    });
    await store.flush();

    // 直接改磁盘数据：非法 rounds/verdicts/allowance 键和非数字单元下标被丢弃，
    // 越界单元按 unitCount 交叉校验裁掉；request.extra 只保留合法且非空的条目
    // 并截断到上限。
    const extras = [
      { id: "empty", text: "   " },
      { id: 7, text: "坏 id" },
      ...Array.from({ length: 33 }, (_, index) => ({ id: `e${index}`, text: `补充 ${index}` })),
    ];
    const raw = readSession(dataDir, "s1");
    (raw.workflow!.ser as unknown as Record<string, unknown>) = {
      units: { "1": ["src/a.ts"], "99": ["src/z.ts"], x: ["src/x.ts"] },
      rounds: { "review_unit:1": 2, "review_unit:0": 3, bogus: 1 },
      verdicts: { "1": "pass", "99": "pass", "0": "unknown", x: "pass", "2": "bogus" },
      allowance: { "review_unit:1": 3, "review_unit:99": 5, "review_unit:0": 2, bogus: 1 },
      planCalls: 4,
      unitCount: 1,
      decomposed: true,
      request: { text: "做", extra: extras },
    };
    fs.writeFileSync(sessionFile(dataDir, "s1"), JSON.stringify(raw));

    const reloaded = new Store(dataDir);
    assert.deepEqual(reloaded.require("s1").workflow?.ser, {
      units: { "1": ["src/a.ts"] },
      rounds: { "review_unit:1": 2 },
      verdicts: { "1": "pass" },
      unitCount: 1,
      decomposed: true,
      planCalls: 4,
      allowance: { "review_unit:1": 3 },
      request: {
        text: "做",
        extra: Array.from({ length: 32 }, (_, index) => ({
          id: `e${index}`,
          text: `补充 ${index}`,
        })),
      },
    });
    await reloaded.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("patchWorkflow：没有 workflow 时不动普通对话", () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("s1", "普通对话"));
    const before = store.require("s1");
    const result = store.patchWorkflow("s1", { baseCommit: "abcdef1" });
    assert.equal(result?.workflow, undefined);
    assert.equal(store.require("s1").updatedAt, before.updatedAt);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("新的 prl 工作流丢掉上一轮的 prl 状态", () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  try {
    store.create(createInput("s1", "prl"));
    store.setWorkflow("s1", "prl");
    store.patchWorkflow("s1", {
      prl: { units: { "1": ["src/a.ts"] }, rounds: { "review_unit:1": 3 } },
    });
    assert.ok(store.require("s1").workflow?.prl);

    // 本轮结束时工作流带上 endedAt；再开始一轮 prl 会新建 workflow，不能继承旧状态。
    store.stop("s1", "测试结束");
    store.setWorkflow("s1", "prl");
    const next = store.require("s1").workflow;
    assert.equal(next?.skill, "prl");
    assert.equal(next?.prl, undefined);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("beginRoleRun：记录运行起点的 baseCommit 并持久化", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("role", "角色团队"));
    store.prepareRoleRun("role", roleTeam);
    const begun = store.beginRoleRun("role", roleTeam, 2, "abcdef1234567890");
    assert.equal(begun.workflow?.skill, "prl-role");
    assert.equal(begun.workflow?.baseCommit, "abcdef1234567890");

    await store.flush();
    const reloaded = new Store(dataDir);
    assert.equal(reloaded.require("role").workflow?.baseCommit, "abcdef1234567890");
    await reloaded.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl 协作状态：unitDeps / unitTiers / sharedFiles / fieldGuide / unitWorkspaces round-trip", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "prl"));
    store.setWorkflow("s1", "prl");
    store.patchWorkflow("s1", {
      prl: {
        decomposed: true,
        unitCount: 2,
        unitDeps: { "2": [1] },
        unitTiers: { "1": "strong / opus / high", "2": "cheap" },
        sharedFiles: ["src/shared.ts"],
        fieldGuide: "### 单元 1 · 接口\n- 决策：统一用字符串",
        unitWorkspaces: {
          "1": {
            id: "p/s/unit-1",
            cwd: "/tmp/qubius-unit-1",
            branch: "qubius/s-unit-1",
            baseCommit: "abcdef1234567890",
            startedAt: "2026-01-01T00:00:00.000Z",
            dataDir: "/tmp/qubius-data",
          },
          "2": {
            id: "p/s/unit-2",
            cwd: "/tmp/qubius-unit-2",
            branch: "qubius/s-unit-2",
            baseCommit: "abcdef1234567890",
            startedAt: "2026-01-01T00:00:00.000Z",
          },
        },
      },
    });
    await store.flush();

    const reloaded = new Store(dataDir);
    assert.deepEqual(reloaded.require("s1").workflow?.prl, {
      decomposed: true,
      unitCount: 2,
      unitDeps: { "2": [1] },
      unitTiers: { "1": "strong / opus / high", "2": "cheap" },
      sharedFiles: ["src/shared.ts"],
      fieldGuide: "### 单元 1 · 接口\n- 决策：统一用字符串",
      unitWorkspaces: {
        "1": {
          id: "p/s/unit-1",
          cwd: "/tmp/qubius-unit-1",
          branch: "qubius/s-unit-1",
          baseCommit: "abcdef1234567890",
          startedAt: "2026-01-01T00:00:00.000Z",
          dataDir: "/tmp/qubius-data",
        },
        "2": {
          id: "p/s/unit-2",
          cwd: "/tmp/qubius-unit-2",
          branch: "qubius/s-unit-2",
          baseCommit: "abcdef1234567890",
          startedAt: "2026-01-01T00:00:00.000Z",
        },
      },
    });
    await reloaded.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("swarm 协作状态：拆解 / 评审 / 合并 / fieldGuide round-trip", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "swarm"));
    store.setWorkflow("s1", "swarm");
    const swarm = {
      phase: "review" as const,
      decomposed: true,
      unitCount: 2,
      units: { "1": ["src/a.ts"], "2": ["src/b.ts"] },
      dependsOn: { "2": [1] },
      unitsMeta: { "1": { title: "A", tier: "backend" }, "2": { title: "B", dependsOn: [1] } },
      verdicts: { "1": "pass" as const, "2": "changes" as const },
      rounds: { "review_unit:1": 2, review_integration: 1 },
      merged: ["1"],
      mergeOrder: ["1"],
      mergeComplete: false,
      integrationVerdict: "unknown" as const,
      stale: ["2"],
      allowance: { "review_unit:2": 3 },
      planCalls: 2,
      request: { text: "原始需求", extra: [{ id: "m2", text: "补充要求" }] },
      endedReason: "等待修复",
      fieldGuide: "### 单元 1\n- 决策：共享接口",
    };
    store.patchWorkflow("s1", { swarm });
    await store.flush();

    const reloaded = new Store(dataDir);
    assert.equal(reloaded.require("s1").workflow?.skill, "swarm");
    assert.deepEqual(reloaded.require("s1").workflow?.swarm, swarm);
    await reloaded.flush();
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("swarm 协作状态：坏数据按 unitCount 裁剪，未知阶段丢弃", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "swarm"));
    store.setWorkflow("s1", "swarm");
    store.patchWorkflow("s1", { swarm: { decomposed: true, unitCount: 2 } });
    await store.flush();

    // 直接改写磁盘上的会话文件，模拟旧版本/损坏数据。
    const raw = readSession(dataDir, "s1");
    (raw.workflow as unknown as Record<string, unknown>).swarm = {
      phase: "unknown",
      decomposed: true,
      unitCount: 2,
      units: { "1": ["src/a.ts"], "9": ["src/x.ts"], bad: ["src/y.ts"] },
      dependsOn: { "2": [1, 2, 9, "x"], "9": [1] },
      verdicts: { "1": "pass", "9": "pass", "2": "bogus" },
      rounds: { "review_unit:1": 2, "review_unit:9": 1, "review_integration": 0 },
      merged: ["9", "1", "1"],
      mergeOrder: ["2", "1", "2", "9"],
      stale: ["2", "99"],
      allowance: { "review_unit:2": 999, "review_unit:9": 3 },
      planCalls: 3,
      fieldGuide: "x".repeat(9_000),
    };
    fs.writeFileSync(sessionFile(dataDir, "s1"), JSON.stringify(raw));

    const swarm = new Store(dataDir).require("s1").workflow?.swarm;
    assert.equal(swarm?.phase, undefined);
    assert.equal(swarm?.unitCount, 2);
    assert.deepEqual(swarm?.units, { "1": ["src/a.ts"] });
    assert.deepEqual(swarm?.dependsOn, { "2": [1] });
    assert.deepEqual(swarm?.verdicts, { "1": "pass" });
    assert.deepEqual(swarm?.rounds, { "review_unit:1": 2 });
    assert.deepEqual(swarm?.merged, ["1"]);
    // mergeOrder 保留真实合并顺序，不能被排序。
    assert.deepEqual(swarm?.mergeOrder, ["2", "1"]);
    assert.deepEqual(swarm?.stale, ["2"]);
    assert.deepEqual(swarm?.allowance, { "review_unit:2": 100 });
    assert.equal(swarm?.fieldGuide?.length, 8_000);
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("prl 协作状态：新字段坏数据被丢弃/裁剪，旧状态仍可用", async () => {
  const dataDir = tempDir();
  let store: Store | undefined;
  try {
    store = new Store(dataDir);
    store.create(createInput("s1", "prl"));
    store.setWorkflow("s1", "prl");
    store.patchWorkflow("s1", { prl: { decomposed: true, unitCount: 1 } });
    await store.flush();

    const sharedOversized = Array.from({ length: 105 }, (_, index) => `src/f${index}.ts`);
    const raw = readSession(dataDir, "s1");
    (raw.workflow!.prl as unknown as Record<string, unknown>) = {
      decomposed: true,
      unitCount: 2,
      unitDeps: { "1": [1, 2, 99, "x"], "2": [2], "3": [1], x: [1] },
      unitTiers: { "1": "a".repeat(300), "2": 42, "3": "tier", x: "y" },
      sharedFiles: [...sharedOversized, "src/f0.ts", 123, ""],
      fieldGuide: "指".repeat(9_000),
      unitWorkspaces: {
        "1": {
          id: "p/s/unit-1",
          cwd: "/tmp/u1",
          branch: "b1",
          baseCommit: "not-a-sha",
          startedAt: "t1",
        },
        "2": {
          id: "p/s/unit-2",
          cwd: "/tmp/u2",
          branch: "b2",
          baseCommit: "abcdef1",
          startedAt: "t2",
          dataDir: 5,
        },
        "3": {
          id: "p/s/unit-3",
          cwd: "/tmp/u3",
          branch: "b3",
          baseCommit: "abcdef1",
          startedAt: "t3",
        },
        x: {
          id: "p/s/unit-x",
          cwd: "/tmp/ux",
          branch: "bx",
          baseCommit: "abcdef1",
          startedAt: "tx",
        },
      },
    };
    fs.writeFileSync(sessionFile(dataDir, "s1"), JSON.stringify(raw));

    const prl = new Store(dataDir).require("s1").workflow?.prl;
    // 正向/自依赖、越界、非整数依赖都被丢弃；越界 unitDeps 键也丢弃。
    assert.equal(prl?.unitDeps, undefined);
    // 值截断到 120 字（与运行时写入一致）；非字符串和越界键丢弃。
    assert.deepEqual(prl?.unitTiers, { "1": "a".repeat(120) });
    // 最多 100 条、去重、非字符串丢弃。
    assert.equal(prl?.sharedFiles?.length, 100);
    assert.equal(prl?.sharedFiles?.[0], "src/f0.ts");
    assert.equal(prl?.sharedFiles?.[99], "src/f99.ts");
    // 共享决策按上限截断。
    assert.equal(prl?.fieldGuide?.length, 8_000);
    // baseCommit 非法、越界键、非法键丢弃；dataDir 非字符串时省略。
    assert.deepEqual(prl?.unitWorkspaces, {
      "2": {
        id: "p/s/unit-2",
        cwd: "/tmp/u2",
        branch: "b2",
        baseCommit: "abcdef1",
        startedAt: "t2",
      },
    });

    // 旧状态（只有老字段）仍按原样恢复，不被新字段的校验影响。
    const legacy = readSession(dataDir, "s1");
    (legacy.workflow!.prl as unknown as Record<string, unknown>) = {
      units: { "1": ["src/a.ts"] },
      verdicts: { "1": "pass" },
      decomposed: true,
      unitCount: 1,
    };
    fs.writeFileSync(sessionFile(dataDir, "s1"), JSON.stringify(legacy));
    assert.deepEqual(new Store(dataDir).require("s1").workflow?.prl, {
      units: { "1": ["src/a.ts"] },
      verdicts: { "1": "pass" },
      decomposed: true,
      unitCount: 1,
    });
  } finally {
    await store?.flush().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
