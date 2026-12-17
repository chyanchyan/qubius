import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { DEFAULT_LIMITS, type AppConfig } from "./config.js";
import { createAppServer, resetProjectStatusCaches } from "./http.js";
import { Runtime } from "./runtime.js";
import { ScheduleRunner, ScheduleStore } from "./schedules.js";
import type { StoredSettings } from "./settings.js";
import { Store } from "./store.js";
import type { Effort } from "./types.js";

const exec = promisify(execFile);

const GIT_IDENTITY: Record<string, string> = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

/** 新建仓库的初始提交依赖 git 身份；测试里用环境变量提供，避免依赖本机配置。 */
async function withGitIdentity<T>(fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(GIT_IDENTITY)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

interface Harness {
  url: string;
  base: string;
  dataDir: string;
  store: Store;
  runtime: Runtime;
  settings: { current: StoredSettings };
  close: () => Promise<void>;
}

async function startHarness(overrides: Partial<AppConfig> = {}): Promise<Harness> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rc-features-http-"));
  const dataDir = path.join(base, "data");
  const projectPath = path.join(base, "project");
  const gitPath = path.join(base, "git-project");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projectPath, { recursive: true });
  fs.mkdirSync(gitPath, { recursive: true });
  await exec("git", ["-C", gitPath, "init", "-q"]);
  await exec("git", ["-C", gitPath, "config", "user.email", "test@example.com"]);
  await exec("git", ["-C", gitPath, "config", "user.name", "Test"]);
  fs.writeFileSync(path.join(gitPath, "a.txt"), "hello\n");
  await exec("git", ["-C", gitPath, "add", "."]);
  await exec("git", ["-C", gitPath, "commit", "-qm", "init"]);

  const config: AppConfig = {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    maxConcurrent: 1,
    configDir: base,
    role: "primary",
    projects: [
      { id: "p1", name: "隔离", path: projectPath, permission: "acceptEdits", isolated: true },
      { id: "p2", name: "Git", path: gitPath, permission: "acceptEdits", isolated: false },
    ],
    ...overrides,
  };
  const settings = {
    current: {
      effort: "high" as Effort,
      providers: [{
        id: "prov1",
        name: "测试接口",
        baseUrl: "http://127.0.0.1:9",
        apiKey: "sk-integration-secret",
        models: ["model-x", "model-y"],
      }],
      maxConcurrent: 4,
    } satisfies StoredSettings,
  };
  const store = new Store(dataDir);
  const swarmLimits = { current: {} as Record<string, number> };
  const runtime = new Runtime(store, {
    maxConcurrent: config.maxConcurrent,
    fake: true,
    credential: () => ({ apiKey: "sk-integration-secret", baseUrl: "http://127.0.0.1:9" }),
    permission: () => "acceptEdits",
    swarmMaxUnits: (projectId) => swarmLimits.current[projectId] ?? 8,
    secrets: () => ["sk-integration-secret"],
  });
  const scheduleStore = new ScheduleStore(dataDir);
  const scheduleRunner = new ScheduleRunner({
    store: scheduleStore,
    createSession: async () => ({ id: "scheduled-session" }),
  });
  const server = createAppServer({
    config,
    store,
    runtime,
    webDist: path.join(base, "web"),
    settings,
    permissions: { current: {} },
    swarmLimits,
    repoRoot: base,
    schedules: scheduleStore,
    scheduleRunner,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    base,
    dataDir,
    store,
    runtime,
    settings,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await runtime.shutdown().catch(() => undefined);
      await store.flush().catch(() => undefined);
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}

async function call<T = Record<string, unknown>>(
  harness: Harness,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const response = await fetch(`${harness.url}${pathname}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const data = text ? JSON.parse(text) as T : {} as T;
  return { status: response.status, data };
}

async function createSession(harness: Harness, projectId: string, prompt: string): Promise<string> {
  const { status, data } = await call<{ session: { id: string } }>(harness, "POST", `/api/projects/${projectId}/sessions`, {
    prompt,
    providerId: "prov1",
    model: "model-x",
    effort: "high",
  });
  assert.equal(status, 201);
  return data.session.id;
}

async function waitFor<T>(read: () => Promise<T>, ok: (value: T) => boolean, timeout = 3000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() - start > timeout) throw new Error("等待状态超时");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("全局列表、改名置顶、搜索和非法输入", async () => {
  const harness = await startHarness();
  try {
    const id = await createSession(harness, "p1", "第一条");
    const list = await call<{ sessions: Array<{ id: string; queue?: unknown[] }> }>(harness, "GET", "/api/sessions");
    assert.equal(list.status, 200);
    assert.equal(list.data.sessions.length, 1);
    assert.deepEqual(list.data.sessions[0]?.queue, []);

    const patched = await call<{ session: { title: string; pinned: boolean } }>(harness, "PATCH", `/api/sessions/${id}`, {
      title: "新标题",
      pinned: true,
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.data.session.title, "新标题");
    assert.equal(patched.data.session.pinned, true);

    const found = await call<{ sessions: Array<{ id: string }> }>(harness, "GET", "/api/sessions?q=%E6%96%B0%E6%A0%87%E9%A2%98");
    assert.deepEqual(found.data.sessions.map((item) => item.id), [id]);

    const invalid = await call(harness, "PATCH", `/api/sessions/${id}`, { pinned: "yes" });
    assert.equal(invalid.status, 400);
  } finally {
    await harness.close();
  }
});

test("会话可以设置/清除执行模型，agy 也可以当执行模型", async () => {
  const harness = await startHarness();
  try {
    harness.settings.current.providers.push({
      id: "agy1",
      name: "Antigravity",
      kind: "agy",
      baseUrl: "",
      apiKey: "",
      models: ["gemini-4-neon-high"],
    });
    // 新建会话时就可以带执行模型；读取时服务端补全接口名称。
    const created = await call<{
      session: { executor?: { providerId: string; providerName: string; model: string } };
    }>(harness, "POST", "/api/projects/p1/sessions", {
      prompt: "首轮带执行模型",
      providerId: "prov1",
      model: "model-x",
      effort: "high",
      executor: { providerId: "prov1", model: "model-y" },
    });
    assert.equal(created.status, 201);
    assert.deepEqual(created.data.session.executor, {
      providerId: "prov1",
      providerName: "测试接口",
      model: "model-y",
    });

    const id = await createSession(harness, "p1", "需要执行模型");

    // agy 走本机 CLI agent 模式，不需要 API key，可以作为执行模型。
    const agyExecutor = await call<{
      session: { executor?: { providerId: string; providerName: string; model: string } };
    }>(harness, "PATCH", `/api/sessions/${id}`, {
      executor: { providerId: "agy1", model: "gemini-4-neon-high" },
    });
    assert.equal(agyExecutor.status, 200);
    assert.deepEqual(agyExecutor.data.session.executor, {
      providerId: "agy1",
      providerName: "Antigravity",
      model: "gemini-4-neon-high",
    });

    const set = await call<{
      session: { executor?: { providerId: string; providerName: string; model: string } };
    }>(harness, "PATCH", `/api/sessions/${id}`, {
      executor: { providerId: "prov1", model: "model-y" },
    });
    assert.equal(set.status, 200);
    assert.deepEqual(set.data.session.executor, {
      providerId: "prov1",
      providerName: "测试接口",
      model: "model-y",
    });

    // 组合请求里任一字段非法时整单拒绝，不能留下半截更新。
    const beforeTitle = (await call<{ session: { title: string } }>(
      harness, "GET", `/api/sessions/${id}`,
    )).data.session.title;
    const partial = await call(harness, "PATCH", `/api/sessions/${id}`, {
      title: "不应保存的标题",
      executor: { providerId: "missing", model: "model-x" },
    });
    assert.equal(partial.status, 400);
    const afterTitle = (await call<{ session: { title: string } }>(
      harness, "GET", `/api/sessions/${id}`,
    )).data.session.title;
    assert.equal(afterTitle, beforeTitle);

    // 接口必须存在。
    const badProvider = await call(harness, "PATCH", `/api/sessions/${id}`, {
      executor: { providerId: "missing", model: "model-x" },
    });
    assert.equal(badProvider.status, 400);
    // 模型必须在所选接口的模型列表里。
    const badModel = await call(harness, "PATCH", `/api/sessions/${id}`, {
      executor: { providerId: "prov1", model: "not-a-model" },
    });
    assert.equal(badModel.status, 400);
    // 校验失败不覆盖已设置的执行模型。
    const stillSet = await call<{ session: { executor?: { model: string } } }>(
      harness, "GET", `/api/sessions/${id}`,
    );
    assert.equal(stillSet.data.session.executor?.model, "model-y");

    const cleared = await call<{ session: { executor?: unknown } }>(
      harness, "PATCH", `/api/sessions/${id}`, { executor: null },
    );
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.session.executor, undefined);
  } finally {
    await harness.close();
  }
});

test("会话可以设置主模型评审级别，非法值被拒绝", async () => {
  const harness = await startHarness();
  try {
    const created = await call<{ session: { reviewLevel?: string } }>(
      harness,
      "POST",
      "/api/projects/p1/sessions",
      {
        prompt: "逐动作评审",
        providerId: "prov1",
        model: "model-x",
        effort: "high",
        reviewLevel: "key",
      },
    );
    assert.equal(created.status, 201);
    assert.equal(created.data.session.reviewLevel, "key");

    const id = await createSession(harness, "p1", "切换评审级别");
    const set = await call<{ session: { reviewLevel?: string } }>(
      harness,
      "PATCH",
      `/api/sessions/${id}`,
      { reviewLevel: "all" },
    );
    assert.equal(set.status, 200);
    assert.equal(set.data.session.reviewLevel, "all");

    const invalid = await call<{ error?: string }>(harness, "PATCH", `/api/sessions/${id}`, {
      reviewLevel: "everything",
    });
    assert.equal(invalid.status, 400);
    assert.match(invalid.data.error ?? "", /off、key 或 all/);

    // 关闭评审后服务端仍显式返回 off，不会残留旧级别。
    const off = await call<{ session: { reviewLevel?: string } }>(
      harness,
      "PATCH",
      `/api/sessions/${id}`,
      { reviewLevel: "off" },
    );
    assert.equal(off.status, 200);
    assert.equal(off.data.session.reviewLevel, "off");
  } finally {
    await harness.close();
  }
});

test("新建会话的初始标题取自用户首条消息原文", async () => {
  const harness = await startHarness();
  try {
    const { status, data } = await call<{ session: { title: string } }>(
      harness,
      "POST",
      "/api/projects/p1/sessions",
      { prompt: "修一下登录超时\n顺便补测试", providerId: "prov1", model: "model-x", effort: "high" },
    );
    assert.equal(status, 201);
    assert.equal(data.session.title, "修一下登录超时");
  } finally {
    await harness.close();
  }
});

test("排队消息可见，撤回最后一条后不再停在排队；正在跑的会话不受影响", async () => {
  const harness = await startHarness();
  try {
    const running = await createSession(harness, "p1", "慢任务");
    const queued = await createSession(harness, "p1", "排队任务");
    const before = await call<{ session: { phase: string; queue: Array<{ id: string; text: string }> } }>(
      harness,
      "GET",
      `/api/sessions/${queued}`,
    );
    assert.equal(before.data.session.phase, "queued");
    assert.equal(before.data.session.queue.length, 1);
    const promptId = before.data.session.queue[0]?.id;
    assert.ok(promptId);

    const cancelled = await call<{ session: { phase: string; queue: unknown[] } }>(
      harness,
      "DELETE",
      `/api/sessions/${queued}/queue/${promptId}`,
      {},
    );
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.data.session.phase, "stopped");
    assert.deepEqual(cancelled.data.session.queue, []);

    await waitFor(
      () => call<{ session: { phase: string } }>(harness, "GET", `/api/sessions/${running}`),
      (value) => value.data.session.phase !== "running",
    );
  } finally {
    await harness.close();
  }
});

test("排队消息支持查看、编辑、现在发送和删除", async () => {
  const harness = await startHarness();
  type QueueSnapshot = {
    session: { queue: Array<{ id: string; text: string; interjecting?: boolean }> };
  };
  const entryOf = (snapshot: QueueSnapshot, prefix: string) =>
    snapshot.session.queue.find((item) => item.text.startsWith(prefix));
  try {
    const id = await createSession(harness, "p1", "慢慢来");
    await waitFor(
      () => call<{ session: { phase: string } }>(harness, "GET", `/api/sessions/${id}`),
      (value) => value.data.session.phase === "running",
    );
    /* 排几条慢消息占住会话：每条假轮 1200ms，后面的测试消息排在它们之后，
       不会被轮末释放吃掉，断言不再依赖精确的墙钟窗口。 */
    for (let index = 0; index < 6; index += 1) {
      await call(harness, "POST", `/api/sessions/${id}/messages`, { prompt: "慢慢来" });
    }
    // 超过快照截断长度、带换行的正文：GET 必须返回完整内容，编辑不能丢字。
    const longText = `第一行\n${"长".repeat(300)}`;
    const first = await call<QueueSnapshot>(
      harness,
      "POST",
      `/api/sessions/${id}/messages`,
      { prompt: longText },
    );
    assert.equal(first.status, 200);
    const firstId = entryOf(first.data, "第一行")?.id;
    assert.ok(firstId);
    // 队列快照里的 text 只用于列表预览，会截断。
    assert.ok((entryOf(first.data, "第一行")?.text.length ?? 0) < longText.length);

    // 插话参数照常接受；折叠进当前轮由 SDK 决定，但快照里要标出「已放行」。
    const interjected = await call<QueueSnapshot>(
      harness,
      "POST",
      `/api/sessions/${id}/messages`,
      { prompt: "第二句话", interject: true },
    );
    assert.equal(interjected.status, 200);
    assert.equal(entryOf(interjected.data, "第一行")?.interjecting, undefined);
    assert.equal(entryOf(interjected.data, "第二句话")?.interjecting, true);

    // 再排一条用于「现在发送」，避开可能很快被取走的插话消息。
    const third = await call<QueueSnapshot>(
      harness,
      "POST",
      `/api/sessions/${id}/messages`,
      { prompt: "第三条排队" },
    );
    const thirdId = entryOf(third.data, "第三条排队")?.id;
    assert.ok(thirdId);

    // GET 返回完整正文，供编辑框回填。
    const detail = await call<{ entry: { text: string } }>(
      harness,
      "GET",
      `/api/sessions/${id}/queue/${firstId}`,
    );
    assert.equal(detail.status, 200);
    assert.equal(detail.data.entry.text, longText);

    const edited = await call<QueueSnapshot>(
      harness,
      "PATCH",
      `/api/sessions/${id}/queue/${firstId}`,
      { text: "改过的排队" },
    );
    assert.equal(edited.status, 200);
    assert.equal(entryOf(edited.data, "改过的排队")?.id, firstId);
    // 排队期间消息只存在于队列里，编辑不会提前写进对话记录。
    assert.ok(!harness.store.get(id)?.messages.some((item) => item.text === "改过的排队"));
    assert.ok(!harness.store.get(id)?.messages.some((item) => item.text === longText));

    const sentNow = await call<QueueSnapshot>(
      harness,
      "POST",
      `/api/sessions/${id}/queue/${thirdId}/send`,
    );
    assert.equal(sentNow.status, 200);

    // 删除只从队列移除；它本来就还没写进对话记录。
    const removed = await call<QueueSnapshot>(
      harness,
      "DELETE",
      `/api/sessions/${id}/queue/${firstId}`,
      {},
    );
    assert.equal(removed.status, 200);
    assert.ok(!removed.data.session.queue.some((item) => item.id === firstId));
    assert.ok(!harness.store.get(id)?.messages.some((item) => item.text === "改过的排队"));

    // 已经删掉/开始执行的消息不能再操作。
    const again = await call(harness, "DELETE", `/api/sessions/${id}/queue/${firstId}`, {});
    assert.equal(again.status, 404);
    const missing = await call(harness, "PATCH", `/api/sessions/${id}/queue/${firstId}`, { text: "x" });
    assert.equal(missing.status, 404);
  } finally {
    await harness.close();
  }
});

test("切换模型和 effort 后下一条消息继续执行而不是失败", async () => {
  const harness = await startHarness();
  try {
    const id = await createSession(harness, "p1", "第一轮");
    await waitFor(
      () => call<{ session: { phase: string } }>(harness, "GET", `/api/sessions/${id}`),
      (value) => value.data.session.phase !== "running" && value.data.session.phase !== "queued",
    );
    const patched = await call(harness, "PATCH", `/api/sessions/${id}`, {
      model: "model-y",
      effort: "low",
    });
    assert.equal(patched.status, 200);

    const sent = await call(harness, "POST", `/api/sessions/${id}/messages`, { prompt: "第二轮" });
    assert.equal(sent.status, 200);
    const final = await waitFor(
      () => call<{ session: { phase: string } }>(harness, "GET", `/api/sessions/${id}`),
      (value) => ["completed", "failed", "stopped"].includes(value.data.session.phase),
    );
    assert.equal(final.data.session.phase, "completed");
  } finally {
    await harness.close();
  }
});

test("用量接口返回总量和按接口分组", async () => {
  const harness = await startHarness();
  try {
    await createSession(harness, "p1", "统计");
    const usage = await call<{
      totals: { calls: number; input: number };
      byProvider: Array<{ providerId: string; providerName: string }>;
    }>(harness, "GET", "/api/usage");
    assert.equal(usage.status, 200);
    assert.equal(usage.data.totals.calls, 0);
    assert.equal(usage.data.byProvider[0]?.providerId, "prov1");
    assert.equal(usage.data.byProvider[0]?.providerName, "测试接口");
  } finally {
    await harness.close();
  }
});

test("定时任务可以创建、停用、立即运行和删除", async () => {
  const harness = await startHarness();
  try {
    const created = await call<{ schedule: { id: string; enabled: boolean } }>(harness, "POST", "/api/projects/p1/schedules", {
      prompt: "定时任务",
      providerId: "prov1",
      model: "model-x",
      effort: "high",
      intervalMinutes: 5,
    });
    assert.equal(created.status, 201);
    assert.equal(created.data.schedule.enabled, true);
    const id = created.data.schedule.id;

    const run = await call<{ ok: boolean; sessionId?: string }>(harness, "POST", `/api/projects/p1/schedules/${id}/run`, {});
    assert.equal(run.status, 200);
    assert.equal(run.data.sessionId, "scheduled-session");

    const disabled = await call<{ schedule: { enabled: boolean } }>(harness, "PATCH", `/api/projects/p1/schedules/${id}`, {
      enabled: false,
    });
    assert.equal(disabled.data.schedule.enabled, false);
    const runDisabled = await call(harness, "POST", `/api/projects/p1/schedules/${id}/run`, {});
    assert.equal(runDisabled.status, 400);

    const removed = await call(harness, "DELETE", `/api/projects/p1/schedules/${id}`, {});
    assert.equal(removed.status, 200);
    const list = await call<{ schedules: unknown[] }>(harness, "GET", "/api/projects/p1/schedules");
    assert.deepEqual(list.data.schedules, []);
  } finally {
    await harness.close();
  }
});

test("定时任务支持 cron、时区、跳过和运行历史", async () => {
  const harness = await startHarness();
  try {
    const created = await call<{
      schedule: {
        id: string;
        cron?: string;
        cronTimezone?: string;
        nextRunAt: string;
        history: unknown[];
        skipIfRunning?: boolean;
        autoPauseAfter?: number;
      };
    }>(harness, "POST", "/api/projects/p1/schedules", {
      prompt: "cron 任务",
      providerId: "prov1",
      model: "model-x",
      effort: "high",
      cron: "*/5 * * * *",
      cronTimezone: "UTC",
      skipIfRunning: true,
      autoPauseAfter: 3,
    });
    assert.equal(created.status, 201);
    assert.equal(created.data.schedule.cron, "*/5 * * * *");
    assert.equal(created.data.schedule.cronTimezone, "UTC");
    assert.equal(created.data.schedule.skipIfRunning, true);
    assert.equal(created.data.schedule.autoPauseAfter, 3);
    assert.deepEqual(created.data.schedule.history, []);
    assert.ok(Date.parse(created.data.schedule.nextRunAt) > Date.now());

    // 列表响应带上服务器自身时区，供前端把 local 预览算成服务器本地时间。
    const listed = await call<{ schedules: unknown[]; timeZone?: string }>(
      harness,
      "GET",
      "/api/projects/p1/schedules",
    );
    assert.equal(listed.status, 200);
    assert.equal(typeof listed.data.timeZone, "string");
    assert.ok((listed.data.timeZone ?? "").length > 0);

    const id = created.data.schedule.id;
    const run = await call(harness, "POST", `/api/projects/p1/schedules/${id}/run`, {});
    assert.equal(run.status, 200);

    const patched = await call<{
      schedule: {
        skipIfRunning: boolean;
        autoPauseAfter: number;
        history: Array<{ ok: boolean; sessionId?: string }>;
      };
    }>(harness, "PATCH", `/api/projects/p1/schedules/${id}`, {
      skipIfRunning: false,
      autoPauseAfter: 5,
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.data.schedule.skipIfRunning, false);
    assert.equal(patched.data.schedule.autoPauseAfter, 5);
    assert.equal(patched.data.schedule.history.length, 1);
    assert.equal(patched.data.schedule.history[0]!.ok, true);
    assert.equal(patched.data.schedule.history[0]!.sessionId, "scheduled-session");

    // 切回固定间隔：cron 和时区一起清掉。
    const cleared = await call<{ schedule: { cron?: string; cronTimezone?: string; intervalMinutes?: number } }>(
      harness,
      "PATCH",
      `/api/projects/p1/schedules/${id}`,
      { cron: null, intervalMinutes: 30 },
    );
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.schedule.cron, undefined);
    assert.equal(cleared.data.schedule.cronTimezone, undefined);
    assert.equal(cleared.data.schedule.intervalMinutes, 30);

    const invalid = await call(harness, "POST", "/api/projects/p1/schedules", {
      prompt: "坏 cron",
      providerId: "prov1",
      model: "model-x",
      effort: "high",
      cron: "60 * * * *",
    });
    assert.equal(invalid.status, 400);
    const neither = await call(harness, "POST", "/api/projects/p1/schedules", {
      prompt: "没有触发器",
      providerId: "prov1",
      model: "model-x",
      effort: "high",
    });
    assert.equal(neither.status, 400);
  } finally {
    await harness.close();
  }
});

test("定时任务接口的非法 JSON 仍然返回 400", async () => {
  const harness = await startHarness();
  try {
    const response = await fetch(`${harness.url}/api/projects/p1/schedules`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{不是 JSON",
    });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /请求不是 JSON/);
  } finally {
    await harness.close();
  }
});

test("接口测试失败时不回显密钥", async () => {
  // 这个用例故意用本机假上游验证脱敏；必须显式放行内网，不能放宽生产默认值。
  const previousAllowPrivate = process.env.QUBIUS_UPSTREAM_ALLOW_PRIVATE;
  process.env.QUBIUS_UPSTREAM_ALLOW_PRIVATE = "1";
  try {
    const harness = await startHarness();
    const fake = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Incorrect API key provided: sk-integration-secret" }));
      });
    });
    await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
    const port = (fake.address() as AddressInfo).port;
    try {
      harness.settings.current = {
        effort: "high",
        maxConcurrent: 4,
        providers: [{
          id: "prov1",
          name: "测试接口",
          baseUrl: `http://127.0.0.1:${port}`,
          apiKey: "sk-integration-secret",
          models: ["model-x"],
        }],
      };
      const result = await call<{ ok: boolean; detail: string }>(harness, "POST", "/api/settings/test", {
        providerId: "prov1",
      });
      assert.equal(result.status, 200);
      assert.equal(result.data.ok, false);
      assert.ok(!result.data.detail.includes("sk-integration-secret"));
      assert.ok(result.data.detail.includes("***"));
    } finally {
      await new Promise<void>((resolve) => fake.close(() => resolve()));
      await harness.close();
    }
  } finally {
    if (previousAllowPrivate === undefined) delete process.env.QUBIUS_UPSTREAM_ALLOW_PRIVATE;
    else process.env.QUBIUS_UPSTREAM_ALLOW_PRIVATE = previousAllowPrivate;
  }
});

