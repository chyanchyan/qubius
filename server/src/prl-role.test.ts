import assert from "node:assert/strict";
import test from "node:test";
import { parseRoleVerdict } from "./prl-role.js";

/** 只比较裁定；issues 会被 clip 归一化空白，单独断言非空即可。 */
function verdict(text: string): { pass: boolean; unknown: boolean } {
  const parsed = parseRoleVerdict(text);
  assert.ok(parsed.issues.length > 0, "审核原文不能为空");
  return { pass: parsed.pass, unknown: parsed.unknown };
}

test("parseRoleVerdict 识别最后一行裁定，兼容 Markdown 包裹", () => {
  assert.deepEqual(verdict("结论：PASS"), { pass: true, unknown: false });
  assert.deepEqual(verdict("结论：通过"), { pass: true, unknown: false });
  assert.deepEqual(verdict("结论：CHANGES_REQUESTED"), { pass: false, unknown: false });
  assert.deepEqual(verdict("**结论：PASS**"), { pass: true, unknown: false });
  // 结论行后补了闭合围栏/分隔线时，继续向前找有效行。
  assert.deepEqual(verdict("结论：PASS\n```"), { pass: true, unknown: false });
  assert.deepEqual(verdict("\n 结论：需要修改 \n\n"), { pass: false, unknown: false });
});

test("parseRoleVerdict 不把正文里引用的旧结论当成最终裁定", () => {
  // 上一轮结论写在正文里，最后一行的新结论才有效。
  const quoted = verdict([
    "上一轮审核记录：",
    "结论：PASS",
    "本轮发现新问题。",
    "结论：CHANGES",
  ].join("\n"));
  assert.deepEqual(quoted, { pass: false, unknown: false });

  // 最后一条有效行不是裁定（只是正文）时按未知处理，不能回退到更早的 PASS。
  assert.deepEqual(verdict("结论：PASS\n以上是上一轮的记录。"), {
    pass: false,
    unknown: true,
  });

  // 正文中行内引用也不匹配，避免误判。
  assert.deepEqual(verdict("审核员引用了「结论：PASS」但本轮没有给出裁定。"), {
    pass: false,
    unknown: true,
  });
});
