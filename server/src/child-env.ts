import { isSecretEnv } from "./terminal.js";

/**
 * 子进程环境变量收敛：服务进程通常带着部署时导出的令牌、密码和密钥
 * （QUBIUS_AUTH_TOKEN、ANTHROPIC_API_KEY、GITEA_TOKEN、DATABASE_URL 等）。
 * 这些变量不应该原样传给 git / gh / glab / agy / cursor-agent / 登录进程
 * 以及 worktree setup 命令，否则一次 `env`、错误输出或子进程转储就可能把
 * 凭据带进日志或浏览器。这里复用终端模块的凭据判定，保证口径一致。
 */

/** 回显脱敏只处理足够长的值，避免误伤 PATH、HOME 之类的短值。 */
const REDACT_MIN_LENGTH = 8;

/**
 * 代理变量即使带 `user:pass@` 也要保留：git/gh/glab 和模型 CLI 没有它就
 * 出不了网，而代理凭据本来就是这些子进程需要的网络配置，不属于服务令牌。
 */
const PROXY_ENV = /^(?:https?|all|no)_proxy$/i;

/** 复制环境变量并去掉敏感键；PATH、HOME、SSH_AUTH_SOCK、GIT_*、代理等保留。 */
export function childEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    if (isSecretEnv(name, value) && !PROXY_ENV.test(name)) continue;
    result[name] = value;
  }
  return result;
}

/**
 * 把 env 中敏感变量的值替换成 `***`，用于子进程输出回显前脱敏。
 * 只处理长度 >= 8 的值；按值长度降序替换，避免短值先把长值拆碎。
 */
export function redactEnvValues(text: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!text) return text;
  const secrets: string[] = [];
  const seen = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string" || value.length < REDACT_MIN_LENGTH) continue;
    if (!isSecretEnv(name, value) || seen.has(value)) continue;
    seen.add(value);
    secrets.push(value);
  }
  if (secrets.length === 0) return text;
  secrets.sort((a, b) => b.length - a.length);
  let result = text;
  for (const secret of secrets) {
    if (!result.includes(secret)) continue;
    result = result.split(secret).join("***");
  }
  return result;
}