test("余额接口区分不支持、缺少密钥和配置不存在", async () => {
  const harness = await startHarness();
  try {
    harness.settings.current = {
      effort: "high",
      maxConcurrent: 4,
      providers: [
        {
          id: "gemini",
          name: "Gemini",
          kind: "gemini",
          baseUrl: "https://generativelanguage.googleapis.com",
          apiKey: "gemini-key",
          models: ["gemini-2.5-pro"],
        },
        {
          id: "deepseek",
          name: "DeepSeek",
          baseUrl: "https://api.deepseek.com/anthropic",
          apiKey: "",
          models: ["deepseek-flash"],
        },
      ],
    };
    const gemini = await call<{ ok: boolean; supported: boolean; detail: string }>(
      harness,
      "POST",
      "/api/settings/balance",
      { providerId: "gemini" },
    );
    assert.equal(gemini.status, 200);
    assert.equal(gemini.data.ok, false);
    assert.equal(gemini.data.supported, false);
    assert.match(gemini.data.detail, /Gemini/);

    const noKey = await call<{ ok: boolean; supported: boolean; detail: string }>(
      harness,
      "POST",
      "/api/settings/balance",
      { providerId: "deepseek" },
    );
    assert.equal(noKey.status, 200);
    assert.equal(noKey.data.ok, false);
    assert.equal(noKey.data.supported, true);
    assert.match(noKey.data.detail, /API key/);

    const missing = await call(harness, "POST", "/api/settings/balance", { providerId: "nope" });
    assert.equal(missing.status, 404);
  } finally {
    await harness.close();
  }
});

