import { useEffect, useRef, useState } from "react";
import { getInbox } from "./api-inbox";

/**
 * 收件箱未读数变化时广播的事件。收件箱页执行动作或加载快照后派发它，
 * 顶栏 badge 不必等下一次轮询就能同步；带上 detail.unread 时可直接使用，
 * 省掉一次重复的 GET /api/inbox。
 */
export const INBOX_CHANGED_EVENT = "qubius:inbox-changed";

interface InboxChangedDetail {
  unread?: number;
}

/** 通知监听方收件箱有变化；已知最新未读数时一并带上。 */
export function notifyInboxChanged(unread?: number): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<InboxChangedDetail>(INBOX_CHANGED_EVENT, {
    detail: typeof unread === "number" && Number.isFinite(unread)
      ? { unread: Math.max(0, Math.floor(unread)) }
      : {},
  }));
}

/** 页面可见时的兜底轮询间隔；收件箱本身也会在动作后主动广播。 */
const REFRESH_INTERVAL_MS = 30_000;

/**
 * 顶栏「待处理」badge 的收件箱未读数。
 *
 * 计数与收件箱页完全一致（都来自 GET /api/inbox 的 counts.unread），不再按
 * 会话 phase 在客户端另算一套，避免同一个徽标在列表和收件箱里对不上。
 * 读取失败时保留上一次的值，不让辅助性的 badge 因为一次网络抖动闪成 0。
 *
 * enabled=false 时不主动轮询：收件箱页会自己加载快照并广播未读数；未认证时
 * 也据此停掉后台轮询，避免反复触发 401 把令牌弹窗重新顶出来。
 */
export function useInboxAttention(enabled = true): number {
  const [unread, setUnread] = useState(0);
  const mounted = useRef(true);
  /** 请求序号：只接受最新一次请求的结果，旧的慢响应不能覆盖新值。 */
  const seq = useRef(0);

  useEffect(() => {
    mounted.current = true;

    function apply(next: number | undefined): boolean {
      if (typeof next !== "number" || !Number.isFinite(next)) return false;
      if (mounted.current) setUnread(Math.max(0, Math.floor(next)));
      return true;
    }

    function refresh() {
      const current = ++seq.current;
      getInbox()
        .then((snapshot) => {
          if (!mounted.current || current !== seq.current) return;
          apply(snapshot?.counts?.unread);
        })
        .catch(() => {
          // 读取失败保留上一次成功值；顶栏提醒是辅助功能，不弹错误。
        });
    }

    function refreshIfVisible() {
      if (document.visibilityState === "visible") refresh();
    }

    function onChanged(event: Event) {
      const detail = (event as CustomEvent<InboxChangedDetail>).detail;
      // 事件已带最新计数时直接使用，避免动作后再发一次请求。
      if (apply(detail?.unread)) return;
      refresh();
    }

    let timer: number | undefined;
    if (enabled) {
      refresh();
      timer = window.setInterval(refreshIfVisible, REFRESH_INTERVAL_MS);
      document.addEventListener("visibilitychange", refreshIfVisible);
    }
    window.addEventListener(INBOX_CHANGED_EVENT, onChanged);
    return () => {
      mounted.current = false;
      seq.current += 1;
      if (timer !== undefined) window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshIfVisible);
      window.removeEventListener(INBOX_CHANGED_EVENT, onChanged);
    };
  }, [enabled]);

  return unread;
}
