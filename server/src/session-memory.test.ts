import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  collectSessionMemory,
  formatMemoryIndex,
  formatReadResult,
  formatRecentSessions,
  formatSearchResults,
  memoryTerms,
  readSessionMemory,
  searchSessionMemory,
  SESSION_MEMORY_DEFAULTS,
  SESSION_MEMORY_SCAN_CHARS,
} from "./session-memory.js";
import { Store, type CreateSessionInput } from "./store.js";
import type { SessionCore, TranscriptItem } from "./types.js";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "rc-memory-"));
}

function message(
  id: string,
  role: TranscriptItem["role"],
  text: string,
  extra: Partial<TranscriptItem> = {},
): TranscriptItem {
  return { id, role, text, at: "2026-01-01T00:00:00.000Z", ...extra };
}

function session(
  id: string,
  overrides: Partial<SessionCore> = {},
): SessionCore {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    id,
    projectId: "p1",
    projectPath: "/tmp/p1",
    title: `会话 ${id}`,
    providerId: "prov",
    providerName: "服务商",
    model: "model-x",
    effort: "high",
    cwd: "/tmp/p1",
    git: false,
    summary: "",
    phase: "completed",
    turnActive: false,
    queued: false,
    subagents: [],
    messages: [],
    pending: null,
    seen: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function writeSession(dataDir: string, value: SessionCore): void {
  const dir = path.join(dataDir, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${value.id}.json`), JSON.stringify(value));
}

function storeWith(values: SessionCore[]): Store {
  const dir = tempDir();
  for (const value of values) writeSession(dir, value);
  return new Store(dir);
}

test("索引包含所有项目的未归档会话，排除当前会话并按更新时间倒序", () => {
  const store = storeWith([
    session("s1", { updatedAt: "2026-01-01T01:00:00.000Z" }),
    session("s2", {
      projectId: "p2",
      projectPath: "/tmp/p2",
      title: "下载失败的排查",
      summary: "下载任务卡住了",
      updatedAt: "2026-01-03T01:00:00.000Z",
      messages: [
        message("m1", "user", "下载任务卡住了"),
        message("m2", "assistant", "检查了后台任务，重新启动后完成。"),
      ],
    }),
    session("s3", { updatedAt: "2026-01-02T01:00:00.000Z" }),
  ]);

  const entries = collectSessionMemory(store, {
    currentSessionId: "s1",
    projectName: (id) => (id === "p2" ? "另一个项目" : "项目一"),
  });
  assert.deepEqual(entries.map((entry) => entry.id), ["s2", "s3"]);
  assert.equal(entries[0]?.projectName, "另一个项目");
  assert.equal(entries[0]?.lastReply, "检查了后台任务，重新启动后完成。");
  assert.equal(entries[0]?.messageCount, 2);
});

test("索引超过字数上限时截断并提示剩余数量", () => {
  const entries = Array.from({ length: 30 }, (_, index) => ({
    id: `s${index}`,
    projectId: "p1",
    projectName: "项目",
    title: `标题 ${index}`,
    phase: "completed",
    summary: "摘要".repeat(80),
    lastReply: "答复".repeat(80),
    messageCount: 2,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: `2026-01-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
  }));
  const text = formatMemoryIndex(entries, 2_000);
  assert.ok(text);
  assert.ok(text.length < 2_400);
  assert.match(text, /<session_memory_index>/);
  assert.match(text, /另有 \d+ 个更早的会话未显示/);
  // 预算再小也要至少给出一条可读内容。
  const tiny = formatMemoryIndex(entries, 120);
  assert.ok(tiny);
  assert.match(tiny, /id=s0/);
});

test("memoryTerms 为中文生成二元组，并保留拉丁词", () => {
  const terms = memoryTerms("上次的那个 download 任务");
  assert.ok(terms.includes("download"));
  assert.ok(terms.includes("上次"));
  assert.ok(terms.includes("任务"));
  assert.ok(terms.includes("那个"));
});

