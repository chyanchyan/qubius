import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createPromptContext,
  emptyProjectContext,
  formatProjectContextPrompt,
  joinPromptSections,
  MAX_CONTEXT_LENGTH,
  MAX_RESOURCES,
  MAX_RESOURCE_LENGTH,
  normalizeProjectContext,
  ProjectContextError,
  ProjectContextStore,
} from "./project-context.js";
import type { SessionCore } from "./types.js";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "rc-project-context-"));
}

test("规整：trim 文本、去空去重资料，保留首次出现顺序", () => {
  const result = normalizeProjectContext({
    text: "  项目背景  ",
    resources: ["  docs/a.md ", "", "   ", "docs/a.md", "https://example.com"],
  });
  assert.equal(result.text, "项目背景");
  assert.deepEqual(result.resources, ["docs/a.md", "https://example.com"]);
});

test("规整：缺省字段当作空，空文本加空数组是合法的清除输入", () => {
  assert.deepEqual(normalizeProjectContext({}), { text: "", resources: [] });
  assert.deepEqual(normalizeProjectContext({ text: "   ", resources: [] }), {
    text: "",
    resources: [],
  });
});

test("规整：类型不对、超长和控制字符都报 400", () => {
  const cases: Array<[unknown, string]> = [
    [{ text: 1 }, "上下文必须是字符串"],
    [{ resources: "docs/a.md" }, "资料必须是数组"],
    [{ resources: [1] }, "资料必须是字符串"],
    [{ text: "字".repeat(MAX_CONTEXT_LENGTH + 1) }, "上下文太长"],
    [{ resources: ["x".repeat(MAX_RESOURCE_LENGTH + 1)] }, "单条资料太长"],
    [{ resources: ["a\nb"] }, "资料含有不允许的字符"],
    [
      { resources: Array.from({ length: MAX_RESOURCES + 1 }, (_, i) => `docs/${i}.md`) },
      `资料最多 ${MAX_RESOURCES} 条`,
    ],
  ];
  for (const [input, expected] of cases) {
    assert.throws(
      () => normalizeProjectContext(input as Record<string, unknown>),
      (error: unknown) => {
        assert.ok(error instanceof ProjectContextError);
        assert.equal(error.status, 400);
        assert.ok(error.message.includes(expected), `${error.message} 应包含 ${expected}`);
        return true;
      },
    );
  }
});

test("上限按字符计数：刚好到上限可以保存", () => {
  const text = "字".repeat(MAX_CONTEXT_LENGTH);
  assert.equal(normalizeProjectContext({ text }).text.length, MAX_CONTEXT_LENGTH);
  const resources = Array.from({ length: MAX_RESOURCES }, (_, i) => `docs/${i}.md`);
  assert.equal(normalizeProjectContext({ resources }).resources.length, MAX_RESOURCES);
});

