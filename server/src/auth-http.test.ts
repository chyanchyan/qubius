import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AppConfig } from "./config.js";
import { createAuthThrottle, isLoopbackAddress } from "./auth-throttle.js";
import type { AuthTokenState } from "./credential-reset.js";
import { createAppServer, isLoopbackHostEntry, warnInsecureExposure } from "./http.js";
import { Runtime } from "./runtime.js";
import type { StoredSettings } from "./settings.js";
import { Store } from "./store.js";
import type { Effort } from "./types.js";

interface Harness {
  port: number;
  configDir: string;
  close: () => Promise<void>;
}

async function startHarness(
  options: {
    authToken?: string;
    authTokenState?: AuthTokenState;
    allowedHosts?: string[];
    config?: Partial<AppConfig>;
    shutdownToken?: string;
    shutdown?: (reason: string) => void;
  } = {},
): Promise<Harness> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rc-auth-http-"));
  const dataDir = path.join(base, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const config: AppConfig = {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    maxConcurrent: 1,
    configDir: base,
    role: "primary",
    projects: [],
    // 默认不写 allowedHosts：验证直接构造的测试夹具也走默认回环白名单。
    ...(options.allowedHosts ? { allowedHosts: options.allowedHosts } : {}),
    ...options.config,
  };
  const settings = {
    current: {
      providers: [],
      effort: "high" as Effort,
      maxConcurrent: 4,
    } satisfies StoredSettings,
  };
  const store = new Store(dataDir);
  const runtime = new Runtime(store, {
    maxConcurrent: 1,
    fake: true,
    credential: () => ({ apiKey: "", baseUrl: "" }),
    permission: () => "acceptEdits",
    secrets: () => [],
  });
  const server = createAppServer({
    config,
    store,
    runtime,
    webDist: path.join(base, "web"),
    settings,
    permissions: { current: {} },
    repoRoot: base,
    authToken: options.authToken,
    ...(options.authTokenState ? { authTokenState: options.authTokenState } : {}),
    ...(options.shutdownToken ? { shutdownToken: options.shutdownToken } : {}),
    ...(options.shutdown ? { shutdown: options.shutdown } : {}),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    configDir: base,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await runtime.shutdown().catch(() => undefined);
      await store.flush().catch(() => undefined);
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}

function call(
  port: number,
  pathname: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; data: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: pathname, method: "GET", headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode ?? 0,
            data: text ? JSON.parse(text) as Record<string, unknown> : {},
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("未配置 allowedHosts 时默认拒绝外部 Host，允许回环 Host", async () => {
  const harness = await startHarness();
  try {
    const evil = await call(harness.port, "/api/settings", { host: "evil.example" });
    assert.equal(evil.status, 403);
    assert.equal(evil.data.error, "Host 不被允许");

    const loopback = await call(harness.port, "/api/settings");
    assert.equal(loopback.status, 200);

    const localhost = await call(harness.port, "/api/settings", { host: `localhost:${harness.port}` });
    assert.equal(localhost.status, 200);

    const ipv6 = await call(harness.port, "/api/settings", { host: `[::1]:${harness.port}` });
    assert.equal(ipv6.status, 200);

    // 健康检查同样先过 Host 校验。
    const healthEvil = await call(harness.port, "/api/health", { host: "evil.example" });
    assert.equal(healthEvil.status, 403);
  } finally {
    await harness.close();
  }
});

test("allowedHosts 显式空数组回退默认白名单，不会绕过 Host 校验", async () => {
  const harness = await startHarness({ allowedHosts: [] });
  try {
    const evil = await call(harness.port, "/api/settings", { host: "evil.example" });
    assert.equal(evil.status, 403);
    assert.equal(evil.data.error, "Host 不被允许");

    // 空数组按“未配置”处理，回环主机仍然可用。
    const loopback = await call(harness.port, "/api/settings");
    assert.equal(loopback.status, 200);
  } finally {
    await harness.close();
  }
});

test("直接构造 AppConfig 的 authToken 也生效，auth: false 可显式关闭", async () => {
  const token = "0123456789abcdef0123456789abcdef";
  const enabled = await startHarness({ config: { authToken: token } });
  try {
    const missing = await call(enabled.port, "/api/settings");
    assert.equal(missing.status, 401);
    const withToken = await call(enabled.port, "/api/settings", { "x-qubius-token": token });
    assert.equal(withToken.status, 200);
  } finally {
    await enabled.close();
  }

  const disabled = await startHarness({ config: { authToken: token, auth: false } });
  try {
    const settings = await call(disabled.port, "/api/settings");
    assert.equal(settings.status, 200);
  } finally {
    await disabled.close();
  }
});

test("启用令牌后 API 需要令牌，健康检查豁免", async () => {
  const token = "0123456789abcdef0123456789abcdef";
  const harness = await startHarness({ authToken: token });
  try {
    const missing = await call(harness.port, "/api/settings");
    assert.equal(missing.status, 401);
    assert.equal(missing.data.error, "需要访问令牌");
    // 401 响应不能回显令牌。
    assert.equal(JSON.stringify(missing.data).includes(token), false);

    const wrong = await call(harness.port, "/api/settings", { "x-qubius-token": "wrong-token" });
    assert.equal(wrong.status, 401);

    const viaHeader = await call(harness.port, "/api/settings", { "x-qubius-token": token });
    assert.equal(viaHeader.status, 200);

    const viaBearer = await call(harness.port, "/api/settings", {
      authorization: `Bearer ${token}`,
    });
    assert.equal(viaBearer.status, 200);

    const viaCookie = await call(harness.port, "/api/settings", {
      cookie: `theme=dark; qubius_token=${token}`,
    });
    assert.equal(viaCookie.status, 200);

    // 部署脚本探活不要求令牌。
    const health = await call(harness.port, "/api/health");
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);
  } finally {
    await harness.close();
  }
});

function request(
  port: number,
  method: string,
  pathname: string,
  headers: Record<string, string> = {},
  body?: unknown,
): Promise<{ status: number; data: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method,
        headers: {
          ...headers,
          ...(payload === undefined
            ? {}
            : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode ?? 0,
            data: text ? JSON.parse(text) as Record<string, unknown> : {},
          });
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

test("令牌重置宽限期只放行不敏感的只读请求", async () => {
  const current = "current-token-0123456789abcdef";
  const previous = "previous-token-0123456789abcd";
  const state: AuthTokenState = {
    current,
    previous,
    previousUntil: Date.now() + 60_000,
    source: "env",
  };
  const harness = await startHarness({ authTokenState: state });
  try {
    const old = { "x-qubius-token": previous };
    // 普通只读接口在宽限期内仍接受旧令牌，避免页面自动刷新立刻 401。
    const projects = await request(harness.port, "GET", "/api/projects", old);
    assert.equal(projects.status, 200);

    // 敏感接口不认旧令牌：令牌明文、设置（含 API key）、部署、终端、实例详情
    // （secondary.logTail 可能含部署输出/仓库地址），以及会话/SSE/归档/技能等
    // 会暴露内容的接口。
    for (const [method, pathname] of [
      ["GET", "/api/config/token"],
      ["GET", "/api/settings"],
      ["GET", "/api/deploy/status"],
      ["GET", "/api/terminal"],
      ["GET", "/api/terminal/t1/stream"],
      ["GET", "/api/instance"],
      ["GET", "/api/events"],
      ["GET", "/api/sessions"],
      ["GET", "/api/archive"],
      ["GET", "/api/skills"],
      ["GET", "/api/push"],
      ["GET", "/api/schedules"],
      ["GET", "/api/edge"],
      ["GET", "/api/inbox"],
      ["GET", "/api/agents"],
      // /api/hooks 用 URL 里的 token 鉴权，不参与访问令牌宽限，另行覆盖。
      ["GET", "/api/projects/p1/schedules"],
      ["GET", "/api/projects/p1/sessions"],
      ["GET", "/api/projects/p1/context"],
      ["PUT", "/api/settings"],
    ] as const) {
      const result = await request(harness.port, method, pathname, old, method === "PUT" ? {} : undefined);
      assert.equal(result.status, 401, `${method} ${pathname} 不应接受旧令牌`);
    }
    // 写操作同样只认当前令牌。
    const create = await request(harness.port, "POST", "/api/projects", old, {});
    assert.equal(create.status, 401);

    const tokenWithNew = await request(harness.port, "GET", "/api/config/token", {
      "x-qubius-token": current,
    });
    assert.equal(tokenWithNew.status, 200);
    assert.equal(tokenWithNew.data.token, current);

    // 宽限期结束后旧令牌连只读接口也不能用。
    state.previousUntil = Date.now() - 1;
    const expired = await request(harness.port, "GET", "/api/projects", old);
    assert.equal(expired.status, 401);
  } finally {
    await harness.close();
  }
});

test("内部停机接口只在本机用正确令牌触发，且不要求访问令牌", async () => {
  const shutdownToken = "shutdown-token-0123456789abcdef";
  const reasons: string[] = [];
  const harness = await startHarness({
    // 即使启用了访问令牌，部署任务也只需要 shutdown 令牌。
    authToken: "0123456789abcdef0123456789abcdef",
    shutdownToken,
    shutdown: (reason) => reasons.push(reason),
  });
  try {
    const post = (headers: Record<string, string>) =>
      fetch(`http://127.0.0.1:${harness.port}/api/internal/shutdown`, { method: "POST", headers });

    const wrong = await post({ "x-qubius-shutdown-token": "wrong" });
    assert.equal(wrong.status, 403);
    assert.deepEqual(reasons, []);

    const missing = await post({});
    assert.equal(missing.status, 403);

    // 经代理转发（即使来源是回环）不能触发停机，即使 shutdown token 正确。
    const proxied = await post({
      "x-qubius-shutdown-token": shutdownToken,
      "x-qubius-proxied": "1",
      "x-forwarded-for": "203.0.113.9",
    });
    assert.equal(proxied.status, 403);
    assert.deepEqual(reasons, []);

    const ok = await post({ "x-qubius-shutdown-token": shutdownToken });
    assert.equal(ok.status, 202);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(reasons, ["deploy-shutdown"]);

    // 没有配置 shutdownToken（普通嵌入/测试）时接口不存在。
    const disabled = await startHarness({});
    try {
      const response = await fetch(`http://127.0.0.1:${disabled.port}/api/internal/shutdown`, {
        method: "POST",
        headers: { "x-qubius-shutdown-token": "x" },
      });
      assert.equal(response.status, 404);
    } finally {
      await disabled.close();
    }
  } finally {
    await harness.close();
  }
});

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 超时`)), ms);
    timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

interface EventStream {
  status: number;
  closed: Promise<void>;
  destroy: () => void;
}

/** 建立 /api/events SSE；headers 到达后才 resolve，确保服务端已登记这条流。 */
function openEvents(
  port: number,
  token: string,
  extraHeaders: Record<string, string> = {},
): Promise<EventStream> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/api/events",
        method: "GET",
        headers: { "x-qubius-token": token, ...extraHeaders },
      },
      (res) => {
        res.resume();
        const closed = new Promise<void>((done) => {
          res.once("close", () => done());
          res.once("end", () => done());
        });
        resolve({ status: res.statusCode ?? 0, closed, destroy: () => req.destroy() });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("认证失败限速只作用于非回环来源，锁定期间给 Retry-After", () => {
  let now = 1_000;
  const throttle = createAuthThrottle({ now: () => now });
  const attacker = "203.0.113.9";

  for (let i = 0; i < 19; i += 1) {
    assert.deepEqual(throttle.check(attacker), { allowed: true });
    throttle.fail(attacker);
  }
  // 第 20 次失败触发 5 分钟锁定。
  throttle.fail(attacker);
  const locked = throttle.check(attacker);
  assert.equal(locked.allowed, false);
  if (!locked.allowed) assert.equal(locked.retryAfter, 300);

  // 锁定期内继续失败不会延长锁定。
  throttle.fail(attacker);
  now += 299_000;
  assert.equal(throttle.check(attacker).allowed, false);
  // 到期后自动解锁并清空失败记录。
  now += 1_000;
  assert.equal(throttle.check(attacker).allowed, true);
  assert.equal(throttle.size(), 0);
});

test("正确令牌清空失败记录", () => {
  const throttle = createAuthThrottle();
  const client = "198.51.100.7";
  for (let i = 0; i < 19; i += 1) throttle.fail(client);
  throttle.succeed(client);
  assert.equal(throttle.size(), 0);
  // 清零后重新计数，再失败 19 次仍不锁定。
  for (let i = 0; i < 19; i += 1) {
    assert.equal(throttle.check(client).allowed, true);
    throttle.fail(client);
  }
  assert.equal(throttle.check(client).allowed, true);
});

test("回环来源不受失败限速影响", () => {
  const throttle = createAuthThrottle();
  for (const address of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
    assert.equal(isLoopbackAddress(address), true);
    for (let i = 0; i < 100; i += 1) throttle.fail(address);
    assert.deepEqual(throttle.check(address), { allowed: true });
  }
  assert.equal(throttle.size(), 0);
});

test("HTTP 上限速不锁回环来源：连续错误令牌仍是 401 而不是 429", async () => {
  const harness = await startHarness({ authToken: "0123456789abcdef0123456789abcdef" });
  try {
    for (let i = 0; i < 25; i += 1) {
      const result = await request(harness.port, "GET", "/api/settings", {
        "x-qubius-token": `wrong-${i}`,
      });
      assert.equal(result.status, 401);
    }
  } finally {
    await harness.close();
  }
});

test("POST /api/auth/login 校验令牌并写入 HttpOnly Cookie，不要求请求头令牌", async () => {
  const token = "0123456789abcdef0123456789abcdef";
  const harness = await startHarness({ authToken: token });
  try {
    const response = await fetch(`http://127.0.0.1:${harness.port}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    assert.equal(response.status, 200);
    const bodyText = await response.text();
    assert.deepEqual(JSON.parse(bodyText), { ok: true });
    const cookie = response.headers.get("set-cookie") ?? "";
    assert.match(cookie, /qubius_token=0123456789abcdef0123456789abcdef/);
    assert.match(cookie, /Path=\//);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.match(cookie, /Max-Age=604800/);
    // 非 https 不加 Secure。
    assert.equal(cookie.includes("Secure"), false);
    // 响应体不回显令牌。
    assert.equal(bodyText.includes(token), false);

    // Cookie 可用于后续 API。
    const viaCookie = await request(harness.port, "GET", "/api/settings", {
      cookie: `qubius_token=${token}`,
    });
    assert.equal(viaCookie.status, 200);

    const wrong = await fetch(`http://127.0.0.1:${harness.port}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: "wrong-token" }),
    });
    assert.equal(wrong.status, 401);

    // 登录接口仍然要求 JSON（不能借它绕过 Content-Type 校验）。
    const notJson = await fetch(`http://127.0.0.1:${harness.port}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ token }),
    });
    assert.equal(notJson.status, 415);

    // 经 https 代理转发时追加 Secure。
    const secure = await fetch(`http://127.0.0.1:${harness.port}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-proto": "https" },
      body: JSON.stringify({ token }),
    });
    assert.equal(secure.status, 200);
    assert.match(secure.headers.get("set-cookie") ?? "", /; Secure/);
  } finally {
    await harness.close();
  }
});

test("POST /api/auth/logout 无条件下发过期 Cookie，不需要访问令牌", async () => {
  const token = "0123456789abcdef0123456789abcdef";
  const harness = await startHarness({ authToken: token });
  try {
    // 不带任何令牌也能调用（HttpOnly Cookie 由浏览器自动携带，前端无法读取/删除）。
    const response = await fetch(`http://127.0.0.1:${harness.port}/api/auth/logout`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(response.headers.get("cache-control"), "no-store");
    const cookie = response.headers.get("set-cookie") ?? "";
    assert.match(cookie, /^qubius_token=;/);
    assert.match(cookie, /Path=\//);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.match(cookie, /Max-Age=0/);
    assert.equal(cookie.includes("Secure"), false);

    // 经 https 代理时同样加 Secure。
    const secure = await fetch(`http://127.0.0.1:${harness.port}/api/auth/logout`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-proto": "https" },
      body: JSON.stringify({}),
    });
    assert.equal(secure.status, 200);
    assert.match(secure.headers.get("set-cookie") ?? "", /; Secure/);

    // 仍要求 JSON 与合法来源，不能借登出接口绕过基础校验。
    const notJson = await fetch(`http://127.0.0.1:${harness.port}/api/auth/logout`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    });
    assert.equal(notJson.status, 415);

    const crossSite = await fetch(`http://127.0.0.1:${harness.port}/api/auth/logout`, {
      method: "POST",
      headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" },
      body: "{}",
    });
    assert.equal(crossSite.status, 403);
  } finally {
    await harness.close();
  }
});

