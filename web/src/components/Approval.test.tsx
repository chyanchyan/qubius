import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Pending } from "../api";
import { Approval } from "./Approval";

function pendingQuestion(requestId: string): Pending {
  return {
    requestId,
    kind: "question",
    toolName: "AskUserQuestion",
    inputPreview: "",
    questions: [
      {
        question: "选哪个",
        header: "第一个问题",
        options: [{ label: "A" }, { label: "B" }],
        multiSelect: false,
      },
      {
        question: "选哪个",
        header: "第二个问题",
        options: [{ label: "C" }],
        multiSelect: false,
      },
    ],
  };
}

function radioNames(html: string): string[] {
  return [...html.matchAll(/name="([^"]*)"/g)].map((match) => match[1]);
}

test("同时渲染多个确认时，同名问题的单选框分组互不干扰", () => {
  const html = renderToStaticMarkup(
    <div>
      <Approval pending={pendingQuestion("r1")} busy={false} variant="inline" onAnswer={() => {}} />
      <Approval pending={pendingQuestion("r2")} busy={false} variant="inline" onAnswer={() => {}} />
    </div>,
  );
  const names = radioNames(html);
  assert.equal(names.length, 6);
  /* 顺序：实例 1 第 1 题的两个选项、第 2 题，然后实例 2 同样。 */
  assert.equal(names[0], names[1], "同一题的单选项共享一个分组");
  assert.equal(names[3], names[4], "同一题的单选项共享一个分组");
  assert.equal(new Set(names).size, 4, "两个确认 × 两道题 = 4 个分组");
  assert.notEqual(names[1], names[4], "不同确认里同文本的问题不能共用 radio name");
  assert.notEqual(names[2], names[5], "不同确认里同文本的问题不能共用 radio name");
});

test("多选问题用 checkbox，不参与单选框分组", () => {
  const pending = pendingQuestion("r3");
  pending.questions![0].multiSelect = true;
  const html = renderToStaticMarkup(
    <Approval pending={pending} busy={false} variant="inline" onAnswer={() => {}} />,
  );
  /* 多选的两个选项共享 name 也无妨；这里只确认它们仍是 checkbox。 */
  assert.equal((html.match(/type="checkbox"/g) ?? []).length, 2);
  assert.equal((html.match(/type="radio"/g) ?? []).length, 1);
});
