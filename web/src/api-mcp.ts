import { request } from "./api";

export type McpDomainKind = "user" | "local" | "project";
export type McpServerType = "stdio" | "sse" | "http" | "ws" | "sdk" | "unknown";

export interface McpDomain {
  id: string;
  kind: McpDomainKind;
  label: string;
  projectId?: string;
  /** 配置文件路径（`~/.claude.json` 或项目的 `.mcp.json`）。 */
  path: string;
  writable: boolean;
  deletable: boolean;
  available: boolean;
  error?: string;
}

export interface McpEnvEntry {
  key: string;
  /** 服务端只返回掩码；把掩码原样提交表示沿用原值。 */
  value: string;
}

export interface McpServerSummary {
  id: string;
  domain: string;
  name: string;
  type: McpServerType;
  command?: string;
  args: string[];
  env: McpEnvEntry[];
  url?: string;
  editable: boolean;
  readonlyReason?: string;
  deletable: boolean;
  enabled: boolean;
  path: string;
  updatedAt?: string;
  error?: string;
}

export interface McpList {
  domains: McpDomain[];
  servers: McpServerSummary[];
  mask: string;
}

export interface McpTestResult {
  ok: boolean;
  durationMs: number;
  protocolVersion?: string;
  serverInfo?: { name?: string; version?: string };
  tools?: string[];
  toolCount?: number;
  error?: string;
}

function serverUrl(domain: string, name: string): string {
  // 域 id 里可能有 `:`（project:xxx），必须编码成单个路径段。
  return `/api/mcp-servers/${encodeURIComponent(domain)}/${encodeURIComponent(name)}`;
}

export function getMcpServers(signal?: AbortSignal): Promise<McpList> {
  return request("/api/mcp-servers", undefined, signal);
}

export interface SaveMcpServerOptions {
  /** 打开编辑器时看到的 updatedAt；文件被其它会话改过时服务端返回 409。 */
  expectedUpdatedAt?: string;
  signal?: AbortSignal;
}

export function saveMcpServer(
  domain: string,
  name: string,
  patch: { command: string; args: string[]; env: Record<string, string> },
  options: SaveMcpServerOptions = {},
): Promise<{ server: McpServerSummary }> {
  const body: typeof patch & { expectedUpdatedAt?: string } = { ...patch };
  if (options.expectedUpdatedAt) body.expectedUpdatedAt = options.expectedUpdatedAt;
  return request(serverUrl(domain, name), {
    method: "PUT",
    body: JSON.stringify(body),
  }, options.signal);
}

export function setMcpServerEnabled(
  domain: string,
  name: string,
  enabled: boolean,
  signal?: AbortSignal,
): Promise<{ server: McpServerSummary }> {
  return request(serverUrl(domain, name), {
    method: "PATCH",
    body: JSON.stringify({ enabled }),
  }, signal);
}

export function deleteMcpServer(
  domain: string,
  name: string,
  expectedUpdatedAt?: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean }> {
  return request(serverUrl(domain, name), {
    method: "DELETE",
    body: JSON.stringify(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
  }, signal);
}

export function testMcpServer(
  domain: string,
  name: string,
  signal?: AbortSignal,
): Promise<{ result: McpTestResult }> {
  return request(`${serverUrl(domain, name)}/test`, {
    method: "POST",
    body: JSON.stringify({}),
  }, signal);
}