test("PUT /api/settings 保存并发上限，非法值返回 400", async () => {
  const harness = await startHarness();
  try {
    const saved = await call<{ maxConcurrent: number }>(harness, "PUT", "/api/settings", {
      maxConcurrent: 6,
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.maxConcurrent, 6);
    assert.equal(harness.settings.current.maxConcurrent, 6);

    const tooLarge = await call(harness, "PUT", "/api/settings", { maxConcurrent: 257 });
    assert.equal(tooLarge.status, 400);
    assert.match(String(tooLarge.data.error), /并发上限/);
    assert.equal(harness.settings.current.maxConcurrent, 6);
  } finally {
    await harness.close();
  }
});

test("GET/PUT /api/settings 不回传明文密钥，只标记是否已配置", async () => {
  const harness = await startHarness();
  const secret = "sk-integration-secret";
  try {
    const got = await call<{
      providers: Array<{ apiKey: string; hasApiKey: boolean }>;
    }>(harness, "GET", "/api/settings");
    assert.equal(got.status, 200);
    assert.equal(JSON.stringify(got.data).includes(secret), false);
    assert.equal(got.data.providers[0]?.apiKey, "");
    assert.equal(got.data.providers[0]?.hasApiKey, true);

    // 设置页提交时留空表示沿用旧密钥；响应也不回传明文。
    const provider = harness.settings.current.providers[0]!;
    const saved = await call<{
      providers: Array<{ apiKey: string; hasApiKey: boolean; name: string }>;
    }>(harness, "PUT", "/api/settings", {
      providers: [{
        id: provider.id,
        name: "测试接口-改名",
        kind: "anthropic",
        baseUrl: provider.baseUrl,
        models: [...provider.models],
      }],
    });
    assert.equal(saved.status, 200);
    assert.equal(JSON.stringify(saved.data).includes(secret), false);
    assert.equal(saved.data.providers[0]?.apiKey, "");
    assert.equal(saved.data.providers[0]?.hasApiKey, true);
    assert.equal(saved.data.providers[0]?.name, "测试接口-改名");
    // 内部仍保留旧密钥，供真实请求使用。
    assert.equal(harness.settings.current.providers[0]?.apiKey, secret);
  } finally {
    await harness.close();
  }
});

test("PUT /api/settings 保存确认超时、限制和归档保留天数，非法值返回 400", async () => {
  const harness = await startHarness();
  try {
    const saved = await call<{
      approvalTimeoutMinutes: number;
      limits: { historyPage: number; transcriptMessages: number };
      archiveRetentionDays: number;
    }>(harness, "PUT", "/api/settings", {
      approvalTimeoutMinutes: 0,
      limits: { historyPage: 321, transcriptMessages: 6_000 },
      archiveRetentionDays: 7,
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.approvalTimeoutMinutes, 0);
    assert.equal(saved.data.limits.historyPage, 321);
    assert.equal(saved.data.limits.transcriptMessages, 6_000);
    assert.equal(saved.data.archiveRetentionDays, 7);
    assert.equal(harness.settings.current.approvalTimeoutMinutes, 0);
    assert.equal(harness.settings.current.limits?.historyPage, 321);
    assert.equal(harness.settings.current.archiveRetentionDays, 7);

    const invalid = await call(harness, "PUT", "/api/settings", { approvalTimeoutMinutes: 1441 });
    assert.equal(invalid.status, 400);
    assert.match(String(invalid.data.error), /确认超时/);
    // 非法请求不能改掉已保存的值。
    assert.equal(harness.settings.current.approvalTimeoutMinutes, 0);
  } finally {
    await harness.close();
  }
});

test("PUT /api/settings 写盘失败时不改内存设置", async () => {
  const harness = await startHarness();
  try {
    // 用目录占住 settings.json，让原子写入的 rename 失败。
    fs.mkdirSync(path.join(harness.base, "settings.json"));
    const failed = await call<{ error: string }>(harness, "PUT", "/api/settings", { maxConcurrent: 9 });
    assert.equal(failed.status, 500);
    // 内存和对外视图都必须还是旧值，不能出现“响应失败但设置已生效”。
    assert.equal(harness.settings.current.maxConcurrent, 4);
    const after = await call<{ maxConcurrent: number }>(harness, "GET", "/api/settings");
    assert.equal(after.status, 200);
    assert.equal(after.data.maxConcurrent, 4);
  } finally {
    await harness.close();
  }
});

test("新增项目时展开 ~ 路径，不把 ~ 当成配置目录下的名字", async () => {
  const harness = await startHarness();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rc-project-home-"));
  const repo = path.join(home, "code", "app");
  fs.mkdirSync(repo, { recursive: true });
  await exec("git", ["-C", repo, "init", "-q"]);
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const created = await call<{ project: { path: string } }>(harness, "POST", "/api/projects", {
      id: "tilde-project",
      name: "波浪号项目",
      path: "~/code/app",
    });
    assert.equal(created.status, 201);
    assert.equal(created.data.project.path, repo);
    // 不能顺着字面量建出 <configDir>/~/code/app。
    assert.equal(fs.existsSync(path.join(harness.base, "~")), false);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
    await harness.close();
  }
});

test("新增项目/新建仓库拒绝 ~user 写法，不会建出字面量目录", async () => {
  const harness = await startHarness();
  try {
    const rejected = await call(harness, "POST", "/api/projects", {
      id: "tilde-user",
      name: "波浪号用户",
      path: "~other/repo",
    });
    assert.equal(rejected.status, 400);
    assert.match(String(rejected.data.error), /~user/);

    const parentRejected = await call(harness, "POST", "/api/projects/new", {
      name: "tilde",
      parent: "~other/repos",
    });
    assert.equal(parentRejected.status, 400);
    assert.match(String(parentRejected.data.error), /~user/);
    assert.equal(fs.existsSync(path.join(harness.base, "~other")), false);
  } finally {
    await harness.close();
  }
});

test("新建仓库的母目录支持 ~ 展开", async () => {
  await withGitIdentity(async () => {
    const harness = await startHarness();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "rc-newrepo-home-"));
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    // 新建仓库要求母目录已存在（与 resolveNewRepoPath 的约束一致）。
    fs.mkdirSync(path.join(home, "repos"));
    try {
      const created = await call<{ project: { path: string } }>(
        harness,
        "POST",
        "/api/projects/new",
        { name: "Tilde Repo", parent: "~/repos" },
      );
      assert.equal(created.status, 201);
      assert.equal(created.data.project.path, path.join(home, "repos", "Tilde Repo"));
      assert.ok(fs.existsSync(path.join(home, "repos", "Tilde Repo", ".git")));
      assert.equal(fs.existsSync(path.join(harness.base, "~")), false);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      fs.rmSync(home, { recursive: true, force: true });
      await harness.close();
    }
  });
});

