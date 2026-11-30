import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_LIMITS, type AppConfig } from "./config.js";
import type { Discussant } from "./discussion.js";
import { createAppServer } from "./http.js";
import { Runtime } from "./runtime.js";
import { tryLockSession, unlockSession } from "./session-lock.js";
import type { StoredSettings } from "./settings.js";
import { Store, type CreateSessionInput } from "./store.js";

interface Harness {
  url: string;
  store: Store;
  close: () => Promise<void>;
}

async function startHarness(options: { discussant?: Discussant } = {}): Promise<Harness> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rc-discussion-http-"));
  const dataDir = path.join(base, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const config: AppConfig = {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    maxConcurrent: 2,
    configDir: base,
    role: "primary",
    projects: [],
    limits: { ...DEFAULT_LIMITS },
  };
  const store = new Store(dataDir);
  const settings = {
    current: {
      effort: "high",
      providers: [{
        id: "prov1",
        name: "测试接口",
        baseUrl: "http://localhost",
        apiKey: "test-key",
        models: ["m1", "m2"],
      }],
      maxConcurrent: 2,
    } satisfies StoredSettings,
  };
  const runtime = new Runtime(store, {
    maxConcurrent: 2,
    fake: true,
    credential: () => ({ apiKey: "test-key", baseUrl: "http://localhost" }),
    permission: () => "default",
    secrets: () => [],
    ...(options.discussant ? { discussant: options.discussant } : {}),
  });
  const server = createAppServer({
    config,
    store,
    runtime,
    webDist: path.join(base, "web"),
    settings,
    permissions: { current: {} },
    repoRoot: base,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    store,
    close: async () => {
      const closing = new Promise<void>((resolve) => server.close(() => resolve()));
      (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      await closing;
      await runtime.shutdown().catch(() => undefined);
      await store.flush().catch(() => undefined);
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}

function createDiscussionSession(store: Store, workflow: "discuss" | "dis-prl" = "discuss"): string {
  const id = randomUUID();
  const input: CreateSessionInput = {
    id,
    projectId: "p1",
    projectPath: "/tmp/project",
    title: "讨论会话",
    providerId: "prov1",
    providerName: "测试接口",
    model: "m1",
    effort: "high",
    cwd: "/tmp/project",
    git: false,
    prompt: "给出一个缓存方案",
    workflow,
  };
  store.create(input);
  store.prepareDiscussion(id, undefined, workflow);
  return id;
}

function waitUntil(condition: () => boolean, timeout = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (condition()) {
        resolve();
        return;
      }
      if (Date.now() - start > timeout) {
        reject(new Error("等待条件超时"));
        return;
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

const participants = [
  { name: "甲", providerId: "prov1", model: "m1", effort: "high" },
  { name: "乙", providerId: "prov1", model: "m2", effort: "low" },
];

test("讨论接口：校验参与者并启动一轮讨论", async () => {
  const harness = await startHarness();
  try {
    const id = createDiscussionSession(harness.store);
    const bad = await fetch(`${harness.url}/api/sessions/${id}/discussion/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ participants: [] }),
    });
    assert.equal(bad.status, 400);

    const started = await fetch(`${harness.url}/api/sessions/${id}/discussion/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ participants }),
    });
    assert.equal(started.status, 200);
    const body = await started.json() as { session: { discussion?: { phase: string; participants: unknown[] } } };
    assert.equal(body.session.discussion?.participants.length, 2);

    await waitUntil(() => harness.store.require(id).discussion?.phase === "completed");
    const session = harness.store.require(id);
    assert.equal(session.phase, "completed");
    assert.equal(session.discussion?.agreed, true);
    const final = [...session.messages].reverse().find((item) => item.discussion);
    assert.equal(final?.discussion?.kind, "final");
    assert.equal(final?.speaker, "甲");
  } finally {
    await harness.close();
  }
});

test("并行讨论接口：dis-prl 会话拆分后执行子讨论和集成", async () => {
  const harness = await startHarness();
  try {
    const id = createDiscussionSession(harness.store, "dis-prl");
    const started = await fetch(`${harness.url}/api/sessions/${id}/discussion/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ participants }),
    });
    assert.equal(started.status, 200);
    await waitUntil(() => harness.store.require(id).discussion?.phase === "completed");
    const session = harness.store.require(id);
    assert.equal(session.workflow?.skill, "dis-prl");
    assert.equal(session.discussion?.strategy, "parallel");
    assert.deepEqual(session.discussion?.subtasks?.map((item) => item.phase), ["completed", "completed"]);
    const kinds = session.messages.filter((item) => item.discussion).map((item) => item.discussion?.kind);
    assert.equal(kinds[0], "decompose");
    assert.equal(kinds.filter((kind) => kind === "decompose").length, 1);
    assert.ok(kinds.includes("final"));
  } finally {
    await harness.close();
  }
});

test("讨论接口：上一轮结束后空闲 query 仍占用时也能开始", async () => {
  const harness = await startHarness();
  try {
    const id = randomUUID();
    harness.store.create({
      id,
      projectId: "p1",
      projectPath: "/tmp/project",
      title: "普通会话",
      providerId: "prov1",
      providerName: "测试接口",
      model: "m1",
      effort: "high",
      cwd: "/tmp/project",
      git: false,
      prompt: "先跑一轮普通对话",
    });
    const sent = await fetch(`${harness.url}/api/sessions/${id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "先跑一轮普通对话" }),
    });
    assert.equal(sent.status, 200);
    // 一轮跑完后 streaming-input query 仍开着，会话进入讨论配置阶段。
    await waitUntil(() => harness.store.require(id).phase === "completed");
    const prepared = await fetch(`${harness.url}/api/sessions/${id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "讨论这个方案", workflow: "discuss" }),
    });
    assert.equal(prepared.status, 200);
    assert.equal(harness.store.require(id).discussion?.phase, "setup");

    const started = await fetch(`${harness.url}/api/sessions/${id}/discussion/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ participants }),
    });
    assert.equal(started.status, 200);
    await waitUntil(() => harness.store.require(id).discussion?.phase === "completed");
    assert.equal(harness.store.require(id).discussion?.agreed, true);
  } finally {
    await harness.close();
  }
});

