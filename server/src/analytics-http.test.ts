import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type {
  AnalyticsEvent,
  AnalyticsServiceLike,
  AnalyticsStatus,
  PostgresTestResult,
} from "./analytics/types.js";
import type { AppConfig } from "./config.js";
import { createAppServer } from "./http.js";
import { Runtime } from "./runtime.js";
import type { StoredSettings } from "./settings.js";
import { Store } from "./store.js";

/** 只验证 HTTP 接线的最小假服务；不连接真实 PostgreSQL。 */
class FakeAnalytics implements AnalyticsServiceLike {
  readonly status: AnalyticsStatus = {
    state: "ok",
    configured: true,
    target: "localhost:5432/qubius",
    queued: 2,
    dropped: 1,
    written: 5,
  };
  reconfigured: Array<string | undefined> = [];
  tested: Array<string | undefined> = [];
  /** 每次测试的第二个参数：解析 *** 时使用的旧 DSN。 */
  testedRestoreFrom: Array<string | undefined> = [];
  recorded: AnalyticsEvent[] = [];

  constructor(private readonly failures: {
    reconfigure?: Error;
    testConnection?: Error;
  } = {}) {}

  record(event: AnalyticsEvent): void {
    this.recorded.push(event);
  }

  async reconfigure(url: string | undefined): Promise<void> {
    this.reconfigured.push(url);
    if (this.failures.reconfigure) throw this.failures.reconfigure;
  }

  async flush(): Promise<void> {
    // 测试不关心队列。
  }

  async close(): Promise<void> {
    // 测试不关心退出。
  }

  async testConnection(url?: string, restoreFrom?: string): Promise<PostgresTestResult> {
    this.tested.push(url);
    this.testedRestoreFrom.push(restoreFrom);
    if (this.failures.testConnection) throw this.failures.testConnection;
    return { ok: true, detail: "连接成功", target: "localhost:5432/qubius" };
  }
}

interface Harness {
  url: string;
  base: string;
  dataDir: string;
  settings: { current: StoredSettings };
  analytics?: FakeAnalytics;
  close: () => Promise<void>;
}

