import type { FeatureContext, FeatureResult } from "./feature-routes.js";
import { collectInbox, InboxError, normalizeInboxIds, type InboxResult } from "./inbox.js";

const BASE = "/api/inbox";
const ACTIONS = new Set(["read", "unread", "snooze", "archive"]);

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new InboxError(400, "请求体必须是对象");
  }
  return value as Record<string, unknown>;
}

/** 聚合一次当前收件箱；多个入口（GET 和各动作的返回）共用。 */
function collect(ctx: FeatureContext): InboxResult {
  return collectInbox({
    sessions: ctx.store.list(),
    ...(ctx.batchWatches
      ? {
        // 批量监听按项目存，收件箱要跨项目看，逐个项目取再拼起来。
        batchWatches: ctx.config.projects.flatMap((project) =>
          ctx.batchWatches!.listViews(project.id)),
      }
      : {}),
    ...(ctx.schedules ? { schedules: ctx.schedules.list() } : {}),
    state: ctx.inbox!.snapshot(),
    now: new Date(),
  });
}

/**
 * 收件箱 HTTP 路由：
 * - GET  /api/inbox
 * - POST /api/inbox/read    { ids?: string[] }  缺省表示当前全部可见条目
 * - POST /api/inbox/unread  { ids: string[] }
 * - POST /api/inbox/snooze  { id, until: string|null }
 * - POST /api/inbox/archive { id, archived?: boolean }
 * 每个动作都返回动作之后的最新列表，前端不必再发一次 GET。
 */
export async function handleInboxRoutes(ctx: FeatureContext): Promise<FeatureResult | null> {
  const pathname = ctx.url.pathname;
  if (pathname !== BASE && !pathname.startsWith(`${BASE}/`)) return null;
  const action = pathname === BASE ? "" : pathname.slice(BASE.length + 1);
  if (action && !ACTIONS.has(action)) return null;

  const store = ctx.inbox;
  if (!store) return { status: 503, body: { error: "收件箱不可用" } };

  if (!action) {
    if (ctx.method !== "GET") return { status: 405, body: { error: "不支持的方法" } };
    const result = collect(ctx);
    // 读取时顺手清理：过期状态和已经消失的条目都不再需要，不用额外的定时任务。
    store.prune(result.ids);
    return { status: 200, body: { items: result.items, counts: result.counts } };
  }

  if (ctx.method !== "POST") return { status: 405, body: { error: "不支持的方法" } };

  // readJson 放在 try 之外：它抛的是 http.ts 的 HttpError（400 非法 JSON / 413 过大），
  // 必须原样冒泡，不能被下面的 catch 当成内部错误吞掉。
  const body = await ctx.readJson(ctx.req);

  try {
    const record = asRecord(body);
    if (action === "read") {
      // 缺省（没给 ids）表示「全部已读」：按当前可见列表标记，被隐藏的条目不动。
      const ids = record.ids === undefined || record.ids === null
        ? collect(ctx).items.map((item) => item.id)
        : normalizeInboxIds(record.ids);
      store.markRead(ids);
    } else if (action === "unread") {
      store.markUnread(normalizeInboxIds(record.ids));
    } else if (action === "snooze") {
      const until = record.until;
      if (until !== null && typeof until !== "string") {
        throw new InboxError(400, "until 必须是时间字符串或 null");
      }
      store.snooze(requireId(record.id), until);
    } else {
      const archived = record.archived;
      if (archived !== undefined && typeof archived !== "boolean") {
        throw new InboxError(400, "archived 必须是布尔值");
      }
      store.archive(requireId(record.id), archived ?? true);
    }
    const result = collect(ctx);
    return { status: 200, body: { items: result.items, counts: result.counts } };
  } catch (error) {
    if (error instanceof InboxError) {
      return { status: error.status, body: { error: error.message } };
    }
    throw error;
  }
}

function requireId(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new InboxError(400, "条目 id 不能为空");
  return value.trim();
}