function fakeDiscussionReply(kind: string, name: string): string {
  switch (kind) {
    case "decompose":
      return `["子任务一","子任务二"]`;
    case "review":
      return "审阅意见：当前方案可以执行，没有发现阻塞性问题。\n\n裁定：一致";
    case "final":
      return `最终结论：${name} 整合讨论结果后给出最终答复。`;
    case "rebuttal":
      return `${name} 采纳了审阅意见并修订了方案。`;
    default:
      return `${name} 的回答：针对讨论主题给出方案。`;
  }
}

test("讨论接口：讨论进行中再发消息返回 409", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  // 用可阻塞的替身把讨论停在「进行中」，避免假实现瞬间跑完导致竞态。
  const discussant: Discussant = async (request) => {
    await gate;
    return { text: fakeDiscussionReply(request.kind, request.participant.name) };
  };
  const harness = await startHarness({ discussant });
  let sessionId: string | undefined;
  try {
    const id = createDiscussionSession(harness.store);
    sessionId = id;
    const started = await fetch(`${harness.url}/api/sessions/${id}/discussion/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ participants }),
    });
    assert.equal(started.status, 200);
    assert.equal(harness.store.require(id).discussion?.phase, "running");
    const before = harness.store.require(id).messages.length;

    const sent = await fetch(`${harness.url}/api/sessions/${id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "讨论中插话", workflow: "discuss" }),
    });
    assert.equal(sent.status, 409);
    assert.equal(harness.store.require(id).messages.length, before);
  } finally {
    release();
    if (sessionId) {
      const doneId = sessionId;
      await waitUntil(() => harness.store.require(doneId).discussion?.phase === "completed").catch(() => undefined);
    }
    await harness.close();
  }
});

