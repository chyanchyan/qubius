import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  lanProxyChildEnv,
  resetAuthToken,
  resetLanPassword,
  type AuthTokenState,
} from "./credential-reset.js";
import { loadConfig, type AppConfig } from "./config.js";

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

test("重置局域网密码：写盘、保留用户名、返回访问地址和重启说明", () => {
  const base = tmp();
  const config = configAt(base);
  const credentials = path.join(base, "lan-proxy.credentials");
  fs.writeFileSync(credentials, "olduser:old-password\n");
  const env = { QUBIUS_LAN_HOST: "192.168.1.10" };

  const { result, credentialsFile, needsRestart } = resetLanPassword({
    config,
    configDir: base,
    repoRoot: base,
    env,
    user: "newuser",
  });
  assert.equal(credentialsFile, credentials);
  assert.equal(needsRestart, false);
  assert.equal(result.user, "newuser");
  assert.equal(result.restart, "none");
  assert.equal(result.restartMethod, "none");
  assert.match(result.restartNote, /未运行/);
  assert.deepEqual(result.urls, ["http://192.168.1.10:8787"]);
  assert.ok(result.password.length >= 12);
  const stored = fs.readFileSync(credentials, "utf8");
  assert.match(stored, /^newuser:/);
  assert.doesNotMatch(stored, /old-password/);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(credentials).mode & 0o777, 0o600);
  }

  // 不传用户名时沿用文件里的用户名。
  const second = resetLanPassword({ config, configDir: base, repoRoot: base, env });
  assert.equal(second.result.user, "newuser");
  assert.notEqual(second.result.password, result.password);
});

test("重置局域网密码：env 文件里的 LAN_PROXY_HOST 优先于 QUBIUS_LAN_HOST", () => {
  const base = tmp();
  const config = configAt(base);
  const credentials = path.join(base, "lan-proxy.credentials");
  fs.writeFileSync(credentials, "qubius:old-password\n");
  // 进程 env 只有 QUBIUS_LAN_HOST；env 文件里的 LAN_PROXY_HOST 和登录/限速参数
  // 没有导出，需要服务端自己读。
  fs.writeFileSync(
    path.join(base, "env"),
    "LAN_PROXY_HOST=10.9.8.7\nLAN_PROXY_SESSION_DAYS=7\nLAN_PROXY_MAX_FAILURES=9\n",
  );
  const env = { QUBIUS_LAN_HOST: "192.168.1.10" };
  const { result } = resetLanPassword({ config, configDir: base, repoRoot: base, env });
  assert.deepEqual(result.urls, ["http://10.9.8.7:8787"]);

  // 重启代理也用同一解析结果，子进程会绑定到 LAN_PROXY_HOST。
  const childEnv = lanProxyChildEnv(config, base, env, credentials);
  assert.equal(childEnv.LAN_PROXY_HOST, "10.9.8.7");
  assert.equal(childEnv.LAN_PROXY_PORT, "8787");
  assert.equal(childEnv.LAN_PROXY_SESSION_DAYS, "7");
  assert.equal(childEnv.LAN_PROXY_MAX_FAILURES, "9");
  assert.equal(childEnv.QUBIUS_LAN_HOST, "192.168.1.10");
});

test("重置 API 令牌：立即更新状态、写 env，并保留其它配置", () => {
  const base = tmp();
  const config = configAt(base);
  const envFile = path.join(base, "env");
  fs.writeFileSync(envFile, "QUBIUS_PRIMARY_PORT=8787\nQUBIUS_GITEA_TOKEN=keep\n");
  const state: AuthTokenState = { current: "old-token-0123456789", source: "env" };

  const result = resetAuthToken({ config, configDir: base, repoRoot: base, env: {}, state });
  assert.equal(result.token.length, 64);
  assert.match(result.token, /^[0-9a-f]+$/);
  assert.equal(result.restartNeeded, false);
  assert.match(result.note, /无需重启/);
  assert.equal(state.current, result.token);
  assert.equal(state.previous, "old-token-0123456789");
  assert.ok((state.previousUntil ?? 0) > Date.now());
  assert.equal(state.source, "env");

  const text = fs.readFileSync(envFile, "utf8");
  assert.match(text, /^QUBIUS_AUTH=1$/m);
  assert.match(text, new RegExp(`^QUBIUS_AUTH_TOKEN=${result.token}$`, "m"));
  assert.match(text, /^QUBIUS_GITEA_TOKEN=keep$/m);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
  }

  // 旧令牌保留 60 秒宽限，新令牌是唯一当前值。
  assert.ok((state.previousUntil ?? 0) <= Date.now() + 61_000 + 1000);
});