test("重置令牌会断开已建立的 /api/events，旧令牌宽限期内不能再建流", async () => {
  const current = "current-token-0123456789abcdef";
  const harness = await startHarness({ authToken: current });
  const savedConfigDir = process.env.QUBIUS_CONFIG_DIR;
  const savedEnvFile = process.env.QUBIUS_ENV;
  // 重置会写 env/配置文件；必须指到临时目录，不能碰真实配置。
  process.env.QUBIUS_CONFIG_DIR = harness.configDir;
  delete process.env.QUBIUS_ENV;
  try {
    const stream = await openEvents(harness.port, current);
    assert.equal(stream.status, 200);
    // gzip 压缩的 SSE 也要在重置时被断开，不能只清理未压缩连接。
    const gzipStream = await openEvents(harness.port, current, { "accept-encoding": "gzip" });
    assert.equal(gzipStream.status, 200);
    try {
      const reset = await request(harness.port, "POST", "/api/deploy/auth-token/reset", {
        "x-qubius-token": current,
      }, {});
      assert.equal(reset.status, 200);
      const newToken = String(reset.data.token);
      assert.notEqual(newToken, current);

      // 已登记的长连接被主动断开，而不是继续用旧令牌推送。
      await withTimeout(stream.closed, 2_000, "SSE 未在重置后关闭");
      await withTimeout(gzipStream.closed, 2_000, "gzip SSE 未在重置后关闭");

      // 旧令牌在宽限期内也不能再建立 SSE。
      const oldStream = await openEvents(harness.port, current);
      assert.equal(oldStream.status, 401);
      oldStream.destroy();

      const fresh = await request(harness.port, "GET", "/api/projects", {
        "x-qubius-token": newToken,
      });
      assert.equal(fresh.status, 200);
    } finally {
      stream.destroy();
      gzipStream.destroy();
    }
  } finally {
    if (savedConfigDir === undefined) delete process.env.QUBIUS_CONFIG_DIR;
    else process.env.QUBIUS_CONFIG_DIR = savedConfigDir;
    if (savedEnvFile === undefined) delete process.env.QUBIUS_ENV;
    else process.env.QUBIUS_ENV = savedEnvFile;
    await harness.close();
  }
});

