import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

/** 注册 .css 空模块后导入组件里的纯函数；不渲染组件，不需要 DOM。 */
const cssStubLoader = `
export async function load(url, context, nextLoad) {
  if (url.endsWith(".css")) {
    return { format: "module", source: "export default {};", shortCircuit: true };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(cssStubLoader)}`, import.meta.url);

const componentUrl = new URL("./components/SkillsPage.tsx", import.meta.url).href;
const { skillConflictMessage } = await import(componentUrl) as {
  skillConflictMessage: (refreshed: boolean) => string;
};

test("getSkill 刷新成功时才提示已读取服务端最新内容", () => {
  assert.match(skillConflictMessage(true), /已读取服务端最新内容/);
  assert.match(skillConflictMessage(true), /覆盖/);
});

test("getSkill 刷新失败时不能谎称已刷新最新内容", () => {
  const message = skillConflictMessage(false);
  assert.match(message, /读取最新内容失败/);
  assert.doesNotMatch(message, /已读取服务端最新内容/);
  assert.match(message, /覆盖/);
});
