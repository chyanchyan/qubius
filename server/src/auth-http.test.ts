import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AppConfig } from "./config.js";
import { createAppServer } from "./http.js";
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
    ...(options.shutdownToken ? { shutdownToken: options.shutdownToken } : {}),
    ...(options.shutdown ? { shutdown: options.shutdown } : {}),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    configDir: base,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // 测试里用了全局 fetch（undici 会保留 keep-alive 连接），不主动断开
        // server.close 会一直等空闲连接，导致测试进程不退出。
        server.closeAllConnections?.();
      });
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

test("访问令牌与登录接口已移除：本机 API 直接可用", async () => {
  const harness = await startHarness();
  try {
    // 不再有应用层令牌：普通 API 直接返回，不再要求 X-Qubius-Token。
    const settings = await call(harness.port, "/api/settings");
    assert.equal(settings.status, 200);

    // 旧的令牌登录 / 令牌查询接口不存在（未命中路由时返回纯文本 404）。
    for (const [method, pathname] of [
      ["POST", "/api/auth/login"],
      ["POST", "/api/auth/logout"],
      ["GET", "/api/config/token"],
      ["POST", "/api/deploy/auth-token/reset"],
    ] as const) {
      const response = await fetch(`http://127.0.0.1:${harness.port}${pathname}`, {
        method,
        ...(method === "POST"
          ? { headers: { "content-type": "application/json" }, body: "{}" }
          : {}),
      });
      assert.equal(response.status, 404, `${method} ${pathname}`);
    }

    // 健康检查也不再暴露令牌相关字段。
    const health = await call(harness.port, "/api/health");
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);
    assert.equal("authRequired" in health.data, false);
    assert.equal("authTokenFile" in health.data, false);
  } finally {
    await harness.close();
  }
});

