import { request } from "./api";

/**
 * 收件箱接口。类型与服务端 `server/src/inbox.ts` 保持一致：
 * 服务端把多个来源（会话、批量监听、定时任务）聚合成统一的 item，
 * 前端只负责展示和调用动作；动作的响应就是动作之后的最新快照，
 * 因此操作后不需要再发一次 GET。
 */

export type InboxItemKind =
  | "needs_input"
  | "setup"
  | "failed"
  | "stopped"
  | "completed"
  | "batch_paused"
  | "schedule_failed";

export interface InboxItem {
  /** 稳定 id：`session:<id>` / `batch:<id>` / `schedule:<id>`，动作都靠它定位。 */
  id: string;
  kind: InboxItemKind;
  /** 0 最紧急；前端按 kind 分组，再用它排序。 */
  priority: number;
  title: string;
  detail: string;
  projectId?: string;
  sessionId?: string;
  /** 事件时间（ISO 8601），已读/稍后/归档都以它为准。 */
  eventAt: string;
  unread: boolean;
}

export interface InboxCounts {
  unread: number;
  total: number;
}

/** GET /api/inbox 与各 POST 动作的统一响应。 */
export interface InboxSnapshot {
  items: InboxItem[];
  counts: InboxCounts;
}

export function getInbox(signal?: AbortSignal): Promise<InboxSnapshot> {
  return request("/api/inbox", undefined, signal);
}

/** 标记已读；不传 ids 表示当前全部可见条目。 */
export function markInboxRead(ids?: string[], signal?: AbortSignal): Promise<InboxSnapshot> {
  const body = ids ? { ids } : {};
  return request("/api/inbox/read", {
    method: "POST",
    body: JSON.stringify(body),
  }, signal);
}

export function markInboxUnread(ids: string[], signal?: AbortSignal): Promise<InboxSnapshot> {
  return request("/api/inbox/unread", {
    method: "POST",
    body: JSON.stringify({ ids }),
  }, signal);
}

/** until 为 null 表示取消稍后处理。 */
export function snoozeInbox(
  id: string,
  until: string | null,
  signal?: AbortSignal,
): Promise<InboxSnapshot> {
  return request("/api/inbox/snooze", {
    method: "POST",
    body: JSON.stringify({ id, until }),
  }, signal);
}

export function archiveInbox(
  id: string,
  archived = true,
  signal?: AbortSignal,
): Promise<InboxSnapshot> {
  return request("/api/inbox/archive", {
    method: "POST",
    body: JSON.stringify({ id, archived }),
  }, signal);
}
