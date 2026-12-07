import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeToolReferences } from "./local-request.js";

test("把消息 content 里的 tool_reference 换成文本", () => {
  const body: Record<string, unknown> = {
    model: "m",
    messages: [
      { role: "user", content: "任务" },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t1", content: [
            { type: "tool_reference", tool_name: "Monitor" },
          ] },
        ],
      },
    ],
  };
  assert.equal(sanitizeToolReferences(body), true);
  const messages = body.messages as Array<Record<string, unknown>>;
  const result = (messages[1]?.content as Array<Record<string, unknown>>)[0];
  assert.deepEqual(result, {
    type: "tool_result",
    tool_use_id: "t1",
    content: [{ type: "text", text: "[tool reference: Monitor]" }],
  });
  assert.equal(JSON.stringify(body).includes("tool_reference"), false);
});

test("system 数组里的 tool_reference 也会清理", () => {
  const body: Record<string, unknown> = {
    system: [
      { type: "text", text: "sys" },
      { type: "tool_reference", tool_name: "Bash" },
    ],
    messages: [],
  };
  assert.equal(sanitizeToolReferences(body), true);
  assert.deepEqual(body.system, [
    { type: "text", text: "sys" },
    { type: "text", text: "[tool reference: Bash]" },
  ]);
});

test("没有 tool_reference 时返回 false 且内容不变", () => {
  const body: Record<string, unknown> = {
    model: "m",
    messages: [{ role: "user", content: "任务" }],
  };
  assert.equal(sanitizeToolReferences(body), false);
  assert.equal(JSON.stringify(body), JSON.stringify({
    model: "m",
    messages: [{ role: "user", content: "任务" }],
  }));
});
