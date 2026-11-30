import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CursorLoginManager,
  extractCursorLoginUrl,
  MAX_RETAINED_LOGINS,
} from "./cursor-login.js";
import { MAX_LOGIN_OUTPUT } from "./login-process.js";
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

test("start：登录子进程环境去掉服务端凭据，PATH 保留", async () => {
  const proc = new FakeProcess();
  const { manager, getCaptured } = managerWith(proc, {
    PATH: "/usr/bin",
    QUBIUS_AUTH_TOKEN: "qubius-token-value",
    ANTHROPIC_API_KEY: "anthropic-key-value",
  });
  const pending = manager.start();
  proc.stdout.emit(prompt());
  await pending;
  const captured = getCaptured();
  assert.ok(captured);
  assert.equal(captured.env.PATH, "/usr/bin");
  assert.equal(captured.env.NO_OPEN_BROWSER, "1");
  assert.equal(captured.env.QUBIUS_AUTH_TOKEN, undefined);
  assert.equal(captured.env.ANTHROPIC_API_KEY, undefined);
});

test("start：最多 3 个进行中登录，第 4 个直接拒绝；完成后释放名额", async () => {
  const procs: FakeProcess[] = [];
  const manager = new CursorLoginManager({
    findCursor: () => "/opt/cursor-agent",
    spawn: () => {
      const proc = new FakeProcess();
      procs.push(proc);
      return proc;
    },
  });
  try {
    for (let index = 0; index < 3; index += 1) {
      const pending = manager.start();
      procs.at(-1)!.stdout.emit(prompt());
      await pending;
    }
    await assert.rejects(manager.start(), /同时进行的登录过多/);
    // 第一个登录结束后结果仍保留在 map 里，但不再占用并发名额。
    procs[0]!.emitClose(0);
    const pending = manager.start();
    procs.at(-1)!.stdout.emit(prompt());
    assert.ok((await pending).id);
  } finally {
    manager.cancelAll();
  }
});

test("结果保留上限：已完成条目超过上限时淘汰最旧", async () => {
  const procs: FakeProcess[] = [];
  const manager = new CursorLoginManager({
    findCursor: () => "/opt/cursor-agent",
    spawn: () => {
      const proc = new FakeProcess();
      procs.push(proc);
      return proc;
    },
  });
  try {
    const ids: string[] = [];
    for (let index = 0; index < MAX_RETAINED_LOGINS + 5; index += 1) {
      const pending = manager.start();
      const proc = procs.at(-1)!;
      proc.stdout.emit(prompt());
      const started = await pending;
      ids.push(started.id);
      proc.emitClose(0);
    }
    const active = manager as unknown as { active: Map<string, unknown> };
    // 已完成条目按上限保留，最旧的被淘汰，最新的仍可轮询到结果。
    assert.equal(active.active.size, MAX_RETAINED_LOGINS);
    assert.equal(manager.status(ids[0]!).status, "expired");
    assert.equal(manager.status(ids.at(-1)!).status, "success");
  } finally {
    manager.cancelAll();
  }
});

test("输出上限：只保留尾部，仍能提取 URL 和错误尾部", async () => {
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

  proc.stderr.emit("e".repeat(MAX_LOGIN_OUTPUT + 5_000));
  proc.stderr.emit("Login failed or timed out\n");
  proc.emitClose(1);
  const status = manager.status(started.id);
  assert.equal(status.status, "error");
  assert.match(status.detail ?? "", /Login failed or timed out/);
  assert.ok(entry.stderr.length <= MAX_LOGIN_OUTPUT);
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
