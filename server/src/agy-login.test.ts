import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AgyLoginManager,
  extractAgyLoginUrl,
  type LoginProcess,
  type LoginSpawn,
} from "./agy-login.js";
import { MAX_LOGIN_OUTPUT } from "./login-process.js";

class FakeStream {
  private listeners: Array<(chunk: string) => void> = [];
  on(_event: "data", listener: (chunk: string) => void): void {
    this.listeners.push(listener);
  }
  emit(chunk: string): void {
    for (const listener of this.listeners) listener(chunk);
  }
}

class FakeProcess implements LoginProcess {
  stdout = new FakeStream();
  stderr = new FakeStream();
  written = "";
  stdin = {
    write: (chunk: string) => {
      this.written += chunk;
    },
    end: () => {},
  };
  killed = false;
  private closeListeners: Array<(code: number | null) => void> = [];
  onClose(listener: (code: number | null) => void): void {
    this.closeListeners.push(listener);
  }
  emitClose(code: number | null): void {
    for (const listener of this.closeListeners) listener(code);
  }
  kill(): void {
    this.killed = true;
  }
}

const LOGIN_URL = "https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=foo&state=abc";

function prompt(): string {
  return [
    "Open this link in a browser to log in with Google:",
    "",
    `  ${LOGIN_URL}`,
    "",
    "Then paste the authorization code, or the full URL of the page you land on, and press Enter:",
    "",
  ].join("\n");
}

function startAndGetUrl(manager: AgyLoginManager, proc: FakeProcess) {
  const pending = manager.start();
  proc.stdout.emit(prompt());
  return pending;
}

function managerWith(proc: FakeProcess) {
  let captured: { argv: string[]; env: unknown } | undefined;
  const spawn: LoginSpawn = (args) => {
    captured = args;
    return proc;
  };
  const manager = new AgyLoginManager({ findAgy: () => "/opt/agy", spawn });
  return { manager, getCaptured: () => captured };
}

test("extractAgyLoginUrl：从登录提示里取出 OAuth 授权 URL", () => {
  assert.equal(extractAgyLoginUrl(prompt()), LOGIN_URL);
  assert.equal(extractAgyLoginUrl("no url here"), undefined);
});

test("start：返回授权 URL，argv 走 acp --login", async () => {
  const proc = new FakeProcess();
  const { manager, getCaptured } = managerWith(proc);
  const started = await startAndGetUrl(manager, proc);
  assert.equal(started.url, LOGIN_URL);
  assert.ok(started.id);
  const captured = getCaptured();
  assert.ok(captured);
  assert.equal(captured.argv[0], "/opt/agy");
  assert.deepEqual(captured.argv.slice(1), ["acp", "--login"]);
});

test("start：拿到 URL 前进程退出会报错", async () => {
  const proc = new FakeProcess();
  const { manager } = managerWith(proc);
  const pending = manager.start();
  proc.stderr.emit("boom");
  proc.emitClose(1);
  await assert.rejects(pending, /提前退出/);
});

test("start：拿到 URL 前超时会报错并杀掉进程", async () => {
  const proc = new FakeProcess();
  let captured: { argv: string[] } | undefined;
  const manager = new AgyLoginManager({
    findAgy: () => "/opt/agy",
    spawn: (args) => {
      captured = args;
      return proc;
    },
    startTimeoutMs: 10,
  });
  await assert.rejects(manager.start(), /启动超时/);
  assert.ok(captured);
  assert.equal(proc.killed, true);
});

test("start：拿到授权 URL 前 cancelAll 会拒绝启动并杀掉进程，且清理登记", async () => {
  const proc = new FakeProcess();
  const { manager } = managerWith(proc);
  const active = manager as unknown as { active: Map<string, unknown> };
  const pending = manager.start();
  assert.equal(active.active.size, 1);
  manager.cancelAll();
  // 启动阶段的 Promise 必须以服务关闭的错误落定，不能永远悬空。
  await assert.rejects(pending, /服务正在关闭|已取消/);
  assert.equal(proc.killed, true);
  // 取消后不能留下登记，服务关闭路径可重复执行。
  assert.equal(active.active.size, 0);
  manager.cancelAll();
  assert.equal(active.active.size, 0);
});

test("start：spawn 失败时拒绝而不是抛出未处理错误", async () => {
  // 使用真实 defaultLoginSpawn；不存在的二进制会触发 child 'error'（ENOENT）。
  const manager = new AgyLoginManager({
    findAgy: () => path.join(os.tmpdir(), "qubius-missing-agy", "agy"),
    startTimeoutMs: 1_000,
  });
  await assert.rejects(manager.start(), /启动失败|ENOENT/);
});

