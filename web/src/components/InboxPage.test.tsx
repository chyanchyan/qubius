import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { InboxItem } from "../api-inbox";
import { InboxList } from "./InboxList";

/**
 * 没有 jsdom，交互逻辑放在 inbox-view.ts 的纯函数里测；
 * 这里用静态渲染确认分组、未读标记、项目名和按钮结构。
 */

const actions = {
  onOpen: () => {},
  onReadToggle: () => {},
  onSnooze: () => {},
  onArchive: () => {},
};

function item(partial: Partial<InboxItem> & Pick<InboxItem, "id" | "kind">): InboxItem {
  return {
    priority: 1,
    title: partial.id,
    detail: "详情",
    eventAt: new Date(Date.now() - 60_000).toISOString(),
    unread: true,
    ...partial,
  };
}

test("按待处理/最近完成分组渲染，并带未读标记与项目名", () => {
  const html = renderToStaticMarkup(
    <InboxList
      items={[
        item({
          id: "session:a",
          kind: "needs_input",
          priority: 0,
          title: "等待确认",
          projectId: "p1",
          sessionId: "s1",
        }),
        item({ id: "session:done", kind: "completed", priority: 3, title: "已完成对话", unread: false }),
      ]}
      projectNames={{ p1: "项目一" }}
      busy={false}
      actions={actions}
    />,
  );
  assert.ok(html.includes("待处理"));
  assert.ok(html.includes("最近完成"));
  assert.ok(html.indexOf("待处理") < html.indexOf("最近完成"), "待处理排在最近完成之前");
  assert.ok(html.includes("等待确认"));
  assert.ok(html.includes("项目一"));
  assert.ok(html.includes('data-unread="true"'));
  assert.ok(html.includes('class="inbox-dot" data-on="true"'), "未读条目显示圆点");
  assert.ok(html.includes("已完成"));
});

test("有会话入口的条目显示「打开」，没有入口的不显示", () => {
  const withTarget = renderToStaticMarkup(
    <InboxList
      items={[item({ id: "session:a", kind: "failed", sessionId: "s1" })]}
      projectNames={{}}
      busy={false}
      actions={actions}
    />,
  );
  assert.ok(withTarget.includes("打开"));

  const withoutTarget = renderToStaticMarkup(
    <InboxList
      items={[item({ id: "schedule:s", kind: "schedule_failed", priority: 2 })]}
      projectNames={{}}
      busy={false}
      actions={actions}
    />,
  );
  assert.ok(!withoutTarget.includes("打开"));
  assert.ok(withoutTarget.includes("定时任务失败"));
});

test("空列表不渲染任何分组标题（页面另给空状态）", () => {
  const html = renderToStaticMarkup(
    <InboxList items={[]} projectNames={{}} busy={false} actions={actions} />,
  );
  assert.equal(html, "");
});

test("忙碌时动作按钮全部禁用", () => {
  const html = renderToStaticMarkup(
    <InboxList
      items={[item({ id: "session:a", kind: "failed", sessionId: "s1" })]}
      projectNames={{}}
      busy
      actions={actions}
    />,
  );
  assert.ok(html.includes('disabled=""'));
});
