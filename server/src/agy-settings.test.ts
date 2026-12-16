import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  applySettingsPatch,
  loadSettings,
  publicSettings,
  readRoleTeam,
  saveSettings,
  type StoredSettings,
} from "./settings.js";
import type { RoleTeam } from "./types.js";

const LIMITS = {
  transcriptBytes: 8 * 1024 * 1024,
  transcriptMessages: 5_000,
  messageText: 200_000,
  requestBodyBytes: 28_000_000,
  historyPage: 200,
};

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "rc-agy-settings-"));
}

function withAgy(): StoredSettings {
  return {
    effort: "high",
    maxConcurrent: 4,
    approvalTimeoutMinutes: 0,
    limits: LIMITS,
    archiveRetentionDays: 30,
    providers: [{
      id: "agy1",
      name: "Antigravity",
      kind: "agy",
      baseUrl: "",
      apiKey: "",
      models: ["antigravity-pro", "antigravity-flash"],
    }],
  };
}

function team(overrides: Partial<RoleTeam> = {}): RoleTeam {
  return {
    orchestrator: { providerId: "agy1", providerName: "Antigravity", model: "antigravity-pro", effort: "high" },
    executor: { providerId: "anthropic1", providerName: "官方", model: "sonnet", effort: "high" },
    subReviewer: { providerId: "agy1", providerName: "Antigravity", model: "antigravity-flash", effort: "low" },
    integrationReviewer: { providerId: "agy1", providerName: "Antigravity", model: "antigravity-pro", effort: "high" },
    ...overrides,
  };
}

const providers = [
  { id: "agy1", name: "Antigravity", kind: "agy" as const, baseUrl: "", apiKey: "", models: ["antigravity-pro", "antigravity-flash"] },
  { id: "cursor1", name: "Cursor", kind: "cursor" as const, baseUrl: "", apiKey: "", models: ["gpt-5"] },
  { id: "anthropic1", name: "官方", kind: "anthropic" as const, baseUrl: "https://api.anthropic.com", apiKey: "sk", models: ["sonnet"] },
];

test("agy provider 读写往返：无需地址和密钥，kind 落盘并读回", () => {
  const dir = tempDir();
  try {
    saveSettings(dir, withAgy());
    const loaded = loadSettings(dir);
    assert.equal(loaded.providers[0]?.kind, "agy");
    assert.equal(loaded.providers[0]?.baseUrl, "");
    assert.equal(loaded.providers[0]?.apiKey, "");
    assert.deepEqual(loaded.providers[0]?.models, ["antigravity-pro", "antigravity-flash"]);

    const view = publicSettings(loaded);
    assert.equal(view.providers[0]?.kind, "agy");
    assert.equal(view.providers[0]?.baseUrl, "");
    assert.equal(view.providers[0]?.hasApiKey, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("applySettingsPatch：新增 agy 接口不需要地址和密钥", () => {
  const next = applySettingsPatch(withAgy(), {
    providers: [{ name: "Antigravity", kind: "agy", models: ["antigravity-pro"] }],
  });
  assert.equal(next.providers[0]?.kind, "agy");
  assert.equal(next.providers[0]?.baseUrl, "");
  assert.equal(next.providers[0]?.apiKey, "");
  assert.deepEqual(next.providers[0]?.models, ["antigravity-pro"]);
});

test("applySettingsPatch：缺省 kind 的旧配置仍按 anthropic 处理", () => {
  const next = applySettingsPatch(withAgy(), {
    providers: [{ name: "官方", baseUrl: "https://api.anthropic.com", apiKey: "sk", models: ["sonnet"] }],
  });
  assert.equal(next.providers[0]?.kind, "anthropic");
});

test("readRoleTeam：四个角色都可以绑定 agy / cursor", () => {
  // 编排 / 子审核 / 集成审核绑定 agy，执行绑定 anthropic。
  const ok = readRoleTeam(team(), providers);
  assert.equal(ok.orchestrator.providerId, "agy1");
  assert.equal(ok.executor.providerId, "anthropic1");

  // agy 和 cursor 都可以像普通模型一样作为执行角色。
  const agyExecutor = readRoleTeam(team({
    executor: { providerId: "agy1", providerName: "Antigravity", model: "antigravity-pro", effort: "high" },
  }), providers);
  assert.equal(agyExecutor.executor.providerId, "agy1");
  const cursorExecutor = readRoleTeam(team({
    executor: { providerId: "cursor1", providerName: "Cursor", model: "gpt-5", effort: "high" },
  }), providers);
  assert.equal(cursorExecutor.executor.providerId, "cursor1");

  // 通用 CLI agent 仍不接角色团队。
  assert.throws(
    () => readRoleTeam(team({
      executor: { providerId: "cli1", providerName: "Codex", model: "gpt-5-codex", effort: "high" },
    }), [...providers, {
      id: "cli1",
      name: "Codex",
      kind: "cli" as const,
      baseUrl: "",
      apiKey: "",
      models: ["gpt-5-codex"],
      cli: { command: "codex", args: ["exec", "{prompt}"], outputFormat: "jsonl" as const, preset: "codex" as const },
    }]),
    /暂不支持通用 CLI agent/,
  );
});
