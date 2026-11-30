import { AgentError, type AgentInput } from "./agents.js";
import type { FeatureContext, FeatureResult } from "./feature-routes.js";

const LIST_RE = /^\/api\/agents$/;
const SINGLE_RE = /^\/api\/agents\/([^/]+)$/;

function asRecord(value: unknown): AgentInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AgentError(400, "请求体必须是对象");
  }
  return value as AgentInput;
}

/**
 * Agent 档案 HTTP 路由：
 * - GET    /api/agents
 * - POST   /api/agents
 * - GET    /api/agents/<id>
 * - PATCH  /api/agents/<id>
 * - DELETE /api/agents/<id>
 * 错误信息只描述参数问题，不带内部文件路径。
 */
export async function handleAgentRoutes(ctx: FeatureContext): Promise<FeatureResult | null> {
  const isList = LIST_RE.test(ctx.url.pathname);
  const single = isList ? null : ctx.url.pathname.match(SINGLE_RE);
  if (!isList && !single) return null;

  const store = ctx.agents;
  if (!store) return { status: 503, body: { error: "agent 档案不可用" } };

  try {
    if (isList) {
      if (ctx.method === "GET") return { status: 200, body: { agents: store.list() } };
      if (ctx.method === "POST") {
        const agent = store.create(asRecord(await ctx.readJson(ctx.req)));
        return { status: 201, body: { agent } };
      }
      return { status: 405, body: { error: "不支持的方法" } };
    }

    let id: string;
    try {
      id = decodeURIComponent(single![1] || "");
    } catch {
      return { status: 404, body: { error: "找不到 agent" } };
    }
    if (ctx.method === "GET") {
      const agent = store.get(id);
      return agent
        ? { status: 200, body: { agent } }
        : { status: 404, body: { error: "找不到 agent" } };
    }
    if (ctx.method === "PATCH") {
      // 先确认存在再读请求体，不存在的 id 一律 404 而不是被参数错误盖住。
      if (!store.get(id)) return { status: 404, body: { error: "找不到 agent" } };
      const agent = store.update(id, asRecord(await ctx.readJson(ctx.req)));
      return { status: 200, body: { agent } };
    }
    if (ctx.method === "DELETE") {
      if (!store.remove(id)) return { status: 404, body: { error: "找不到 agent" } };
      return { status: 200, body: { ok: true } };
    }
    return { status: 405, body: { error: "不支持的方法" } };
  } catch (error) {
    if (error instanceof AgentError) {
      return { status: error.status, body: { error: error.message } };
    }
    throw error;
  }
}