async function startHarness(options: {
  analytics?: FakeAnalytics;
  settings?: Partial<StoredSettings>;
} = {}): Promise<Harness> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rc-analytics-http-"));
  const dataDir = path.join(base, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const config: AppConfig = {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    maxConcurrent: 1,
    configDir: base,
    role: "primary",
    machineId: "test-host",
    machineIdSource: "config",
    projects: [],
  };
  const settings = {
    current: {
      effort: "high",
      providers: [],
      maxConcurrent: 4,
      ...options.settings,
    } satisfies StoredSettings,
  };
  const store = new Store(dataDir);
  const runtime = new Runtime(store, {
    maxConcurrent: config.maxConcurrent,
    fake: true,
    credential: () => ({ apiKey: "sk-test-secret", baseUrl: "http://127.0.0.1:9" }),
    permission: () => "acceptEdits",
    secrets: () => ["sk-test-secret"],
  });
  const server = createAppServer({
    config,
    store,
    runtime,
    webDist: path.join(base, "web"),
    settings,
    permissions: { current: {} },
    repoRoot: base,
    ...(options.analytics ? { analytics: options.analytics } : {}),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    base,
    dataDir,
    settings,
    analytics: options.analytics,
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
  const data = await response.json() as T;
  return { status: response.status, data };
}

test("GET /api/analytics/status 注入服务时返回其状态", async () => {
  const analytics = new FakeAnalytics();
  const harness = await startHarness({ analytics });
  try {
    const { status, data } = await call(harness, "GET", "/api/analytics/status");
    assert.equal(status, 200);
    assert.deepEqual(data, analytics.status);
  } finally {
    await harness.close();
  }
});

test("GET /api/analytics/status 未注入服务时返回 disabled", async () => {
  const harness = await startHarness();
  try {
    const { status, data } = await call<Record<string, unknown>>(
      harness,
      "GET",
      "/api/analytics/status",
    );
    assert.equal(status, 200);
    assert.deepEqual(data, {
      state: "disabled",
      configured: false,
      queued: 0,
      dropped: 0,
      written: 0,
    });
  } finally {
    await harness.close();
  }
});

test("GET /api/settings 只读回手机器标识与覆盖来源", async () => {
  const harness = await startHarness();
  try {
    const { status, data } = await call<{
      analytics?: { machineId?: string; machineIdSource?: string };
    }>(harness, "GET", "/api/settings");
    assert.equal(status, 200);
    assert.equal(data.analytics?.machineId, "test-host");
    assert.equal(data.analytics?.machineIdSource, "config");
  } finally {
    await harness.close();
  }
});

test("POST /api/settings/postgres/test 传入候选值就测候选值", async () => {
  const analytics = new FakeAnalytics();
  const harness = await startHarness({ analytics });
  try {
    const dsn = "postgres://u:p@candidate.example.com:5432/qubius";
    const { status, data } = await call<Record<string, unknown>>(
      harness,
      "POST",
      "/api/settings/postgres/test",
      { postgresUrl: dsn },
    );
    assert.equal(status, 200);
    assert.equal(data.ok, true);
    assert.deepEqual(analytics.tested, [dsn]);
  } finally {
    await harness.close();
  }
});

test("POST /api/settings/postgres/test 留空时测已保存的 DSN", async () => {
  const analytics = new FakeAnalytics();
  const saved = "postgres://u:p@saved.example.com:5432/qubius";
  const harness = await startHarness({
    analytics,
    settings: { analytics: { postgresUrl: saved } },
  });
  try {
    const { status, data } = await call<Record<string, unknown>>(
      harness,
      "POST",
      "/api/settings/postgres/test",
      {},
    );
    assert.equal(status, 200);
    assert.equal(data.ok, true);
    // 不传候选时交给服务读取当前已保存的配置；还原来源仍是已保存值。
    assert.deepEqual(analytics.tested, [undefined]);
    assert.deepEqual(analytics.testedRestoreFrom, [saved]);
  } finally {
    await harness.close();
  }
});

test("POST /api/settings/postgres/test 候选脱敏串时把已保存 DSN 作为 restoreFrom", async () => {
  const analytics = new FakeAnalytics();
  const saved = "postgres://u:s3cret@saved.example.com:5432/qubius";
  const harness = await startHarness({
    analytics,
    settings: { analytics: { postgresUrl: saved } },
  });
  try {
    const masked = "postgres://u:***@saved.example.com:5432/qubius";
    const { status, data } = await call<Record<string, unknown>>(
      harness,
      "POST",
      "/api/settings/postgres/test",
      { postgresUrl: masked },
    );
    assert.equal(status, 200);
    assert.equal(data.ok, true);
    assert.deepEqual(analytics.tested, [masked]);
    // 还原 *** 的来源与页面展示同源：已保存设置，而不是可能失同步的活动连接。
    assert.deepEqual(analytics.testedRestoreFrom, [saved]);
  } finally {
    await harness.close();
  }
});

test("POST /api/settings/postgres/test 没有候选也没有已保存值返回 400", async () => {
  const analytics = new FakeAnalytics();
  const harness = await startHarness({ analytics });
  try {
    const { status, data } = await call<Record<string, unknown>>(
      harness,
      "POST",
      "/api/settings/postgres/test",
      {},
    );
    assert.equal(status, 400);
    assert.match(String(data.error), /还没有配置 PostgreSQL/);
    assert.deepEqual(analytics.tested, []);
  } finally {
    await harness.close();
  }
});

test("POST /api/settings/postgres/test 未注入分析服务返回 503", async () => {
  const harness = await startHarness();
  try {
    const { status } = await call(
      harness,
      "POST",
      "/api/settings/postgres/test",
      { postgresUrl: "postgres://u:p@localhost:5432/qubius" },
    );
    assert.equal(status, 503);
  } finally {
    await harness.close();
  }
});

test("PUT /api/settings 保存分析库后触发热切换并返回脱敏视图", async () => {
  const analytics = new FakeAnalytics();
  const harness = await startHarness({ analytics });
  try {
    const dsn = "postgres://user:s3cret-pass@db.example.com:5432/qubius";
    const { status, data } = await call<{
      analytics?: { configured?: boolean; maskedUrl?: string };
    }>(harness, "PUT", "/api/settings", { analytics: { postgresUrl: dsn } });
    assert.equal(status, 200);
    assert.equal(data.analytics?.configured, true);
    assert.match(data.analytics?.maskedUrl ?? "", /\*\*\*/);
    assert.equal(JSON.stringify(data).includes("s3cret-pass"), false);
    // 先落盘，再用保存后的 DSN 热切换。
    assert.deepEqual(analytics.reconfigured, [dsn]);
    assert.equal(harness.settings.current.analytics?.postgresUrl, dsn);
  } finally {
    await harness.close();
  }
});

test("PUT /api/settings 保存无关字段时不会重连分析库", async () => {
  const analytics = new FakeAnalytics();
  const saved = "postgres://u:p@saved.example.com:5432/qubius";
  const harness = await startHarness({
    analytics,
    settings: { analytics: { postgresUrl: saved } },
  });
  try {
    const { status, data } = await call<{ sessionMemory?: boolean }>(
      harness,
      "PUT",
      "/api/settings",
      { sessionMemory: true },
    );
    assert.equal(status, 200);
    assert.equal(data.sessionMemory, true);
    // DSN 没变就不重新建连。
    assert.deepEqual(analytics.reconfigured, []);
    assert.equal(harness.settings.current.analytics?.postgresUrl, saved);
  } finally {
    await harness.close();
  }
});

test("PUT /api/settings 清除分析库时用 undefined 热切换并回发未配置", async () => {
  const analytics = new FakeAnalytics();
  const saved = "postgres://u:p@saved.example.com:5432/qubius";
  const harness = await startHarness({
    analytics,
    settings: { analytics: { postgresUrl: saved } },
  });
  try {
    const { status, data } = await call<{ analytics?: { configured?: boolean } }>(
      harness,
      "PUT",
      "/api/settings",
      { analytics: null },
    );
    assert.equal(status, 200);
    assert.equal(data.analytics?.configured, false);
    assert.deepEqual(analytics.reconfigured, [undefined]);
    assert.equal(harness.settings.current.analytics, undefined);
  } finally {
    await harness.close();
  }
});

test("PUT /api/settings 热切换失败仍返回 200 且设置已保存", async () => {
  const analytics = new FakeAnalytics({
    reconfigure: new Error("connect failed postgres://user:secret@h/db"),
  });
  const dsn = "postgres://user:s3cret-pass@db.example.com:5432/qubius";
  const harness = await startHarness({ analytics });
  try {
    const { status, data } = await call<{ analytics?: { configured?: boolean } }>(
      harness,
      "PUT",
      "/api/settings",
      { analytics: { postgresUrl: dsn } },
    );
    assert.equal(status, 200);
    assert.equal(data.analytics?.configured, true);
    assert.equal(harness.settings.current.analytics?.postgresUrl, dsn);
    // 内存和磁盘都保留设置，失败只影响热切换。
    const raw = fs.readFileSync(path.join(harness.dataDir, "secrets.json"), "utf8");
    assert.equal(raw.includes(dsn), true);
    assert.deepEqual(analytics.reconfigured, [dsn]);
  } finally {
    await harness.close();
  }
});

test("POST /api/settings/postgres/test 非法候选 URL 返回 400 且不发起测试", async () => {
  const analytics = new FakeAnalytics();
  const harness = await startHarness({ analytics });
  try {
    const { status } = await call(
      harness,
      "POST",
      "/api/settings/postgres/test",
      { postgresUrl: "https://db.example.com/qubius" },
    );
    assert.equal(status, 400);
    assert.deepEqual(analytics.tested, []);
  } finally {
    await harness.close();
  }
});

test("POST /api/settings/postgres/test 连接抛错时返回固定文案且不外发原始错误", async () => {
  const analytics = new FakeAnalytics({
    testConnection: new Error("password=s3cret-pass host db.example.com"),
  });
  const harness = await startHarness({ analytics });
  try {
    const { status, data } = await call<Record<string, unknown>>(
      harness,
      "POST",
      "/api/settings/postgres/test",
      { postgresUrl: "postgres://u:p@db.example.com:5432/qubius" },
    );
    assert.equal(status, 200);
    assert.deepEqual(data, { ok: false, detail: "连接失败或权限不足" });
    assert.equal(JSON.stringify(data).includes("s3cret-pass"), false);
  } finally {
    await harness.close();
  }
});
