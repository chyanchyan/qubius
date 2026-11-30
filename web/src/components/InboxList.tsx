import type { InboxItem } from "../api-inbox";
import { formatMessageFullTime, formatRelativeTime } from "../format";
import { groupInboxItems, INBOX_KIND_LABEL, inboxOpenPath } from "../inbox-view";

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

export function InboxList({
  items,
  projectNames,
  busy,
  actions,
}: {
  items: readonly InboxItem[];
  projectNames: Record<string, string>;
  busy: boolean;
  actions: InboxActions;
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
                      <span className="inbox-title">{item.title}</span>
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
                          disabled={busy}
                          onClick={() => actions.onOpen(item)}
                        >
                          打开
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn"
                        disabled={busy}
                        onClick={() => actions.onReadToggle(item)}
                      >
                        {item.unread ? "已读" : "未读"}
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={busy}
                        onClick={() => actions.onSnooze(item, "hour")}
                      >
                        1 小时后
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={busy}
                        onClick={() => actions.onSnooze(item, "tomorrow")}
                      >
                        明天
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={busy}
                        onClick={() => actions.onArchive(item)}
                      >
                        归档
                      </button>
                    </div>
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