test("新增项目只允许在受控根目录内，默认包含 home", async () => {
  const harness = await startHarness();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rc-auth-home-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "rc-auth-outside-"));
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const insidePath = path.join(home, "code", "app");
    fs.mkdirSync(insidePath, { recursive: true });
    // 通过路径校验后才会检查 git；非仓库返回 400，证明没有被 403 拦下。
    const inside = await request(harness.port, "POST", "/api/projects", {}, {
      id: "inside-home",
      name: "home 内",
      path: insidePath,
    });
    assert.equal(inside.status, 400);
    assert.match(String(inside.data.error), /不是 git 仓库/);

    const rejected = await request(harness.port, "POST", "/api/projects", {}, {
      id: "outside-home",
      name: "home 外",
      path: outside,
    });
    assert.equal(rejected.status, 403);
    assert.match(String(rejected.data.error), /允许的项目根目录/);
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
    await harness.close();
  }
});

test("QUBIUS_PROJECT_ROOTS 覆盖默认项目根目录", async () => {
  const harness = await startHarness();
  const roots = fs.mkdtempSync(path.join(os.tmpdir(), "rc-auth-roots-"));
  const insidePath = path.join(roots, "repo");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "rc-auth-notroot-"));
  fs.mkdirSync(insidePath, { recursive: true });
  const savedRoots = process.env.QUBIUS_PROJECT_ROOTS;
  process.env.QUBIUS_PROJECT_ROOTS = roots;
  try {
    const inside = await request(harness.port, "POST", "/api/projects", {}, {
      id: "root-inside",
      name: "根内",
      path: insidePath,
    });
    assert.equal(inside.status, 400);
    assert.match(String(inside.data.error), /不是 git 仓库/);

    const rejected = await request(harness.port, "POST", "/api/projects", {}, {
      id: "root-outside",
      name: "根外",
      path: outside,
    });
    assert.equal(rejected.status, 403);
  } finally {
    if (savedRoots === undefined) delete process.env.QUBIUS_PROJECT_ROOTS;
    else process.env.QUBIUS_PROJECT_ROOTS = savedRoots;
    fs.rmSync(roots, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
    await harness.close();
  }
});

