import type { Pending } from "../api";
import type { InboxItem } from "../api-inbox";
import { formatMessageFullTime, formatRelativeTime } from "../format";
import { groupInboxItems, INBOX_KIND_LABEL, inboxOpenPath } from "../inbox-view";
import { Approval } from "./Approval";

/**
 * 收件箱的纯展示列表：只吃数据和回调，不自己发请求、也不 import CSS
 * （样式由 InboxPage 引入的 InboxPage.css 提供）。
 * 单独成文件是为了能在没有 jsdom 的环境里用 renderToStaticMarkup 做渲染测试。
 */

/** 动作处理函数集合；抽成类型让纯展示组件不依赖页面状态。 */
export interface InboxActions {
  onOpen: (item: InboxItem) => void;
  onReadToggle: (item: InboxItem) => void;
  onSnooze: (item: InboxItem, option: "hour" | "tomorrow") => void;
  onArchive: (item: InboxItem) => void;
}

/** 就地回答确认：与会话列表里内嵌的 Approval 共用回调签名。 */
export type InboxAnswer = (
  sessionId: string,
  behavior: "allow" | "deny",
  answers?: Record<string, string>,
  remember?: boolean,
  approvedFull?: boolean,
) => void;

export function InboxList({
  items,
  projectNames,
  busyId,
  pendingBySession,
  actions,
  onAnswer,
}: {
  items: readonly InboxItem[];
  projectNames: Record<string, string>;
  /** 正在执行的写操作 key（条目 id、`*` 或 `answer:<sessionId>`）；空串表示空闲。 */
  busyId: string;
  /** 按会话 id 取当前等待中的确认；没有则不渲染内嵌表单。 */
  pendingBySession: Record<string, Pending | undefined>;
  actions: InboxActions;
  onAnswer: InboxAnswer;
}) {
  const groups = groupInboxItems(items).filter((group) => group.items.length > 0);
  return (
    <>
      {groups.map((group) => (
        <section className="inbox-group" key={group.id}>
          <h2 className="inbox-group-title">
            {group.label}
            <span className="inbox-group-count">{group.items.length}</span>
          </h2>
          <ul className="inbox-list">
            {group.items.map((item) => {
              const openPath = inboxOpenPath(item);
              const project = item.projectId
                ? projectNames[item.projectId] ?? item.projectId
                : "";
              /* 任一写操作在途时禁用所有条目的写按钮：服务端的写入是一次一条的，
                 点别的条目也会被 busyRef 静默丢弃。导航性的「打开」始终可用。
                 就地回答同样计入忙碌。 */
              const itemBusy = busyId !== "";
              const pending = item.kind === "needs_input" && item.sessionId
                ? pendingBySession[item.sessionId]
                : undefined;
              const readLabel = item.unread ? "标为已读" : "标为未读";
              return (
                <li className="inbox-item" key={item.id} data-unread={item.unread}>
                  <span
                    className="inbox-dot"
                    data-on={item.unread}
                    role={item.unread ? "img" : undefined}
                    aria-label={item.unread ? "未读" : undefined}
                    aria-hidden={item.unread ? undefined : true}
                  />
                  <div className="inbox-main">
                    <div className="inbox-head">
                      <span className="inbox-kind" data-kind={item.kind}>
                        {INBOX_KIND_LABEL[item.kind]}
                      </span>
                      {openPath ? (
                        <button
                          type="button"
                          className="text-btn inbox-title inbox-title-btn"
                          onClick={() => actions.onOpen(item)}
                        >
                          {item.title}
                        </button>
                      ) : (
                        <span className="inbox-title">{item.title}</span>
                      )}
                      {project && <span className="inbox-project">{project}</span>}
                      <time
                        className="inbox-time"
                        dateTime={item.eventAt}
                        title={formatMessageFullTime(item.eventAt)}
                      >
                        {formatRelativeTime(item.eventAt)}
                      </time>
                    </div>
                    <p className="inbox-detail">{item.detail}</p>
                    <div className="inbox-actions">
                      {openPath && (
                        <button
                          type="button"
                          className="btn-primary"
                          aria-label={`打开：${item.title}`}
                          onClick={() => actions.onOpen(item)}
                        >
                          打开
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn"
                        aria-label={`${readLabel}：${item.title}`}
                        disabled={itemBusy}
                        onClick={() => actions.onReadToggle(item)}
                      >
                        {readLabel}
                      </button>
                      <button
                        type="button"
                        className="btn"
                        aria-label={`1 小时后处理：${item.title}`}
                        disabled={itemBusy}
                        onClick={() => actions.onSnooze(item, "hour")}
                      >
                        1 小时后
                      </button>
                      <button
                        type="button"
                        className="btn"
                        aria-label={`明天处理：${item.title}`}
                        disabled={itemBusy}
                        onClick={() => actions.onSnooze(item, "tomorrow")}
                      >
                        明天
                      </button>
                      <button
                        type="button"
                        className="btn"
                        aria-label={`归档：${item.title}`}
                        disabled={itemBusy}
                        onClick={() => actions.onArchive(item)}
                      >
                        归档
                      </button>
                    </div>
                    {pending && item.sessionId && (
                      <Approval
                        pending={pending}
                        variant="inline"
                        busy={itemBusy}
                        onAnswer={(behavior, answers, remember, approvedFull) => {
                          onAnswer(item.sessionId as string, behavior, answers, remember, approvedFull);
                        }}
                      />
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </>
  );
}