test("讨论接口：后台任务运行时发讨论消息被拒", async () => {
  const harness = await startHarness();
  try {
    const id = createDiscussionSession(harness.store);
    const started = await fetch(`${harness.url}/api/sessions/${id}/discussion/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ participants }),
    });
    assert.equal(started.status, 200);
    await waitUntil(() => harness.store.require(id).discussion?.phase === "completed");
    harness.store.apply(id, {
      type: "system",
      subtype: "task_started",
      uuid: "bg-1",
      task_id: "shell-1",
      task_type: "local_bash",
      description: "下载模型",
      timestamp: new Date().toISOString(),
    });
    const before = harness.store.require(id).messages.length;

    // 有运行中的后台任务时不能再发讨论消息改写主题进入配置阶段。
    const sent = await fetch(`${harness.url}/api/sessions/${id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "再讨论一轮", workflow: "discuss" }),
    });
    assert.equal(sent.status, 409);
    assert.equal(harness.store.require(id).messages.length, before);
    assert.equal(harness.store.require(id).discussion?.phase, "completed");

    // 点开始同样被后台任务挡住，且不能把仍在跑的后台任务收成 stopped。
    const start = await fetch(`${harness.url}/api/sessions/${id}/discussion/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ participants }),
    });
    assert.equal(start.status, 409);
    assert.equal(harness.store.require(id).backgroundTasks?.[0]?.status, "running");
  } finally {
    await harness.close();
  }
});

test("讨论接口：会话排队时发讨论消息被拒", async () => {
  const harness = await startHarness();
  try {
    const id = createDiscussionSession(harness.store);
    const started = await fetch(`${harness.url}/api/sessions/${id}/discussion/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ participants }),
    });
    assert.equal(started.status, 200);
    await waitUntil(() => harness.store.require(id).discussion?.phase === "completed");
    harness.store.markQueued(id);
    assert.equal(harness.store.require(id).phase, "queued");
    const before = harness.store.require(id).messages.length;

    const sent = await fetch(`${harness.url}/api/sessions/${id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "排队时再讨论", workflow: "discuss" }),
    });
    assert.equal(sent.status, 409);
    assert.equal(harness.store.require(id).messages.length, before);
  } finally {
    await harness.close();
  }
});

test("讨论接口：启动讨论期间占锁，结束后释放", async () => {
  const harness = await startHarness();
  try {
    const id = createDiscussionSession(harness.store);
    const started = await fetch(`${harness.url}/api/sessions/${id}/discussion/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ participants }),
    });
    assert.equal(started.status, 200);
    // startDiscussion 已经返回，锁必须在 finally 里释放，不能长期挡住归档/删除。
    assert.equal(tryLockSession(id), true);
    unlockSession(id);

    await waitUntil(() => harness.store.require(id).discussion?.phase === "completed");
    // 锁没有残留时，同一会话可以再次开始一轮讨论。
    const again = await fetch(`${harness.url}/api/sessions/${id}/discussion/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ participants }),
    });
    assert.equal(again.status, 200);
    await waitUntil(() => harness.store.require(id).discussion?.phase === "completed");
  } finally {
    await harness.close();
  }
});

test("讨论接口：普通会话不用先发讨论消息也能直接开始", async () => {
  const harness = await startHarness();
  try {
    const id = randomUUID();
    harness.store.create({
      id,
      projectId: "p1",
      projectPath: "/tmp/project",
      title: "普通会话",
      providerId: "prov1",
      providerName: "测试接口",
      model: "m1",
      effort: "high",
      cwd: "/tmp/project",
      git: false,
      prompt: "讨论这个话题",
      sdkUuid: randomUUID(),
    });
    await fetch(`${harness.url}/api/sessions/${id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "讨论这个话题" }),
    });
    await waitUntil(() => harness.store.require(id).phase === "completed");
    // 会话没有 discussion 状态，也从未在讨论模式下发过消息。
    assert.equal(harness.store.require(id).discussion, undefined);
    const started = await fetch(`${harness.url}/api/sessions/${id}/discussion/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ participants }),
    });
    assert.equal(started.status, 200);
    await waitUntil(() => harness.store.require(id).discussion?.phase === "completed");
    assert.equal(harness.store.require(id).discussion?.agreed, true);
    assert.equal(harness.store.require(id).workflow?.skill, "discuss");
  } finally {
    await harness.close();
  }
});

test("讨论接口：发送讨论消息不会自动开始", async () => {
  const harness = await startHarness();
  try {
    const id = createDiscussionSession(harness.store);
    // 先跑一轮，让参与者落库。
    await fetch(`${harness.url}/api/sessions/${id}/discussion/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ participants }),
    });
    await waitUntil(() => harness.store.require(id).discussion?.phase === "completed");

    const sent = await fetch(`${harness.url}/api/sessions/${id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "再来一轮", workflow: "discuss" }),
    });
    assert.equal(sent.status, 200);
    const session = harness.store.require(id);
    assert.equal(session.discussion?.phase, "setup");
    assert.equal(session.discussion?.participants.length, participants.length);
    assert.equal(session.phase, "setup");
  } finally {
    await harness.close();
  }
});

test("讨论触发消息带截断点，可以回滚但不能回滚代码", async () => {
  const harness = await startHarness();
  try {
    const id = randomUUID();
    harness.store.create({
      id,
      projectId: "p1",
      projectPath: "/tmp/project",
      title: "普通会话",
      providerId: "prov1",
      providerName: "测试接口",
      model: "m1",
      effort: "high",
      cwd: "/tmp/project",
      git: false,
      prompt: "先跑一轮普通对话",
      sdkUuid: randomUUID(),
    });
    await fetch(`${harness.url}/api/sessions/${id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "先跑一轮普通对话" }),
    });
    await waitUntil(() => harness.store.require(id).phase === "completed");
    const sent = await fetch(`${harness.url}/api/sessions/${id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "讨论这个方案", workflow: "discuss" }),
    });
    assert.equal(sent.status, 200);
    const target = [...harness.store.require(id).messages].reverse()
      .find((item) => item.role === "user" && item.text === "讨论这个方案");
    assert.ok(target);
    assert.equal(target.local, true);
    assert.ok(target.sdkUuid);
    assert.ok(target.forkPoint);

    // 代码回滚需要 SDK transcript 里的检查点，这类消息只能回滚对话。
    const withFiles = await fetch(`${harness.url}/api/sessions/${id}/rewind`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messageId: target.id, files: true }),
    });
    assert.equal(withFiles.status, 409);

    const rewound = await fetch(`${harness.url}/api/sessions/${id}/rewind`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messageId: target.id }),
    });
    assert.equal(rewound.status, 200);
    assert.equal(harness.store.require(id).messages.some((item) => item.id === target.id), false);
  } finally {
    await harness.close();
  }
});

test("讨论停在配置阶段时改发普通消息会清掉讨论", async () => {
  const harness = await startHarness();
  try {
    const id = randomUUID();
    harness.store.create({
      id,
      projectId: "p1",
      projectPath: "/tmp/project",
      title: "普通会话",
      providerId: "prov1",
      providerName: "测试接口",
      model: "m1",
      effort: "high",
      cwd: "/tmp/project",
      git: false,
      prompt: "先跑一轮普通对话",
      sdkUuid: randomUUID(),
    });
    await fetch(`${harness.url}/api/sessions/${id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "先跑一轮普通对话" }),
    });
    await waitUntil(() => harness.store.require(id).phase === "completed");
    await fetch(`${harness.url}/api/sessions/${id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "讨论这个方案", workflow: "discuss" }),
    });
    assert.equal(harness.store.require(id).discussion?.phase, "setup");

    const normal = await fetch(`${harness.url}/api/sessions/${id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "改回普通对话" }),
    });
    assert.equal(normal.status, 200);
    await waitUntil(() => harness.store.require(id).phase === "completed");
    const session = harness.store.require(id);
    assert.equal(session.discussion, undefined);
    assert.equal(session.workflow?.skill, undefined);
  } finally {
    await harness.close();
  }
});