test("requestBodyBytes 配置生效：超过上限的 JSON 请求返回 413", async () => {
  const harness = await startHarness({
    limits: { ...DEFAULT_LIMITS, requestBodyBytes: 512 },
  });
  try {
    const tooLarge = await call(harness, "PUT", "/api/projects/p1", {
      permission: "x".repeat(4_000),
    });
    assert.equal(tooLarge.status, 413);
    assert.match(String(tooLarge.data.error), /请求过大/);

    // 未超限的请求仍能通过请求体检查，进入正常校验分支。
    const small = await call(harness, "PUT", "/api/projects/p1", { permission: "acceptEdits" });
    assert.equal(small.status, 200);
  } finally {
    await harness.close();
  }
});

test("修改项目授权级别后立即按新级别重评等待中的确认", async () => {
  const harness = await startHarness();
  const calls: string[] = [];
  const original = harness.runtime.recheckProjectPermissions.bind(harness.runtime);
  harness.runtime.recheckProjectPermissions = (projectId: string) => {
    calls.push(projectId);
    original(projectId);
  };
  try {
    const saved = await call<{ project: { permission: string } }>(
      harness,
      "PUT",
      "/api/projects/p1",
      { permission: "default" },
    );
    assert.equal(saved.status, 200);
    assert.equal(saved.data.project.permission, "default");
    assert.deepEqual(calls, ["p1"]);
  } finally {
    await harness.close();
  }
});

