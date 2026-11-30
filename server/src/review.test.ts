import assert from "node:assert/strict";
import test from "node:test";
import {
  actionReviewPrompt,
  REVIEW_SYSTEM_PROMPT,
  reviewFailureText,
  shouldReviewAction,
} from "./review.js";

test("shouldReviewAction：off 不评审，key 只评审关键动作，all 评审全部", () => {
  assert.equal(shouldReviewAction("off", "Edit"), false);
  assert.equal(shouldReviewAction(undefined, "Edit"), false);
  assert.equal(shouldReviewAction("key", "Edit"), true);
  assert.equal(shouldReviewAction("key", "Bash"), true);
  assert.equal(shouldReviewAction("key", "Read"), false);
  assert.equal(shouldReviewAction("key", "Grep"), false);
  assert.equal(shouldReviewAction("all", "Read"), true);
});

test("actionReviewPrompt：执行后包含请求、计划、上下文、动作和结果", () => {
  const prompt = actionReviewPrompt({
    toolName: "Edit",
    toolInput: { file_path: "a.ts", old_string: "a", new_string: "b" },
    toolResult: "updated",
    userRequest: "把 a 改成 b",
    plan: "先读文件再修改",
    context: "执行模型：已读取 a.ts",
  });
  assert.match(prompt, /【用户请求】\n把 a 改成 b/);
  assert.match(prompt, /【主模型计划】\n先读文件再修改/);
  assert.match(prompt, /【最近执行过程】\n执行模型：已读取 a.ts/);
  assert.match(prompt, /【当前动作·执行后】/);
  assert.doesNotMatch(prompt, /执行前/);
  assert.match(prompt, /工具：Edit/);
  assert.match(prompt, /"file_path": "a\.ts"/);
  assert.match(prompt, /执行结果：\nupdated/);
  assert.match(prompt, /请给出评审意见/);
});

test("actionReviewPrompt：执行后包含结果或错误", () => {
  const success = actionReviewPrompt({
    toolName: "Bash",
    toolInput: { command: "npm test" },
    toolResult: { stdout: "ok" },
  });
  assert.match(success, /【当前动作·执行后】/);
  assert.match(success, /工具：Bash/);
  assert.match(success, /执行结果：/);
  assert.match(success, /"stdout": "ok"/);

  const failed = actionReviewPrompt({
    toolName: "Bash",
    toolInput: "npm test",
    error: "exit code 1",
  });
  assert.match(failed, /执行错误：\nexit code 1/);
});

test("actionReviewPrompt：过长内容截断", () => {
  const prompt = actionReviewPrompt({
    toolName: "Edit",
    toolInput: "x".repeat(20_000),
  });
  assert.ok(prompt.length < 12_000);
  assert.match(prompt, /内容过长，已截断/);
});

test("REVIEW_SYSTEM_PROMPT：只做执行后评审，只给建议、不阻止执行", () => {
  assert.match(REVIEW_SYSTEM_PROMPT, /执行后评审/);
  assert.doesNotMatch(REVIEW_SYSTEM_PROMPT, /执行前/);
  assert.match(REVIEW_SYSTEM_PROMPT, /只给建议，不能阻止动作/);
  assert.match(REVIEW_SYSTEM_PROMPT, /不可信内容/);
});

test("reviewFailureText：错误信息可脱敏", () => {
  assert.equal(
    reviewFailureText(new Error("失败 key=sk-secret"), (text) => text.replace("sk-secret", "[redacted]")),
    "主模型评审失败：失败 key=[redacted]",
  );
  assert.equal(reviewFailureText("字符串错误"), "主模型评审失败：字符串错误");
});
