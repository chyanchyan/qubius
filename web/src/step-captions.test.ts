import assert from "node:assert/strict";
import test from "node:test";
import type { Transcript } from "./api";
import {
  deriveStepCaptions,
  summaryCaption,
  THINKING_CAPTION_MAX,
  thinkingCaption,
  toolRowCaption,
} from "./step-captions";
import { groupTranscript, summarizeActivity, type ActivityGroup } from "./transcript-groups";

function item(overrides: Partial<Transcript> & Pick<Transcript, "id" | "role">): Transcript {
  return { text: "", ...overrides };
}

function user(id: string, text = "问题"): Transcript {
  return item({ id, role: "user", text });
}

function body(id: string, text: string): Transcript {
  return item({ id, role: "assistant", text });
}

function thinking(id: string, text: string): Transcript {
  return item({ id, role: "assistant", kind: "thinking", text });
}

function tool(id: string, toolName: string, input = "{\"command\":\"ls\"}"): Transcript {
  return item({ id, role: "tool", toolName, text: input });
}

test("优先级：正文 > thinking 摘要 > 工具摘要", () => {
  const items = [
    body("a1", "先查看项目结构"),
    tool("t1", "Bash"),
    thinking("th1", "这一行不应该覆盖前面的正文"),
    tool("t2", "Bash"),
    user("u1"),
    thinking("th2", "先确认文件内容"),
    tool("t3", "Read", "{\"file_path\":\"/repo/a.ts\"}"),
    user("u2"),
    tool("t4", "Read", "{\"file_path\":\"/repo/b.ts\"}"),
  ];
  const captions = deriveStepCaptions(items, "/repo");
  assert.deepEqual(captions.get("t1"), { source: "text", text: "先查看项目结构" });
  // 正文与工具之间插入新的 thinking 后，后续工具改用紧邻的 thinking。
  assert.deepEqual(captions.get("t2"), { source: "thinking", text: "这一行不应该覆盖前面的正文" });
  assert.equal(captions.get("t3")?.source, "thinking");
  assert.equal(captions.get("t3")?.text, "先确认文件内容");
  assert.deepEqual(captions.get("t4"), { source: "tool", text: "b.ts" });
});

test("正文紧邻工具时复用正文，不与工具摘要重复", () => {
  const captions = deriveStepCaptions([
    body("a1", "我来跑一下测试"),
    tool("t1", "Bash", "{\"command\":\"npm test\"}"),
  ]);
  assert.deepEqual(captions.get("t1"), { source: "text", text: "我来跑一下测试" });
  assert.equal(toolRowCaption(captions.get("t1")), "");
  assert.equal(summaryCaption(captions.get("t1")), "");
});

test("thinking 摘要折叠空白、取首行、超长截断加省略号", () => {
  assert.equal(thinkingCaption("  先看\t目录\n再决定  "), "先看 目录");
  assert.equal(thinkingCaption("\n\n   \t\n  第二段才是首行  \n更多"), "第二段才是首行");
  assert.equal(thinkingCaption("   \n\t "), "");
  const long = "长".repeat(THINKING_CAPTION_MAX + 20);
  const caption = thinkingCaption(long);
  assert.equal(Array.from(caption).length, THINKING_CAPTION_MAX);
  assert.ok(caption.endsWith("…"));
  assert.equal(thinkingCaption(long, 6), "长长长长长…");
});

test("一条正文或 thinking 后跟多个连续工具时共用说明", () => {
  const bodyCaptions = deriveStepCaptions([
    body("a1", "批量读取文件"),
    tool("t1", "Read", "{\"file_path\":\"a\"}"),
    tool("t2", "Read", "{\"file_path\":\"b\"}"),
  ], "/repo");
  assert.deepEqual(bodyCaptions.get("t1"), { source: "text", text: "批量读取文件" });
  assert.deepEqual(bodyCaptions.get("t2"), { source: "text", text: "批量读取文件" });

  const thinkingCaptions = deriveStepCaptions([
    thinking("th1", "需要同时看两个文件"),
    tool("t1", "Read", "{\"file_path\":\"a\"}"),
    tool("t2", "Read", "{\"file_path\":\"b\"}"),
  ], "/repo");
  assert.deepEqual(thinkingCaptions.get("t1"), { source: "thinking", text: "需要同时看两个文件" });
  assert.deepEqual(thinkingCaptions.get("t2"), { source: "thinking", text: "需要同时看两个文件" });
  assert.equal(toolRowCaption(thinkingCaptions.get("t1")), "需要同时看两个文件");
  assert.equal(summaryCaption(thinkingCaptions.get("t1")), "需要同时看两个文件");
});