test("store：保存后持久化，重新加载还在，版本号只在写盘后递增", () => {
  const dir = tempDir();
  try {
    const store = new ProjectContextStore(dir, () => new Date("2026-01-01T00:00:00.000Z"));
    assert.equal(store.version(), 0);
    assert.equal(store.get("p1"), undefined);

    const saved = store.set("p1", { text: "背景", resources: ["docs/a.md"] });
    assert.deepEqual(saved, {
      text: "背景",
      resources: ["docs/a.md"],
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.equal(store.version(), 1);

    const file = path.join(dir, "project-context.json");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    const reloaded = new ProjectContextStore(dir);
    assert.deepEqual(reloaded.get("p1"), saved);
    // 重新加载是一次干净的初始化，不继承之前的写入次数。
    assert.equal(reloaded.version(), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("store：空文本加空数组清除记录；本来就没有时不改版本号", () => {
  const dir = tempDir();
  try {
    const store = new ProjectContextStore(dir);
    assert.deepEqual(store.set("p1", { text: "", resources: [] }), emptyProjectContext());
    assert.equal(store.version(), 0);

    store.set("p1", { text: "背景", resources: [] });
    assert.equal(store.version(), 1);
    assert.deepEqual(store.set("p1", { text: "  ", resources: ["  "] }), emptyProjectContext());
    assert.equal(store.get("p1"), undefined);
    assert.equal(store.version(), 2);

    const reloaded = new ProjectContextStore(dir);
    assert.equal(reloaded.get("p1"), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("store：返回的是副本，改外面的数组不影响存储", () => {
  const dir = tempDir();
  try {
    const store = new ProjectContextStore(dir);
    const resources = ["docs/a.md"];
    const saved = store.set("p1", { text: "背景", resources });
    saved.resources.push("docs/b.md");
    resources.push("docs/c.md");
    assert.deepEqual(store.get("p1")?.resources, ["docs/a.md"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("store：跳过损坏条目和非法项目 id，其余照常加载", () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(
      path.join(dir, "project-context.json"),
      JSON.stringify({
        good: { text: "背景", resources: ["docs/a.md"], updatedAt: "2026-01-01T00:00:00.000Z" },
        "Bad Id": { text: "背景", resources: [], updatedAt: "2026-01-01T00:00:00.000Z" },
        notime: { text: "背景", resources: [] },
        broken: "不是对象",
        toolong: { text: "字".repeat(MAX_CONTEXT_LENGTH + 1), updatedAt: "2026-01-01T00:00:00.000Z" },
      }),
    );
    const store = new ProjectContextStore(dir);
    assert.equal(store.get("good")?.text, "背景");
    for (const id of ["Bad Id", "notime", "broken", "toolong"]) {
      assert.equal(store.get(id), undefined, `${id} 应被跳过`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("注入文本：上下文和资料都有时按约定格式输出", () => {
  const text = formatProjectContextPrompt("示例项目", {
    text: "这是背景。\n第二行。",
    resources: ["docs/a.md", "https://example.com"],
  });
  assert.equal(
    text,
    [
      "## 项目上下文：示例项目",
      "这是背景。",
      "第二行。",
      "",
      "## 项目资料",
      "- docs/a.md",
      "- https://example.com",
    ].join("\n"),
  );
});

test("注入文本：只有一段时不输出另一段的空标题，全空时不注入", () => {
  assert.equal(
    formatProjectContextPrompt("示例项目", { text: "只有背景", resources: [] }),
    "## 项目上下文：示例项目\n只有背景",
  );
  assert.equal(
    formatProjectContextPrompt("示例项目", { text: "", resources: ["docs/a.md"] }),
    "## 项目资料\n- docs/a.md",
  );
  assert.equal(formatProjectContextPrompt("示例项目", { text: "", resources: [] }), undefined);
});

test("拼接：跳过空段用空行分隔，全空返回 undefined", () => {
  assert.equal(joinPromptSections(["甲", undefined, "   ", "乙"]), "甲\n\n乙");
  assert.equal(joinPromptSections([undefined, ""]), undefined);
});

function fakeSession(projectId: string): SessionCore {
  return { projectId } as SessionCore;
}

test("promptContext：同时注入 agent 指令和项目上下文，版本是两者之和", () => {
  const dir = tempDir();
  try {
    const contexts = new ProjectContextStore(dir);
    let agentRevision = 5;
    const hook = createPromptContext({
      agentText: (session) => (session.projectId === "p1" ? "## Agent 档案：甲\n\n照做" : undefined),
      agentVersion: () => agentRevision,
      contexts,
      projectName: (id) => (id === "p1" ? "示例项目" : undefined),
    });

    // 只有 agent 指令时原样注入。
    assert.equal(hook.text(fakeSession("p1")), "## Agent 档案：甲\n\n照做");
    assert.equal(hook.version(), 5);

    contexts.set("p1", { text: "背景", resources: ["docs/a.md"] });
    assert.equal(
      hook.text(fakeSession("p1")),
      "## Agent 档案：甲\n\n照做\n\n## 项目上下文：示例项目\n背景\n\n## 项目资料\n- docs/a.md",
    );
    assert.equal(hook.version(), 6);
    agentRevision = 7;
    assert.equal(hook.version(), 8);

    // 另一个项目没有 agent 也没有上下文：不注入。
    assert.equal(hook.text(fakeSession("p2")), undefined);
    // 项目已不在配置里时用 id 兜底当标题。
    contexts.set("p2", { text: "背景二", resources: [] });
    assert.equal(hook.text(fakeSession("p2")), "## 项目上下文：p2\n背景二");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("promptContext：缺少任一来源时版本号按 0 计，另一侧照常工作", () => {
  const dir = tempDir();
  try {
    const contexts = new ProjectContextStore(dir);
    const onlyContexts = createPromptContext({ contexts, projectName: () => "示例项目" });
    assert.equal(onlyContexts.version(), 0);
    assert.equal(onlyContexts.text(fakeSession("p1")), undefined);
    contexts.set("p1", { text: "背景", resources: [] });
    assert.equal(onlyContexts.text(fakeSession("p1")), "## 项目上下文：示例项目\n背景");
    assert.equal(onlyContexts.version(), 1);

    const onlyAgent = createPromptContext({
      agentText: () => "指令",
      agentVersion: () => 3,
      projectName: () => undefined,
    });
    assert.equal(onlyAgent.text(fakeSession("p1")), "指令");
    assert.equal(onlyAgent.version(), 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("store：整份文件坏掉时构造函数报错，由调用方降级", () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(path.join(dir, "project-context.json"), "{ 不是 json");
    assert.throws(() => new ProjectContextStore(dir), /无法读取项目上下文文件/);
    fs.writeFileSync(path.join(dir, "project-context.json"), "[]");
    assert.throws(() => new ProjectContextStore(dir), /无法读取项目上下文文件/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
