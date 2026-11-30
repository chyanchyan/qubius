import { request, type Effort } from "./api";

/** 与服务端 AgentProfile 保持一致。 */
export interface AgentProfile {
  id: string;
  name: string;
  description?: string;
  instructions: string;
  providerId?: string;
  model?: string;
  effort?: Effort;
  createdAt: string;
  updatedAt: string;
}

/**
 * 创建/更新的请求体。更新是 PATCH 语义：没给的字段保持原值，
 * 可选字段传 null 表示清除（服务端也把空串当作清除）。
 */
export interface AgentDraft {
  name: string;
  description: string | null;
  instructions: string;
  providerId: string | null;
  model: string | null;
  effort: Effort | null;
}

export const AGENT_LIMITS = { name: 64, description: 500, instructions: 8000 } as const;

function agentUrl(id: string): string {
  return `/api/agents/${encodeURIComponent(id)}`;
}

export function getAgents(signal?: AbortSignal): Promise<{ agents: AgentProfile[] }> {
  return request("/api/agents", undefined, signal);
}

export function createAgent(draft: AgentDraft, signal?: AbortSignal): Promise<{ agent: AgentProfile }> {
  return request("/api/agents", { method: "POST", body: JSON.stringify(draft) }, signal);
}

export function updateAgent(
  id: string,
  draft: AgentDraft,
  signal?: AbortSignal,
): Promise<{ agent: AgentProfile }> {
  return request(agentUrl(id), { method: "PATCH", body: JSON.stringify(draft) }, signal);
}

export function deleteAgent(id: string, signal?: AbortSignal): Promise<{ ok: true }> {
  return request(agentUrl(id), { method: "DELETE" }, signal);
}