test("start：找不到 agy 时报错", async () => {
  const manager = new AgyLoginManager({ findAgy: () => undefined });
  await assert.rejects(manager.start(), /找不到 agy/);
});

test("complete：提交授权码后进程以 0 退出算成功", async () => {
  const proc = new FakeProcess();
  const { manager } = managerWith(proc);
  const started = await startAndGetUrl(manager, proc);
  const done = manager.complete(started.id, "auth-code");
  assert.ok(proc.written.includes("auth-code\n"));
  proc.emitClose(0);
  const result = await done;
  assert.deepEqual(result, { ok: true, detail: "登录成功" });
});

test("complete：非零退出带 stderr 时返回失败详情", async () => {
  const proc = new FakeProcess();
  const { manager } = managerWith(proc);
  const started = await startAndGetUrl(manager, proc);
  const done = manager.complete(started.id, "bad-code");
  proc.stderr.emit("invalid_grant\n");
  proc.emitClose(1);
  const result = await done;
  assert.equal(result.ok, false);
  assert.match(result.detail, /invalid_grant/);
});

test("complete：无效 id 或空授权码返回失败", async () => {
  const proc = new FakeProcess();
  const { manager } = managerWith(proc);
  assert.equal((await manager.complete("nope", "x")).ok, false);
  const started = await startAndGetUrl(manager, proc);
  const empty = await manager.complete(started.id, "   ");
  assert.equal(empty.ok, false);
  assert.match(empty.detail, /授权码/);
});

test("start：登录子进程环境去掉服务端凭据，PATH 保留", async () => {
  const proc = new FakeProcess();
  let captured: { argv: string[]; env: NodeJS.ProcessEnv } | undefined;
  const manager = new AgyLoginManager({
    findAgy: () => "/opt/agy",
    spawn: (args) => {
      captured = args;
      return proc;
    },
    env: {
      PATH: "/usr/bin",
      QUBIUS_AUTH_TOKEN: "qubius-token-value",
      ANTHROPIC_API_KEY: "anthropic-key-value",
    },
  });
  const pending = manager.start();
  proc.stdout.emit(prompt());
  await pending;
  assert.ok(captured);
  assert.equal(captured.env.PATH, "/usr/bin");
  assert.equal(captured.env.QUBIUS_AUTH_TOKEN, undefined);
  assert.equal(captured.env.ANTHROPIC_API_KEY, undefined);
  manager.cancelAll();
});

test("start：最多 3 个进行中登录，第 4 个直接拒绝", async () => {
  const procs: FakeProcess[] = [];
  const manager = new AgyLoginManager({
    findAgy: () => "/opt/agy",
    spawn: () => {
      const proc = new FakeProcess();
      procs.push(proc);
      return proc;
    },
  });
  try {
    const started = [];
    for (let index = 0; index < 3; index += 1) {
      const pending = manager.start();
      procs.at(-1)!.stdout.emit(prompt());
      started.push(await pending);
    }
    await assert.rejects(manager.start(), /同时进行的登录过多/);
    // 取消一个后释放名额。
    await manager.cancel(started[0]!.id);
    const pending = manager.start();
    procs.at(-1)!.stdout.emit(prompt());
    assert.ok((await pending).id);
  } finally {
    manager.cancelAll();
  }
});

test("输出上限：只保留尾部，仍能提取 URL 和失败原因", async () => {
  const proc = new FakeProcess();
  const { manager } = managerWith(proc);
  const pending = manager.start();
  proc.stdout.emit("x".repeat(MAX_LOGIN_OUTPUT + 10_000));
  proc.stdout.emit(prompt());
  const started = await pending;
  assert.equal(started.url, LOGIN_URL);
  const active = manager as unknown as {
    active: Map<string, { stdout: string; stderr: string }>;
  };
  const entry = active.active.get(started.id);
  assert.ok(entry);
  assert.ok(entry.stdout.length <= MAX_LOGIN_OUTPUT);

  const done = manager.complete(started.id, "code");
  proc.stderr.emit("e".repeat(MAX_LOGIN_OUTPUT + 5_000));
  proc.stderr.emit("invalid_grant\n");
  proc.emitClose(1);
  const result = await done;
  assert.equal(result.ok, false);
  assert.match(result.detail, /invalid_grant/);
  assert.ok(entry.stderr.length <= MAX_LOGIN_OUTPUT);
});

test("cancel：结束挂起的 complete 并杀掉进程", async () => {
  const proc = new FakeProcess();
  const { manager } = managerWith(proc);
  const started = await startAndGetUrl(manager, proc);
  const done = manager.complete(started.id, "code");
  await manager.cancel(started.id);
  const result = await done;
  assert.equal(result.ok, false);
  assert.match(result.detail, /已取消/);
  assert.equal(proc.killed, true);
});
