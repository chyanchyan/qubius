import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "./config.js";
import {
  deployLanEnv,
  lanCredentialsFile,
  writeLanCredentials,
} from "./deploy.js";
import { tryLanAddress } from "./lan-address.js";

/**
 * 外网 / 局域网共用的登录密码。
 *
 * 凭据文件仍沿用 `user:password` 的单行格式（权限 0600），但用户名固定为
 * `qubius`，登录页只要求输入密码。密码由用户自行设置，不再随机生成后
 * 只显示一次；lan-proxy 每个请求前重读凭据文件，改密后旧 Cookie 立即失效，
 * 不需要重启代理或服务端。
 */
export const LAN_CREDENTIAL_USER = "qubius";

export interface SetLanPasswordResult {
  urls: string[];
  note: string;
}

/** 密码只允许 8 到 128 个字符；与部署页的二次输入校验保持一致。 */
export function validateLanPassword(password: string): string {
  if (password.length < 8 || password.length > 128) {
    throw new Error("登录密码必须是 8 到 128 个字符");
  }
  // 凭据文件按行保存，首尾空白读取时会被 trim；控制字符也会破坏文件格式。
  if (password !== password.trim() || /[\u0000-\u001f\u007f]/.test(password)) {
    throw new Error("登录密码不能包含控制字符或首尾空白");
  }
  return password;
}

/** 写入新的登录密码；主副实例共用同一份凭据文件，下一次请求即生效。 */
export function setLanPassword(options: {
  config: AppConfig;
  configDir: string;
  repoRoot: string;
  env?: NodeJS.ProcessEnv;
  password: string;
}): { result: SetLanPasswordResult; credentialsFile: string } {
  const env = options.env ?? process.env;
  const password = validateLanPassword(options.password);
  const credentialsFile = lanCredentialsFile(options.configDir, env);
  fs.mkdirSync(path.dirname(credentialsFile), { recursive: true, mode: 0o700 });
  writeLanCredentials(credentialsFile, LAN_CREDENTIAL_USER, password);

  const lanEnv = deployLanEnv(env, options.configDir, options.repoRoot);
  const host = tryLanAddress({ env: lanEnv });
  const urls = host ? [`http://${host}:${options.config.port}`] : [];
  return {
    credentialsFile,
    result: {
      urls,
      note: "登录密码已保存；外网和局域网入口都使用这一份密码，之前的登录状态已全部失效，请用新密码重新登录。",
    },
  };
}
