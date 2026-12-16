import { useCallback, useEffect, useRef, useState } from "react";
import { getInbox, markInboxRead, type InboxItem } from "./api-inbox";

/**
 * 未读条目快照：项目列表按项目汇总成胶囊，会话列表把对应会话标上未读胶囊。
 * 数据仍来自服务端聚合（会话、批量监听、定时任务），但不再有独立的收件箱页面。
 */

/** 未读状态变化时广播的事件：标记已读后触发监听方立即重新拉取快照。 */
export const INBOX_CHANGED_EVENT = "qubius:inbox-changed";

export function notifyInboxChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(INBOX_CHANGED_EVENT));
}

/** 页面可见时的兜底轮询间隔；页面自身的 SSE 变化会更快触发刷新。 */
const REFRESH_INTERVAL_MS = 20_000;

/** 条目集合内容相同就复用旧数组，避免定时轮询让页面无意义重渲染。 */
function sameItems(a: readonly InboxItem[], b: readonly InboxItem[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.id !== right.id
      || left.kind !== right.kind
      || left.unread !== right.unread
      || left.eventAt !== right.eventAt
      || left.projectId !== right.projectId
      || left.sessionId !== right.sessionId
      || left.title !== right.title
      || left.detail !== right.detail
    ) return false;
  }
  return true;
}

export interface UnreadSnapshot {
  items: InboxItem[];
  /** 立即重新拉取快照（SSE 阶段变化等场景调用）。 */
  refresh: () => void;
}

/**
 * 读取未读条目快照。
 * - 挂载时拉取一次，页面可见时每 20 秒兜底刷新；
 * - 标记已读后由 INBOX_CHANGED_EVENT 立即刷新；
 * - 读取失败保留上一次成功结果，不打断页面主体。
 */
export function useUnreadItems(enabled = true): UnreadSnapshot {
  const [items, setItems] = useState<InboxItem[]>([]);
  const mounted = useRef(true);
  /** 请求序号：只接受最新一次请求的结果，旧的慢响应不能覆盖新值。 */
  const seq = useRef(0);

  const refresh = useCallback(() => {
    const current = ++seq.current;
    getInbox()
      .then((snapshot) => {
        if (!mounted.current || current !== seq.current) return;
        setItems((previous) => sameItems(previous, snapshot.items) ? previous : snapshot.items);
      })
      .catch(() => {
        // 读取失败保留上一次成功值；未读胶囊是辅助提示，不弹错误。
      });
  }, []);

  useEffect(() => {
    mounted.current = true;

    function refreshIfVisible() {
      if (document.visibilityState === "visible") refresh();
    }

    let timer: number | undefined;
    if (enabled) {
      refresh();
      timer = window.setInterval(refreshIfVisible, REFRESH_INTERVAL_MS);
      document.addEventListener("visibilitychange", refreshIfVisible);
    }
    window.addEventListener(INBOX_CHANGED_EVENT, refresh);
    return () => {
      mounted.current = false;
      seq.current += 1;
      if (timer !== undefined) window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshIfVisible);
      window.removeEventListener(INBOX_CHANGED_EVENT, refresh);
    };
  }, [enabled, refresh]);

  return { items, refresh };
}

/** 把指定条目标为已读并通知各页面刷新；失败静默。 */
export function markInboxItemsRead(ids: readonly string[]): void {
  if (ids.length === 0) return;
  void markInboxRead([...ids]).then(
    () => notifyInboxChanged(),
    () => {},
  );
}
