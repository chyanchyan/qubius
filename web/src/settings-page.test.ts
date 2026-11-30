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

const componentUrl = new URL("./components/SettingsPage.tsx", import.meta.url).href;
const { settingsCanSave } = await import(componentUrl) as {
  settingsCanSave: (loadState: "loading" | "ready" | "error", saving: boolean) => boolean;
};

/*
 * 组件里保存按钮的 disabled 和 onSave 顶部的拦截都调用 settingsCanSave，
 * 这里锁定共享判定：加载中/失败或保存在途时都不能提交。
 */
test("读取设置成功前或失败后禁用保存，避免用默认值覆盖已保存配置", () => {
  assert.equal(settingsCanSave("loading", false), false);
  assert.equal(settingsCanSave("error", false), false);
  assert.equal(settingsCanSave("ready", false), true);
});

test("保存在途时禁用保存，防止连点重复提交", () => {
  assert.equal(settingsCanSave("ready", true), false);
  assert.equal(settingsCanSave("loading", true), false);
});
