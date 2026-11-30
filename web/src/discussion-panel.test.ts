import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

/** 同 multi-model-run.test.ts：注册 .css 空模块后动态导入组件里的纯函数。 */
const cssStubLoader = `
export async function load(url, context, nextLoad) {
  if (url.endsWith(".css")) {
    return { format: "module", source: "export default {};", shortCircuit: true };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(cssStubLoader)}`, import.meta.url);

const componentUrl = new URL("./components/DiscussionPanel.tsx", import.meta.url).href;
const { participantNames } = await import(componentUrl) as {
  participantNames: (models: readonly string[]) => string[];
};

test("模型不重复时沿用模型名", () => {
  assert.deepEqual(participantNames(["gpt-5", "claude"]), ["gpt-5", "claude"]);
});

test("同一模型以不同接口/effort 加多行时生成唯一名字", () => {
  assert.deepEqual(
    participantNames(["gpt-5", "gpt-5", "claude", "gpt-5"]),
    ["gpt-5 #1", "gpt-5 #2", "claude", "gpt-5 #3"],
  );
});

test("空模型名也有可区分的占位名", () => {
  assert.deepEqual(
    participantNames(["", ""]),
    ["未选择模型 #1", "未选择模型 #2"],
  );
});

test("模型名本身像生成后缀时仍保证唯一", () => {
  const names = participantNames(["gpt", "gpt", "gpt #1"]);
  assert.equal(new Set(names).size, names.length);
  assert.deepEqual(names, ["gpt #1", "gpt #2", "gpt #1 (2)"]);
});

test("长模型名重复时生成的参与者名不超过服务端 40 字符上限", () => {
  const long = "m".repeat(50);
  const names = participantNames([long, long]);
  assert.equal(new Set(names).size, 2);
  for (const name of names) assert.ok(name.length <= 40, `${name.length} > 40`);
});

test("截断后撞名的长模型名也保持唯一且不超过上限", () => {
  const prefix = "x".repeat(45);
  const names = participantNames([`${prefix}a`, `${prefix}b`]);
  assert.equal(new Set(names).size, 2);
  for (const name of names) assert.ok(name.length <= 40, `${name.length} > 40`);
});
