import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Pending } from "../api";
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

const onAnswer = () => {};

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
      busyId=""
      pendingBySession={{}}
      actions={actions}
      onAnswer={onAnswer}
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

test("有会话入口的条目显示「打开」，标题渲染为可点击按钮；没有入口的保持文本", () => {
  const withTarget = renderToStaticMarkup(
    <InboxList
      items={[item({ id: "session:a", kind: "failed", sessionId: "s1", title: "失败对话" })]}
      projectNames={{}}
      busyId=""
      pendingBySession={{}}
      actions={actions}
      onAnswer={onAnswer}
    />,
  );
  assert.ok(withTarget.includes("打开"));
  assert.ok(withTarget.includes("inbox-title-btn"), "有打开路径时标题是按钮");
  assert.ok(withTarget.includes('aria-label="打开：失败对话"'));

  const withoutTarget = renderToStaticMarkup(
    <InboxList
      items={[item({ id: "schedule:s", kind: "schedule_failed", priority: 2, title: "定时失败" })]}
      projectNames={{}}
      busyId=""
      pendingBySession={{}}
      actions={actions}
      onAnswer={onAnswer}
    />,
  );
  assert.ok(!withoutTarget.includes("打开"));
  assert.ok(!withoutTarget.includes("inbox-title-btn"), "没有打开路径时标题不是按钮");
  assert.ok(withoutTarget.includes("定时任务失败"));
});

test("行操作按钮带包含标题的 aria-label，已读按钮文案是动作而非状态", () => {
  const html = renderToStaticMarkup(
    <InboxList
      items={[item({ id: "session:a", kind: "failed", sessionId: "s1", title: "排查构建" })]}
      projectNames={{}}
      busyId=""
      pendingBySession={{}}
      actions={actions}
      onAnswer={onAnswer}
    />,
  );
  assert.ok(html.includes("标为已读"), "未读条目的按钮应写动作「标为已读」");
  assert.ok(html.includes('aria-label="标为已读：排查构建"'));
  assert.ok(html.includes('aria-label="1 小时后处理：排查构建"'));
  assert.ok(html.includes('aria-label="明天处理：排查构建"'));
  assert.ok(html.includes('aria-label="归档：排查构建"'));
  assert.ok(html.includes('aria-label="打开：排查构建"'));
});

test("空列表不渲染任何分组标题（页面另给空状态）", () => {
  const html = renderToStaticMarkup(
    <InboxList
      items={[]}
      projectNames={{}}
      busyId=""
      pendingBySession={{}}
      actions={actions}
      onAnswer={onAnswer}
    />,
  );
  assert.equal(html, "");
});

test("任一操作在途时禁用全部写操作按钮，打开按钮仍可用", () => {
  const html = renderToStaticMarkup(
    <InboxList
      items={[
        item({ id: "session:a", kind: "failed", sessionId: "s1", title: "甲" }),
        item({ id: "session:b", kind: "failed", sessionId: "s2", title: "乙" }),
      ]}
      projectNames={{}}
      busyId="session:a"
      pendingBySession={{}}
      actions={actions}
      onAnswer={onAnswer}
    />,
  );
  // 每条目 4 个写操作按钮（已读/稍后×2/归档），两条共 8 个全部禁用：
  // 服务端写入一次一条，允许点击只会被静默丢弃。
  assert.equal((html.match(/disabled=""/g) ?? []).length, 8);
  assert.ok(html.includes('aria-label="标为已读：甲" disabled=""'));
  assert.ok(html.includes('aria-label="归档：甲" disabled=""'));
  assert.ok(html.includes('aria-label="标为已读：乙" disabled=""'));
  assert.ok(html.includes('aria-label="归档：乙" disabled=""'));
  assert.ok(!/aria-label="打开：[^"]*" disabled/.test(html), "打开按钮不受忙碌影响");
});

test("有等待确认的会话时，条目里就地渲染审批表单", () => {
  const pending: Pending = {
    requestId: "r1",
    kind: "permission",
    toolName: "Bash",
    inputPreview: "ls",
  };
  const html = renderToStaticMarkup(
    <InboxList
      items={[item({ id: "session:a", kind: "needs_input", sessionId: "s1", title: "等待确认" })]}
      projectNames={{}}
      busyId=""
      pendingBySession={{ s1: pending }}
      actions={actions}
      onAnswer={onAnswer}
    />,
  );
  assert.ok(html.includes("需要你确认"));
  assert.ok(html.includes("允许"));
});