test("重置 API 令牌：文件来源同步更新 auth-token", () => {
  const base = tmp();
  const config = configAt(base);
  const tokenFile = path.join(config.dataDir, "auth-token");
  fs.writeFileSync(tokenFile, "old-file-token-0123456789\n");
  const state: AuthTokenState = {
    current: "old-file-token-0123456789",
    source: "file",
    file: tokenFile,
  };
  const result = resetAuthToken({ config, configDir: base, repoRoot: base, env: {}, state });
  assert.equal(fs.readFileSync(tokenFile, "utf8"), result.token);
  assert.equal(state.file, tokenFile);
});

test("重置 API 令牌：config.yaml 来源同步改 authToken 和 auth", () => {
  const base = tmp();
  const config = configAt(base);
  const configFile = path.join(base, "config.yaml");
  fs.writeFileSync(configFile, [
    "listen: 127.0.0.1:8787",
    "auth: false",
    "authToken: old-config-token-0123456789",
    "",
  ].join("\n"));
  const state: AuthTokenState = {
    current: "old-config-token-0123456789",
    source: "config",
  };
  const result = resetAuthToken({ config, configDir: base, repoRoot: base, env: {}, state });
  const text = fs.readFileSync(configFile, "utf8");
  assert.match(text, /^auth: true$/m);
  assert.match(text, new RegExp(`^authToken: "${result.token}"$`, "m"));
  assert.match(fs.readFileSync(path.join(base, "env"), "utf8"), new RegExp(`QUBIUS_AUTH_TOKEN=${result.token}`));
});

test("重置 API 令牌：QUBIUS_ENV 指向不存在的文件时拒绝", () => {
  const base = tmp();
  const config = configAt(base);
  const state: AuthTokenState = { current: "old-token-0123456789", source: "env" };
  assert.throws(
    () => resetAuthToken({
      config,
      configDir: base,
      repoRoot: base,
      env: { QUBIUS_ENV: path.join(base, "missing.env") },
      state,
    }),
    /QUBIUS_ENV/,
  );
});

/** 从部署 env 文件里读出令牌，模拟重启时进程环境由 env 文件恢复。 */
function tokenFromEnvFile(file: string): string | undefined {
  const match = fs.readFileSync(file, "utf8").match(/^QUBIUS_AUTH_TOKEN=(.*)$/m);
  return match?.[1]?.trim() || undefined;
}

test("重置 API 令牌：--config 自定义路径时改写真实配置文件", () => {
  const base = tmp();
  const config = configAt(base);
  const customFile = path.join(base, "custom", "my-config.yaml");
  fs.mkdirSync(path.dirname(customFile), { recursive: true });
  fs.writeFileSync(customFile, [
    "listen: 127.0.0.1:8787",
    "auth: true",
    "authToken: old-custom-token-0123456789",
    "",
  ].join("\n"));
  const state: AuthTokenState = {
    current: "old-custom-token-0123456789",
    source: "config",
  };
  const result = resetAuthToken({
    config,
    configDir: base,
    repoRoot: base,
    env: {},
    state,
    configFile: customFile,
  });
  // 真实配置文件被改写；按 configDir 猜出来的 config.yaml 不应被创建或改写。
  assert.match(
    fs.readFileSync(customFile, "utf8"),
    new RegExp(`^authToken: "${result.token}"$`, "m"),
  );
  assert.equal(fs.existsSync(path.join(base, "config.yaml")), false);
});