test("运行期添加 git 仓库：立即生效并写入 projects.yaml", async () => {
  const harness = await startHarness();
  try {
    const repo = path.join(harness.base, "runtime-repo");
    fs.mkdirSync(repo);
    await exec("git", ["-C", repo, "init", "-q"]);
    const created = await call<{ project: { id: string; git: boolean; available: boolean } }>(
      harness,
      "POST",
      "/api/projects",
      { id: "runtime", name: "运行时", path: repo },
    );
    assert.equal(created.status, 201);
    assert.equal(created.data.project.id, "runtime");
    assert.equal(created.data.project.git, true);
    assert.equal(created.data.project.available, true);

    const list = await call<{ projects: Array<{ id: string }> }>(harness, "GET", "/api/projects");
    assert.ok(list.data.projects.some((project) => project.id === "runtime"));

    const text = fs.readFileSync(path.join(harness.base, "projects.yaml"), "utf8");
    assert.match(text, /^  - id: 'runtime'$/m);
    assert.match(text, /^    path: '.*runtime-repo'$/m);
  } finally {
    await harness.close();
  }
});

test("GET /api/projects/browse 可以浏览任意目录，项目根目录只作快捷入口", async () => {
  const harness = await startHarness();
  try {
    const allowed = path.join(harness.base, "allowed");
    fs.mkdirSync(path.join(allowed, "sub"), { recursive: true });
    // 设置页保存的 projectRoots 出现在快捷入口里，但不再限制浏览范围。
    harness.settings.current.projectRoots = [allowed];

    const inside = await call<{
      path: string;
      shortcuts: Array<{ path: string; exists: boolean }>;
      entries: Array<{ name: string; path: string }>;
    }>(
      harness,
      "GET",
      `/api/projects/browse?path=${encodeURIComponent(allowed)}`,
    );
    assert.equal(inside.status, 200);
    assert.equal(inside.data.path, fs.realpathSync.native(allowed));
    assert.deepEqual(inside.data.entries.map((entry) => entry.name), ["sub"]);
    assert.deepEqual(inside.data.shortcuts[0], { path: allowed, name: "allowed", exists: true });

    // 允许根目录之外也能浏览；是否允许新增项目仍由 POST /api/projects 校验。
    const outside = await call<{ path: string }>(
      harness,
      "GET",
      `/api/projects/browse?path=${encodeURIComponent(harness.base)}`,
    );
    assert.equal(outside.status, 200);
    assert.equal(outside.data.path, fs.realpathSync.native(harness.base));

    const missing = await call(
      harness,
      "GET",
      `/api/projects/browse?path=${encodeURIComponent(path.join(allowed, "missing"))}`,
    );
    assert.equal(missing.status, 404);
  } finally {
    await harness.close();
  }
});

test("项目级 swarm 单元上限：默认 8，可保存并回显；非法值 400", async () => {
  const harness = await startHarness();
  try {
    type ProjectBody = { id: string; swarmMaxUnits?: number };
    const list = await call<{ projects: ProjectBody[] }>(harness, "GET", "/api/projects");
    assert.equal(list.data.projects.find((project) => project.id === "p1")?.swarmMaxUnits, 8);

    const saved = await call<{ project: ProjectBody }>(
      harness,
      "PUT",
      "/api/projects/p1/swarm-limits",
      { swarmMaxUnits: 3 },
    );
    assert.equal(saved.status, 200);
    assert.equal(saved.data.project.swarmMaxUnits, 3);

    const after = await call<{ projects: ProjectBody[] }>(harness, "GET", "/api/projects");
    assert.equal(after.data.projects.find((project) => project.id === "p1")?.swarmMaxUnits, 3);
    // 其它项目不受影响，仍是默认 8。
    assert.equal(after.data.projects.find((project) => project.id === "p2")?.swarmMaxUnits, 8);

    const persisted = JSON.parse(
      fs.readFileSync(path.join(harness.base, "project-swarm.json"), "utf8"),
    ) as Record<string, number>;
    assert.deepEqual(persisted, { p1: 3 });

    const invalid = await call(harness, "PUT", "/api/projects/p1/swarm-limits", { swarmMaxUnits: 0 });
    assert.equal(invalid.status, 400);
    const missing = await call(harness, "PUT", "/api/projects/nope/swarm-limits", { swarmMaxUnits: 8 });
    assert.equal(missing.status, 404);
  } finally {
    await harness.close();
  }
});

test("项目顺序：可调整并持久化，内置项目固定最前，非法请求 400", async () => {
  const harness = await startHarness({
    projects: [
      { id: "p1", name: "隔离", path: path.join(os.tmpdir(), "p1"), permission: "acceptEdits", isolated: true },
      { id: "p2", name: "Git", path: path.join(os.tmpdir(), "p2"), permission: "acceptEdits", isolated: false },
      { id: "chat", name: "普通对话", path: path.join(os.tmpdir(), "chat"), permission: "acceptEdits", isolated: true, builtin: true },
    ],
  });
  try {
    type ProjectsBody = { projects: Array<{ id: string }> };
    const initial = await call<ProjectsBody>(harness, "GET", "/api/projects");
    assert.deepEqual(initial.data.projects.map((project) => project.id), ["chat", "p1", "p2"]);

    const saved = await call<ProjectsBody>(harness, "PUT", "/api/projects/order", {
      order: ["p2", "chat", "p1"],
    });
    assert.equal(saved.status, 200);
    // 内置项目即使被放到中间也固定最前。
    assert.deepEqual(saved.data.projects.map((project) => project.id), ["chat", "p2", "p1"]);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(harness.base, "project-order.json"), "utf8")),
      ["chat", "p2", "p1"],
    );

    const after = await call<ProjectsBody>(harness, "GET", "/api/projects");
    assert.deepEqual(after.data.projects.map((project) => project.id), ["chat", "p2", "p1"]);

    // 未列出的项目追加在末尾。
    const partial = await call<ProjectsBody>(harness, "PUT", "/api/projects/order", {
      order: ["p1"],
    });
    assert.equal(partial.status, 200);
    assert.deepEqual(partial.data.projects.map((project) => project.id), ["chat", "p1", "p2"]);

    const invalid = await call(harness, "PUT", "/api/projects/order", { order: "p1" });
    assert.equal(invalid.status, 400);
    const unknown = await call(harness, "PUT", "/api/projects/order", { order: ["nope"] });
    assert.equal(unknown.status, 400);
  } finally {
    await harness.close();
  }
});