test("内部停机接口只在本机用正确令牌触发", async () => {
  const shutdownToken = "shutdown-token-0123456789abcdef";
  const reasons: string[] = [];
  const harness = await startHarness({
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

test("config.projectRoots 优先于 QUBIUS_PROJECT_ROOTS 和默认目录", async () => {
  const roots = fs.mkdtempSync(path.join(os.tmpdir(), "rc-auth-cfg-roots-"));
  const insidePath = path.join(roots, "repo");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "rc-auth-cfg-notroot-"));
  fs.mkdirSync(insidePath, { recursive: true });
  const harness = await startHarness({ config: { projectRoots: [roots] } });
  // 配置文件里的 projectRoots 应该完全取代环境变量。
  const savedRoots = process.env.QUBIUS_PROJECT_ROOTS;
  process.env.QUBIUS_PROJECT_ROOTS = outside;
  try {
    const inside = await request(harness.port, "POST", "/api/projects", {}, {
      id: "cfg-root-inside",
      name: "配置根内",
      path: insidePath,
    });
    assert.equal(inside.status, 400);
    assert.match(String(inside.data.error), /不是 git 仓库/);

    const rejected = await request(harness.port, "POST", "/api/projects", {}, {
      id: "cfg-root-outside",
      name: "配置根外",
      path: outside,
    });
    assert.equal(rejected.status, 403);
    assert.match(String(rejected.data.error), /config\.yaml 设置 projectRoots/);
  } finally {
    if (savedRoots === undefined) delete process.env.QUBIUS_PROJECT_ROOTS;
    else process.env.QUBIUS_PROJECT_ROOTS = savedRoots;
    fs.rmSync(roots, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
    await harness.close();
  }
});

test("设置页保存的 projectRoots 立即生效，并优先于 config.yaml 和环境变量", async () => {
  const configRoots = fs.mkdtempSync(path.join(os.tmpdir(), "rc-auth-set-cfg-"));
  const settingsRoots = fs.mkdtempSync(path.join(os.tmpdir(), "rc-auth-set-roots-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "rc-auth-set-outside-"));
  const settingsInside = path.join(settingsRoots, "repo");
  const configInside = path.join(configRoots, "repo");
  fs.mkdirSync(settingsInside, { recursive: true });
  fs.mkdirSync(configInside, { recursive: true });
  const harness = await startHarness({ config: { projectRoots: [configRoots] } });
  const savedRoots = process.env.QUBIUS_PROJECT_ROOTS;
  process.env.QUBIUS_PROJECT_ROOTS = configRoots;
  try {
    const saved = await request(harness.port, "PUT", "/api/settings", {}, {
      projectRoots: [settingsRoots],
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.data.projectRoots, [settingsRoots]);

    // 设置页的根目录覆盖 config.yaml / 环境变量：只在设置根目录里的路径放行。
    const inside = await request(harness.port, "POST", "/api/projects", {}, {
      id: "set-root-inside",
      name: "设置根内",
      path: settingsInside,
    });
    assert.equal(inside.status, 400);
    assert.match(String(inside.data.error), /不是 git 仓库/);

    const configRootRejected = await request(harness.port, "POST", "/api/projects", {}, {
      id: "set-root-config",
      name: "配置根内",
      path: configInside,
    });
    assert.equal(configRootRejected.status, 403);

    const outsideRejected = await request(harness.port, "POST", "/api/projects", {}, {
      id: "set-root-outside",
      name: "设置根外",
      path: outside,
    });
    assert.equal(outsideRejected.status, 403);
    assert.match(String(outsideRejected.data.error), /设置 → 其他/);

    // 清除设置后回退到 config.yaml 的根目录，设置根目录不再放行。
    const cleared = await request(harness.port, "PUT", "/api/settings", {}, {
      projectRoots: null,
    });
    assert.equal(cleared.status, 200);
    assert.equal("projectRoots" in cleared.data, false);

    const configRootInside = await request(harness.port, "POST", "/api/projects", {}, {
      id: "set-root-cleared-config",
      name: "清除后配置根内",
      path: configInside,
    });
    assert.equal(configRootInside.status, 400);
    assert.match(String(configRootInside.data.error), /不是 git 仓库/);

    const settingsRootRejected = await request(harness.port, "POST", "/api/projects", {}, {
      id: "set-root-cleared-settings",
      name: "清除后设置根内",
      path: settingsInside,
    });
    assert.equal(settingsRootRejected.status, 403);
  } finally {
    if (savedRoots === undefined) delete process.env.QUBIUS_PROJECT_ROOTS;
    else process.env.QUBIUS_PROJECT_ROOTS = savedRoots;
    fs.rmSync(configRoots, { recursive: true, force: true });
    fs.rmSync(settingsRoots, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
    await harness.close();
  }
});

test("项目根目录被拒时返回建议目录，设置接口可追加并立即放行", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "rc-auth-suggest-"));
  const target = path.join(parent, "repo");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "rc-auth-suggest-out-"));
  const outsideTarget = path.join(outside, "repo");
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(outsideTarget, { recursive: true });
  const harness = await startHarness({ config: { projectRoots: [] } });
  try {
    const rejected = await request(harness.port, "POST", "/api/projects", {}, {
      id: "suggest-denied",
      name: "被拒",
      path: target,
    });
    assert.equal(rejected.status, 403);
    assert.equal(rejected.data.code, "project-root-denied");
    assert.equal(rejected.data.path, target);
    // 建议加入的是仓库母目录，加入后同一目录下的项目都能添加。
    assert.equal(rejected.data.suggestedRoot, parent);

    const added = await request(harness.port, "POST", "/api/settings/project-roots", {}, {
      root: String(rejected.data.suggestedRoot),
    });
    assert.equal(added.status, 200);
    assert.equal(added.data.ok, true);
    assert.equal(added.data.added, true);
    assert.deepEqual(added.data.projectRoots, [parent]);

    // 重试通过根目录校验，只会在 git 仓库检查处失败。
    const retried = await request(harness.port, "POST", "/api/projects", {}, {
      id: "suggest-retried",
      name: "重试",
      path: target,
    });
    assert.equal(retried.status, 400);
    assert.match(String(retried.data.error), /不是 git 仓库/);

    // 只追加建议目录，不会顺带放行无关目录。
    const stillDenied = await request(harness.port, "POST", "/api/projects", {}, {
      id: "suggest-outside",
      name: "目录外",
      path: outsideTarget,
    });
    assert.equal(stillDenied.status, 403);

    // 重复确认同一个根目录是幂等的。
    const again = await request(harness.port, "POST", "/api/settings/project-roots", {}, {
      root: parent,
    });
    assert.equal(again.status, 200);
    assert.equal(again.data.added, false);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
    await harness.close();
  }
});

test("config.projectRoots 显式空数组时 fail-closed", async () => {
  const harness = await startHarness({ config: { projectRoots: [] } });
  try {
    // configDir 本来在默认根目录内；显式空数组必须拒绝所有新增。
    const rejected = await request(harness.port, "POST", "/api/projects", {}, {
      id: "cfg-empty-roots",
      name: "空根",
      path: harness.configDir,
    });
    assert.equal(rejected.status, 403);
  } finally {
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
