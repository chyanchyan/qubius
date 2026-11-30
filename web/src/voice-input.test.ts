import assert from "node:assert/strict";
import test from "node:test";
import { appendDictation, flushPendingDictation } from "./VoiceInput";

test("开始新一段听写前取走上一段未提交的文本，且不会重复提交", () => {
  const buffer = { final: "你好", interim: "世界" };
  const emitted: string[] = [];
  flushPendingDictation(buffer, (text) => emitted.push(text));
  assert.deepEqual(emitted, ["你好世界"]);
  assert.deepEqual(buffer, { final: "", interim: "" });

  /* 旧 recognition 的 onend/3 秒兜底随后再来一次也不能重复写入。 */
  flushPendingDictation(buffer, (text) => emitted.push(text));
  assert.deepEqual(emitted, ["你好世界"]);
});

test("只有空白的待提交内容不写入输入框", () => {
  const emitted: string[] = [];
  flushPendingDictation({ final: " ", interim: "\n" }, (text) => emitted.push(text));
  assert.deepEqual(emitted, []);
});

test("appendDictation 仍按原有规则拼接", () => {
  assert.equal(appendDictation("", " 你好 "), "你好");
  assert.equal(appendDictation("你好", "world"), "你好 world");
});
