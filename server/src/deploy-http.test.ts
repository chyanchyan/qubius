import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AppConfig } from "./config.js";
import type { DeployForm, DeployState } from "./deploy.js";
import type { GithubVersionState } from "./github-version.js";
import { createAppServer } from "./http.js";
import { Runtime } from "./runtime.js";
import type { StoredSettings } from "./settings.js";
import { Store } from "./store.js";
import type { Effort } from "./types.js";

interface Harness {
  url: string;
  port: number;
  base: string;
  dataDir: string;
  configDir: string;
  store: Store;
  runtime: Runtime;
  close: () => Promise<void>;
}

async function startHarness(options: {
  setupRequired?: boolean;
  authToken?: string;
  authTokenSource?: "config" | "env" | "file";
  authTokenFile?: string;
} = {}): Promise<Harness> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "qubius-deploy-http-"));
  const dataDir = path.join(base, "data");
  const configDir = path.join(base, "config");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  // 用不常用的端口，避免探测到本机真实服务。
  fs.writeFileSync(path.join(configDir, "env"), [
    "QUBIUS_PRIMARY_PORT=19181",
    "QUBIUS_SECONDARY_PORT=19182",
    "",
  ].join("\n"));

  const config: AppConfig = {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    maxConcurrent: 1,
    configDir: base,
    role: "primary",
    projects: [],
  };
  const settings = {
    current: {
      effort: "high" as Effort,
      providers: [],
      maxConcurrent: 4,
    } satisfies StoredSettings,
  };
  const store = new Store(dataDir);
  const runtime = new Runtime(store, {
    maxConcurrent: 1,
    fake: true,
    credential: () => ({ apiKey: "sk-test", baseUrl: "http://127.0.0.1:9" }),
    permission: () => "acceptEdits",
    secrets: () => [],
  });
  /* 测试必须与宿主环境隔离：开发机进程里通常带着部署用的 QUBIUS_* 变量
     （真实 configDir、projects 文件、启动开关），不清掉会让断言读到线上配置。
     快照后在 close 时原样恢复。 */
  const savedEnv = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("QUBIUS_")) savedEnv.set(key, process.env[key]);
  }
  for (const key of savedEnv.keys()) delete process.env[key];
  process.env.QUBIUS_CONFIG_DIR = configDir;
  const server = createAppServer({
    config,
    store,
    runtime,
    webDist: path.join(base, "web"),
    settings,
    permissions: { current: {} },
    repoRoot: base,
    setupRequired: options.setupRequired,
    ...(options.authToken ? { authToken: options.authToken } : {}),
    ...(options.authTokenSource ? { authTokenSource: options.authTokenSource } : {}),
    ...(options.authTokenFile ? { authTokenFile: options.authTokenFile } : {}),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  // server 监听 0 时真实端口在 listen 之后才确定；部署页读取 config.port。
  config.port = address.port;
  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    base,
    dataDir,
    configDir,
    store,
    runtime,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await runtime.shutdown().catch(() => undefined);
      await store.flush().catch(() => undefined);
      for (const key of Object.keys(process.env)) {
        if (key.startsWith("QUBIUS_") && !savedEnv.has(key)) delete process.env[key];
      }
      for (const [key, value] of savedEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      // Windows 上 detached 的假部署任务可能还在退出，cwd 会短暂锁住目录。
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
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

function makeRepo(base: string, name: string): string {
  const dir = path.join(base, name);
  fs.mkdirSync(path.join(dir, "deploy"), { recursive: true });
  for (const script of ["install.sh", "start-all.sh", "build.sh"]) {
    const file = path.join(dir, "deploy", script);
    fs.writeFileSync(file, "#!/bin/bash\nexit 0\n");
    fs.chmodSync(file, 0o755);
  }
  // Windows 部署走 Node 入口；两种平台都写一份，测试在哪个平台都能跑。
  fs.writeFileSync(path.join(dir, "deploy", "deploy-job.mjs"), "process.exit(0);\n");
  fs.writeFileSync(path.join(dir, "deploy", "deploy-lib.mjs"), "export {};\n");
  fs.writeFileSync(path.join(dir, "package.json"), "{}\n");
  return dir;
}

const OPS_LOCK_SCRIPT = path.join(import.meta.dirname, "../../deploy/ops-lock.sh");

/**
 * 假的部署任务：持有 ops flock、写 running/成功状态，验证 POST → spawn 的完整链路。
 * 真实 deploy-job.sh 会自己 flock 并 mark，这里模拟同样的收尾，避免 pending 残留。
 */
function makeFakeJob(base: string): void {
  fs.mkdirSync(path.join(base, "deploy"), { recursive: true });
  const file = path.join(base, "deploy", "deploy-job.sh");
  const ops = JSON.stringify(OPS_LOCK_SCRIPT);
  // Windows 没有 flock/ops lock：直接把成功状态写出去。
  fs.writeFileSync(path.join(base, "deploy", "deploy-job.mjs"), [
    'import fs from "node:fs";',
    'import os from "node:os";',
    "const now = new Date().toISOString().replace(/\\.\\d{3}Z$/, \"Z\");",
    "const body = {",
    '  jobId: process.env.QUBIUS_DEPLOY_JOB_ID ?? "",',
    '  state: "success", step: "done", message: "部署完成", pid: null,',
    "  startedAt: process.env.QUBIUS_DEPLOY_STARTED_AT ?? now,",
    "  finishedAt: now,",
    "};",
    "fs.writeFileSync(process.env.QUBIUS_DEPLOY_STATUS, JSON.stringify(body) + \"\\n\");",
    "// 先离开仓库目录，避免测试清理临时目录时被 cwd 锁住。",
    "process.chdir(os.tmpdir());",
    "",
  ].join("\n"));
  fs.writeFileSync(file, [
    "#!/bin/bash",
    "set -u",
    'ROOT=${QUBIUS_OPS_ROOT:-}',
    `OPS=${ops}`,
    'if [ -n "$ROOT" ]; then',
    '  mkdir -p "$ROOT"',
    '  exec 7<>"$ROOT/ops.lock"',
    '  flock -n 7 || exit 3',
    '  bash "$OPS" mark --root "$ROOT" --state running --kind deploy --job-id "$QUBIUS_DEPLOY_JOB_ID" --token "$QUBIUS_OPS_TOKEN" --pid $$ 7>&- >/dev/null 2>&1 || true',
    "fi",
    'if [ -n "$ROOT" ]; then',
    '  bash "$OPS" mark --root "$ROOT" --state success --kind deploy --job-id "$QUBIUS_DEPLOY_JOB_ID" --token "$QUBIUS_OPS_TOKEN" 7>&- >/dev/null 2>&1 || true',
    "  exec 7>&-",
    "fi",
    `printf '{"jobId":"%s","state":"success","step":"done","message":"部署完成","pid":null,"startedAt":"%s","finishedAt":"%s"}\\n' \\`,
    '  "$QUBIUS_DEPLOY_JOB_ID" "$QUBIUS_DEPLOY_STARTED_AT" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$QUBIUS_DEPLOY_STATUS"',
    "exit 0",
    "",
  ].join("\n"));
  fs.chmodSync(file, 0o755);
}

async function waitFor<T>(read: () => Promise<T>, ok: (value: T) => boolean, timeout = 3000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() - start > timeout) throw new Error("等待部署状态超时");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("冷启动时 GET /api/deploy 返回 setupRequired 和从 env 推导的表单", async () => {
  const harness = await startHarness({ setupRequired: true });
  try {
    const state = await call<DeployState>(harness, "GET", "/api/deploy");
    assert.equal(state.status, 200);
    assert.equal(state.data.setupRequired, true);
    assert.equal(state.data.role, "primary");
    assert.equal(state.data.port, harness.port);
    assert.equal(state.data.configDir, harness.configDir);
    assert.equal(state.data.envFile, path.join(harness.configDir, "env"));
    assert.equal(state.data.configFile, path.join(harness.configDir, "config.yaml"));
    assert.equal(state.data.form.primaryPort, 19181);
    assert.equal(state.data.form.secondaryPort, 19182);
    assert.equal(state.data.form.startPrimary, true);
    assert.equal(state.data.form.startSecondary, false);
    assert.ok(state.data.instances.some((instance) => instance.role === "primary"));
    assert.equal(state.data.job, null);
  } finally {
    await harness.close();
  }
});

test("GET /api/deploy/github-version 没有镜像时返回可展示的状态", async () => {
  const harness = await startHarness();
  try {
    const result = await call<GithubVersionState>(harness, "GET", "/api/deploy/github-version");
    assert.equal(result.status, 200);
    assert.match(result.data.error ?? "", /没有找到 GitHub 镜像/);
    assert.equal(result.data.status, "unknown");
    assert.equal(typeof result.data.current, "string");
    assert.ok(!Number.isNaN(Date.parse(result.data.checkedAt)));
  } finally {
    await harness.close();
  }
});

test("POST /api/deploy/apply 非法 body 返回 400", async () => {
  const harness = await startHarness();
  try {
    const result = await call<{ error: string }>(harness, "POST", "/api/deploy/apply", {});
    assert.equal(result.status, 400);
    assert.ok(result.data.error.length > 0);
    assert.equal(fs.existsSync(path.join(harness.configDir, "projects.yaml")), false);
  } finally {
    await harness.close();
  }
});

test("启用的实例缺少 deploy/install.sh 时返回 400 且不启动任务", async () => {
  const harness = await startHarness();
  try {
    const state = await call<DeployState>(harness, "GET", "/api/deploy");
    const empty = path.join(harness.base, "empty");
    fs.mkdirSync(empty, { recursive: true });
    const form: DeployForm = {
      ...state.data.form,
      primaryDir: empty,
      publicHost: "code.example.com",
      startPrimary: true,
    };
    const result = await call<{ error: string }>(harness, "POST", "/api/deploy/apply", form);
    assert.equal(result.status, 400);
    assert.match(
      result.data.error,
      process.platform === "win32" ? /deploy-job\.mjs/ : /install\.sh/,
    );
    assert.equal(fs.existsSync(path.join(harness.configDir, "projects.yaml")), false);
    assert.equal(fs.existsSync(path.join(harness.configDir, "deploy.json")), false);
  } finally {
    await harness.close();
  }
});

test("POST /api/deploy/update 按当前配置启动拉取部署，且不写回强制开关", async () => {
  const harness = await startHarness();
  try {
    makeFakeJob(harness.base);
    const repo = makeRepo(harness.base, "primary");
    const dataPrimary = path.join(harness.base, "data-primary");
    fs.writeFileSync(
      path.join(harness.configDir, "config.yaml"),
      `role: primary\ndataDir: '${dataPrimary}'\n`,
    );
    fs.writeFileSync(path.join(harness.configDir, "env"), [
      "QUBIUS_PRIMARY_PORT=19181",
      "QUBIUS_SECONDARY_PORT=19182",
      `QUBIUS_PRIMARY_DIR=${repo}`,
      `QUBIUS_DATA_PRIMARY=${dataPrimary}`,
      "QUBIUS_START_PRIMARY=1",
      "QUBIUS_START_SECONDARY=0",
      "QUBIUS_PULL_LATEST=0",
      "",
    ].join("\n"));

    const result = await call<{ ok: boolean; jobId: string }>(
      harness,
      "POST",
      "/api/deploy/update",
      { forceRestart: true },
    );
    assert.equal(result.status, 202);
    assert.ok(result.data.jobId.length > 0);
    await waitFor(
      () => call<{ job: { state: string; jobId: string } | null }>(harness, "GET", "/api/deploy/status"),
      (value) => value.data.job?.state === "success" && value.data.job.jobId === result.data.jobId,
    );

    // 一键更新不改用户保存的配置；强制拉取和强制重启只作用于本次任务。
    const envText = fs.readFileSync(path.join(harness.configDir, "env"), "utf8");
    assert.match(envText, /^QUBIUS_PULL_LATEST=0$/m);
    assert.doesNotMatch(envText, /QUBIUS_PULL_PREFER_GITHUB/);
    assert.doesNotMatch(envText, /QUBIUS_DEPLOY_FORCE/);
    assert.doesNotMatch(envText, /QUBIUS_DEPLOY_RESTART/);
  } finally {
    await harness.close();
  }
});

test("POST /api/deploy/update 首次部署前返回 400", async () => {
  const harness = await startHarness({ setupRequired: true });
  try {
    const result = await call<{ error: string }>(harness, "POST", "/api/deploy/update", {});
    assert.equal(result.status, 400);
    assert.match(result.data.error, /首次部署/);
  } finally {
    await harness.close();
  }
});

test("POST /api/deploy/github-repo 只改 env 并立即反映到 GET /api/deploy", async () => {
  const harness = await startHarness();
  try {
    const envFile = path.join(harness.configDir, "env");
    fs.writeFileSync(envFile, [
      "QUBIUS_PRIMARY_PORT=19181",
      "QUBIUS_SECONDARY_PORT=19182",
      "# 保留注释",
      "QUBIUS_GITEA_TOKEN=keep-me",
      "QUBIUS_GITHUB_REPO=old/repo",
      "",
    ].join("\n"));

    const saved = await call<{ ok: boolean; repo: string }>(
      harness,
      "POST",
      "/api/deploy/github-repo",
      { repo: "https://github.com/owner/repo.git" },
    );
    assert.equal(saved.status, 200);
    assert.equal(saved.data.repo, "owner/repo");
    const text = fs.readFileSync(envFile, "utf8");
    assert.equal((text.match(/^QUBIUS_GITHUB_REPO=/gm) ?? []).length, 1);
    assert.match(text, /^QUBIUS_GITHUB_REPO=owner\/repo$/m);
    assert.match(text, /^QUBIUS_GITEA_TOKEN=keep-me$/m);
    assert.match(text, /^# 保留注释$/m);

    const state = await call<DeployState>(harness, "GET", "/api/deploy");
    assert.equal(state.data.githubRepo, "owner/repo");

    const bad = await call<{ error: string }>(
      harness,
      "POST",
      "/api/deploy/github-repo",
      { repo: "not a repo" },
    );
    assert.equal(bad.status, 400);

    const cleared = await call<{ repo: string }>(
      harness,
      "POST",
      "/api/deploy/github-repo",
      { repo: "" },
    );
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.repo, "");
    const after = await call<DeployState>(harness, "GET", "/api/deploy");
    assert.equal(after.data.githubRepo, "");
  } finally {
    await harness.close();
  }
});

test("已有部署任务在跑时 POST 返回 409，且不写配置", async () => {
  const harness = await startHarness();
  try {
    const repo = makeRepo(harness.base, "primary");
    const state = await call<DeployState>(harness, "GET", "/api/deploy");
    fs.writeFileSync(path.join(harness.configDir, "deploy.json"), JSON.stringify({
      jobId: "existing",
      state: "running",
      step: "prepare",
      message: "正在部署",
      pid: process.pid,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    }));
    const form: DeployForm = {
      ...state.data.form,
      primaryDir: repo,
      dataPrimary: path.join(harness.base, "data-primary"),
      publicHost: "code.example.com",
      startPrimary: true,
    };
    const result = await call<{ error: string }>(harness, "POST", "/api/deploy/apply", form);
    assert.equal(result.status, 409);
    assert.match(result.data.error, /已有部署任务/);
    assert.equal(fs.existsSync(path.join(harness.configDir, "projects.yaml")), false);
  } finally {
    await harness.close();
  }
});

test("edge 占用 ops lock 时 POST /api/deploy/apply 返回 409 busy/edge", {
  skip: process.platform === "win32" ? "Windows 不使用 shell ops lock" : false,
}, async () => {
  const harness = await startHarness();
  try {
    makeFakeJob(harness.base);
    const repo = makeRepo(harness.base, "primary");
    const state = await call<DeployState>(harness, "GET", "/api/deploy");
    const now = Math.floor(Date.now() / 1000);
    fs.writeFileSync(path.join(harness.configDir, "ops.meta"), JSON.stringify({
      version: 1,
      state: "pending",
      kind: "edge",
      jobId: "edge-job",
      token: "edge-token",
      root: harness.configDir,
      claimedAt: now,
      updatedAt: now,
    }));
    const form: DeployForm = {
      ...state.data.form,
      primaryDir: repo,
      dataPrimary: path.join(harness.base, "data-primary"),
      publicHost: "code.example.com",
      startPrimary: true,
    };
    const result = await call<{ error: string; code: string; kind?: string }>(
      harness,
      "POST",
      "/api/deploy/apply",
      form,
    );
    assert.equal(result.status, 409);
    assert.equal(result.data.code, "busy");
    assert.equal(result.data.kind, "edge");
    assert.equal(fs.existsSync(path.join(harness.configDir, "projects.yaml")), false);
  } finally {
    await harness.close();
  }
});

test("GET /api/deploy/status 返回任务状态和日志尾部", async () => {
  const harness = await startHarness();
  try {
    fs.writeFileSync(path.join(harness.configDir, "deploy.json"), JSON.stringify({
      jobId: "job-9",
      state: "failed",
      step: "install-primary",
      message: "主实例安装失败",
      pid: null,
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:01:00.000Z",
    }));
    fs.writeFileSync(path.join(harness.configDir, "deploy.log"), "step one\nstep two\n");
    const result = await call<{ job: { jobId: string; state: string; logTail?: string } | null }>(
      harness,
      "GET",
      "/api/deploy/status",
    );
    assert.equal(result.status, 200);
    assert.equal(result.data.job?.jobId, "job-9");
    assert.equal(result.data.job?.state, "failed");
    assert.match(result.data.job?.logTail ?? "", /step two/);
  } finally {
    await harness.close();
  }
});

test("配置目录由服务端决定：POST 修改 configDir 返回 400", async () => {
  const harness = await startHarness();
  try {
    // 把主实例目录指到临时仓库，避免测试依赖开发机 $HOME 下是否恰好有默认 checkout。
    process.env.QUBIUS_PRIMARY_DIR = makeRepo(harness.base, "primary");
    const state = await call<DeployState>(harness, "GET", "/api/deploy");
    const result = await call<{ error: string }>(harness, "POST", "/api/deploy/apply", {
      ...state.data.form,
      configDir: path.join(harness.base, "other-config"),
      publicHost: "code.example.com",
    });
    assert.equal(result.status, 400);
    assert.match(result.data.error, /QUBIUS_CONFIG_DIR/);
    assert.equal(fs.existsSync(path.join(harness.configDir, "projects.yaml")), false);
  } finally {
    await harness.close();
  }
});

test("合法表单返回 202、真正 spawn 部署任务并保留 isolated 与未知字段", async () => {
  const harness = await startHarness();
  try {
    makeFakeJob(harness.base);
    const repo = makeRepo(harness.base, "primary");
    const projectsPath = path.join(harness.configDir, "projects.yaml");
    fs.writeFileSync(projectsPath, [
      "  - id: 'demo'",
      "    name: '旧名字'",
      `    path: '${path.join(harness.base, "demo")}'`,
      "    permission: acceptEdits",
      "    isolated: true",
      "    owner: 'alice'",
      "",
    ].join("\n"));
    // 只有 env 引用时才读取/合并既有 projects 文件。
    fs.writeFileSync(path.join(harness.configDir, "env"), [
      "QUBIUS_PRIMARY_PORT=19181",
      "QUBIUS_SECONDARY_PORT=19182",
      `QUBIUS_PROJECTS_FILE=${projectsPath}`,
      "",
    ].join("\n"));
    const state = await call<DeployState>(harness, "GET", "/api/deploy");
    const form: DeployForm = {
      ...state.data.form,
      primaryDir: repo,
      dataPrimary: path.join(harness.base, "data-primary"),
      publicHost: "code.example.com",
      startPrimary: true,
      startSecondary: false,
      clonePeer: false,
      projects: [],
    };
    // 模拟旧前端：不传 isolated，期望沿用磁盘上的 true 和未知字段 owner。
    const body = {
      ...form,
      projects: [{
        id: "demo",
        name: "示例",
        path: path.join(harness.base, "demo"),
        permission: "acceptEdits",
      }],
    };
    const applied = await call<{ ok: boolean; jobId: string }>(harness, "POST", "/api/deploy/apply", body);
    assert.equal(applied.status, 202);
    assert.equal(applied.data.ok, true);
    assert.ok(applied.data.jobId.length > 0);

    const done = await waitFor(
      () => call<{ job: { state: string; step: string } | null }>(harness, "GET", "/api/deploy/status"),
      (value) => value.data.job?.state === "success",
    );
    assert.equal(done.data.job?.step, "done");

    const envFile = path.join(harness.configDir, "env");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
    }
    assert.match(fs.readFileSync(envFile, "utf8"), /^QUBIUS_PRIMARY_PORT=19181$/m);
    // Windows 路径含反斜杠，shellValue 会用单引号包起来。
    assert.match(fs.readFileSync(envFile, "utf8"), /^QUBIUS_PROJECTS_FILE='?.*projects\.yaml'?$/m);
    const projects = fs.readFileSync(path.join(harness.configDir, "projects.yaml"), "utf8");
    assert.match(projects, /^  - id: 'demo'$/m);
    assert.match(projects, /^    name: '示例'$/m);
    assert.match(projects, /^    isolated: true$/m);
    assert.match(projects, /^    owner: 'alice'$/m);
    if (process.platform !== "win32") {
      // 部署日志以 0600 创建。
      assert.equal(fs.statSync(path.join(harness.configDir, "deploy.log")).mode & 0o777, 0o600);
    }
  } finally {
    await harness.close();
  }
});

test("没有额外项目时连续两次 apply 都成功，且不写非法 projects 文件", async () => {
  const harness = await startHarness();
  try {
    makeFakeJob(harness.base);
    const repo = makeRepo(harness.base, "primary");
    const state = await call<DeployState>(harness, "GET", "/api/deploy");
    const body = {
      ...state.data.form,
      primaryDir: repo,
      dataPrimary: path.join(harness.base, "data-primary"),
      publicHost: "code.example.com",
      startPrimary: true,
      startSecondary: false,
      clonePeer: false,
      projects: [],
    };
    const first = await call<{ jobId: string }>(harness, "POST", "/api/deploy/apply", body);
    assert.equal(first.status, 202);
    await waitFor(
      () => call<{ job: { state: string } | null }>(harness, "GET", "/api/deploy/status"),
      (value) => value.data.job?.state === "success",
    );
    assert.equal(fs.existsSync(path.join(harness.configDir, "projects.yaml")), false);
    assert.match(fs.readFileSync(path.join(harness.configDir, "env"), "utf8"), /^QUBIUS_PROJECTS_FILE=''$/m);

    // 第二次 apply 不能因为 env 指向空/不存在的 projects 文件而 400。
    const second = await call<{ jobId: string }>(harness, "POST", "/api/deploy/apply", body);
    assert.equal(second.status, 202);
    await waitFor(
      () => call<{ job: { state: string; jobId: string } | null }>(harness, "GET", "/api/deploy/status"),
      (value) => value.data.job?.state === "success" && value.data.job.jobId === second.data.jobId,
    );
  } finally {
    await harness.close();
  }
});

test("env 未引用默认 projects.yaml 时 GET 不读、apply 不覆盖手工文件", async () => {
  const harness = await startHarness();
  try {
    makeFakeJob(harness.base);
    const repo = makeRepo(harness.base, "primary");
    const manual = path.join(harness.configDir, "projects.yaml");
    const original = "  - id: 'manual'\n    name: '手工'\n    path: '/srv/manual'\n";
    fs.writeFileSync(manual, original);
    const state = await call<DeployState>(harness, "GET", "/api/deploy");
    assert.deepEqual(state.data.form.projects, []);

    const applied = await call<{ jobId: string }>(harness, "POST", "/api/deploy/apply", {
      ...state.data.form,
      primaryDir: repo,
      dataPrimary: path.join(harness.base, "data-primary"),
      publicHost: "code.example.com",
      startPrimary: true,
      startSecondary: false,
      clonePeer: false,
      projects: [],
    });
    assert.equal(applied.status, 202);
    // 等 detached 假任务收尾（写状态 + 释放 ops lock）后再清理临时目录。
    await waitFor(
      () => call<{ job: { state: string; jobId: string } | null }>(harness, "GET", "/api/deploy/status"),
      (value) => value.data.job?.state === "success" && value.data.job.jobId === applied.data.jobId,
    );
    assert.equal(fs.readFileSync(manual, "utf8"), original);
  } finally {
    await harness.close();
  }
});

test("健康检查提示令牌文件，/api/config/token 需要令牌且返回当前令牌", async () => {
  const token = "0123456789abcdef";
  const tokenFile = "/tmp/qubius-auth-token";
  const harness = await startHarness({
    authToken: token,
    authTokenSource: "file",
    authTokenFile: tokenFile,
  });
  try {
    const health = await call<{ authRequired: boolean; authTokenFile?: string }>(harness, "GET", "/api/health");
    assert.equal(health.status, 200);
    assert.equal(health.data.authRequired, true);
    assert.equal(health.data.authTokenFile, tokenFile);

    // 部署页展示当前生效的数据目录和域名白名单，不用再翻 config.yaml。
    const state = await fetch(`${harness.url}/api/deploy`, {
      headers: { "x-qubius-token": token },
    });
    assert.equal(state.status, 200);
    const deploy = await state.json() as DeployState;
    assert.equal(deploy.current?.dataDir, harness.dataDir);
    assert.ok(deploy.current?.allowedHosts.includes("127.0.0.1"));

    // 没有令牌时被通用鉴权拦住。
    const denied = await call(harness, "GET", "/api/config/token");
    assert.equal(denied.status, 401);

    const revealed = await fetch(`${harness.url}/api/config/token`, {
      headers: { "x-qubius-token": token },
    });
    assert.equal(revealed.status, 200);
    const data = await revealed.json() as { token: string; source: string; file?: string };
    assert.equal(data.token, token);
    assert.equal(data.source, "file");
    assert.equal(data.file, tokenFile);

    // 经 lan-proxy/edge 转发（非本机直连）时不返回明文令牌：Cookie 是 HttpOnly，
    // 但页面同源脚本仍能 fetch 这个接口，XSS 不能借此读出长期令牌。
    const remote = await fetch(`${harness.url}/api/config/token`, {
      headers: {
        "x-qubius-token": token,
        "x-qubius-proxied": "1",
        "x-forwarded-for": "203.0.113.9",
      },
    });
    assert.equal(remote.status, 200);
    const hidden = await remote.json() as Record<string, unknown>;
    assert.equal(hidden.token, undefined);
    assert.equal(hidden.tokenHidden, true);
    assert.equal(hidden.source, "file");
    assert.equal(hidden.file, tokenFile);
  } finally {
    await harness.close();
  }
});

test("部署响应一次性返回局域网凭据和令牌，GET 只保留已设置状态", async () => {
  const harness = await startHarness();
  try {
    makeFakeJob(harness.base);
    const repo = makeRepo(harness.base, "primary");
    const state = await call<DeployState>(harness, "GET", "/api/deploy");
    const token = "0123456789abcdef";
    const form: DeployForm = {
      ...state.data.form,
      primaryDir: repo,
      dataPrimary: path.join(harness.base, "data-primary"),
      publicHost: "code.example.com",
      startPrimary: true,
      startSecondary: false,
      lanEnabled: true,
      lanHost: "192.168.1.10",
      lanAuthUser: "lanuser",
      lanAuthPassword: "secret-pass-123",
      authMode: "custom",
      authToken: token,
    };
    const applied = await call<{
      ok: boolean;
      jobId: string;
      oneTime?: { lan?: { user: string; password: string; urls: string[] }; authToken?: string };
    }>(harness, "POST", "/api/deploy/apply", form);
    assert.equal(applied.status, 202);
    assert.deepEqual(applied.data.oneTime?.lan, {
      user: "lanuser",
      password: "secret-pass-123",
      urls: ["http://192.168.1.10:19181"],
    });
    assert.equal(applied.data.oneTime?.authToken, token);

    const credentials = path.join(harness.configDir, "lan-proxy.credentials");
    assert.equal(fs.readFileSync(credentials, "utf8"), "lanuser:secret-pass-123\n");

    // 后续 GET 不再包含密码，只告诉页面“已设置”。
    const next = await call<DeployState>(harness, "GET", "/api/deploy");
    assert.equal(next.data.form.lanEnabled, true);
    assert.equal(next.data.form.lanAuthUser, "lanuser");
    assert.equal(next.data.form.lanAuthPassword, "");
    assert.equal(next.data.form.lanAuthPasswordSet, true);
    assert.equal(next.data.current?.lan?.passwordSet, true);

    await waitFor(
      () => call<{ job: { state: string } | null }>(harness, "GET", "/api/deploy/status"),
      (value) => value.data.job?.state === "success",
    );
  } finally {
    await harness.close();
  }
});

test("POST /api/deploy/lan-credentials/reset 立即写凭据并在响应里返回一次", async () => {
  const harness = await startHarness();
  try {
    const response = await fetch(`${harness.url}/api/deploy/lan-credentials/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user: "lanuser" }),
    });
    assert.equal(response.status, 200);
    const data = await response.json() as {
      ok: boolean;
      lan: { user: string; password: string; urls: string[]; restart: string; restartNote: string };
    };
    assert.equal(data.ok, true);
    assert.equal(data.lan.user, "lanuser");
    assert.ok(data.lan.password.length >= 12);
    assert.equal(data.lan.restart, "none");
    assert.match(data.lan.restartNote, /未运行/);

    const credentials = path.join(harness.configDir, "lan-proxy.credentials");
    assert.match(fs.readFileSync(credentials, "utf8"), /^lanuser:/);
    assert.ok(fs.readFileSync(credentials, "utf8").includes(data.lan.password));

    // 后续 GET 只返回“已设置”，不包含密码。
    const state = await call<DeployState>(harness, "GET", "/api/deploy");
    assert.equal(state.data.form.lanEnabled, true);
    assert.equal(state.data.form.lanAuthUser, "lanuser");
    assert.equal(state.data.form.lanAuthPassword, "");
    assert.equal(state.data.form.lanAuthPasswordSet, true);
  } finally {
    await harness.close();
  }
});

test("POST /api/deploy/auth-token/reset 立即切换令牌，旧令牌短暂宽限", async () => {
  const oldToken = "old-token-0123456789";
  const harness = await startHarness({ authToken: oldToken });
  try {
    const reset = await fetch(`${harness.url}/api/deploy/auth-token/reset`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-qubius-token": oldToken },
      body: "{}",
    });
    assert.equal(reset.status, 200);
    const data = await reset.json() as { ok: boolean; token: string; note: string; restartNeeded: boolean };
    assert.equal(data.ok, true);
    assert.equal(data.token.length, 64);
    assert.equal(data.restartNeeded, false);
    assert.match(data.note, /无需重启/);

    const withNew = await fetch(`${harness.url}/api/health`, {
      headers: { "x-qubius-token": data.token },
    });
    assert.equal(withNew.status, 200);
    // 宽限期只放行普通只读接口；部署/设置/令牌等敏感接口必须用新令牌。
    const withOld = await fetch(`${harness.url}/api/projects`, {
      headers: { "x-qubius-token": oldToken },
    });
    assert.equal(withOld.status, 200, "60 秒宽限期内旧令牌仍可用于非敏感只读接口");
    const withOldDeploy = await fetch(`${harness.url}/api/deploy`, {
      headers: { "x-qubius-token": oldToken },
    });
    assert.equal(withOldDeploy.status, 401, "部署接口不接受旧令牌");
    const without = await fetch(`${harness.url}/api/deploy`);
    assert.equal(without.status, 401);

    const envFile = path.join(harness.configDir, "env");
    const envText = fs.readFileSync(envFile, "utf8");
    assert.match(envText, /^QUBIUS_AUTH=1$/m);
    assert.match(envText, new RegExp(`^QUBIUS_AUTH_TOKEN=${data.token}$`, "m"));
  } finally {
    await harness.close();
  }
});

test("远程部署接口不返回明文令牌，并拒绝修改 Node 路径", async () => {
  const harness = await startHarness();
  process.env.QUBIUS_ADMIN_API = "1";
  try {
    makeFakeJob(harness.base);
    const repo = makeRepo(harness.base, "primary");
    const state = await call<DeployState>(harness, "GET", "/api/deploy");
    const token = "0123456789abcdef";
    const form: DeployForm = {
      ...state.data.form,
      primaryDir: repo,
      dataPrimary: path.join(harness.base, "data-primary"),
      publicHost: "code.example.com",
      startPrimary: true,
      startSecondary: false,
      authMode: "custom",
      authToken: token,
    };
    const headers = {
      "content-type": "application/json",
      "x-qubius-proxied": "1",
      "x-forwarded-host": "lan.example",
      "x-forwarded-for": "203.0.113.9",
    };

    // 远程不能改 Node 路径：先做这一步，避免成功部署的任务占着 busy 锁。
    const tampered = await fetch(`${harness.url}/api/deploy/apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...form, nodeBin: "/bin/sh" }),
    });
    assert.equal(tampered.status, 400);
    assert.match((await tampered.json() as { error: string }).error, /远程运维不能修改 Node 路径/);

    const applied = await fetch(`${harness.url}/api/deploy/apply`, {
      method: "POST",
      headers,
      body: JSON.stringify(form),
    });
    assert.equal(applied.status, 202);
    const appliedData = await applied.json() as { oneTime?: Record<string, unknown> };
    assert.equal(appliedData.oneTime?.authToken, undefined);
    assert.equal(appliedData.oneTime?.tokenHidden, true);

    // 等假部署任务写完状态再关 harness，避免它还在写临时目录时被清理。
    await waitFor(
      () => call<{ job: { state: string } | null }>(harness, "GET", "/api/deploy/status"),
      (value) => value.data.job?.state === "success",
    );
  } finally {
    delete process.env.QUBIUS_ADMIN_API;
    await harness.close();
  }
});

