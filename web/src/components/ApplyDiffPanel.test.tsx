import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Provider } from "../api";
import { ApplyDiffPanel } from "./ApplyDiffPanel";

/**
 * 没有 jsdom，交互逻辑由组件内的状态处理；这里用静态渲染确认入口文案、
 * diff 输入框、提交按钮和无接口配置时的警告与设置入口。
 */

const providers: Provider[] = [
  {
    id: "p1",
    name: "主接口",
    kind: "anthropic",
    baseUrl: "https://example.test",
    hasApiKey: true,
    models: ["model-a"],
  },
];

const noop = () => {};

test("渲染标题、说明、diff 输入框和提交按钮", () => {
  const html = renderToStaticMarkup(
    <ApplyDiffPanel
      projectId="proj"
      providers={providers}
      defaultProviderId="p1"
      defaultModel="model-a"
      defaultEffort="high"
      go={noop}
      onCreated={noop}
    />,
  );
  assert.ok(html.includes("应用diff"));
  assert.ok(html.includes("创建新会话和 worktree"));
  assert.ok(html.includes("<textarea"), "有 diff 输入框");
  assert.ok(html.includes("diff --git"), "placeholder 给出 diff 示例");
  assert.ok(html.includes('type="submit"'), "提交按钮是表单提交");
  assert.ok(html.includes("主接口"), "接口选项来自 providers");
  assert.ok(html.includes("model-a"), "模型选项来自接口配置");
});

test("没有接口配置时显示警告和「去设置」入口", () => {
  const html = renderToStaticMarkup(
    <ApplyDiffPanel
      projectId="proj"
      providers={[]}
      defaultProviderId=""
      defaultModel=""
      defaultEffort="high"
      go={noop}
      onCreated={noop}
    />,
  );
  assert.ok(html.includes("还没有可调用工具的接口配置"));
  assert.ok(html.includes("去设置里添加"));
});
