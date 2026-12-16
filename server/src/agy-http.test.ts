import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AgyLoginManager } from "./agy-login.js";
import { BatchWatchManager, BatchWatchStore } from "./batch-watch.js";
import type { CursorLoginManager } from "./cursor-login.js";
import { DEFAULT_LIMITS, type AppConfig } from "./config.js";
import { createAppServer } from "./http.js";
import { Runtime } from "./runtime.js";
import { ScheduleStore } from "./schedules.js";
import type { StoredSettings } from "./settings.js";
import { Store } from "./store.js";

interface Harness {
  url: string;
  close: () => Promise<void>;
}

async function startHarness(
  agyLogin?: AgyLoginManager,
  cursorLogin?: CursorLoginManager,
): Promise<Harness> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rc-agy-http-"));
  const dataDir = path.join(base, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const projectPath = path.join(base, "project");
  fs.mkdirSync(projectPath, { recursive: true });
  const config: AppConfig = {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    maxConcurrent: 2,
    configDir: base,
    role: "primary",
    projects: [{
      id: "p1",
      name: "项目",
      path: projectPath,
      permission: "default",
      isolated: true,
    }],
    limits: { ...DEFAULT_LIMITS },
  };
  const store = new Store(dataDir);
  const settings = {
    current: {
      effort: "high",
      providers: [
        { id: "agy1", name: "Antigravity", kind: "agy" as const, baseUrl: "", apiKey: "", models: ["antigravity-pro"] },
        { id: "cursor1", name: "Cursor", kind: "cursor" as const, baseUrl: "", apiKey: "", models: ["gpt-5"] },
        { id: "anthropic1", name: "官方", kind: "anthropic" as const, baseUrl: "https://api.anthropic.com", apiKey: "sk", models: ["sonnet"] },
      ],
      maxConcurrent: 2,
    } satisfies StoredSettings,
  };
  const runtime = new Runtime(store, {
    maxConcurrent: 2,
    fake: true,
    credential: () => ({ apiKey: "sk", baseUrl: "https://api.anthropic.com" }),
    permission: () => "default",
    secrets: () => [],
  });
  const batchWatches = new BatchWatchManager({
    config,
    store,
    runtime,
    settings,
    watchStore: new BatchWatchStore(dataDir),
    createReviewSession: async () => ({ id: "review" }),
  });
  const server = createAppServer({
    config,
    store,
    runtime,
    webDist: path.join(base, "web"),
    settings,
    permissions: { current: {} },
    repoRoot: base,
    schedules: new ScheduleStore(dataDir),
    batchWatches,
    ...(agyLogin ? { agyLogin } : {}),
    ...(cursorLogin ? { cursorLogin } : {}),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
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

function post(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("agy 登录接口：start/complete/cancel 路由", async () => {
  const calls: string[] = [];
  const fake = {
    start: async () => ({ id: "login-1", url: "https://accounts.google.com/auth?x=1" }),
    complete: async (id: string, code: string) => {
      calls.push(`${id}:${code}`);
      return { ok: true, detail: "登录成功" };
    },
    cancel: async (id: string) => {
      calls.push(`cancel:${id}`);
    },
  } as unknown as AgyLoginManager;
  const harness = await startHarness(fake);
  try {
    const started = await post(`${harness.url}/api/settings/agy-login`, {});
    assert.equal(started.status, 200);
    assert.deepEqual(await started.json(), {
      id: "login-1",
      url: "https://accounts.google.com/auth?x=1",
    });

    const completed = await post(`${harness.url}/api/settings/agy-login/complete`, {
      id: "login-1",
      code: "abc",
    });
    assert.equal(completed.status, 200);
    assert.deepEqual(await completed.json(), { ok: true, detail: "登录成功" });

    const cancelled = await post(`${harness.url}/api/settings/agy-login/cancel`, { id: "login-1" });
    assert.equal(cancelled.status, 200);
    assert.deepEqual(calls, ["login-1:abc", "cancel:login-1"]);
  } finally {
    await harness.close();
  }
});

test("cursor 登录接口：start/status/cancel 路由", async () => {
  const calls: string[] = [];
  const fake = {
    start: async () => ({ id: "cursor-1", url: "https://cursor.com/loginDeepControl?challenge=x" }),
    status: (id: string) => {
      calls.push(`status:${id}`);
      return { status: "success" as const, detail: "登录成功" };
    },
    cancel: async (id: string) => {
      calls.push(`cancel:${id}`);
    },
  } as unknown as CursorLoginManager;
  const harness = await startHarness(undefined, fake);
  try {
    const started = await post(`${harness.url}/api/settings/cursor-login`, {});
    assert.equal(started.status, 200);
    assert.deepEqual(await started.json(), {
      id: "cursor-1",
      url: "https://cursor.com/loginDeepControl?challenge=x",
    });

    const status = await fetch(`${harness.url}/api/settings/cursor-login/status?id=cursor-1`);
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), { status: "success", detail: "登录成功" });

    const missing = await fetch(`${harness.url}/api/settings/cursor-login/status`);
    assert.equal(missing.status, 400);

    const missingCancel = await post(`${harness.url}/api/settings/cursor-login/cancel`, {});
    assert.equal(missingCancel.status, 400);

    const cancelled = await post(`${harness.url}/api/settings/cursor-login/cancel`, { id: "cursor-1" });
    assert.equal(cancelled.status, 200);
    assert.deepEqual(calls, ["status:cursor-1", "cancel:cursor-1"]);
  } finally {
    await harness.close();
  }
});

test("cursor 登录接口：未注入编排器时返回 503", async () => {
  const harness = await startHarness();
  try {
    const started = await post(`${harness.url}/api/settings/cursor-login`, {});
    assert.equal(started.status, 503);
  } finally {
    await harness.close();
  }
});

test("createSession：agy 可以作为主模型或执行模型，不强制搭配执行模型", async () => {
  const harness = await startHarness();
  try {
    const main = await post(`${harness.url}/api/projects/p1/sessions`, {
      prompt: "你好",
      providerId: "agy1",
      model: "antigravity-pro",
    });
    assert.equal(main.status, 201);
    const mainBody = await main.json() as {
      session: { model: string; executor?: { providerId: string; model: string } };
    };
    assert.equal(mainBody.session.model, "antigravity-pro");
    assert.equal(mainBody.session.executor, undefined);

    const asExecutor = await post(`${harness.url}/api/projects/p1/sessions`, {
      prompt: "你好",
      providerId: "anthropic1",
      model: "sonnet",
      executor: { providerId: "agy1", model: "antigravity-pro" },
    });
    assert.equal(asExecutor.status, 201);
    const executorBody = await asExecutor.json() as {
      session: { executor?: { providerId: string; model: string; providerName: string } };
    };
    assert.equal(executorBody.session.executor?.providerId, "agy1");
    assert.equal(executorBody.session.executor?.model, "antigravity-pro");
    assert.equal(executorBody.session.executor?.providerName, "Antigravity");

    // 也可以显式给 agy 主模型搭配另一个执行模型。
    const withExecutor = await post(`${harness.url}/api/projects/p1/sessions`, {
      prompt: "你好",
      providerId: "agy1",
      model: "antigravity-pro",
      executor: { providerId: "anthropic1", model: "sonnet" },
    });
    assert.equal(withExecutor.status, 201);
  } finally {
    await harness.close();
  }
});

test("createSession：cursor 作为普通模型不强制搭配执行模型", async () => {
  const harness = await startHarness();
  try {
    const accepted = await post(`${harness.url}/api/projects/p1/sessions`, {
      prompt: "你好",
      providerId: "cursor1",
      model: "gpt-5",
    });
    assert.equal(accepted.status, 201);
    const { session } = await accepted.json() as {
      session: { providerId: string; executor?: { providerId: string } };
    };
    assert.equal(session.providerId, "cursor1");
    assert.equal(session.executor, undefined);

    // 也可以显式选一个执行模型（包括 cursor 自己以外的接口）。
    const withExecutor = await post(`${harness.url}/api/projects/p1/sessions`, {
      prompt: "你好",
      providerId: "cursor1",
      model: "gpt-5",
      executor: { providerId: "anthropic1", model: "sonnet" },
    });
    assert.equal(withExecutor.status, 201);

    // cursor 没有 API key（走本机登录）也能当执行模型。
    const cursorExecutor = await post(`${harness.url}/api/projects/p1/sessions`, {
      prompt: "你好",
      providerId: "anthropic1",
      model: "sonnet",
      executor: { providerId: "cursor1", model: "gpt-5" },
    });
    assert.equal(cursorExecutor.status, 201);
  } finally {
    await harness.close();
  }
});

test("PATCH 可以切到 agy 主模型并直接发消息", async () => {
  const harness = await startHarness();
  try {
    const created = await post(`${harness.url}/api/projects/p1/sessions`, {
      prompt: "你好",
      providerId: "anthropic1",
      model: "sonnet",
    });
    assert.equal(created.status, 201);
    const { session } = await created.json() as { session: { id: string } };

    const patched = await fetch(`${harness.url}/api/sessions/${session.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ providerId: "agy1", model: "antigravity-pro" }),
    });
    assert.equal(patched.status, 200);

    const send = await post(`${harness.url}/api/sessions/${session.id}/messages`, {
      prompt: "现在开始",
    });
    assert.equal(send.status, 200);
  } finally {
    await harness.close();
  }
});

test("定时任务：provider 为 agy 可以创建", async () => {
  const harness = await startHarness();
  try {
    const response = await post(`${harness.url}/api/projects/p1/schedules`, {
      prompt: "每天运行",
      providerId: "agy1",
      model: "antigravity-pro",
      effort: "high",
      intervalMinutes: 60,
    });
    assert.equal(response.status, 201);
  } finally {
    await harness.close();
  }
});

test("定时任务：provider 为 cursor 可以创建", async () => {
  const harness = await startHarness();
  try {
    const response = await post(`${harness.url}/api/projects/p1/schedules`, {
      prompt: "每天运行",
      providerId: "cursor1",
      model: "gpt-5",
      effort: "high",
      intervalMinutes: 60,
    });
    assert.equal(response.status, 201);
  } finally {
    await harness.close();
  }
});

test("批量监听：审核模型为 cursor 可以创建", async () => {
  const harness = await startHarness();
  try {
    const created = await post(`${harness.url}/api/projects/p1/sessions`, {
      prompt: "待监听会话",
      providerId: "anthropic1",
      model: "sonnet",
    });
    assert.equal(created.status, 201);
    const { session } = await created.json() as { session: { id: string } };
    const response = await post(`${harness.url}/api/projects/p1/batch-watches`, {
      sessionIds: [session.id],
      providerId: "cursor1",
      model: "gpt-5",
      effort: "high",
      actions: { commit: false, mergeMode: "none", push: false, deploy: false },
    });
    assert.equal(response.status, 201);
  } finally {
    await harness.close();
  }
});

test("批量监听：审核模型为 agy 可以创建", async () => {
  const harness = await startHarness();
  try {
    const created = await post(`${harness.url}/api/projects/p1/sessions`, {
      prompt: "待监听会话",
      providerId: "anthropic1",
      model: "sonnet",
    });
    assert.equal(created.status, 201);
    const { session } = await created.json() as { session: { id: string } };
    const response = await post(`${harness.url}/api/projects/p1/batch-watches`, {
      sessionIds: [session.id],
      providerId: "agy1",
      model: "antigravity-pro",
      effort: "high",
      actions: { commit: false, mergeMode: "none", push: false, deploy: false },
    });
    assert.equal(response.status, 201);
  } finally {
    await harness.close();
  }
});

test("讨论参与者校验：agy 接口可以被接受", async () => {
  const harness = await startHarness();
  try {
    const created = await post(`${harness.url}/api/projects/p1/sessions`, {
      prompt: "讨论一下这个改动",
      providerId: "anthropic1",
      model: "sonnet",
      workflow: "discuss",
    });
    assert.equal(created.status, 201);
    const { session } = await created.json() as { session: { id: string } };

    const started = await post(`${harness.url}/api/sessions/${session.id}/discussion/start`, {
      participants: [
        { name: "甲", providerId: "agy1", model: "antigravity-pro", effort: "high" },
        { name: "乙", providerId: "anthropic1", model: "sonnet", effort: "medium" },
      ],
    });
    assert.equal(started.status, 200, await started.text());
  } finally {
    await harness.close();
  }
});