test("远程重置令牌同样不返回明文", async () => {
  const oldToken = "old-token-0123456789";
  const harness = await startHarness({ authToken: oldToken });
  process.env.QUBIUS_ADMIN_API = "1";
  try {
    const reset = await fetch(`${harness.url}/api/deploy/auth-token/reset`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-qubius-token": oldToken,
        "x-qubius-proxied": "1",
        "x-forwarded-host": "lan.example",
        "x-forwarded-for": "203.0.113.9",
      },
      body: "{}",
    });
    assert.equal(reset.status, 200);
    const data = await reset.json() as { token?: string; tokenHidden?: boolean; note: string };
    assert.equal(data.token, undefined);
    assert.equal(data.tokenHidden, true);
    assert.match(data.note, /远程访问/);
    // 来源不是令牌文件时，提示用户去部署 env 文件里找，而不是指向不存在的令牌文件。
    assert.match(data.note, /QUBIUS_AUTH_TOKEN/);
  } finally {
    delete process.env.QUBIUS_ADMIN_API;
    await harness.close();
  }
});

test("远程重置令牌：来源是令牌文件时提示查看令牌文件", async () => {
  const oldToken = "old-token-0123456789";
  const tokenFile = path.join(os.tmpdir(), `qubius-token-${process.pid}-${Date.now()}`);
  fs.writeFileSync(tokenFile, oldToken, { mode: 0o600 });
  const harness = await startHarness({
    authToken: oldToken,
    authTokenSource: "file",
    authTokenFile: tokenFile,
  });
  process.env.QUBIUS_ADMIN_API = "1";
  try {
    const reset = await fetch(`${harness.url}/api/deploy/auth-token/reset`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-qubius-token": oldToken,
        "x-qubius-proxied": "1",
        "x-forwarded-host": "lan.example",
        "x-forwarded-for": "203.0.113.9",
      },
      body: "{}",
    });
    assert.equal(reset.status, 200);
    const data = await reset.json() as { token?: string; tokenHidden?: boolean; note: string };
    assert.equal(data.token, undefined);
    assert.equal(data.tokenHidden, true);
    assert.match(data.note, /令牌文件/);
  } finally {
    delete process.env.QUBIUS_ADMIN_API;
    await harness.close();
    fs.rmSync(tokenFile, { force: true });
  }
});