test("讨论接口：轮数上限可配置且有范围校验", async () => {
  const harness = await startHarness();
  try {
    const id = createDiscussionSession(harness.store);
    for (const bad of [0, 11, 2.5, "3"]) {
      const response = await fetch(`${harness.url}/api/sessions/${id}/discussion/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ participants, maxRounds: bad }),
      });
      assert.equal(response.status, 400, `maxRounds=${String(bad)} 应该被拒绝`);
    }

    const started = await fetch(`${harness.url}/api/sessions/${id}/discussion/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ participants, maxRounds: 5 }),
    });
    assert.equal(started.status, 200);
    assert.equal(harness.store.require(id).discussion?.maxRounds, 5);
    await waitUntil(() => harness.store.require(id).discussion?.phase === "completed");
  } finally {
    await harness.close();
  }
});

test("讨论接口：不存在的接口/模型被拒绝", async () => {
  const harness = await startHarness();
  try {
    const id = createDiscussionSession(harness.store);
    const response = await fetch(`${harness.url}/api/sessions/${id}/discussion/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        participants: [{ name: "甲", providerId: "prov1", model: "missing", effort: "high" }],
      }),
    });
    assert.equal(response.status, 400);
    const missing = await fetch(`${harness.url}/api/sessions/${id}/discussion/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        participants: [{ name: "甲", providerId: "nope", model: "m1", effort: "high" }],
      }),
    });
    assert.equal(missing.status, 400);
  } finally {
    await harness.close();
  }
});