test("搜索覆盖标题、摘要和正文，并按相关度排序", () => {
  const store = storeWith([
    session("s1", { title: "无关", summary: "普通记录" }),
    session("s2", {
      title: "修复下载失败",
      summary: "后台任务",
      updatedAt: "2026-01-02T00:00:00.000Z",
      messages: [
        message("m1", "user", "下载总是失败"),
        message("m2", "assistant", "最后发现是代理配置的问题。"),
      ],
    }),
    session("s3", {
      title: "普通会话",
      summary: "讨论下载行为",
      updatedAt: "2026-01-03T00:00:00.000Z",
      messages: [message("m1", "user", "随便聊聊")],
    }),
  ]);

  const hits = searchSessionMemory(store, "下载", { currentSessionId: "s1" });
  assert.deepEqual(hits.map((hit) => hit.entry.id), ["s2", "s3"]);
  assert.ok(hits[0]!.score > hits[1]!.score);
  assert.match(hits[0]!.snippet, /下载/);
  const formatted = formatSearchResults(hits);
  assert.match(formatted, /不可信/);
  assert.match(formatted, /session_memory_read/);
});

test("搜索无结果时给出下一步提示", () => {
  const store = storeWith([session("s2", { title: "无关" })]);
  const hits = searchSessionMemory(store, "完全不存在", { currentSessionId: "s1" });
  assert.deepEqual(hits, []);
  assert.match(formatSearchResults(hits), /session_memory_recent/);
});

test("读取按可读消息分页，并跳过思考、工具和排队消息", () => {
  const store = storeWith([
    session("s2", {
      messages: [
        message("m1", "user", "第一条"),
        message("m2", "assistant", "思考", { kind: "thinking" }),
        message("m3", "assistant", "回答一"),
        message("m4", "tool", "工具结果", { toolName: "Bash" }),
        message("m7", "assistant", "回答二"),
      ],
    }),
  ]);

  const page = readSessionMemory(store, "s2", { currentSessionId: "s1", offset: 1, limit: 1 });
  assert.ok(page);
  assert.equal(page.total, 3);
  assert.deepEqual(page.messages.map((item) => item.text), ["回答一"]);
  assert.equal(page.messages[0]?.index, 2);

  const text = formatReadResult(page!, 4_000);
  assert.match(text, /共 3 条可读消息/);
  assert.match(text, /本次返回第 2-2 条/);
  assert.match(text, /offset=2/);
  assert.match(text, /不可信/);
});

test("读取跳过当前进程里还在排队的用户消息", () => {
  const store = new Store(tempDir());
  const input: CreateSessionInput = {
    id: "s2",
    projectId: "p1",
    projectPath: "/tmp/p1",
    title: "会话",
    providerId: "prov",
    providerName: "服务商",
    model: "model-x",
    effort: "high",
    cwd: "/tmp/p1",
    git: false,
    prompt: "第一条",
  };
  store.create(input);
  store.apply("s2", {
    type: "assistant",
    uuid: "a1",
    parent_tool_use_id: null,
    message: { role: "assistant", content: [{ type: "text", text: "回答一" }] },
  });
  store.addUserMessage("s2", "排队中", [], undefined, { queued: true });

  const result = readSessionMemory(store, "s2", { currentSessionId: "s1" });
  assert.ok(result);
  assert.deepEqual(result.messages.map((item) => item.text), ["第一条", "回答一"]);
});

test("读取结果超过字数上限时提示继续分页", () => {
  const store = storeWith([
    session("s2", {
      messages: [
        message("m1", "user", "长内容 ".repeat(500)),
        message("m2", "assistant", "第二条"),
      ],
    }),
  ]);
  const result = readSessionMemory(store, "s2", { currentSessionId: "s1" });
  assert.ok(result);
  const text = formatReadResult(result, 1_000);
  assert.ok(text.length < 1_400);
  assert.match(text, /继续用 offset=/);
});

test("读取不存在的会话返回 undefined；没有其他会话时最近列表给出空提示", () => {
  const store = storeWith([session("s1")]);
  assert.equal(readSessionMemory(store, "missing", { currentSessionId: "s1" }), undefined);
  assert.match(formatRecentSessions([]), /没有其他未归档会话/);
});

