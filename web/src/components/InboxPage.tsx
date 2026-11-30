import { useCallback, useEffect, useRef, useState } from "react";
import {
  archiveInbox,
  getInbox,
  markInboxRead,
  markInboxUnread,
  snoozeInbox,
  type InboxSnapshot,
} from "../api-inbox";
import { getProjects } from "../api";
import { inboxOpenPath, snoozeUntil } from "../inbox-view";
import { InlineLoading, Notice } from "../ui";
import { InboxList, type InboxActions } from "./InboxList";
import "./InboxPage.css";

/** 页面可见时的轮询间隔：收件箱是低优先级页面，20 秒足够及时又不浪费请求。 */
const REFRESH_MS = 20_000;

function errorText(reason: unknown, fallback: string): string {
  if (reason instanceof Error && reason.message.trim()) return reason.message.trim();
  return fallback;
}

export function InboxPage({ go }: { go: (to: string) => void }) {
  const [snapshot, setSnapshot] = useState<InboxSnapshot | null>(null);
  const [projectNames, setProjectNames] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState("");
  const mounted = useRef(true);
  /** 防止连续点击并发提交动作；state 更新是异步的，用 ref 做即时判断。 */
  const busyRef = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const next = await getInbox();
      if (!mounted.current) return;
      setSnapshot(next);
      setError("");
    } catch (reason) {
      if (mounted.current) setError(errorText(reason, "读取收件箱失败"));
    }
  }, []);

  /* 项目名只用于展示，失败就不显示名字，不阻塞收件箱本身。 */
  useEffect(() => {
    getProjects()
      .then((data) => {
        if (!mounted.current) return;
        const map: Record<string, string> = {};
        for (const project of data.projects) map[project.id] = project.name;
        setProjectNames(map);
      })
      .catch(() => {});
  }, []);

  /* 页面可见时每 20 秒刷新，隐藏时停掉定时器；恢复可见立即补一次，
     避免切回来看到过期列表。卸载时清定时器和监听。 */
  useEffect(() => {
    let timer: number | null = null;
    const stop = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const start = () => {
      stop();
      if (document.visibilityState === "visible") {
        timer = window.setInterval(() => void refresh(), REFRESH_MS);
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") void refresh();
      start();
    };
    void refresh();
    start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refresh]);

  /**
   * 执行动作。服务端每个动作都返回动作之后的最新快照，直接采用即可，
   * 相当于“操作后立即刷新”，不必再补一次 GET。
   */
  const run = useCallback(
    async (key: string, action: () => Promise<InboxSnapshot>): Promise<void> => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusyId(key);
      setError("");
      try {
        const next = await action();
        if (mounted.current) setSnapshot(next);
      } catch (reason) {
        if (mounted.current) setError(errorText(reason, "操作失败"));
      } finally {
        busyRef.current = false;
        if (mounted.current) setBusyId("");
      }
    },
    [],
  );

  const actions: InboxActions = {
    onOpen: (item) => {
      const to = inboxOpenPath(item);
      if (to) go(to);
    },
    onReadToggle: (item) => {
      if (item.unread) void run(`read:${item.id}`, () => markInboxRead([item.id]));
      else void run(`unread:${item.id}`, () => markInboxUnread([item.id]));
    },
    onSnooze: (item, option) => {
      void run(`snooze:${item.id}`, () => snoozeInbox(item.id, snoozeUntil(new Date(), option)));
    },
    onArchive: (item) => {
      void run(`archive:${item.id}`, () => archiveInbox(item.id));
    },
  };

  const busy = busyId !== "";

  return (
    <section className="page inbox-page">
      <h1 tabIndex={-1}>收件箱</h1>
      <p className="lead">
        并行会话、批量监听和定时任务的注意力队列。需要处理的排在前面；
        打开、已读、稍后或归档都会即时生效。
      </p>
      {error && (
        <Notice
          tone="error"
          action={{ label: "重试", onClick: () => void refresh(), busy }}
          onDismiss={() => setError("")}
        >
          {error}
        </Notice>
      )}
      {!snapshot ? (
        error ? null : <InlineLoading label="正在加载收件箱" />
      ) : (
        <>
          <div className="inbox-toolbar">
            <p className="inbox-summary">
              共 {snapshot.counts.total} 条
              {snapshot.counts.unread > 0
                ? `，${snapshot.counts.unread} 条未读`
                : "，没有未读"}
            </p>
            <button
              type="button"
              className="btn"
              disabled={busy || snapshot.counts.unread === 0}
              onClick={() => void run("*", () => markInboxRead())}
            >
              全部已读
            </button>
          </div>
          {snapshot.items.length === 0 ? (
            <p className="inbox-empty muted">
              没有需要处理的条目。并行会话完成、批量监听暂停或定时任务失败时会出现在这里。
            </p>
          ) : (
            <InboxList
              items={snapshot.items}
              projectNames={projectNames}
              busy={busy}
              actions={actions}
            />
          )}
        </>
      )}
    </section>
  );
}
