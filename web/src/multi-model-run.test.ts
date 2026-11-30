import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

/**
 * MultiModelRun.tsx 里和 React 无关的纯函数，直接从组件模块导入。
 * 组件会 import CSS，node 不认；这里注册一个只处理 .css 的加载器，
 * 让 node:test 能在无 DOM 环境里覆盖这些逻辑。
 */
const cssStubLoader = `
export async function load(url, context, nextLoad) {
  if (url.endsWith(".css")) {
    return { format: "module", source: "export default {};", shortCircuit: true };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(cssStubLoader)}`, import.meta.url);

const componentUrl = new URL("./components/MultiModelRun.tsx", import.meta.url).href;
const { diffStatLabel } = await import(componentUrl) as {
  diffStatLabel: (stat: string) => string;
};

test("差异统计跳过分段标题，显示 git 的汇总行", () => {
  const stat = [
    "已暂存",
    " web/src/a.ts | 2 +-",
    " 1 file changed, 1 insertion(+), 1 deletion(-)",
    "",
    "未暂存",
    " web/src/b.ts | 3 +++",
    " 1 file changed, 3 insertions(+)",
  ].join("\n");
  assert.equal(diffStatLabel(stat), "1 file changed, 1 insertion(+), 1 deletion(-)");
  assert.notEqual(diffStatLabel(stat), "已暂存");
});

test("只有未跟踪文件时显示文件数，并计入“还有 N 项”", () => {
  const stat = [
    "未跟踪",
    " new-a.ts",
    " new-b.ts",
    " … 还有 2 项",
  ].join("\n");
  // 服务端只列前 200 项；总数要把末尾剩余项算进去。
  assert.equal(diffStatLabel(stat), "4 个未跟踪文件");

  const many = ["未跟踪", ...Array.from({ length: 200 }, (_, index) => ` f${index}.ts`), " … 还有 37 项"];
  assert.equal(diffStatLabel(many.join("\n")), "237 个未跟踪文件");
});

test("没有改动或不是 git 仓库时保留服务端文案", () => {
  assert.equal(diffStatLabel("没有改动"), "没有改动");
  assert.equal(
    diffStatLabel("这个目录不是 git 仓库，没有 diff。"),
    "这个目录不是 git 仓库，没有 diff。",
  );
  assert.equal(diffStatLabel(""), "无改动");
});

test("git 汇总行被本地化时回退到分段最后一行", () => {
  const stat = [
    "已暂存",
    " file.ts | 1 +",
    " 1 个文件被更改，1 处插入(+)",
  ].join("\n");
  assert.equal(diffStatLabel(stat), "1 个文件被更改，1 处插入(+)");
});
