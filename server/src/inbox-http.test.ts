import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AppConfig } from "./config.js";
import { createAppServer } from "./http.js";
import { InboxStore, type InboxCounts, type InboxItem } from "./inbox.js";
import { Runtime } from "./runtime.js";
import { ScheduleStore } from "./schedules.js";
import type { StoredSettings } from "./settings.js";
import { Store } from "./store.js";
import type { Effort } from "./types.js";

interface Harness {
  url: string;
  dataDir: string;
  store: Store;
  close: () => Promise<void>;
}

async function startHarness(options: { withInbox?: boolean } = {}): Promise<Harness> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rc-inbox-http-"));
  const dataDir = path.join(base, "data");
  const projectPath = path.join(base, "project");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projectPath, { recursive: true });
  const config: AppConfig = {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    maxConcurrent: 1,
    configDir: base,
    role: "primary",
    projects: [
      { id: "p1", name: "示例项目", path: projectPath, permission: "acceptEdits", isolated: true },
    ],
  };
  const settings = {
    current: { effort: "high" as Effort, providers: [], maxConcurrent: 4 } satisfies StoredSettings,
  };
  const store = new Store(dataDir);
  const runtime = new Runtime(store, {
    maxConcurrent: config.maxConcurrent,
    fake: true,
    credential: () => ({ apiKey: "sk-integration-secret", baseUrl: "http://127.0.0.1:9" }),
    permission: () => "acceptEdits",
    secrets: () => ["sk-integration-secret"],
  });
  const schedules = new ScheduleStore(dataDir);
  const server = createAppServer({
    config,
    store,
    runtime,
    webDist: path.join(base, "web"),
    settings,
    permissions: { current: {} },
    repoRoot: base,
    schedules,
    ...(options.withInbox === false ? {} : { inbox: new InboxStore(dataDir) }),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    dataDir,
    store,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await runtime.shutdown().catch(() => undefined);
      await store.flush().catch(() => undefined);
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}

interface InboxBody {
  items: InboxItem[];
  counts: InboxCounts;
  error?: string;
}

async function call(
  harness: Harness,
  method: string,
  pathname: string,
  body?: unknown,
  rawBody?: string,
): Promise<{ status: number; data: InboxBody }> {
  const response = await fetch(`${harness.url}${pathname}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(rawBody !== undefined ? { body: rawBody } : body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) as InboxBody : {} as InboxBody };
}

let seq = 0;

/**
 * 造一个失败的会话：收件箱只读 Store 的摘要，不需要真的跑模型。
 * fail() 会把 phase 落定成 failed 并写入 runEndedAt，正好对应收件箱的 failed 条目。
 */
function failedSession(harness: Harness, title: string, reason: string): string {
  seq += 1;
  const id = `11111111-1111-4111-8111-${String(seq).padStart(12, "0")}`;
  const projectPath = path.join(path.dirname(harness.dataDir), "project");
  harness.store.create({
    id,
    projectId: "p1",
    projectPath,
    title,
    providerId: "prov",
    providerName: "接口",
    model: "m",
    effort: "high",
    cwd: projectPath,
    git: false,
    prompt: "你好",
  });
  harness.store.fail(id, reason);
  return id;
}

test("收件箱接口：GET 返回条目和计数，未注入 store 时 503", async () => {
  const harness = await startHarness();
  try {
    const empty = await call(harness, "GET", "/api/inbox");
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.data.items, []);
    assert.deepEqual(empty.data.counts, { unread: 0, total: 0 });

    const id = failedSession(harness, "会话一", "命令退出码 1");
    const listed = await call(harness, "GET", "/api/inbox");
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.data.items.map((item) => item.id), [`session:${id}`]);
    assert.equal(listed.data.items[0]!.kind, "failed");
    assert.equal(listed.data.items[0]!.detail, "命令退出码 1");
    assert.equal(listed.data.items[0]!.unread, true);
    assert.deepEqual(listed.data.counts, { unread: 1, total: 1 });
  } finally {
    await harness.close();
  }
});

test("收件箱接口：没有注入 inbox store 时所有路径返回 503", async () => {
  const harness = await startHarness({ withInbox: false });
  try {
    assert.equal((await call(harness, "GET", "/api/inbox")).status, 503);
    assert.equal((await call(harness, "POST", "/api/inbox/read", {})).status, 503);
  } finally {
    await harness.close();
  }
});

test("收件箱接口：read 缺省标记全部可见条目，unread 能改回来", async () => {
  const harness = await startHarness();
  try {
    const a = failedSession(harness, "会话一", "错误一");
    const b = failedSession(harness, "会话二", "错误二");
    const read = await call(harness, "POST", "/api/inbox/read", {});
    assert.equal(read.status, 200);
    assert.deepEqual(read.data.counts, { unread: 0, total: 2 });

    const unread = await call(harness, "POST", "/api/inbox/unread", { ids: [`session:${a}`] });
    assert.equal(unread.status, 200);
    assert.deepEqual(unread.data.counts, { unread: 1, total: 2 });
    const byId = new Map(unread.data.items.map((item) => [item.id, item.unread]));
    assert.equal(byId.get(`session:${a}`), true);
    assert.equal(byId.get(`session:${b}`), false);

    // 状态落盘：下次启动仍然是已读。
    const onDisk = JSON.parse(fs.readFileSync(path.join(harness.dataDir, "inbox.json"), "utf8")) as {
      readAt: Record<string, string>;
    };
    assert.deepEqual(Object.keys(onDisk.readAt), [`session:${b}`]);
  } finally {
    await harness.close();
  }
});

test("收件箱接口：read 指定 ids 时只标记这些条目", async () => {
  const harness = await startHarness();
  try {
    const a = failedSession(harness, "会话一", "错误一");
    failedSession(harness, "会话二", "错误二");
    const read = await call(harness, "POST", "/api/inbox/read", { ids: [`session:${a}`] });
    assert.deepEqual(read.data.counts, { unread: 1, total: 2 });
  } finally {
    await harness.close();
  }
});

test("收件箱接口：snooze 隐藏条目，until=null 取消后重新出现", async () => {
  const harness = await startHarness();
  try {
    // completed 不在提前唤醒名单里，稍后能真的把它藏住。
    const id = failedSession(harness, "会话一", "错误一");
    const until = new Date(Date.now() + 3_600_000).toISOString();
    const snoozed = await call(harness, "POST", "/api/inbox/snooze", { id: `session:${id}`, until });
    assert.equal(snoozed.status, 200);
    // failed 条目在稍后之后没有新事件，所以不会提前唤醒。
    assert.deepEqual(snoozed.data.counts, { unread: 0, total: 0 });

    const restored = await call(harness, "POST", "/api/inbox/snooze", { id: `session:${id}`, until: null });
    assert.deepEqual(restored.data.items.map((item) => item.id), [`session:${id}`]);
  } finally {
    await harness.close();
  }
});

test("收件箱接口：archive 隐藏条目，archived=false 取消归档", async () => {
  const harness = await startHarness();
  try {
    const id = failedSession(harness, "会话一", "错误一");
    const archived = await call(harness, "POST", "/api/inbox/archive", { id: `session:${id}` });
    assert.equal(archived.status, 200);
    assert.deepEqual(archived.data.counts, { unread: 0, total: 0 });

    const back = await call(harness, "POST", "/api/inbox/archive", {
      id: `session:${id}`,
      archived: false,
    });
    assert.deepEqual(back.data.items.map((item) => item.id), [`session:${id}`]);
    // 归档时顺手标了已读，取消归档后不该又变成未读。
    assert.equal(back.data.items[0]!.unread, false);
  } finally {
    await harness.close();
  }
});

test("收件箱接口：非法参数返回 400，不支持的方法返回 405", async () => {
  const harness = await startHarness();
  try {
    assert.equal((await call(harness, "POST", "/api/inbox/unread", { ids: "x" })).status, 400);
    assert.equal((await call(harness, "POST", "/api/inbox/read", ["x"])).status, 400);
    assert.equal((await call(harness, "POST", "/api/inbox/snooze", { id: "", until: null })).status, 400);
    assert.equal(
      (await call(harness, "POST", "/api/inbox/snooze", { id: "session:a", until: "不是时间" })).status,
      400,
    );
    assert.equal(
      (await call(harness, "POST", "/api/inbox/snooze", { id: "session:a", until: 123 })).status,
      400,
    );
    assert.equal(
      (await call(harness, "POST", "/api/inbox/archive", { id: "session:a", archived: "yes" })).status,
      400,
    );
    assert.equal((await call(harness, "POST", "/api/inbox")).status, 405);
    assert.equal((await call(harness, "GET", "/api/inbox/read")).status, 405);
  } finally {
    await harness.close();
  }
});

test("收件箱接口：请求体不是合法 JSON 时返回 400（不被 500 兜底吞掉）", async () => {
  const harness = await startHarness();
  try {
    const broken = await call(harness, "POST", "/api/inbox/read", undefined, "{ 这不是 JSON");
    assert.equal(broken.status, 400);
  } finally {
    await harness.close();
  }
});

test("收件箱接口：未知子路径不被收件箱拦截（交给 404）", async () => {
  const harness = await startHarness();
  try {
    // 收件箱只认自己的四个动作；其余路径必须交回去（这里落到静态资源兜底的
    // 占位页），而不是被当成收件箱请求返回 JSON 或 405。
    const unknown = await fetch(`${harness.url}/api/inbox/nope`);
    const text = await unknown.text();
    assert.ok(!text.includes("\"counts\""));
    assert.ok(!text.includes("不支持的方法"));
  } finally {
    await harness.close();
  }
});
