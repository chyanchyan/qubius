import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setLanPassword, validateLanPassword } from "./credential-reset.js";
import type { AppConfig } from "./config.js";

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "qubius-credential-reset-"));
}

function configAt(base: string): AppConfig {
  const dataDir = path.join(base, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  return {
    host: "127.0.0.1",
    port: 8787,
    dataDir,
    maxConcurrent: 4,
    configDir: base,
    role: "primary",
    projects: [],
  };
}

test("设置登录密码：固定 qubius 用户名写盘、返回访问地址", () => {
  const base = tmp();
  const config = configAt(base);
  const credentials = path.join(base, "lan-proxy.credentials");
  fs.writeFileSync(credentials, "olduser:old-password\n");
  const env = { QUBIUS_LAN_HOST: "192.168.1.10" };

  const { result, credentialsFile } = setLanPassword({
    config,
    configDir: base,
    repoRoot: base,
    env,
    password: "new-password-123",
  });
  assert.equal(credentialsFile, credentials);
  assert.deepEqual(result.urls, ["http://192.168.1.10:8787"]);
  assert.match(result.note, /外网和局域网/);
  const stored = fs.readFileSync(credentials, "utf8");
  assert.equal(stored, "qubius:new-password-123\n");
  assert.doesNotMatch(stored, /old-password/);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(credentials).mode & 0o777, 0o600);
  }
});

test("设置登录密码：env 文件里的 LAN_PROXY_HOST 优先于 QUBIUS_LAN_HOST", () => {
  const base = tmp();
  const config = configAt(base);
  // 进程 env 只有 QUBIUS_LAN_HOST；env 文件里的 LAN_PROXY_HOST 没有导出，
  // 需要服务端自己读出来算访问地址。
  fs.writeFileSync(path.join(base, "env"), "LAN_PROXY_HOST=10.9.8.7\n");
  const env = { QUBIUS_LAN_HOST: "192.168.1.10" };
  const { result } = setLanPassword({
    config,
    configDir: base,
    repoRoot: base,
    env,
    password: "new-password-123",
  });
  assert.deepEqual(result.urls, ["http://10.9.8.7:8787"]);
});

test("登录密码长度必须在 8 到 128 个字符之间", () => {
  assert.throws(() => validateLanPassword("short"), /8 到 128/);
  assert.throws(() => validateLanPassword("x".repeat(129)), /8 到 128/);
  assert.equal(validateLanPassword("12345678"), "12345678");
});