test("QUBIUS_PROJECT_ROOTS 只含分隔符时 fail-closed，不回退默认根目录", async () => {
  const harness = await startHarness();
  const savedRoots = process.env.QUBIUS_PROJECT_ROOTS;
  process.env.QUBIUS_PROJECT_ROOTS = path.delimiter;
  try {
    // configDir 本来在默认根目录内；显式配置无效时必须拒绝而不是放行。
    const rejected = await request(harness.port, "POST", "/api/projects", {}, {
      id: "empty-roots",
      name: "空根",
      path: harness.configDir,
    });
    assert.equal(rejected.status, 403);
  } finally {
    if (savedRoots === undefined) delete process.env.QUBIUS_PROJECT_ROOTS;
    else process.env.QUBIUS_PROJECT_ROOTS = savedRoots;
    await harness.close();
  }
});

test("bypassPermissions 只允许管理请求：代理转发/非管理请求被 403", async () => {
  const roots = fs.mkdtempSync(path.join(os.tmpdir(), "rc-auth-bypass-"));
  const insidePath = path.join(roots, "repo");
  fs.mkdirSync(insidePath, { recursive: true });
  const harness = await startHarness({
    config: {
      projects: [{
        id: "p1",
        name: "P1",
        path: insidePath,
        permission: "acceptEdits",
        isolated: false,
      }],
    },
  });
  const savedRoots = process.env.QUBIUS_PROJECT_ROOTS;
  process.env.QUBIUS_PROJECT_ROOTS = roots;
  try {
    // 经代理转发（带 x-forwarded-host）不是本机直连，不能设置 bypassPermissions。
    const create = await request(harness.port, "POST", "/api/projects", {
      "x-forwarded-host": "lan.example",
    }, {
      id: "bypass-create",
      name: "Bypass",
      path: insidePath,
      permission: "bypassPermissions",
    });
    assert.equal(create.status, 403);
    assert.match(String(create.data.error), /bypassPermissions|管理接口/);

    const created = await request(harness.port, "POST", "/api/projects/new", {
      "x-forwarded-host": "lan.example",
    }, {
      name: "bypass-new",
      parent: roots,
      permission: "bypassPermissions",
    });
    assert.equal(created.status, 403);

    const update = await request(harness.port, "PUT", "/api/projects/p1", {
      "x-forwarded-host": "lan.example",
    }, { permission: "bypassPermissions" });
    assert.equal(update.status, 403);

    // 本机直连是管理请求：放行到既有校验（非 git 目录返回 400，而不是 403）。
    const local = await request(harness.port, "POST", "/api/projects", {}, {
      id: "bypass-local",
      name: "Local",
      path: insidePath,
      permission: "bypassPermissions",
    });
    assert.equal(local.status, 400);
    assert.match(String(local.data.error), /不是 git 仓库/);
  } finally {
    if (savedRoots === undefined) delete process.env.QUBIUS_PROJECT_ROOTS;
    else process.env.QUBIUS_PROJECT_ROOTS = savedRoots;
    fs.rmSync(roots, { recursive: true, force: true });
    await harness.close();
  }
});

