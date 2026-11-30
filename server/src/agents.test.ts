import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentError, AgentStore, createAgentPromptContext, formatAgentPrompt } from "./agents.js";
import type { SessionCore } from "./types.js";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "rc-agents-"));
}

function session(agentId?: string): SessionCore {
  return { id: "s1", ...(agentId ? { agentId } : {}) } as SessionCore;
}

function assertBadRequest(fn: () => unknown, pattern?: RegExp): void {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof AgentError);
    assert.equal(error.status, 400);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

test("创建、读取、列出、更新、删除 agent", () => {
  const dir = tmpDir();
  try {
    const store = new AgentStore(dir);
    assert.deepEqual(store.list(), []);
    const created = store.create({
      name: "  评审员  ",
      description: "只做代码评审",
      instructions: "先读 diff，再给出意见",
      providerId: "p1",
      model: "m1",
      effort: "high",
    });
    assert.equal(created.name, "评审员");
    assert.equal(created.effort, "high");
    assert.equal(created.createdAt, created.updatedAt);
    assert.deepEqual(store.get(created.id), created);
    assert.equal(store.list().length, 1);

    const updated = store.update(created.id, { name: "新名字", effort: null });
    assert.equal(updated.name, "新名字");
    assert.equal(updated.effort, undefined);
    // 没给的字段保持原值。
    assert.equal(updated.instructions, "先读 diff，再给出意见");
    assert.equal(updated.providerId, "p1");
    assert.equal(updated.createdAt, created.createdAt);

    assert.equal(store.remove(created.id), true);
    assert.equal(store.remove(created.id), false);
    assert.equal(store.get(created.id), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("字段校验：长度、必填、effort、模型依赖接口", () => {
  const dir = tmpDir();
  try {
    const store = new AgentStore(dir);
    const ok = { name: "a", instructions: "x" };
    assertBadRequest(() => store.create({ ...ok, name: "" }), /名称/);
    assertBadRequest(() => store.create({ ...ok, name: "   " }), /名称/);
    assertBadRequest(() => store.create({ ...ok, name: "长".repeat(65) }), /名称/);
    assert.equal(store.create({ ...ok, name: "长".repeat(64) }).name.length, 64);
    assertBadRequest(() => store.create({ ...ok, instructions: "" }), /指令/);
    assertBadRequest(() => store.create({ ...ok, instructions: "x".repeat(8001) }), /指令/);
    assert.ok(store.create({ ...ok, instructions: "x".repeat(8000) }));
    assertBadRequest(() => store.create({ ...ok, description: "d".repeat(501) }), /描述/);
    assert.ok(store.create({ ...ok, description: "d".repeat(500) }));
    assertBadRequest(() => store.create({ ...ok, effort: "turbo" }), /effort/);
    assertBadRequest(() => store.create({ ...ok, name: 5 }), /名称/);
    assertBadRequest(() => store.create({ ...ok, providerId: 5 }), /providerId/);
    assertBadRequest(() => store.create({ ...ok, providerId: "a\nb" }), /不允许/);
    assertBadRequest(() => store.create({ ...ok, model: "m1" }), /接口/);
    // 校验失败不应留下任何条目：只有上面三个边界值合法的条目被保存。
    assert.equal(store.list().length, 3);
    // 空串/null 的可选字段等同于没有。
    const blank = store.create({ ...ok, description: "", providerId: null, effort: "" });
    assert.equal(blank.description, undefined);
    assert.equal(blank.providerId, undefined);
    assert.equal(blank.effort, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("provider/model 只做格式校验：不存在的接口名也能保存", () => {
  const dir = tmpDir();
  try {
    const store = new AgentStore(dir);
    const agent = store.create({
      name: "a",
      instructions: "x",
      providerId: "removed-later",
      model: "whatever",
    });
    assert.equal(agent.providerId, "removed-later");
    assert.equal(agent.model, "whatever");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("更新时合并后整体校验：换接口但保留旧模型前先清除模型才合法", () => {
  const dir = tmpDir();
  try {
    const store = new AgentStore(dir);
    const agent = store.create({ name: "a", instructions: "x", providerId: "p1", model: "m1" });
    // 清掉接口却留着模型：不允许。
    assertBadRequest(() => store.update(agent.id, { providerId: null }), /接口/);
    assert.equal(store.get(agent.id)?.providerId, "p1");
    const cleared = store.update(agent.id, { providerId: null, model: null });
    assert.equal(cleared.providerId, undefined);
    assert.equal(cleared.model, undefined);
    assert.throws(() => store.update("missing", { name: "x" }), (error) => {
      assert.ok(error instanceof AgentError);
      assert.equal(error.status, 404);
      return true;
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("最多 100 个 agent", () => {
  const dir = tmpDir();
  try {
    const store = new AgentStore(dir);
    for (let i = 0; i < 100; i += 1) store.create({ name: `a${i}`, instructions: "x" });
    assertBadRequest(() => store.create({ name: "overflow", instructions: "x" }), /100/);
    assert.equal(store.list().length, 100);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("持久化：重新加载后内容一致，文件权限 0600", () => {
  const dir = tmpDir();
  try {
    const first = new AgentStore(dir);
    const a = first.create({ name: "a", instructions: "x", effort: "low" });
    const b = first.create({ name: "b", instructions: "y", description: "d" });
    const file = path.join(dir, "agents.json");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
    const second = new AgentStore(dir);
    assert.deepEqual(second.list(), first.list());
    assert.deepEqual(second.get(a.id), a);
    assert.deepEqual(second.get(b.id), b);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("加载时跳过损坏条目并告警，整份文件损坏则抛错", () => {
  const dir = tmpDir();
  const warnings: string[] = [];
  const original = console.warn;
  try {
    const source = new AgentStore(dir);
    const good = source.create({ name: "好的", instructions: "秘密指令内容" });
    const file = path.join(dir, "agents.json");
    fs.writeFileSync(file, JSON.stringify([
      good,
      null,
      "字符串",
      { id: "no-name", instructions: "x", createdAt: good.createdAt, updatedAt: good.updatedAt },
      { ...good, id: "bad-time", createdAt: "not a date" },
      { ...good, id: "bad-effort", effort: "turbo" },
    ]));
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    const store = new AgentStore(dir);
    console.warn = original;
    assert.deepEqual(store.list().map((agent) => agent.id), [good.id]);
    assert.equal(warnings.length, 5);
    // 告警里不能带用户写的指令内容。
    assert.ok(warnings.every((line) => !line.includes("秘密指令内容")));

    fs.writeFileSync(file, "{not json");
    assert.throws(() => new AgentStore(dir), /无法读取/);
    fs.writeFileSync(file, JSON.stringify({ not: "array" }));
    assert.throws(() => new AgentStore(dir), /无法读取/);
  } finally {
    console.warn = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("version 在每次成功的增删改后递增，失败时不变", () => {
  const dir = tmpDir();
  try {
    const store = new AgentStore(dir);
    assert.equal(store.version(), 0);
    const agent = store.create({ name: "a", instructions: "x" });
    assert.equal(store.version(), 1);
    store.update(agent.id, { name: "b" });
    assert.equal(store.version(), 2);
    assert.throws(() => store.update(agent.id, { name: "" }));
    assert.throws(() => store.create({ name: "", instructions: "x" }));
    assert.equal(store.remove("missing"), false);
    assert.equal(store.version(), 2);
    store.remove(agent.id);
    assert.equal(store.version(), 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("落盘失败时回滚内存且版本不变", () => {
  const dir = tmpDir();
  try {
    const store = new AgentStore(dir);
    const agent = store.create({ name: "a", instructions: "x" });
    // 把目标路径换成目录，让 rename 覆盖失败。
    const file = path.join(dir, "agents.json");
    fs.rmSync(file);
    fs.mkdirSync(file);
    assert.throws(() => store.create({ name: "b", instructions: "y" }));
    assert.throws(() => store.update(agent.id, { name: "c" }));
    assert.throws(() => store.remove(agent.id));
    assert.equal(store.version(), 1);
    assert.deepEqual(store.list().map((item) => item.name), ["a"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("提示注入文本：格式、无描述、已删除、未选 agent", () => {
  const dir = tmpDir();
  try {
    const store = new AgentStore(dir);
    const context = createAgentPromptContext(store);
    const withDesc = store.create({ name: "评审员", description: "只做评审", instructions: "先读 diff" });
    const noDesc = store.create({ name: "写手", instructions: "写文档" });
    assert.equal(
      context.text(session(withDesc.id)),
      "## Agent 档案：评审员\n只做评审\n\n先读 diff",
    );
    assert.equal(formatAgentPrompt(noDesc), "## Agent 档案：写手\n\n写文档");
    assert.equal(context.text(session()), undefined);
    const before = context.version();
    store.remove(withDesc.id);
    assert.equal(context.text(session(withDesc.id)), undefined);
    assert.ok(context.version() > before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