test("运行期添加仓库：目录不存在时自动创建并初始化 git 仓库", async () => {
  await withGitIdentity(async () => {
    const harness = await startHarness();
    try {
      const target = path.join(harness.base, "nested", "new-repo");
      const created = await call<{
        project: { id: string; path: string; git: boolean; available: boolean };
      }>(harness, "POST", "/api/projects", { id: "auto", name: "自动创建", path: target });
      assert.equal(created.status, 201);
      assert.equal(created.data.project.id, "auto");
      assert.equal(created.data.project.path, target);
      assert.equal(created.data.project.git, true);
      assert.equal(created.data.project.available, true);
      assert.equal(fs.statSync(target).isDirectory(), true);

      const inside = await exec("git", ["-C", target, "rev-parse", "--is-inside-work-tree"]);
      assert.equal(inside.stdout.trim(), "true");
      const log = await exec("git", ["-C", target, "log", "--oneline"]);
      assert.equal(log.stdout.trim().split("\n").length, 1);

      const list = await call<{ projects: Array<{ id: string }> }>(harness, "GET", "/api/projects");
      assert.ok(list.data.projects.some((project) => project.id === "auto"));
    } finally {
      await harness.close();
    }
  });
});

test("运行期添加仓库：省略 id 和名称时取 git 仓库名并自动生成 id", async () => {
  const harness = await startHarness();
  try {
    const repo = path.join(harness.base, "datawarehouse");
    fs.mkdirSync(repo);
    await exec("git", ["-C", repo, "init", "-q"]);
    // 传仓库内的子目录也应得到真正的仓库名，项目路径保持用户输入的子目录。
    const sub = path.join(repo, "sub");
    fs.mkdirSync(sub);
    const created = await call<{
      project: { id: string; name: string; path: string; git: boolean };
    }>(harness, "POST", "/api/projects", { path: sub });
    assert.equal(created.status, 201);
    assert.equal(created.data.project.name, "datawarehouse");
    assert.equal(created.data.project.id, "datawarehouse");
    assert.equal(created.data.project.path, sub);
    assert.equal(created.data.project.git, true);
  } finally {
    await harness.close();
  }
});

test("运行期添加仓库：自动 id 重名时追加后缀，不覆盖已有项目", async () => {
  const harness = await startHarness();
  try {
    const ids: string[] = [];
    for (const parent of ["a", "b"]) {
      const repo = path.join(harness.base, parent, "demo");
      fs.mkdirSync(repo, { recursive: true });
      await exec("git", ["-C", repo, "init", "-q"]);
      const created = await call<{ project: { id: string; name: string } }>(
        harness,
        "POST",
        "/api/projects",
        { path: repo },
      );
      assert.equal(created.status, 201);
      assert.equal(created.data.project.name, "demo");
      ids.push(created.data.project.id);
    }
    assert.deepEqual(ids, ["demo", "demo-2"]);
  } finally {
    await harness.close();
  }
});

test("运行期添加仓库：自动创建的目录用路径名作为名称和 id", async () => {
  await withGitIdentity(async () => {
    const harness = await startHarness();
    try {
      const target = path.join(harness.base, "fresh", "NewRepo");
      const created = await call<{ project: { id: string; name: string; path: string } }>(
        harness,
        "POST",
        "/api/projects",
        { path: target },
      );
      assert.equal(created.status, 201);
      assert.equal(created.data.project.name, "NewRepo");
      assert.equal(created.data.project.id, "newrepo");
      assert.equal(created.data.project.path, target);
    } finally {
      await harness.close();
    }
  });
});

test("运行期添加仓库：项目文件损坏时不会先创建目录", async () => {
  await withGitIdentity(async () => {
    const harness = await startHarness();
    try {
      // 额外项目文件读取失败时应先返回 400，不能在磁盘上留下新建的仓库。
      fs.writeFileSync(path.join(harness.base, "projects.yaml"), "- id: [\n");
      const target = path.join(harness.base, "should-not-exist", "repo");
      const created = await call(harness, "POST", "/api/projects", {
        id: "broken-file",
        name: "Broken",
        path: target,
      });
      assert.equal(created.status, 400);
      assert.match(String(created.data.error), /项目文件无法读取/);
      assert.equal(fs.existsSync(target), false);
      assert.equal(fs.existsSync(path.dirname(target)), false);
    } finally {
      await harness.close();
    }
  });
});

test("运行期添加仓库：路径已存在但不是目录时明确拒绝且不改动原文件", async () => {
  await withGitIdentity(async () => {
    const harness = await startHarness();
    try {
      const target = path.join(harness.base, "plain-file");
      fs.writeFileSync(target, "keep\n");
      const created = await call(harness, "POST", "/api/projects", {
        id: "plain-file",
        name: "Plain",
        path: target,
      });
      assert.equal(created.status, 409);
      assert.match(String(created.data.error), /不是目录/);
      assert.equal(fs.readFileSync(target, "utf8"), "keep\n");
    } finally {
      await harness.close();
    }
  });
});

test("运行期添加仓库会拒绝非 git 目录、重复 id 和非法 id", async () => {
  const harness = await startHarness();
  try {
    const notGit = await call(harness, "POST", "/api/projects", {
      id: "plain",
      name: "Plain",
      path: path.join(harness.base, "project"),
    });
    assert.equal(notGit.status, 400);
    assert.match(String(notGit.data.error), /不是 git 仓库/);

    // 父路径是文件时无法创建目录，仍按 400 报错。
    fs.writeFileSync(path.join(harness.base, "blocker"), "x");
    const unwritable = await call(harness, "POST", "/api/projects", {
      id: "blocked",
      name: "Blocked",
      path: path.join(harness.base, "blocker", "child"),
    });
    assert.equal(unwritable.status, 400);
    assert.match(String(unwritable.data.error), /无法创建目录/);

    const duplicate = await call(harness, "POST", "/api/projects", {
      id: "p2",
      name: "再次",
      path: path.join(harness.base, "git-project"),
    });
    assert.equal(duplicate.status, 409);

    const badId = await call(harness, "POST", "/api/projects", {
      id: "Bad Id",
      name: "X",
      path: path.join(harness.base, "git-project"),
    });
    assert.equal(badId.status, 400);
  } finally {
    await harness.close();
  }
});

test("新建仓库：在母目录下创建 git 仓库并加入项目列表", async () => {
  await withGitIdentity(async () => {
    const harness = await startHarness();
    try {
      const parent = path.join(harness.base, "new-repos");
      fs.mkdirSync(parent);
      const created = await call<{
        project: {
          id: string;
          name: string;
          path: string;
          git: boolean;
          available: boolean;
          removable: boolean;
        };
      }>(harness, "POST", "/api/projects/new", { name: "Demo Repo", parent });
      assert.equal(created.status, 201);
      const repoPath = path.join(parent, "Demo Repo");
      assert.equal(created.data.project.id, "demo-repo");
      assert.equal(created.data.project.name, "Demo Repo");
      assert.equal(created.data.project.path, repoPath);
      assert.equal(created.data.project.git, true);
      assert.equal(created.data.project.available, true);
      assert.equal(created.data.project.removable, true);

      const inside = await exec("git", ["-C", repoPath, "rev-parse", "--is-inside-work-tree"]);
      assert.equal(inside.stdout.trim(), "true");
      const log = await exec("git", ["-C", repoPath, "log", "--oneline"]);
      assert.equal(log.stdout.trim().split("\n").length, 1);

      const list = await call<{ projects: Array<{ id: string }> }>(harness, "GET", "/api/projects");
      assert.ok(list.data.projects.some((project) => project.id === "demo-repo"));

      const text = fs.readFileSync(path.join(harness.base, "projects.yaml"), "utf8");
      assert.match(text, /^  - id: 'demo-repo'$/m);
      assert.match(text, /^    path: '.*Demo Repo'$/m);
    } finally {
      await harness.close();
    }
  });
});