test("启动告警：auth 关闭且 allowedHosts 含非回环主机时输出高优先级提示", () => {
  const warnings: string[] = [];
  // 全回环白名单不告警。
  assert.deepEqual(
    warnInsecureExposure(undefined, ["127.0.0.1", "[::1]:8787", "localhost"], (m) => warnings.push(m)),
    [],
  );
  assert.deepEqual(warnings, [] as string[]);
  assert.equal(isLoopbackHostEntry("127.0.0.1:8787"), true);
  assert.equal(isLoopbackHostEntry("code.example.com"), false);

  const exposed = warnInsecureExposure(
    undefined,
    ["127.0.0.1", "code.example.com"],
    (m) => warnings.push(m),
  );
  assert.deepEqual(exposed, ["code.example.com"]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /\[security\]/);
  assert.match(warnings[0] ?? "", /code\.example\.com/);

  // 启用令牌后不再告警。
  warnings.length = 0;
  assert.deepEqual(
    warnInsecureExposure("token-value", ["code.example.com"], (m) => warnings.push(m)),
    [],
  );
  assert.deepEqual(warnings, [] as string[]);
});

test("经代理标记的回环请求按 X-Forwarded-For 计数，不享受回环豁免", async () => {
  const token = "0123456789abcdef0123456789abcdef";
  const harness = await startHarness({ authToken: token });
  try {
    const proxied = (forwardedFor: string, provided: string) => ({
      "content-type": "application/json",
      "x-qubius-proxied": "1",
      "x-forwarded-for": forwardedFor,
      "x-qubius-token": provided,
    });
    const settingsUrl = `http://127.0.0.1:${harness.port}/api/settings`;

    // 同一个 XFF 客户端连续失败 20 次后锁定。
    for (let i = 0; i < 20; i += 1) {
      const wrong = await fetch(settingsUrl, { headers: proxied("203.0.113.50", `wrong-${i}`) });
      assert.equal(wrong.status, 401);
    }
    const locked = await fetch(settingsUrl, { headers: proxied("203.0.113.50", "wrong-locked") });
    assert.equal(locked.status, 429);
    const retryAfter = Number(locked.headers.get("retry-after"));
    assert.ok(retryAfter > 0 && retryAfter <= 300);

    // 锁定优先于令牌比较：即使带当前令牌也还是 429。
    const correctWhileLocked = await fetch(settingsUrl, { headers: proxied("203.0.113.50", token) });
    assert.equal(correctWhileLocked.status, 429);

    // 另一个代理客户端不受影响。
    const other = await fetch(settingsUrl, { headers: proxied("203.0.113.51", "wrong-other") });
    assert.equal(other.status, 401);
  } finally {
    await harness.close();
  }
});

