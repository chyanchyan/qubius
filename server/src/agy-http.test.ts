import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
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

async function startHarness(): Promise<Harness> {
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
  const server = createAppServer({
    config,
    store,
    runtime,
    webDist: path.join(base, "web"),
    settings,
    permissions: { current: {} },
    repoRoot: base,
    schedules: new ScheduleStore(dataDir),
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

test("createSession：agy 作为对话主接口被拒绝", async () => {
  const harness = await startHarness();
  try {
    const response = await post(`${harness.url}/api/projects/p1/sessions`, {
      prompt: "你好",
      providerId: "agy1",
      model: "antigravity-pro",
    });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /不能作为对话主接口/);
  } finally {
    await harness.close();
  }
});

test("PATCH：把对话主接口切到 agy 被拒绝", async () => {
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
    assert.equal(patched.status, 400);
    assert.match(await patched.text(), /不能作为对话主接口/);
  } finally {
    await harness.close();
  }
});

test("定时任务：provider 为 agy 被拒绝", async () => {
  const harness = await startHarness();
  try {
    const response = await post(`${harness.url}/api/projects/p1/schedules`, {
      prompt: "每天运行",
      providerId: "agy1",
      model: "antigravity-pro",
      effort: "high",
      intervalMinutes: 60,
    });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /不能作为对话主接口/);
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