test("新建仓库：名称推不出 id 时生成兜底 id", async () => {
  await withGitIdentity(async () => {
    const harness = await startHarness();
    try {
      const parent = path.join(harness.base, "new-repos");
      fs.mkdirSync(parent);
      const created = await call<{ project: { id: string; name: string; path: string } }>(
        harness,
        "POST",
        "/api/projects/new",
        { name: "我的仓库", parent },
      );
      assert.equal(created.status, 201);
      assert.match(created.data.project.id, /^repo-[0-9a-f]{8}$/);
      assert.equal(created.data.project.name, "我的仓库");
      assert.equal(created.data.project.path, path.join(parent, "我的仓库"));
    } finally {
      await harness.close();
    }
  });
});

test("新建仓库会拒绝缺失母目录、已存在目录、非法名称和重复 id", async () => {
  await withGitIdentity(async () => {
    const harness = await startHarness();
    try {
      const missingParent = await call(harness, "POST", "/api/projects/new", {
        name: "demo",
        parent: path.join(harness.base, "missing-parent"),
      });
      assert.equal(missingParent.status, 400);
      assert.match(String(missingParent.data.error), /母目录不存在/);

      const parent = path.join(harness.base, "new-repos");
      fs.mkdirSync(parent);
      fs.mkdirSync(path.join(parent, "taken"));
      const exists = await call(harness, "POST", "/api/projects/new", { name: "taken", parent });
      assert.equal(exists.status, 409);
      assert.match(String(exists.data.error), /目录已存在/);

      const badName = await call(harness, "POST", "/api/projects/new", { name: "a/b", parent });
      assert.equal(badName.status, 400);

      const noName = await call(harness, "POST", "/api/projects/new", { name: "", parent });
      assert.equal(noName.status, 400);

      const noParent = await call(harness, "POST", "/api/projects/new", { name: "demo", parent: "" });
      assert.equal(noParent.status, 400);

      const badPermission = await call(harness, "POST", "/api/projects/new", {
        name: "demo",
        parent,
        permission: "root",
      });
      assert.equal(badPermission.status, 400);

      const duplicate = await call(harness, "POST", "/api/projects/new", { name: "p2", parent });
      assert.equal(duplicate.status, 409);
      assert.match(String(duplicate.data.error), /项目 id 已存在/);
      assert.equal(fs.existsSync(path.join(parent, "p2")), false);
    } finally {
      await harness.close();
    }
  });
});

test("从设置页删除运行期添加的仓库：立即生效并从 projects.yaml 移除", async () => {
  const harness = await startHarness();
  try {
    const repo = path.join(harness.base, "delete-repo");
    fs.mkdirSync(repo);
    await exec("git", ["-C", repo, "init", "-q"]);
    const created = await call<{ project: { id: string; removable: boolean } }>(
      harness,
      "POST",
      "/api/projects",
      { id: "removable", name: "可删", path: repo },
    );
    assert.equal(created.status, 201);
    assert.equal(created.data.project.removable, true);

    const listed = await call<{ projects: Array<{ id: string; removable: boolean }> }>(
      harness,
      "GET",
      "/api/projects",
    );
    assert.equal(listed.data.projects.find((project) => project.id === "removable")?.removable, true);
    assert.equal(listed.data.projects.find((project) => project.id === "p2")?.removable, false);

    const removed = await call(harness, "DELETE", "/api/projects/removable");
    assert.equal(removed.status, 200);
    const after = await call<{ projects: Array<{ id: string }> }>(harness, "GET", "/api/projects");
    assert.ok(!after.data.projects.some((project) => project.id === "removable"));
    const text = fs.readFileSync(path.join(harness.base, "projects.yaml"), "utf8");
    assert.doesNotMatch(text, /id: 'removable'/);

    const again = await call(harness, "DELETE", "/api/projects/removable");
    assert.equal(again.status, 404);
  } finally {
    await harness.close();
  }
});

test("设置页不能删除 config.yaml 项目和内置项目", async () => {
  const baseProjects: AppConfig["projects"] = [
    { id: "cfg", name: "配置", path: path.join(os.tmpdir(), "cfg-project"), permission: "acceptEdits", isolated: false },
  ];
  const harness = await startHarness({
    projects: [
      ...baseProjects,
      { id: "chat", name: "普通对话", path: path.join(os.tmpdir(), "chat-project"), permission: "acceptEdits", isolated: true, builtin: true },
    ],
    projectsBase: baseProjects,
  });
  try {
    const configured = await call(harness, "DELETE", "/api/projects/cfg");
    assert.equal(configured.status, 400);
    assert.match(String(configured.data.error), /config\.yaml/);

    const builtin = await call(harness, "DELETE", "/api/projects/chat");
    assert.equal(builtin.status, 400);
    assert.match(String(builtin.data.error), /内置项目不能删除/);
  } finally {
    await harness.close();
  }
});

test("合入状态接口返回基准分支、已合入分支和未提交改动", async () => {
  type MergeStatusBody = {
    base: string | null;
    merged: string[];
    untouched: string[];
    dirty: string[];
    head?: {
      branch: string;
      dirty: number;
      added: number;
      modified: number;
      deleted: number;
      ahead: number | null;
      behind: number | null;
      upstream: string | null;
    } | null;
  };
  const harness = await startHarness();
  try {
    const empty = await call<MergeStatusBody>(
      harness,
      "GET",
      "/api/projects/p2/merge-status",
    );
    assert.equal(empty.status, 200);
    // 测试仓库的默认分支可能是 main 也可能是 master。
    const base = empty.data.base;
    assert.ok(base === "main" || base === "master");
    assert.deepEqual(empty.data.merged, []);
    assert.deepEqual(empty.data.untouched, []);
    assert.deepEqual(empty.data.dirty, []);
    // 不传 head=1 时不额外读主检出状态。
    assert.equal(empty.data.head, undefined);

    // 顶栏按需请求主检出的分支状态：干净、没有上游。
    const head = await call<MergeStatusBody>(
      harness,
      "GET",
      "/api/projects/p2/merge-status?head=1",
    );
    assert.equal(head.status, 200);
    assert.deepEqual(head.data.head, {
      branch: base,
      dirty: 0,
      added: 0,
      modified: 0,
      deleted: 0,
      ahead: null,
      behind: null,
      upstream: null,
    });

    // 新会话的分支从默认分支的 HEAD 建立，还没有自己的提交，因此已经算合入，
    // 同时也被标记为从未改过代码；工作区干净时不在 dirty 里。
    const id = await createSession(harness, "p2", "做点事");
    const status = await call<MergeStatusBody>(
      harness,
      "GET",
      "/api/projects/p2/merge-status",
    );
    assert.equal(status.data.base, base);
    assert.deepEqual(status.data.merged, [`qubius/${id}`]);
    assert.deepEqual(status.data.untouched, [`qubius/${id}`]);
    assert.deepEqual(status.data.dirty, []);

    // 主检出状态也可以单独读取，不再和分支灯挤在同一个响应里。
    const headOnly = await call<{ head: MergeStatusBody["head"] }>(
      harness,
      "GET",
      "/api/projects/p2/head-status",
    );
    assert.equal(headOnly.status, 200);
    assert.deepEqual(headOnly.data.head, head.data.head);

    // 会话 worktree 里出现未提交文件：分支进入 dirty，合入状态不变。
    const detail = await call<{ session: { cwd: string } }>(harness, "GET", `/api/sessions/${id}`);
    fs.writeFileSync(path.join(detail.data.session.cwd, "dirty.txt"), "dirty\n");
    // 轮询接口有 1.5 秒短缓存；测试直接改工作区后清掉缓存，模拟 TTL 到期。
    resetProjectStatusCaches();
    const dirtied = await call<MergeStatusBody>(
      harness,
      "GET",
      "/api/projects/p2/merge-status",
    );
    assert.deepEqual(dirtied.data.merged, [`qubius/${id}`]);
    assert.deepEqual(dirtied.data.untouched, [`qubius/${id}`]);
    assert.deepEqual(dirtied.data.dirty, [`qubius/${id}`]);

    // 事件触发的 fresh=1 跳过轮询缓存：清理工作区后立即看到干净状态。
    fs.rmSync(path.join(detail.data.session.cwd, "dirty.txt"));
    const fresh = await call<MergeStatusBody>(
      harness,
      "GET",
      "/api/projects/p2/merge-status?fresh=1",
    );
    assert.deepEqual(fresh.data.dirty, []);
    const afterFresh = await call<MergeStatusBody>(
      harness,
      "GET",
      "/api/projects/p2/merge-status",
    );
    assert.deepEqual(afterFresh.data.dirty, []);

    // 非 git 项目没有可比较的分支。
    const plain = await call<MergeStatusBody>(
      harness,
      "GET",
      "/api/projects/p1/merge-status",
    );
    assert.equal(plain.data.base, null);
    assert.deepEqual(plain.data.merged, []);
    assert.deepEqual(plain.data.untouched, []);
    assert.deepEqual(plain.data.dirty, []);
    const plainHead = await call<MergeStatusBody>(
      harness,
      "GET",
      "/api/projects/p1/merge-status?head=1",
    );
    assert.equal(plainHead.data.head, null);
    const plainHeadOnly = await call<{ head: MergeStatusBody["head"] }>(
      harness,
      "GET",
      "/api/projects/p1/head-status",
    );
    assert.equal(plainHeadOnly.data.head, null);

    const missing = await call(harness, "GET", "/api/projects/nope/merge-status");
    assert.equal(missing.status, 404);
    const missingHead = await call(harness, "GET", "/api/projects/nope/head-status");
    assert.equal(missingHead.status, 404);
  } finally {
    await harness.close();
  }
});