test("QUBIUS_PROJECT_ROOTS 支持 ~/ 展开并 resolve", async () => {
  const harness = await startHarness();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rc-auth-roots-home-"));
  const insidePath = path.join(home, "repos", "app");
  fs.mkdirSync(insidePath, { recursive: true });
  const savedHome = process.env.HOME;
  const savedRoots = process.env.QUBIUS_PROJECT_ROOTS;
  process.env.HOME = home;
  process.env.QUBIUS_PROJECT_ROOTS = "~/repos";
  try {
    const inside = await request(harness.port, "POST", "/api/projects", {}, {
      id: "tilde-root",
      name: "波浪号根",
      path: insidePath,
    });
    assert.equal(inside.status, 400);
    assert.match(String(inside.data.error), /不是 git 仓库/);

    const outside = await request(harness.port, "POST", "/api/projects", {}, {
      id: "tilde-outside",
      name: "根外",
      path: path.join(home, "elsewhere"),
    });
    assert.equal(outside.status, 403);
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedRoots === undefined) delete process.env.QUBIUS_PROJECT_ROOTS;
    else process.env.QUBIUS_PROJECT_ROOTS = savedRoots;
    fs.rmSync(home, { recursive: true, force: true });
    await harness.close();
  }
});

test("X-Forwarded-For 不是合法 IP 时不作为限速 key（回退回环、仍豁免）", async () => {
  const token = "0123456789abcdef0123456789abcdef";
  const harness = await startHarness({ authToken: token });
  try {
    const url = `http://127.0.0.1:${harness.port}/api/settings`;
    for (let i = 0; i < 25; i += 1) {
      const result = await fetch(url, {
        headers: {
          "content-type": "application/json",
          "x-qubius-proxied": "1",
          "x-forwarded-for": "not-an-ip, 203.0.113.9",
          "x-qubius-token": `wrong-${i}`,
        },
      });
      assert.equal(result.status, 401, "非法 XFF 不应被当作限速 key");
    }
  } finally {
    await harness.close();
  }
});

