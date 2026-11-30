import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CursorLoginManager,
  extractCursorLoginUrl,
} from "./cursor-login.js";
import type { LoginProcess, LoginSpawn } from "./login-process.js";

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
  stdin = {
    write: (_chunk: string) => {},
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

const LOGIN_URL = "https://cursor.com/loginDeepControl?challenge=abc&uuid=xyz&mode=login&redirectTarget=cli";

function prompt(): string {
  return [
    "Starting login process...",
    "Authenticating with Cursor...",
    "Waiting for browser authentication...",
    `Open a browser and navigate to this link: ${LOGIN_URL}`,
    "",
  ].join("\n");
}

function managerWith(proc: FakeProcess, env: NodeJS.ProcessEnv = {}) {
  let captured: { argv: string[]; env: NodeJS.ProcessEnv } | undefined;
  const spawn: LoginSpawn = (args) => {
    captured = args;
    return proc;
  };
  const manager = new CursorLoginManager({ findCursor: () => "/opt/cursor-agent", spawn, env });
  return { manager, getCaptured: () => captured };
}

test("extractCursorLoginUrl：从登录提示里取出授权 URL", () => {
  assert.equal(extractCursorLoginUrl(prompt()), LOGIN_URL);
  assert.equal(extractCursorLoginUrl("no url here"), undefined);
});

test("extractCursorLoginUrl：优先取登录深链，不被更新提示等链接带偏", () => {
  const text = [
    "A new version is available: https://cursor.com/changelog",
    "Waiting for browser authentication...",
    `Open a browser and navigate to this link: ${LOGIN_URL}`,
  ].join("\n");
  assert.equal(extractCursorLoginUrl(text), LOGIN_URL);
});

test("extractCursorLoginUrl：只有更新提示等普通 cursor.com 链接时不算授权页", () => {
  assert.equal(
    extractCursorLoginUrl("A new version is available: https://cursor.com/changelog"),
    undefined,
  );
});

test("extractCursorLoginUrl：忽略紧贴 URL 的 ANSI 码和句末标点", () => {
  assert.equal(
    extractCursorLoginUrl(`打开这个链接：${LOGIN_URL}\x1b[0m.`),
    LOGIN_URL,
  );
});

test("start：返回授权 URL，argv 走 login，并强制无头模式", async () => {
  const proc = new FakeProcess();
  const { manager, getCaptured } = managerWith(proc, { CURSOR_CONFIG_DIR: "/tmp/cursor-config" });
  const pending = manager.start();
  proc.stdout.emit(prompt());
  const started = await pending;
  assert.equal(started.url, LOGIN_URL);
  assert.ok(started.id);
  const captured = getCaptured();
  assert.ok(captured);
  assert.equal(captured.argv[0], "/opt/cursor-agent");
  assert.deepEqual(captured.argv.slice(1), ["login"]);
  assert.equal(captured.env.NO_OPEN_BROWSER, "1");
  // 登录要写到 Cursor CLI 的默认凭据位置，不能被调用侧的隔离目录带走。
  assert.equal(captured.env.CURSOR_CONFIG_DIR, undefined);
});

test("start：更新提示和登录链接分块到达时，等真正的授权链接再收口", async () => {
  const proc = new FakeProcess();
  const { manager } = managerWith(proc);
  const pending = manager.start();
  proc.stdout.emit("A new version is available: https://cursor.com/changelog");
  // 首个分块只有更新提示，不能把它当成授权 URL 提前 resolve。
  let settled = false;
  void pending.then(() => {
    settled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(settled, false);
  proc.stdout.emit(`\nOpen a browser and navigate to this link: ${LOGIN_URL}`);
  const started = await pending;
  assert.equal(started.url, LOGIN_URL);
});

test("start：拿到 URL 前进程退出会报错", async () => {
  const proc = new FakeProcess();
  const { manager } = managerWith(proc);
  const pending = manager.start();
  proc.stderr.emit("boom\n");
  proc.emitClose(1);
  await assert.rejects(pending, /提前退出.*boom/);
});

test("start：拿到 URL 前超时会报错并杀掉进程", async () => {
  const proc = new FakeProcess();
  let captured: { argv: string[] } | undefined;
  const manager = new CursorLoginManager({
    findCursor: () => "/opt/cursor-agent",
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

test("start：找不到 cursor-agent 时报错", async () => {
  const manager = new CursorLoginManager({ findCursor: () => undefined });
  await assert.rejects(manager.start(), /找不到 cursor-agent/);
});

test("status：拿到 URL 后处于 pending，进程 0 退出变成 success", async () => {
  const proc = new FakeProcess();
  const { manager } = managerWith(proc);
  const pending = manager.start();
  proc.stdout.emit(prompt());
  const started = await pending;
  assert.deepEqual(manager.status(started.id), { status: "pending" });
  proc.emitClose(0);
  assert.deepEqual(manager.status(started.id), { status: "success", detail: "登录成功" });
});

test("status：非零退出带 stderr 时返回失败详情", async () => {
  const proc = new FakeProcess();
  const { manager } = managerWith(proc);
  const pending = manager.start();
  proc.stdout.emit(prompt());
  const started = await pending;
  proc.stderr.emit("Login failed or timed out\n");
  proc.emitClose(1);
  const status = manager.status(started.id);
  assert.equal(status.status, "error");
  assert.match(status.detail ?? "", /Login failed or timed out/);
});

test("status：未知 id 返回 expired", () => {
  const manager = new CursorLoginManager({ findCursor: () => "/opt/cursor-agent" });
  assert.equal(manager.status("nope").status, "expired");
  assert.match(manager.status("nope").detail ?? "", /不存在或已过期/);
});

test("cancelAll：拿到 URL 前也能取消启动中的登录并杀掉进程", async () => {
  const proc = new FakeProcess();
  const { manager } = managerWith(proc);
  const pending = manager.start();
  manager.cancelAll();
  assert.equal(proc.killed, true);
  await assert.rejects(pending, /服务正在关闭/);
});

test("cancel：进行中的登录变成 cancelled 并杀掉进程", async () => {
  const proc = new FakeProcess();
  const { manager } = managerWith(proc);
  const pending = manager.start();
  proc.stdout.emit(prompt());
  const started = await pending;
  await manager.cancel(started.id);
  assert.equal(manager.status(started.id).status, "cancelled");
  assert.equal(proc.killed, true);
});

test("登录总时限：拿到 URL 后一直不完成会超时失败", async () => {
  const proc = new FakeProcess();
  const manager = new CursorLoginManager({
    findCursor: () => "/opt/cursor-agent",
    spawn: () => proc,
    timeoutMs: 10,
  });
  const pending = manager.start();
  proc.stdout.emit(prompt());
  const started = await pending;
  await new Promise((resolve) => setTimeout(resolve, 30));
  const status = manager.status(started.id);
  assert.equal(status.status, "error");
  assert.match(status.detail ?? "", /超时/);
  assert.equal(proc.killed, true);
});

test("结果保留时间：超过 TTL 后状态变为 expired", async () => {
  const proc = new FakeProcess();
  const manager = new CursorLoginManager({
    findCursor: () => "/opt/cursor-agent",
    spawn: () => proc,
    resultTtlMs: 10,
  });
  const pending = manager.start();
  proc.stdout.emit(prompt());
  const started = await pending;
  proc.emitClose(0);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(manager.status(started.id).status, "expired");
});

test("start：spawn 失败时拒绝而不是抛出未处理错误", async () => {
  const manager = new CursorLoginManager({
    findCursor: () => path.join(os.tmpdir(), "qubius-missing-cursor", "cursor-agent"),
    startTimeoutMs: 1_000,
  });
  await assert.rejects(manager.start(), /启动失败|ENOENT/);
});
