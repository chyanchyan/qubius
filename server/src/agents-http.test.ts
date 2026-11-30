import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentStore } from "./agents.js";
import type { AppConfig } from "./config.js";
import { createAppServer } from "./http.js";
import { Runtime } from "./runtime.js";
import type { StoredSettings } from "./settings.js";
import { Store } from "./store.js";
import type { Effort } from "./types.js";

interface Harness {
  url: string;
  dataDir: string;
  close: () => Promise<void>;
}

async function startHarness(withAgents = true): Promise<Harness> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rc-agents-http-"));
  const dataDir = path.join(base, "data");
  const projectPath = path.join(base, "project");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projectPath, { recursive: true });
  const config: AppConfig = {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    maxConcurrent: 1,
    configDir: base,
    role: "primary",
    projects: [{ id: "p1", name: "隔离", path: projectPath, permission: "acceptEdits", isolated: true }],
  };
  const settings = {
    current: {
      effort: "high" as Effort,
      providers: [
        {
          id: "prov1",
          name: "接口一",
          baseUrl: "http://127.0.0.1:9",
          apiKey: "sk-integration-secret",
          models: ["model-x", "model-y"],
        },
        {
          id: "prov2",
          name: "接口二",
          baseUrl: "http://127.0.0.1:9",
          apiKey: "sk-integration-secret",
          models: ["model-z"],
        },
      ],
      maxConcurrent: 4,
    } satisfies StoredSettings,
  };
  const store = new Store(dataDir);
  const runtime = new Runtime(store, {
    maxConcurrent: config.maxConcurrent,
    fake: true,
    credential: () => ({ apiKey: "sk-integration-secret", baseUrl: "http://127.0.0.1:9" }),
    permission: () => "acceptEdits",
    secrets: () => ["sk-integration-secret"],
  });
  const server = createAppServer({
    config,
    store,
    runtime,
    webDist: path.join(base, "web"),
    settings,
    permissions: { current: {} },
    repoRoot: base,
    ...(withAgents ? { agents: new AgentStore(dataDir) } : {}),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    dataDir,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await runtime.shutdown().catch(() => undefined);
      await store.flush().catch(() => undefined);
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}

async function call<T = Record<string, unknown>>(
  harness: Harness,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const response = await fetch(`${harness.url}${pathname}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) as T : {} as T };
}

interface AgentBody {
  agent: {
    id: string;
    name: string;
    description?: string;
    instructions: string;
    providerId?: string;
    model?: string;
    effort?: string;
  };
}

interface SessionBody {
  session: {
    id: string;
    agentId?: string;
    agentName?: string;
    providerId: string;
    model: string;
    effort: string;
  };
}

test("agent 档案 CRUD：创建 201、读取、更新、删除，找不到 404", async () => {
  const harness = await startHarness();
  try {
    const empty = await call<{ agents: unknown[] }>(harness, "GET", "/api/agents");
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.data.agents, []);

    const created = await call<AgentBody>(harness, "POST", "/api/agents", {
      name: "评审员",
      description: "只做评审",
      instructions: "先读 diff",
      providerId: "prov1",
      model: "model-y",
      effort: "low",
    });
    assert.equal(created.status, 201);
    const id = created.data.agent.id;
    assert.equal(created.data.agent.name, "评审员");

    const list = await call<{ agents: Array<{ id: string }> }>(harness, "GET", "/api/agents");
    assert.deepEqual(list.data.agents.map((item) => item.id), [id]);
    const one = await call<AgentBody>(harness, "GET", `/api/agents/${id}`);
    assert.equal(one.status, 200);
    assert.equal(one.data.agent.instructions, "先读 diff");

    const patched = await call<AgentBody>(harness, "PATCH", `/api/agents/${id}`, {
      name: "新名字",
      effort: null,
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.data.agent.name, "新名字");
    assert.equal(patched.data.agent.effort, undefined);
    assert.equal(patched.data.agent.model, "model-y");

    const removed = await call(harness, "DELETE", `/api/agents/${id}`);
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.data, { ok: true });
    assert.equal((await call(harness, "GET", `/api/agents/${id}`)).status, 404);
    assert.equal((await call(harness, "PATCH", `/api/agents/${id}`, { name: "x" })).status, 404);
    assert.equal((await call(harness, "DELETE", `/api/agents/${id}`)).status, 404);
    assert.equal((await call(harness, "GET", "/api/agents/nope")).status, 404);
  } finally {
    await harness.close();
  }
});

test("agent 档案参数错误返回 400，且错误信息不暴露文件路径", async () => {
  const harness = await startHarness();
  try {
    const bad: unknown[] = [
      {},
      { name: "a" },
      { name: "", instructions: "x" },
      { name: "a", instructions: "x", effort: "turbo" },
      { name: "a", instructions: "x".repeat(8001) },
      { name: "a", instructions: "x", model: "m" },
      [],
      "text",
    ];
    for (const body of bad) {
      const result = await call<{ error: string }>(harness, "POST", "/api/agents", body);
      assert.equal(result.status, 400, JSON.stringify(body).slice(0, 60));
      assert.ok(!result.data.error.includes(harness.dataDir));
      assert.ok(!result.data.error.includes("agents.json"));
    }
    const created = await call<AgentBody>(harness, "POST", "/api/agents", { name: "a", instructions: "x" });
    const patch = await call<{ error: string }>(
      harness,
      "PATCH",
      `/api/agents/${created.data.agent.id}`,
      { instructions: "" },
    );
    assert.equal(patch.status, 400);
    const unchanged = await call<AgentBody>(harness, "GET", `/api/agents/${created.data.agent.id}`);
    assert.equal(unchanged.data.agent.instructions, "x");
    assert.equal((await call(harness, "PUT", "/api/agents")).status, 405);
  } finally {
    await harness.close();
  }
});

test("没有注入 AgentStore 时 /api/agents 返回 503", async () => {
  const harness = await startHarness(false);
  try {
    assert.equal((await call(harness, "GET", "/api/agents")).status, 503);
  } finally {
    await harness.close();
  }
});

test("createSession 带 agentId：保存 agentId/agentName，并用 agent 默认配置回退", async () => {
  const harness = await startHarness();
  try {
    const agent = (await call<AgentBody>(harness, "POST", "/api/agents", {
      name: "评审员",
      instructions: "先读 diff",
      providerId: "prov2",
      model: "model-z",
      effort: "low",
    })).data.agent;

    // 请求只给 agentId 和提示：provider/model/effort 都来自 agent。
    const created = await call<SessionBody>(harness, "POST", "/api/projects/p1/sessions", {
      prompt: "开始",
      agentId: agent.id,
    });
    assert.equal(created.status, 201);
    assert.equal(created.data.session.agentId, agent.id);
    assert.equal(created.data.session.agentName, "评审员");
    assert.equal(created.data.session.providerId, "prov2");
    assert.equal(created.data.session.model, "model-z");
    assert.equal(created.data.session.effort, "low");

    // 会话列表/详情也带这两个字段。
    const detail = await call<SessionBody>(harness, "GET", `/api/sessions/${created.data.session.id}`);
    assert.equal(detail.data.session.agentId, agent.id);
    assert.equal(detail.data.session.agentName, "评审员");

    // 请求显式给的配置优先于 agent 默认值。
    const explicit = await call<SessionBody>(harness, "POST", "/api/projects/p1/sessions", {
      prompt: "显式配置",
      agentId: agent.id,
      providerId: "prov1",
      model: "model-x",
      effort: "max",
    });
    assert.equal(explicit.status, 201);
    assert.equal(explicit.data.session.providerId, "prov1");
    assert.equal(explicit.data.session.model, "model-x");
    assert.equal(explicit.data.session.effort, "max");
    assert.equal(explicit.data.session.agentId, agent.id);

    // 普通会话没有 agent 字段。
    const plain = await call<SessionBody>(harness, "POST", "/api/projects/p1/sessions", {
      prompt: "普通",
      providerId: "prov1",
      model: "model-x",
    });
    assert.equal(plain.status, 201);
    assert.equal(plain.data.session.agentId, undefined);
    assert.equal(plain.data.session.agentName, undefined);
  } finally {
    await harness.close();
  }
});

test("createSession 的 agentId 非法或 agent 默认接口已不存在时返回 400", async () => {
  const harness = await startHarness();
  try {
    const base = { prompt: "开始", providerId: "prov1", model: "model-x" };
    const missing = await call(harness, "POST", "/api/projects/p1/sessions", { ...base, agentId: "nope" });
    assert.equal(missing.status, 400);
    const wrongType = await call(harness, "POST", "/api/projects/p1/sessions", { ...base, agentId: 5 });
    assert.equal(wrongType.status, 400);

    // provider/model 只在保存时做格式校验，新建会话时才检查是否存在。
    const stale = (await call<AgentBody>(harness, "POST", "/api/agents", {
      name: "过期",
      instructions: "x",
      providerId: "gone",
      model: "m",
    })).data.agent;
    const onlyAgent = await call(harness, "POST", "/api/projects/p1/sessions", {
      prompt: "开始",
      agentId: stale.id,
    });
    assert.equal(onlyAgent.status, 400);
    // 请求显式给了有效配置时仍可创建。
    const overridden = await call<SessionBody>(harness, "POST", "/api/projects/p1/sessions", {
      ...base,
      agentId: stale.id,
    });
    assert.equal(overridden.status, 201);
  } finally {
    await harness.close();
  }
});

test("agent 被删除后已有会话仍可读取，只保留名称快照", async () => {
  const harness = await startHarness();
  try {
    const agent = (await call<AgentBody>(harness, "POST", "/api/agents", {
      name: "临时",
      instructions: "x",
      providerId: "prov1",
      model: "model-x",
    })).data.agent;
    const created = await call<SessionBody>(harness, "POST", "/api/projects/p1/sessions", {
      prompt: "开始",
      agentId: agent.id,
    });
    assert.equal(created.status, 201);
    await call(harness, "DELETE", `/api/agents/${agent.id}`);
    const detail = await call<SessionBody>(harness, "GET", `/api/sessions/${created.data.session.id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.data.session.agentName, "临时");
  } finally {
    await harness.close();
  }
});