test("QUBIUS_PROJECT_ROOTS 全部无效时 fail-closed，不回退家目录", async () => {
  const harness = await startHarness();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rc-auth-invalid-roots-"));
  const insideHome = path.join(home, "code", "app");
  fs.mkdirSync(insideHome, { recursive: true });
  const savedHome = process.env.HOME;
  const savedRoots = process.env.QUBIUS_PROJECT_ROOTS;
  process.env.HOME = home;
  process.env.QUBIUS_PROJECT_ROOTS = "~other/repo";
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    const rejected = await request(harness.port, "POST", "/api/projects", {}, {
      id: "invalid-roots",
      name: "无效根",
      path: insideHome,
    });
    assert.equal(rejected.status, 403);
    assert.equal(warnings.some((line) => line.includes("QUBIUS_PROJECT_ROOTS")), true);
  } finally {
    console.warn = originalWarn;
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedRoots === undefined) delete process.env.QUBIUS_PROJECT_ROOTS;
    else process.env.QUBIUS_PROJECT_ROOTS = savedRoots;
    fs.rmSync(home, { recursive: true, force: true });
    await harness.close();
  }
});

function proxiedHeaders(forwardedFor: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-qubius-proxied": "1",
    "x-forwarded-for": forwardedFor,
    ...extra,
  };
}

test("未携带令牌的普通请求不计数，不会把正常用户锁在门外", async () => {
  const token = "0123456789abcdef0123456789abcdef";
  const harness = await startHarness({ authToken: token });
  try {
    const url = `http://127.0.0.1:${harness.port}/api/settings`;
    const xff = "198.51.100.30";
    // 首屏/SSE 重连常见的“完全没带令牌”请求：连续 25 次仍是 401，不会变 429。
    for (let i = 0; i < 25; i += 1) {
      const result = await fetch(url, { headers: proxiedHeaders(xff) });
      assert.equal(result.status, 401);
    }
    // 此时失败记录仍是 0：一次错误令牌也不会触发锁定。
    const wrong = await fetch(url, { headers: proxiedHeaders(xff, { "x-qubius-token": "wrong" }) });
    assert.equal(wrong.status, 401);
    const ok = await fetch(url, { headers: proxiedHeaders(xff, { "x-qubius-token": token }) });
    assert.equal(ok.status, 200);
  } finally {
    await harness.close();
  }
});