test("无说明时逐工具使用 summarizeTool 摘要", () => {
  const captions = deriveStepCaptions([
    tool("t1", "Read", "{\"file_path\":\"/repo/src/a.ts\"}"),
    tool("t2", "Bash", "{\"command\":\"npm test\"}"),
  ], "/repo");
  assert.deepEqual(captions.get("t1"), { source: "tool", text: "src/a.ts" });
  assert.deepEqual(captions.get("t2"), { source: "tool", text: "npm test" });
  assert.equal(toolRowCaption(captions.get("t1")), "");
  assert.equal(summaryCaption(captions.get("t1")), "src/a.ts");
});

test("配对不跨过用户消息或评审边界", () => {
  const captions = deriveStepCaptions([
    thinking("th1", "准备执行"),
    user("u1", "换个任务"),
    tool("t1", "Bash", "{\"command\":\"pwd\"}"),
    body("a2", "执行后再看"),
    item({ id: "r1", role: "assistant", kind: "review", text: "评审意见" }),
    tool("t2", "Bash", "{\"command\":\"whoami\"}"),
  ]);
  assert.deepEqual(captions.get("t1"), { source: "tool", text: "pwd" });
  assert.deepEqual(captions.get("t2"), { source: "tool", text: "whoami" });
});

test("旧会话正文在工具之后时照常展示，工具回退到 thinking 或工具摘要", () => {
  const captions = deriveStepCaptions([
    thinking("th1", "先看看"),
    tool("t1", "Bash", "{\"command\":\"ls\"}"),
    tool("t2", "Read", "{\"file_path\":\"/repo/x.ts\"}"),
    body("a1", "旧会话结尾正文"),
  ], "/repo");
  assert.deepEqual(captions.get("t1"), { source: "thinking", text: "先看看" });
  assert.deepEqual(captions.get("t2"), { source: "thinking", text: "先看看" });

  const noThinking = deriveStepCaptions([
    tool("t1", "Bash", "{\"command\":\"ls\"}"),
    body("a1", "旧会话结尾正文"),
  ]);
  assert.deepEqual(noThinking.get("t1"), { source: "tool", text: "ls" });
});

test("空正文/空 thinking 被忽略，不打断相邻工具", () => {
  const captions = deriveStepCaptions([
    body("a1", "先看文件"),
    tool("t1", "Read", "{\"file_path\":\"a\"}"),
    item({ id: "a-empty", role: "assistant", text: "" }),
    thinking("th-empty", ""),
    tool("t2", "Read", "{\"file_path\":\"b\"}"),
  ]);
  assert.deepEqual(captions.get("t1"), { source: "text", text: "先看文件" });
  assert.deepEqual(captions.get("t2"), { source: "text", text: "先看文件" });
});

test("折叠摘要行体现活动组最近一步的说明", () => {
  const items = [
    thinking("th1", "先查看项目结构"),
    tool("t1", "Bash", "{\"command\":\"ls\"}"),
    tool("t2", "Bash", "{\"command\":\"pwd\"}"),
  ];
  const captions = deriveStepCaptions(items);
  const groups = groupTranscript(items);
  const group = groups[0] as ActivityGroup;
  assert.deepEqual(summarizeActivity(group, captions), {
    title: "执行 2 步",
    meta: "Bash ×2 · 思考",
    caption: "先查看项目结构",
  });

  const fallback = groupTranscript([tool("t1", "Bash", "{\"command\":\"ls\"}")])[0] as ActivityGroup;
  assert.deepEqual(summarizeActivity(fallback, deriveStepCaptions([tool("t1", "Bash", "{\"command\":\"ls\"}")])), {
    title: "执行 1 步",
    meta: "Bash",
    caption: "ls",
  });
});
