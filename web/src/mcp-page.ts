import type { McpEnvEntry, McpServerType, McpTestResult } from "./api-mcp";

/** 编辑表单里的环境变量行；id 只用于 React key，与配置无关。 */
export interface EnvRow {
  id: string;
  key: string;
  value: string;
}

export function envToRows(env: McpEnvEntry[], nextId: () => string): EnvRow[] {
  return env.map((entry) => ({ id: nextId(), key: entry.key, value: entry.value }));
}

/**
 * args 用「一行一个参数」编辑，避免在输入框里再做 shell 引号解析。
 * 空行忽略；参数里的空格原样保留。
 */
export function argsToText(args: string[]): string {
  return args.join("\n");
}

export function textToArgs(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => line !== "");
}

export interface EnvRowsResult {
  env: Record<string, string>;
  error?: string;
}

/**
 * 表单行转 env 对象。key 会去掉首尾空白；整行都为空的忽略。
 * 重复 key、非法 key 在客户端先拦住，给更直接的提示（服务端仍会再校验）。
 */
export function envRowsToRecord(rows: EnvRow[]): EnvRowsResult {
  const env: Record<string, string> = {};
  const seen = new Set<string>();
  for (const row of rows) {
    const key = row.key.trim();
    if (!key && row.value === "") continue;
    if (!key) return { env, error: "env 的键不能为空" };
    if (/\s|=/.test(key)) return { env, error: `env ${key} 的键不能包含空白或等号` };
    if (seen.has(key)) return { env, error: `env ${key} 重复` };
    seen.add(key);
    env[key] = row.value;
  }
  return { env };
}

export const MCP_TYPE_LABEL: Record<McpServerType, string> = {
  stdio: "stdio",
  sse: "SSE",
  http: "HTTP",
  ws: "WebSocket",
  sdk: "SDK",
  unknown: "未知",
};

/** 连通性测试的一行摘要；详情在页面里另外展开工具列表。 */
export function testResultSummary(result: McpTestResult): string {
  if (!result.ok) return result.error || "连接失败";
  const parts = ["握手成功"];
  if (result.toolCount !== undefined) parts.push(`${result.toolCount} 个工具`);
  if (result.serverInfo?.name) parts.push(result.serverInfo.name);
  parts.push(`${result.durationMs} ms`);
  return parts.join(" · ");
}