test("锁定后登录接口直接 429，正确令牌也不再比较", async () => {
  const token = "0123456789abcdef0123456789abcdef";
  const harness = await startHarness({ authToken: token });
  try {
    const settingsUrl = `http://127.0.0.1:${harness.port}/api/settings`;
    const loginUrl = `http://127.0.0.1:${harness.port}/api/auth/login`;
    const xff = "198.51.100.31";
    for (let i = 0; i < 20; i += 1) {
      const wrong = await fetch(settingsUrl, {
        headers: proxiedHeaders(xff, { "x-qubius-token": `wrong-${i}` }),
      });
      assert.equal(wrong.status, 401);
    }
    const locked = await fetch(settingsUrl, {
      headers: proxiedHeaders(xff, { "x-qubius-token": "wrong" }),
    });
    assert.equal(locked.status, 429);

    // 锁定期内登录接口提交错误令牌也必须 429，不能绕过限速无限试错。
    const wrongLogin = await fetch(loginUrl, {
      method: "POST",
      headers: proxiedHeaders(xff),
      body: JSON.stringify({ token: "still-wrong" }),
    });
    assert.equal(wrongLogin.status, 429);
    const retryAfter = Number(wrongLogin.headers.get("retry-after"));
    assert.ok(retryAfter > 0 && retryAfter <= 300);

    // 锁定优先于一切：空令牌、正确令牌同样 429，服务端不再执行比较。
    for (const body of [{}, { token }]) {
      const blocked = await fetch(loginUrl, {
        method: "POST",
        headers: proxiedHeaders(xff),
        body: JSON.stringify(body),
      });
      assert.equal(blocked.status, 429);
    }
  } finally {
    await harness.close();
  }
});

test("登录成功会清空该 IP 的失败记录", async () => {
  const token = "0123456789abcdef0123456789abcdef";
  const harness = await startHarness({ authToken: token });
  try {
    const loginUrl = `http://127.0.0.1:${harness.port}/api/auth/login`;
    const settingsUrl = `http://127.0.0.1:${harness.port}/api/settings`;
    const xff = "198.51.100.33";
    for (let i = 0; i < 5; i += 1) {
      const wrong = await fetch(settingsUrl, {
        headers: proxiedHeaders(xff, { "x-qubius-token": `wrong-${i}` }),
      });
      assert.equal(wrong.status, 401);
    }
    const login = await fetch(loginUrl, {
      method: "POST",
      headers: proxiedHeaders(xff),
      body: JSON.stringify({ token }),
    });
    assert.equal(login.status, 200);
    assert.equal(login.headers.get("set-cookie")?.includes("qubius_token="), true);
    // 记录已清空：再带错误令牌是 401 而不是 429。
    const after = await fetch(settingsUrl, {
      headers: proxiedHeaders(xff, { "x-qubius-token": "wrong-again" }),
    });
    assert.equal(after.status, 401);
  } finally {
    await harness.close();
  }
});

test("登录接口空令牌不计数", async () => {
  const token = "0123456789abcdef0123456789abcdef";
  const harness = await startHarness({ authToken: token });
  try {
    const loginUrl = `http://127.0.0.1:${harness.port}/api/auth/login`;
    const settingsUrl = `http://127.0.0.1:${harness.port}/api/settings`;
    const xff = "198.51.100.32";
    for (let i = 0; i < 25; i += 1) {
      const empty = await fetch(loginUrl, {
        method: "POST",
        headers: proxiedHeaders(xff),
        body: JSON.stringify({}),
      });
      assert.equal(empty.status, 401);
    }
    // 空令牌没有累计失败：普通请求带错误令牌仍是 401，不是 429。
    const wrong = await fetch(settingsUrl, {
      headers: proxiedHeaders(xff, { "x-qubius-token": "wrong" }),
    });
    assert.equal(wrong.status, 401);
  } finally {
    await harness.close();
  }
});

test("Edge 网关头（回环 + marker + 合法 XFF）按 XFF 作为限速 key", async () => {
  const token = "0123456789abcdef0123456789abcdef";
  const harness = await startHarness({ authToken: token });
  try {
    const settingsUrl = `http://127.0.0.1:${harness.port}/api/settings`;
    const lockedIp = "192.0.2.77";
    const otherIp = "192.0.2.78";
    for (let i = 0; i < 20; i += 1) {
      const wrong = await fetch(settingsUrl, {
        headers: proxiedHeaders(lockedIp, { "x-qubius-token": `wrong-${i}` }),
      });
      assert.equal(wrong.status, 401);
    }
    const locked = await fetch(settingsUrl, {
      headers: proxiedHeaders(lockedIp, { "x-qubius-token": "wrong" }),
    });
    assert.equal(locked.status, 429);

    // 另一个真实客户端（不同 XFF）不受影响。
    const other = await fetch(settingsUrl, {
      headers: proxiedHeaders(otherIp, { "x-qubius-token": token }),
    });
    assert.equal(other.status, 200);
  } finally {
    await harness.close();
  }
});