test("扫描旧配置目录：忽略持久化，迁移需要确认并清理旧文件", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "qubius-legacy-home-"));
  const legacy = path.join(home, ".config", "qubius");
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, "config.yaml"), "role: primary\n");
  const savedHome = process.env.HOME;
  const savedXdg = process.env.XDG_CONFIG_HOME;
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  const harness = await startHarness();
  try {
    const state = await call<DeployState>(harness, "GET", "/api/deploy");
    assert.equal(state.status, 200);
    assert.deepEqual(state.data.legacyConfigs?.map((item) => item.path), [legacy]);

    // 迁移是删除操作，必须带 confirm。
    const refused = await call(harness, "POST", "/api/deploy/legacy-migrate", { path: legacy });
    assert.equal(refused.status, 400);

    const ignored = await call(harness, "POST", "/api/deploy/legacy-ignore", { path: legacy });
    assert.equal(ignored.status, 200);
    const afterIgnore = await call<DeployState>(harness, "GET", "/api/deploy");
    assert.equal(afterIgnore.data.legacyConfigs, undefined);
    assert.deepEqual(afterIgnore.data.legacyConfigsIgnored, [legacy]);

    // 恢复提示后可以迁移。
    const shown = await call(harness, "POST", "/api/deploy/legacy-ignore", { path: legacy, ignored: false });
    assert.equal(shown.status, 200);
    const migrated = await call<{ ok: boolean; result: { copied: string[] } }>(
      harness,
      "POST",
      "/api/deploy/legacy-migrate",
      { path: legacy, confirm: true },
    );
    assert.equal(migrated.status, 200);
    assert.deepEqual(migrated.data.result.copied, ["config.yaml"]);
    assert.ok(fs.existsSync(path.join(harness.configDir, "config.yaml")));
    assert.equal(fs.existsSync(legacy), false);
  } finally {
    await harness.close();
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("旧配置迁移：冲突默认拒绝，确认覆盖后备份并替换", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "qubius-legacy-overwrite-home-"));
  const legacy = path.join(home, ".config", "qubius");
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, "env"), "QUBIUS_AUTH=1\n");
  const savedHome = process.env.HOME;
  const savedXdg = process.env.XDG_CONFIG_HOME;
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  const harness = await startHarness();
  try {
    // 部署自动生成的 env 与旧目录内容不同：不确认覆盖时拒绝。
    const conflict = await call(
      harness,
      "POST",
      "/api/deploy/legacy-migrate",
      { path: legacy, confirm: true },
    );
    assert.equal(conflict.status, 409);
    assert.ok(fs.existsSync(path.join(legacy, "env")));

    const replaced = await call<{
      ok: boolean;
      result: { overwritten: string[]; backups: string[]; deleted: string[] };
    }>(harness, "POST", "/api/deploy/legacy-migrate", {
      path: legacy,
      confirm: true,
      overwrite: true,
    });
    assert.equal(replaced.status, 200);
    assert.deepEqual(replaced.data.result.overwritten, ["env"]);
    assert.deepEqual(replaced.data.result.deleted, ["env"]);
    assert.equal(replaced.data.result.backups.length, 1);

    const envFile = path.join(harness.configDir, "env");
    assert.match(fs.readFileSync(envFile, "utf8"), /^QUBIUS_AUTH=1$/m);
    const backup = path.join(harness.configDir, replaced.data.result.backups[0] ?? "");
    assert.match(fs.readFileSync(backup, "utf8"), /^QUBIUS_PRIMARY_PORT=19181$/m);
    assert.equal(fs.existsSync(legacy), false);
  } finally {
    await harness.close();
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("/api/health 未认证且非本机直连时只返回 ok/authRequired", async () => {
  const token = "0123456789abcdef0123456789abcdef";
  const tokenFile = path.join(os.tmpdir(), "qubius-health-token-test");
  const harness = await startHarness({ authToken: token, authTokenFile: tokenFile });
  try {
    // 经 lan-proxy/edge 转发（有 x-forwarded-host）且没带令牌：收敛为最小字段。
    const limited = await (await fetch(`${harness.url}/api/health`, {
      headers: { "x-forwarded-host": "lan.example" },
    })).json() as Record<string, unknown>;
    assert.deepEqual(limited, { ok: true, authRequired: true });

    // Forwarded 头同样视为经过代理。
    const forwarded = await (await fetch(`${harness.url}/api/health`, {
      headers: { forwarded: "for=203.0.113.9" },
    })).json() as Record<string, unknown>;
    assert.deepEqual(forwarded, { ok: true, authRequired: true });

    // 只有代理标记、没有 x-forwarded-host（HTTP/1.0 场景）也必须 fail-closed。
    const proxied = await (await fetch(`${harness.url}/api/health`, {
      headers: { "x-qubius-proxied": "1", "x-forwarded-for": "203.0.113.9" },
    })).json() as Record<string, unknown>;
    assert.deepEqual(proxied, { ok: true, authRequired: true });

    // 只有 x-real-ip 也要视为代理。
    const realIp = await (await fetch(`${harness.url}/api/health`, {
      headers: { "x-real-ip": "203.0.113.9" },
    })).json() as Record<string, unknown>;
    assert.deepEqual(realIp, { ok: true, authRequired: true });

    // 只有 x-forwarded-proto 也算代理，不能因为“没带 forwarded-host”就放行。
    const protoOnly = await (await fetch(`${harness.url}/api/health`, {
      headers: { "x-forwarded-proto": "https" },
    })).json() as Record<string, unknown>;
    assert.deepEqual(protoOnly, { ok: true, authRequired: true });

    // 携带有效当前令牌时即使经代理也返回完整字段。
    const authed = await (await fetch(`${harness.url}/api/health`, {
      headers: { "x-forwarded-host": "lan.example", "x-qubius-token": token },
    })).json() as Record<string, unknown>;
    assert.equal(authed.authTokenFile, tokenFile);
    assert.equal(typeof authed.activeSessions, "number");
    assert.ok(authed.memory);

    // 本机直连（部署脚本探活）不需要令牌也保留完整字段。
    const local = await (await fetch(`${harness.url}/api/health`)).json() as Record<string, unknown>;
    assert.equal(local.authTokenFile, tokenFile);
    assert.equal(typeof local.dataDirWritable, "boolean");
  } finally {
    await harness.close();
  }
});

test("部署/Edge 运维写接口只允许本机直连，代理转发返回 403", async () => {
  const harness = await startHarness();
  try {
    const proxied = await fetch(`${harness.url}/api/deploy/apply`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-host": "lan.example" },
      body: "{}",
    });
    assert.equal(proxied.status, 403);
    const proxiedBody = await proxied.json() as { error: string };
    assert.match(proxiedBody.error, /QUBIUS_ADMIN_API/);

    const edge = await fetch(`${harness.url}/api/edge/plan`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-host": "lan.example" },
      body: "{}",
    });
    assert.equal(edge.status, 403);

    // 只有代理标记（没有 x-forwarded-host）也不能拿到管理权限。
    for (const pathname of ["/api/deploy/apply", "/api/edge/plan", "/api/secondary/sync", "/api/secondary/rollback"]) {
      const proxied = await fetch(`${harness.url}${pathname}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-qubius-proxied": "1" },
        body: "{}",
      });
      assert.equal(proxied.status, 403, `${pathname} 不应允许代理请求`);
    }

    // 只带 x-forwarded-proto 也视为代理，不能拿到运维写权限。
    const protoOnly = await fetch(`${harness.url}/api/deploy/apply`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-proto": "https" },
      body: "{}",
    });
    assert.equal(protoOnly.status, 403);

    // 读接口不受影响，部署页仍可展示。
    const read = await fetch(`${harness.url}/api/deploy`, {
      headers: { "x-forwarded-host": "lan.example" },
    });
    assert.equal(read.status, 200);

    // 本机直连放行到既有业务校验（非法 body 返回 400，而不是 403）。
    const local = await call(harness, "POST", "/api/deploy/apply", {});
    assert.equal(local.status, 400);
  } finally {
    await harness.close();
  }
});

test("QUBIUS_ADMIN_API=1 允许代理转发的运维写请求", async () => {
  const harness = await startHarness();
  process.env.QUBIUS_ADMIN_API = "1";
  try {
    const proxied = await fetch(`${harness.url}/api/deploy/apply`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-host": "lan.example" },
      body: "{}",
    });
    // 已越过管理边界，进入既有校验：非法 body 返回 400。
    assert.equal(proxied.status, 400);
  } finally {
    delete process.env.QUBIUS_ADMIN_API;
    await harness.close();
  }
});
