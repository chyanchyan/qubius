import type { InboxItem, InboxItemKind } from "./api-inbox";

/**
 * 收件箱的纯展示逻辑：分组、排序、打开路径、稍后时间点。
 * 单独放成纯函数，组件只负责渲染和发请求，交互规则可以直接做单元测试。
 */

/** 需要用户介入的条目进「待处理」，completed 进「最近完成」。 */
export const PENDING_KINDS: ReadonlySet<InboxItemKind> = new Set<InboxItemKind>([
  "needs_input",
  "setup",
  "failed",
  "stopped",
  "batch_paused",
  "schedule_failed",
]);

export interface InboxGroup {
  id: "pending" | "done";
  label: string;
  items: InboxItem[];
}

/** 时间解析失败按 0 处理，坏数据不能打乱排序也不能让渲染崩掉。 */
function timeOf(value: string): number {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * 分成「待处理 / 最近完成」两组。组内按 priority 升序、再按 eventAt 倒序；
 * 服务端已经这样排好，这里再排一次是为了让分组逻辑自成一体，不依赖响应顺序。
 */
export function groupInboxItems(items: readonly InboxItem[]): InboxGroup[] {
  const pending: InboxItem[] = [];
  const done: InboxItem[] = [];
  for (const item of items) {
    (PENDING_KINDS.has(item.kind) ? pending : done).push(item);
  }
  const sort = (list: InboxItem[]): InboxItem[] => list.sort(
    (a, b) => a.priority - b.priority || timeOf(b.eventAt) - timeOf(a.eventAt) || a.id.localeCompare(b.id),
  );
  return [
    { id: "pending", label: "待处理", items: sort(pending) },
    { id: "done", label: "最近完成", items: sort(done) },
  ];
}

/**
 * 「打开」的去向：能定位到会话就进会话页，否则进项目页。
 * 两者都没有（数据已消失）时返回空字符串，调用方隐藏按钮。
 * 路由前缀与 App.tsx 的匹配规则一致：/sessions/<id>、/projects/<id>。
 * 带上 from=inbox，目标页据此提供「返回收件箱」的入口；批量监听和定时任务
 * 再附带 focus 让项目页定位到对应区块。
 */
export function inboxOpenPath(item: InboxItem): string {
  if (item.sessionId) return `/sessions/${encodeURIComponent(item.sessionId)}?from=inbox`;
  if (item.projectId) {
    const base = `/projects/${encodeURIComponent(item.projectId)}?from=inbox`;
    if (item.kind === "batch_paused") return `${base}&focus=batch`;
    if (item.kind === "schedule_failed") return `${base}&focus=schedule`;
    return base;
  }
  return "";
}

/**
 * 「稍后」的目标时间：
 * - hour：一小时后；
 * - tomorrow：次日 9:00（本地时间）。选 9:00 而不是“次日同一时刻”，
 *   是因为多数人希望第二天上班时统一看，而不是被凌晨的通知叫醒；
 *   次日 9:00 永远晚于现在，不会触发服务端“必须晚于现在”的校验。
 */
export function snoozeUntil(now: Date, option: "hour" | "tomorrow"): string {
  if (option === "hour") return new Date(now.getTime() + 60 * 60 * 1000).toISOString();
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  return tomorrow.toISOString();
}

/** 类型标签，界面上用小徽标区分条目来源。 */
export const INBOX_KIND_LABEL: Record<InboxItemKind, string> = {
  needs_input: "等待确认",
  setup: "等待配置",
  failed: "失败",
  stopped: "已停止",
  completed: "已完成",
  batch_paused: "批量监听",
  schedule_failed: "定时任务失败",
};