test("会话落地状态接口返回分支状态，无法判断的字段为 null", async () => {
  type LandingBody = {
    git: boolean;
    branch: string | null;
    base: string | null;
    originBase: string | null;
    dirty: boolean | null;
    untouched: boolean | null;
    merged: boolean | null;
    pushed: boolean | null;
    deployed: boolean | null;
  };
  const harness = await startHarness();
  try {
    const id = await createSession(harness, "p2", "做点事");
    const landing = await call<LandingBody>(harness, "GET", `/api/sessions/${id}/landing`);
    assert.equal(landing.status, 200);
    assert.equal(landing.data.git, true);
    assert.equal(landing.data.branch, `qubius/${id}`);
    assert.ok(landing.data.base === "main" || landing.data.base === "master");
    assert.equal(landing.data.dirty, false);
    // 新会话还没有自己的提交，同时因为创建点就在基准分支上而算已合入。
    assert.equal(landing.data.untouched, true);
    assert.equal(landing.data.merged, true);
    // 测试仓库没有 origin，推送状态未知而不是未推送。
    assert.equal(landing.data.originBase, null);
    assert.equal(landing.data.pushed, null);
    // 测试进程没有 build.json，部署状态未知。
    assert.equal(landing.data.deployed, null);

    // 非 git 项目返回 git:false，前端据此不显示胶囊。
    const plainId = await createSession(harness, "p1", "普通对话");
    const plain = await call<LandingBody>(harness, "GET", `/api/sessions/${plainId}/landing`);
    assert.equal(plain.status, 200);
    assert.equal(plain.data.git, false);
    assert.equal(plain.data.branch, null);

    assert.equal((await call(harness, "POST", `/api/sessions/${id}/landing`, {})).status, 405);
    assert.equal((await call(harness, "GET", "/api/sessions/not-an-id/landing")).status, 400);
  } finally {
    await harness.close();
  }
});

test("Git 路由查看状态、提交，并在没有 origin 时拒绝推送", async () => {
  const harness = await startHarness();
  try {
    const id = await createSession(harness, "p2", "改文件");
    const waited = await waitFor(
      () => call<{ session: { phase: string; cwd: string } }>(harness, "GET", `/api/sessions/${id}`),
      (value) => value.data.session.phase !== "running" && value.data.session.phase !== "queued",
    );
    const cwd = waited.data.session.cwd;
    fs.appendFileSync(path.join(cwd, "a.txt"), "changed\n");

    const status = await call<{ branch: string; clean: boolean; dirty: string[] }>(harness, "GET", `/api/sessions/${id}/git`);
    assert.equal(status.status, 200);
    assert.match(status.data.branch, /^qubius\//);
    assert.equal(status.data.clean, false);
    assert.deepEqual(status.data.dirty, ["a.txt"]);

    const committed = await call<{ committed: boolean; pushed: boolean }>(harness, "POST", `/api/sessions/${id}/git`, {
      action: "commit",
      message: "测试提交",
    });
    assert.equal(committed.status, 200);
    assert.equal(committed.data.committed, true);
    assert.equal(committed.data.pushed, false);

    const push = await call<{ error: string }>(harness, "POST", `/api/sessions/${id}/git`, { action: "push" });
    assert.equal(push.status, 400);
    assert.match(push.data.error, /origin/);
  } finally {
    await harness.close();
  }
});

test("应用 diff：先写 worktree 再建会话，首条消息带成功提示和文件概要", async () => {
  const harness = await startHarness();
  try {
    // 非 git 项目没有可写的工作区。
    const isolated = await call(harness, "POST", "/api/projects/p1/apply-diff", {
      diff: "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1,2 @@\n hello\n+world\n",
      providerId: "prov1",
      model: "model-x",
      effort: "high",
    });
    assert.equal(isolated.status, 400);

    // 缺少 diff、GET 方法都拒绝，不创建会话/worktree。
    const empty = await call(harness, "POST", "/api/projects/p2/apply-diff", {
      providerId: "prov1",
      model: "model-x",
      effort: "high",
    });
    assert.equal(empty.status, 400);
    const wrongMethod = await call(harness, "GET", "/api/projects/p2/apply-diff");
    assert.equal(wrongMethod.status, 405);

    // 补丁对不上工作区时整体失败，会话和 worktree 都不留下。
    const bad = await call(harness, "POST", "/api/projects/p2/apply-diff", {
      diff: "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1,2 @@\n 不存在的上下文\n+world\n",
      providerId: "prov1",
      model: "model-x",
      effort: "high",
    });
    assert.equal(bad.status, 400);
    assert.equal(harness.store.list("p2").length, 0);
    const worktreeRoot = path.join(harness.dataDir, "worktrees", "p2");
    assert.deepEqual(fs.existsSync(worktreeRoot) ? fs.readdirSync(worktreeRoot) : [], []);

    const diff = [
      "diff --git a/a.txt b/a.txt",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1 +1,2 @@",
      " hello",
      "+world",
      "diff --git a/new.txt b/new.txt",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/new.txt",
      "@@ -0,0 +1 @@",
      "+新文件",
      "",
    ].join("\n");
    const created = await call<{ session: { id: string; title: string; cwd: string } }>(
      harness,
      "POST",
      "/api/projects/p2/apply-diff",
      { diff, providerId: "prov1", model: "model-x", effort: "high" },
    );
    assert.equal(created.status, 201);
    const id = created.data.session.id;
    assert.match(created.data.session.title, /应用 diff/);

    const session = harness.store.get(id);
    assert.ok(session);
    const first = session.messages[0];
    assert.equal(first?.role, "user");
    assert.match(first?.text ?? "", /^应用diff成功/);
    assert.match(first?.text ?? "", /修改文件概要/);
    assert.match(first?.text ?? "", /a\.txt/);
    assert.match(first?.text ?? "", /new\.txt/);
    assert.equal(fs.readFileSync(path.join(session.cwd, "a.txt"), "utf8"), "hello\nworld\n");
    assert.equal(fs.readFileSync(path.join(session.cwd, "new.txt"), "utf8"), "新文件\n");
  } finally {
    await harness.close();
  }
});