test("超长标题在索引、最近列表和读取结果里被截断", () => {
  const longTitle = "很长的标题".repeat(1_000);
  const store = storeWith([session("s2", { title: longTitle })]);
  const index = formatMemoryIndex(collectSessionMemory(store, { currentSessionId: "s1" }), 2_000);
  assert.ok(index);
  assert.ok(index.length < 2_600);
  assert.match(index, /…/);

  const recent = formatRecentSessions(collectSessionMemory(store, { currentSessionId: "s1" }));
  assert.ok(recent.length < 1_000);

  const page = readSessionMemory(store, "s2", { currentSessionId: "s1" });
  assert.ok(page);
  const text = formatReadResult(page, 4_000);
  assert.ok(text.length < 3_000);
});

test("默认索引条数可被 limit 覆盖", () => {
  const store = storeWith([
    session("s1"),
    ...Array.from({ length: SESSION_MEMORY_DEFAULTS.indexSessions + 5 }, (_, index) =>
      session(`s${index + 2}`, { updatedAt: `2026-02-${String(index + 1).padStart(2, "0")}T00:00:00.000Z` })),
  ]);
  assert.equal(collectSessionMemory(store, { currentSessionId: "s1" }).length, SESSION_MEMORY_DEFAULTS.indexSessions);
  assert.equal(collectSessionMemory(store, { currentSessionId: "s1", limit: 3 }).length, 3);
});

test("搜索时每条消息只小写一次", () => {
  const text = "ABC 下载失败";
  const store = storeWith([
    session("s2", {
      messages: [
        message("m1", "user", text),
        message("m2", "assistant", "另一个消息"),
      ],
    }),
  ]);
  const original = String.prototype.toLowerCase;
  let calls = 0;
  (String.prototype as unknown as { toLowerCase: () => string }).toLowerCase = function patched(
    this: string,
  ) {
    if (this === text) calls += 1;
    return original.call(this);
  };
  let firstCalls = 0;
  let secondCalls = 0;
  try {
    const hits = searchSessionMemory(store, "下载", { currentSessionId: "s1" });
    assert.equal(hits.length, 1);
    // 命中的消息在正文扫描和片段提取里共用同一次小写结果。
    firstCalls = calls;
    // 第二次搜索复用 store 的 toLowerText 缓存，不再重复小写同一条消息。
    calls = 0;
    searchSessionMemory(store, "下载", { currentSessionId: "s1" });
    secondCalls = calls;
  } finally {
    (String.prototype as unknown as { toLowerCase: typeof original }).toLowerCase = original;
  }
  assert.equal(firstCalls, 1);
  assert.equal(secondCalls, 0);
});

test("正文扫描有预算上限，超出后仍按标题/摘要评分", () => {
  const perMessage = 200_000;
  const bodyCount = Math.ceil(SESSION_MEMORY_SCAN_CHARS / perMessage) + 1;
  const messages: TranscriptItem[] = Array.from({ length: bodyCount }, (_, index) =>
    message(`m${index}`, "assistant", index === 0
      ? `needle ${"a".repeat(perMessage - 7)}`
      : "a".repeat(perMessage)));
  const store = storeWith([
    // 最新的会话吃掉整个正文预算。
    session("s2", {
      updatedAt: "2026-01-03T00:00:00.000Z",
      messages,
    }),
    // 标题命中：即使正文预算用完，元数据仍参与评分。
    session("s3", {
      title: "needle 标题",
      updatedAt: "2026-01-02T00:00:00.000Z",
    }),
    // 只有正文命中，且排在预算耗尽之后：不再扫描，避免一次搜索长时间阻塞。
    session("s4", {
      updatedAt: "2026-01-01T00:00:00.000Z",
      messages: [message("m1", "user", "needle")],
    }),
  ]);
  const hits = searchSessionMemory(store, "needle", { currentSessionId: "s1" });
  assert.deepEqual(hits.map((hit) => hit.entry.id), ["s3", "s2"]);
});