test("重置 API 令牌：来源是 auth-token 文件时也同步配置文件里的 authToken", () => {
  const base = tmp();
  const config = configAt(base);
  const tokenFile = path.join(config.dataDir, "auth-token");
  fs.writeFileSync(tokenFile, "old-file-token-0123456789\n");
  const configFile = path.join(base, "config.yaml");
  fs.writeFileSync(configFile, [
    "listen: 127.0.0.1:8787",
    "authToken: old-config-token-0123456789",
    "",
  ].join("\n"));
  // 正常启动时 config.yaml 优先，不会出现这种组合；这里验证防御性同步：
  // 只要配置文件里还有 authToken，就不能因为 source=file 而留下旧令牌。
  const state: AuthTokenState = {
    current: "old-file-token-0123456789",
    source: "file",
    file: tokenFile,
  };
  const result = resetAuthToken({ config, configDir: base, repoRoot: base, env: {}, state });
  assert.equal(fs.readFileSync(tokenFile, "utf8"), result.token);
  assert.match(fs.readFileSync(configFile, "utf8"), new RegExp(`^authToken: "${result.token}"$`, "m"));
});

test("连续两次重置后重启只认最新令牌：初始来源 config.yaml", () => {
  const base = tmp();
  const config = configAt(base);
  const configFile = path.join(base, "config.yaml");
  fs.writeFileSync(configFile, [
    "listen: 127.0.0.1:8787",
    "auth: true",
    "authToken: old-config-token-0123456789",
    "",
  ].join("\n"));
  const initial = loadConfig(configFile, {});
  assert.equal(initial.authTokenSource, "config");

  const state: AuthTokenState = { current: initial.authToken, source: "config" };
  const first = resetAuthToken({ config, configDir: base, repoRoot: base, env: {}, state });
  const second = resetAuthToken({ config, configDir: base, repoRoot: base, env: {}, state });
  assert.notEqual(first.token, second.token);

  // 第一次重置后 state.source 变成 env，但配置文件里的旧令牌必须继续同步，
  // 否则重启时 config.yaml 优先，第二次的新令牌会被拒。
  const configText = fs.readFileSync(configFile, "utf8");
  assert.match(configText, new RegExp(`^authToken: "${second.token}"$`, "m"));
  assert.equal(configText.includes(first.token), false);

  // 重启：进程环境从写好的 env 文件恢复，只有最新令牌可用。
  const restarted = loadConfig(configFile, {
    QUBIUS_AUTH_TOKEN: tokenFromEnvFile(path.join(base, "env")),
  });
  assert.equal(restarted.authToken, second.token);
  assert.equal(restarted.authTokenSource, "config");
  assert.notEqual(restarted.authToken, first.token);
});

test("连续两次重置后重启只认最新令牌：初始来源 env", () => {
  const base = tmp();
  const config = configAt(base);
  const configFile = path.join(base, "config.yaml");
  fs.writeFileSync(configFile, "listen: 127.0.0.1:8787\nauth: true\n");
  const initialEnv = { QUBIUS_AUTH_TOKEN: "old-env-token-0123456789" };
  const initial = loadConfig(configFile, initialEnv);
  assert.equal(initial.authTokenSource, "env");

  const state: AuthTokenState = { current: initial.authToken, source: "env" };
  const first = resetAuthToken({ config, configDir: base, repoRoot: base, env: {}, state });
  const second = resetAuthToken({ config, configDir: base, repoRoot: base, env: {}, state });
  assert.notEqual(first.token, second.token);

  // 初始来源是 env 时不能往 config.yaml 里补 authToken（否则它会重新获得更高优先级）。
  assert.doesNotMatch(fs.readFileSync(configFile, "utf8"), /^authToken\s*:/m);

  const restarted = loadConfig(configFile, {
    QUBIUS_AUTH_TOKEN: tokenFromEnvFile(path.join(base, "env")),
  });
  assert.equal(restarted.authToken, second.token);
  assert.equal(restarted.authTokenSource, "env");
  assert.notEqual(restarted.authToken, first.token);
});
