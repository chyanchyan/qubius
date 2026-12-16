import { request } from "./api";

/**
 * 未读条目接口。类型与服务端 `server/src/inbox.ts` 保持一致：
 * 服务端把多个来源（会话、批量监听、定时任务）聚合成统一的 item，
 * 前端按项目或会话汇总后展示在对应列表项上。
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
  /** 稳定 id：`session:<id>` / `batch:<id>` / `schedule:<id>`，标记已读靠它定位。 */
  id: string;
  kind: InboxItemKind;
  /** 0 最紧急；前端按 kind 汇总。 */
  priority: number;
  title: string;
  detail: string;
  projectId?: string;
  sessionId?: string;
  /** 事件时间（ISO 8601），已读判定以它为准。 */
  eventAt: string;
  unread: boolean;
}

export interface InboxCounts {
  unread: number;
  total: number;
}

/** GET /api/inbox 与 read 动作的统一响应。 */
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
