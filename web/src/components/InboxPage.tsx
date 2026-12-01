import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  archiveInbox,
  getInbox,
  markInboxRead,
  markInboxUnread,
  snoozeInbox,
  type InboxSnapshot,
} from "../api-inbox";
import { answerSession, getProjects, type Pending, type Session } from "../api";
import { listAllSessions } from "../api-sessions";
import { answerBody } from "../answers";
import { inboxOpenPath, snoozeUntil } from "../inbox-view";
import { notifyInboxChanged } from "../inbox-attention";
import { InlineLoading, Notice } from "../ui";
import { InboxList, type InboxActions } from "./InboxList";
import "./InboxPage.css";

/** 页面可见时的轮询间隔：收件箱是低优先级页面，20 秒足够及时又不浪费请求。 */
const REFRESH_MS = 20_000;

/** 稍后/归档后的提示，撤销时据此恢复。 */
interface Dismissed {
  id: string;
  kind: "snooze" | "archive";
  title: string;
}

function errorText(reason: unknown, fallback: string): string {
  if (reason instanceof Error && reason.message.trim()) return reason.message.trim();
  return fallback;
}

export function InboxPage({ go }: { go: (to: string) => void }) {
  const [snapshot, setSnapshot] = useState<InboxSnapshot | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [projectNames, setProjectNames] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState("");
  const [dismissed, setDismissed] = useState<Dismissed | null>(null);
  const mounted = useRef(true);
  /** 防止连续点击并发提交动作；state 更新是异步的，用 ref 做即时判断。 */
  const busyRef = useRef(false);
  /**
   * 请求序号：refresh 开始时取号，响应回来只有序号仍是最新才应用；
   * 动作开始和响应回来都会推进它，让在途的轮询 GET 作废，避免旧快照回滚。
   */
  const seqRef = useRef(0);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    const seq = ++seqRef.current;
    try {
      const [next, sessionData] = await Promise.all([
        getInbox(),
        /* 会话快照只用于就地确认；失败当成空列表，不影响收件箱本身。 */
        listAllSessions().catch(() => ({ sessions: [] as Session[] })),
      ]);
      if (!mounted.current || seq !== seqRef.current) return;
      setSnapshot(next);
      setSessions(sessionData.sessions);
      setError("");
      // 收件箱页自己已经拿到最新未读数，直接广播给顶栏，省掉一次重复请求。
      notifyInboxChanged(next.counts.unread);
    } catch (reason) {
      if (mounted.current && seq === seqRef.current) {
        setError(errorText(reason, "读取收件箱失败"));
      }
    }
  }, []);

  /* 会话 id → 会话，用于就地回答时取当前 pending。 */
  const sessionsById = useMemo(() => {
    const map = new Map<string, Session>();
    for (const session of sessions) map.set(session.id, session);
    return map;
  }, [sessions]);

  /* 有等待确认的会话单独做一张表，InboxList 只按需取对应条目。 */
  const pendingBySession = useMemo(() => {
    const map: Record<string, Pending | undefined> = {};
    for (const session of sessions) {
      if (session.pending) map[session.id] = session.pending;
    }
    return map;
  }, [sessions]);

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
    async (
      key: string,
      action: () => Promise<InboxSnapshot>,
      options?: { dismiss?: Dismissed; onSuccess?: () => void },
    ): Promise<void> => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusyId(key);
      setError("");
      /* 作废所有在途的轮询 GET，避免旧快照晚到覆盖本次动作结果。 */
      seqRef.current += 1;
      try {
        const next = await action();
        /* 动作期间可能又发起了轮询；响应回来再推进序号，让那次 GET 作废。 */
        const seq = ++seqRef.current;
        if (mounted.current && seq === seqRef.current) {
          setSnapshot(next);
          if (options?.dismiss) setDismissed(options.dismiss);
          options?.onSuccess?.();
          notifyInboxChanged(next.counts.unread);
        }
      } catch (reason) {
        if (mounted.current) {
          /* 不要清掉之前成功稍后/归档留下的撤销条：这次失败的是另一条操作，
             或者撤销本身失败，用户仍需要那个恢复入口。 */
          setError(errorText(reason, "操作失败"));
        }
      } finally {
        busyRef.current = false;
        if (mounted.current) setBusyId("");
      }
    },
    [],
  );

  /* 就地回答确认；成功后刷新收件箱与会话，让条目和未读计数同步更新。 */
  const onAnswer = useCallback(
    async (
      sessionId: string,
      behavior: "allow" | "deny",
      answers?: Record<string, string>,
      remember?: boolean,
      approvedFull?: boolean,
    ): Promise<void> => {
      const pending = sessionsById.get(sessionId)?.pending;
      if (!pending || busyRef.current) return;
      busyRef.current = true;
      setBusyId(`answer:${sessionId}`);
      setError("");
      seqRef.current += 1;
      try {
        const { session } = await answerSession(
          sessionId,
          answerBody(pending, behavior, answers, remember, approvedFull),
        );
        // 先用回答接口返回的最新会话就地更新，清掉 pending；后续刷新失败也不会
        // 留下已经过期的审批表单。
        if (mounted.current) {
          setSessions((current) => current.map((item) => (item.id === session.id ? session : item)));
        }
        void refresh();
      } catch (reason) {
        if (mounted.current) setError(errorText(reason, "提交回答失败"));
      } finally {
        busyRef.current = false;
        if (mounted.current) setBusyId("");
      }
    },
    [sessionsById, refresh],
  );

  const undoDismiss = useCallback(() => {
    if (!dismissed) return;
    const target = dismissed;
    void run(
      `undo:${target.id}`,
      () => (target.kind === "snooze"
        ? snoozeInbox(target.id, null)
        : archiveInbox(target.id, false)),
      { onSuccess: () => setDismissed(null) },
    );
  }, [dismissed, run]);

  const actions: InboxActions = {
    onOpen: (item) => {
      const to = inboxOpenPath(item);
      if (!to) return;
      if (item.unread) {
        /* 打开即标已读；不阻塞导航，失败也不影响跳转。 */
        void markInboxRead([item.id]).then(
          (snapshot) => notifyInboxChanged(snapshot.counts.unread),
          () => {},
        );
      }
      go(to);
    },
    onReadToggle: (item) => {
      /* 每条目共用一个 busy key，与 InboxList 的 itemBusy 判断对齐。 */
      if (item.unread) void run(item.id, () => markInboxRead([item.id]));
      else void run(item.id, () => markInboxUnread([item.id]));
    },
    onSnooze: (item, option) => {
      void run(
        item.id,
        () => snoozeInbox(item.id, snoozeUntil(new Date(), option)),
        { dismiss: { id: item.id, kind: "snooze", title: item.title } },
      );
    },
    onArchive: (item) => {
      void run(
        item.id,
        () => archiveInbox(item.id),
        { dismiss: { id: item.id, kind: "archive", title: item.title } },
      );
    },
  };

  return (
    <section className="page inbox-page">
      <h1 tabIndex={-1}>收件箱</h1>
      <p className="lead">
        并行会话、批量监听和定时任务的注意力队列。需要处理的排在前面；
        打开、已读、稍后或归档都会即时生效。
      </p>
      {dismissed && (
        <Notice
          tone="success"
          action={{
            label: "撤销",
            onClick: undoDismiss,
            busy: busyId === `undo:${dismissed.id}`,
          }}
          onDismiss={() => setDismissed(null)}
        >
          {dismissed.kind === "snooze"
            ? `已将「${dismissed.title}」设为稍后处理`
            : `已归档「${dismissed.title}」`}
        </Notice>
      )}
      {error && (
        <Notice
          tone="error"
          action={{ label: "重试", onClick: () => void refresh(), busy: busyId !== "" }}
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
              disabled={busyId !== "" || snapshot.counts.unread === 0}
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
              busyId={busyId}
              pendingBySession={pendingBySession}
              onAnswer={(sessionId, behavior, answers, remember, approvedFull) =>
                void onAnswer(sessionId, behavior, answers, remember, approvedFull)}
              actions={actions}
            />
          )}
        </>
      )}
    </section>
  );
}
