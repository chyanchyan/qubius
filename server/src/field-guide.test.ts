import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  FIELD_GUIDE_DROPPED_NOTICE,
  FIELD_GUIDE_MAX_CHARS,
  appendFieldGuide,
  fieldGuidePath,
  injectFieldGuide,
  readFieldGuide,
  readFieldGuideMirror,
  writeFieldGuideMirror,
} from "./field-guide.js";

const DROPPED_NOTICE = FIELD_GUIDE_DROPPED_NOTICE;

function tempDir(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qubius-guide-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("readFieldGuide 对缺失、非字符串和空白降级为空", () => {
  assert.equal(readFieldGuide(undefined), "");
  assert.equal(readFieldGuide(null), "");
  assert.equal(readFieldGuide(""), "");
  assert.equal(readFieldGuide("   \n\t "), "");
  assert.equal(readFieldGuide({}), "");
  assert.equal(readFieldGuide({ fieldGuide: "" }), "");
  assert.equal(readFieldGuide({ fieldGuide: 42 } as never), "");
});

test("readFieldGuide 读取字符串和会话状态字段，超长按上限裁剪", () => {
  assert.equal(readFieldGuide("已有决策"), "已有决策");
  assert.equal(readFieldGuide({ fieldGuide: "会话里的决策" }), "会话里的决策");

  const long = "x".repeat(FIELD_GUIDE_MAX_CHARS + 500);
  const trimmed = readFieldGuide(long);
  assert.equal(trimmed.length, FIELD_GUIDE_MAX_CHARS);
  assert.equal(trimmed, long.slice(0, FIELD_GUIDE_MAX_CHARS));
});

test("appendFieldGuide 单条追加生成约定格式", () => {
  const result = appendFieldGuide(undefined, {
    unitIndex: 3,
    title: "鉴权",
    decision: "采用 JWT",
    files: ["a.ts", "b.ts"],
    openQuestions: "刷新策略",
  });
  assert.equal(result.truncated, false);
  assert.equal(result.next, [
    "### 单元 3 · 鉴权",
    "- 决策：采用 JWT",
    "- 影响文件：a.ts、b.ts",
    "- 未决问题：刷新策略",
  ].join("\n"));
  assert.equal(result.text, result.next, "text 是 next 的兼容别名");
});

test("appendFieldGuide 省略可选字段时只输出决策；字符串条目原样使用", () => {
  const bare = appendFieldGuide("", { unitIndex: 1, decision: "拆成两个文件" });
  assert.equal(bare.next, ["### 单元 1", "- 决策：拆成两个文件"].join("\n"));

  const titleOnly = appendFieldGuide("", { title: "命名约定", decision: "统一用 camelCase" });
  assert.equal(
    titleOnly.next,
    ["### 命名约定", "- 决策：统一用 camelCase"].join("\n"),
  );

  const raw = appendFieldGuide("前置内容", "### 自定义\n- 决策：原样追加");
  assert.equal(raw.next, "前置内容\n\n### 自定义\n- 决策：原样追加");
});

test("appendFieldGuide 多条按追加顺序排列", () => {
  let text = "";
  for (let i = 1; i <= 3; i += 1) {
    const result = appendFieldGuide(text, { unitIndex: i, decision: `决策 ${i}` });
    assert.equal(result.truncated, false);
    text = result.next;
  }
  const first = text.indexOf("### 单元 1");
  const second = text.indexOf("### 单元 2");
  const third = text.indexOf("### 单元 3");
  assert.ok(first >= 0 && second > first && third > second);
});

test("appendFieldGuide 空决策返回原内容且不标记截断", () => {
  assert.deepEqual(appendFieldGuide("原内容", { decision: "   " }), {
    next: "原内容",
    text: "原内容",
    truncated: false,
  });
  assert.deepEqual(appendFieldGuide("原内容", ""), {
    next: "原内容",
    text: "原内容",
    truncated: false,
  });
  assert.deepEqual(appendFieldGuide(undefined, { decision: "" }), {
    next: "",
    text: "",
    truncated: false,
  });
  // 非字符串/非法条目也只降级，不抛。
  assert.deepEqual(appendFieldGuide(null, 42 as never), {
    next: "",
    text: "",
    truncated: false,
  });
});

test("appendFieldGuide 单条过长时保留开头并标记截断", () => {
  const result = appendFieldGuide(undefined, { decision: "长".repeat(5_000) });
  assert.equal(result.truncated, true);
  assert.equal(result.next.length, 2_000);
  assert.ok(result.next.startsWith("### 决策\n- 决策：长长长"));
});

test("appendFieldGuide 超限时从最旧小节丢弃并留下说明", () => {
  const decision = "d".repeat(200);
  let text = "";
  let last = { next: "", text: "", truncated: false };
  for (let i = 1; i <= 4; i += 1) {
    last = appendFieldGuide(text, { unitIndex: i, decision }, { maxChars: 700 });
    text = last.next;
  }
  assert.equal(last.truncated, true);
  assert.ok(text.length <= 700, `长度 ${text.length} 应不超过 700`);
  assert.ok(text.startsWith(DROPPED_NOTICE), "开头应标明旧决策被移除");
  assert.ok(!text.includes("### 单元 1"), "最旧的小节应被丢弃");
  assert.ok(text.includes("### 单元 4"), "最新小节应保留");
  assert.ok(text.indexOf("### 单元 2") < text.indexOf("### 单元 4"));
});

test("appendFieldGuide 默认上限 8000 时丢弃最旧小节且结果不超限", () => {
  const decision = "x".repeat(900);
  let text = "";
  let last = { next: "", text: "", truncated: false };
  for (let i = 1; i <= 12; i += 1) {
    last = appendFieldGuide(text, { unitIndex: i, decision });
    text = last.next;
  }
  assert.equal(last.truncated, true);
  assert.ok(text.length <= FIELD_GUIDE_MAX_CHARS);
  assert.ok(text.startsWith(DROPPED_NOTICE));
  assert.ok(!text.includes("### 单元 1\n"), "最旧的小节应被丢弃");
  assert.ok(text.includes("### 单元 12\n"));
});

test("appendFieldGuide 丢弃小节时说明行放在最前，前导内容保留", () => {
  const current = `背景说明\n\n### 单元 1\n- 决策：${"z".repeat(150)}`;
  const result = appendFieldGuide(
    current,
    { unitIndex: 2, decision: "z".repeat(200) },
    { maxChars: 250 },
  );
  assert.equal(result.truncated, true);
  assert.ok(result.next.startsWith(DROPPED_NOTICE));
  assert.ok(result.next.includes("背景说明"));
  assert.ok(result.next.includes("### 单元 2"));
  assert.ok(!result.next.includes("### 单元 1\n"));
  assert.ok(result.next.length <= 250);
});

test("appendFieldGuide 反复追加时不会堆叠重复的丢弃说明", () => {
  const decision = "y".repeat(300);
  let text = "";
  for (let i = 1; i <= 20; i += 1) {
    text = appendFieldGuide(text, { unitIndex: i, decision }, { maxChars: 800 }).next;
  }
  const occurrences = text.split(DROPPED_NOTICE).length - 1;
  assert.equal(occurrences, 1);
  assert.ok(text.startsWith(DROPPED_NOTICE));
  assert.ok(text.length <= 800);
});

test("appendFieldGuide 无小节且超限时保留最新尾部", () => {
  const current = "p".repeat(100);
  const result = appendFieldGuide(current, "q".repeat(200), { maxChars: 120 });
  assert.equal(result.truncated, true);
  assert.equal(result.next.length, 120);
  assert.equal(
    result.next,
    `${current}\n\n${"q".repeat(200)}`.slice(-120),
  );
});

test("appendFieldGuide 旧前导很长时也不会丢掉刚追加的小节", () => {
  // 旧文档是一大段没有 ### 小节的纯文本；新决策是唯一的小节。
  const legacy = `${"旧说明".repeat(200)}\n`;
  const result = appendFieldGuide(legacy, { unitIndex: 1, decision: "最新决策" }, { maxChars: 300 });
  assert.equal(result.truncated, true);
  assert.ok(result.next.includes("最新决策"), "刚追加的决策必须保留");
  assert.ok(result.next.length <= 300);
  assert.ok(result.next.startsWith(DROPPED_NOTICE));
});

test("injectFieldGuide 空 guide 原样返回，非空追加到末尾", () => {
  const prompt = "原始提示词";
  assert.equal(injectFieldGuide(prompt), prompt);
  assert.equal(injectFieldGuide(prompt, ""), prompt);
  assert.equal(injectFieldGuide(prompt, "   "), prompt);
  assert.equal(
    injectFieldGuide(prompt, "决策甲"),
    "原始提示词\n\n【共享决策记录】\n决策甲",
  );
  assert.equal(injectFieldGuide(undefined as never, "决策甲"), "");
});

test("injectFieldGuide 重复注入幂等，guide 按上限裁剪", () => {
  const once = injectFieldGuide("提示", "决策");
  assert.equal(injectFieldGuide(once, "决策"), once);
  assert.equal(injectFieldGuide(once, "另一份"), once);
  assert.equal(
    injectFieldGuide("已含标记【共享决策记录】的提示", "决策"),
    "已含标记【共享决策记录】的提示",
  );

  const guide = "g".repeat(FIELD_GUIDE_MAX_CHARS + 1_000);
  const injected = injectFieldGuide("提示", guide);
  assert.equal(injected, `提示\n\n【共享决策记录】\n${"g".repeat(FIELD_GUIDE_MAX_CHARS)}`);
});

test("fieldGuidePath 生成镜像路径并拒绝路径穿越", () => {
  const dataDir = "/tmp/qubius-data";
  assert.equal(
    fieldGuidePath({ dataDir, sessionId: "abc-123" }),
    path.join(dataDir, "field-guides", "abc-123.md"),
  );
  // 含连续点的普通 id 不应被误伤。
  assert.equal(
    fieldGuidePath({ dataDir, sessionId: "a..b" }),
    path.join(dataDir, "field-guides", "a..b.md"),
  );

  const invalidIds = [
    "",
    "   ",
    ".",
    "..",
    "../escape",
    "a/b",
    "a\\b",
    "/abs/path",
    "\\abs\\path",
    "C:drive",
    "C:\\temp",
    "bad\u0000id",
    "bad\u007fid",
  ];
  for (const sessionId of invalidIds) {
    assert.throws(
      () => fieldGuidePath({ dataDir, sessionId }),
      Error,
      `sessionId ${JSON.stringify(sessionId)} 应被拒绝`,
    );
  }
  assert.throws(() => fieldGuidePath(null as never), Error);
  assert.throws(() => fieldGuidePath({ dataDir: "", sessionId: "abc" }), Error);
  assert.throws(() => fieldGuidePath({ dataDir, sessionId: 42 as never }), Error);
});

test("镜像写入、读取、空内容删除", (t) => {
  const root = tempDir(t);
  const file = path.join(root, "nested", "session.md");

  assert.equal(readFieldGuideMirror(file), "");
  assert.equal(writeFieldGuideMirror(file, "# 决策\n内容"), true);
  assert.equal(readFieldGuideMirror(file), "# 决策\n内容");

  assert.equal(writeFieldGuideMirror(file, ""), true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(readFieldGuideMirror(file), "");

  // 内容为空白也视为空，删除镜像。
  assert.equal(writeFieldGuideMirror(file, "内容"), true);
  assert.equal(writeFieldGuideMirror(file, "   \n"), true);
  assert.equal(fs.existsSync(file), false);

  // 删除不存在的文件视为成功（目标状态已满足）。
  assert.equal(writeFieldGuideMirror(file, ""), true);
});

test("镜像写入失败时返回 false 不抛", (t) => {
  const root = tempDir(t);
  const blocker = path.join(root, "blocker");
  fs.writeFileSync(blocker, "not a directory");

  assert.equal(writeFieldGuideMirror(path.join(blocker, "session.md"), "内容"), false);
  assert.equal(writeFieldGuideMirror("", "内容"), false);
  assert.equal(readFieldGuideMirror(path.join(blocker, "session.md")), "");
});
