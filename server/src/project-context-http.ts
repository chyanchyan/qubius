import type { FeatureContext, FeatureResult } from "./feature-routes.js";
import {
  emptyProjectContext,
  ProjectContextError,
  type ProjectContextInput,
} from "./project-context.js";

/**
 * 项目 id 的字符集与 http.ts 里 /api/projects/<id>/schedules、
 * batch-watch.ts 里 /api/projects/<id>/batch-watches 保持一致，
 * 路径末段写死 context，不会和它们互相抢匹配。
 */
const CONTEXT_RE = /^\/api\/projects\/([a-z0-9][a-z0-9-]{0,62})\/context$/;

function asRecord(value: unknown): ProjectContextInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ProjectContextError(400, "请求体必须是对象");
  }
  return value as ProjectContextInput;
}

/**
 * 项目上下文 HTTP 路由：
 * - GET /api/projects/<id>/context
 * - PUT /api/projects/<id>/context
 * 项目必须在 config.projects 里（含内置「普通对话」），否则 404。
 */
export async function handleProjectContextRoutes(
  ctx: FeatureContext,
): Promise<FeatureResult | null> {
  const match = ctx.url.pathname.match(CONTEXT_RE);
  if (!match) return null;

  const store = ctx.projectContexts;
  if (!store) return { status: 503, body: { error: "项目上下文不可用" } };

  const projectId = match[1] || "";
  // 先校验项目存在：未知 id 一律 404，不会被请求体的参数错误盖住。
  if (!ctx.config.projects.some((project) => project.id === projectId)) {
    return { status: 404, body: { error: "找不到项目" } };
  }

  if (ctx.method === "GET") {
    const context = store.get(projectId) ?? emptyProjectContext();
    return { status: 200, body: { context } };
  }
  if (ctx.method !== "PUT") return { status: 405, body: { error: "不支持的方法" } };

  // 读请求体放在 try 之外：readJson 对非法 JSON 抛 HttpError(400)、对超大 body 抛
  // HttpError(413)，要让它们原样冒泡到 http.ts，不能被下面的 500 兜底吞掉。
  const body = await ctx.readJson(ctx.req);
  try {
    const context = store.set(projectId, asRecord(body));
    return { status: 200, body: { context } };
  } catch (error) {
    if (error instanceof ProjectContextError) {
      return { status: error.status, body: { error: error.message } };
    }
    // 落盘失败抛的是原始 fs 错误，message 里带临时文件路径；只记日志，
    // 返回给客户端的消息不带路径。
    console.error("[project-context] 保存项目上下文失败:", error);
    return { status: 500, body: { error: "保存失败，请检查服务器日志" } };
  }
}
