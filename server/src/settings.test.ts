import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CLI_ENV_MASK,
  applySettingsPatch,
  loadSettings,
  publicSettings,
  saveSettings,
  type StoredSettings,
} from "./settings.js";

const secret = "sk-ant-secret-value";

function sample(): StoredSettings {
  return {
    effort: "high",
    maxConcurrent: 4,
    approvalTimeoutMinutes: 10,
    limits: {
      transcriptBytes: 8 * 1024 * 1024,
      transcriptMessages: 5_000,
      messageText: 200_000,
      requestBodyBytes: 28_000_000,
      historyPage: 200,
    },
    archiveRetentionDays: 30,
    providers: [{
      id: "p1",
      name: "官方",
      baseUrl: "https://api.anthropic.com",
      apiKey: secret,
      models: ["sonnet", "opus"],
    }],
  };
}

test("对外设置回传 API key 明文并标记是否已配置", () => {
  const view = publicSettings(sample());
  assert.equal(view.providers[0]?.hasApiKey, true);
  assert.equal(view.providers[0]?.apiKey, secret);
  assert.deepEqual(view.providers[0]?.models, ["sonnet", "opus"]);
});

test("保存过密钥后，不带 apiKey 的保存不会清空密钥", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-settings-key-keep-"));
  try {
    saveSettings(dir, sample());

    // 模拟设置页提交：留空表示沿用旧密钥。
    const next = applySettingsPatch(loadSettings(dir), {
      providers: [{
        id: "p1",
        name: "官方-改名",
        baseUrl: "https://api.anthropic.com",
        models: ["sonnet", "opus"],
      }],
    });
    saveSettings(dir, next);

    const loaded = loadSettings(dir);
    assert.equal(loaded.providers[0]?.apiKey, secret);
    assert.equal(loaded.providers[0]?.name, "官方-改名");
    assert.equal(publicSettings(loaded).providers[0]?.hasApiKey, true);
    assert.equal(publicSettings(loaded).providers[0]?.apiKey, secret);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("同地址留空密钥时保留原密钥，也能改名称和模型", () => {
  const next = applySettingsPatch(sample(), {
    effort: "max",
    providers: [{
      id: "p1",
      name: "官方-新名字",
      baseUrl: "https://api.anthropic.com",
      apiKey: "  ",
      models: ["claude-sonnet", "claude-opus", "claude-haiku"],
    }],
  });
  assert.equal(next.providers[0]?.apiKey, secret);
  assert.equal(next.providers[0]?.name, "官方-新名字");
  assert.equal(next.providers[0]?.baseUrl, "https://api.anthropic.com");
  assert.deepEqual(next.providers[0]?.models, ["claude-sonnet", "claude-opus", "claude-haiku"]);
  assert.equal(next.effort, "max");
});

test("旧地址未规范化时等价地址仍算同一地址并保留密钥", () => {
  const variants = [
    "https://api.anthropic.com/",
    "https://API.Anthropic.com",
    "https://api.anthropic.com:443",
    "https://api.anthropic.com/?from=old#section",
  ];
  for (const baseUrl of variants) {
    const existing: StoredSettings = {
      ...sample(),
      providers: [{ ...sample().providers[0]!, baseUrl }],
    };
    const next = applySettingsPatch(existing, {
      providers: [{
        id: "p1",
        name: "官方",
        baseUrl: "https://api.anthropic.com",
        apiKey: "",
        models: ["sonnet"],
      }],
    });
    assert.equal(next.providers[0]?.apiKey, secret, baseUrl);
    assert.equal(next.providers[0]?.baseUrl, "https://api.anthropic.com");
  }
});

test("改地址且留空密钥时沿用旧密钥，不需要重新填写", () => {
  const moved = applySettingsPatch(sample(), {
    providers: [{
      id: "p1",
      name: "中转",
      baseUrl: "https://gateway.example.com/v1",
      models: ["claude-sonnet"],
    }],
  });
  assert.equal(moved.providers[0]?.apiKey, secret);
  assert.equal(moved.providers[0]?.baseUrl, "https://gateway.example.com/v1");
  const blank = applySettingsPatch(sample(), {
    providers: [{
      id: "p1",
      name: "中转",
      baseUrl: "https://gateway.example.com/v1",
      apiKey: "   ",
      models: ["claude-sonnet"],
    }],
  });
  assert.equal(blank.providers[0]?.apiKey, secret);
});

test("改地址时带上新密钥就正常保存", () => {
  const next = applySettingsPatch(sample(), {
    providers: [{
      id: "p1",
      name: "中转",
      baseUrl: "https://gateway.example.com/v1",
      apiKey: "sk-gateway-key",
      models: ["claude-sonnet"],
    }],
  });
  assert.equal(next.providers[0]?.apiKey, "sk-gateway-key");
  assert.equal(next.providers[0]?.baseUrl, "https://gateway.example.com/v1");
});

test("新配置必须带密钥，同一地址可以有多个模型", () => {
  assert.throws(() => applySettingsPatch(sample(), {
    providers: [{ name: "另一家", baseUrl: "https://other.example", models: ["a", "b"] }],
  }), /API key/);
  const next = applySettingsPatch(sample(), {
    providers: [
      { id: "p1", name: "官方", baseUrl: "https://api.anthropic.com", models: ["sonnet"] },
      { name: "另一家", baseUrl: "http://10.0.0.8:8080/anthropic/", apiKey: "sk-new-key", models: ["a", "b"] },
    ],
  });
  assert.equal(next.providers.length, 2);
  assert.equal(next.providers[1]?.apiKey, "sk-new-key");
  assert.equal(next.providers[1]?.baseUrl, "http://10.0.0.8:8080/anthropic");
  assert.deepEqual(next.providers[1]?.models, ["a", "b"]);
});

test("cursor 配置不需要地址，API key 可留空并沿用旧值", () => {
  const next = applySettingsPatch(sample(), {
    providers: [
      { id: "p1", name: "官方", baseUrl: "https://api.anthropic.com", apiKey: secret, models: ["sonnet"] },
      { name: "Cursor", kind: "cursor", baseUrl: "", apiKey: "", models: ["gpt-5"] },
    ],
  });
  const cursor = next.providers.find((item) => item.name === "Cursor");
  assert.equal(cursor?.kind, "cursor");
  assert.equal(cursor?.baseUrl, "");
  assert.equal(cursor?.apiKey, "");

  const withKey = applySettingsPatch(next, {
    providers: next.providers.map((item) => item.name === "Cursor"
      ? { ...item, apiKey: "cr-secret" }
      : item),
  });
  assert.equal(
    withKey.providers.find((item) => item.name === "Cursor")?.apiKey,
    "cr-secret",
  );
  const kept = applySettingsPatch(withKey, {
    providers: withKey.providers.map((item) => item.name === "Cursor"
      ? { ...item, apiKey: "  " }
      : item),
  });
  assert.equal(
    kept.providers.find((item) => item.name === "Cursor")?.apiKey,
    "cr-secret",
  );
});

test("cursor 可用 clearApiKey 清除已存密钥，其它类型忽略该字段", () => {
  const withCursor = applySettingsPatch(sample(), {
    providers: [
      { id: "p1", name: "官方", baseUrl: "https://api.anthropic.com", models: ["sonnet"] },
      { name: "Cursor", kind: "cursor", baseUrl: "", apiKey: "cr-secret", models: ["gpt-5"] },
    ],
  });
  const cursorOf = (settings: typeof withCursor) =>
    settings.providers.find((item) => item.name === "Cursor");

  // 不带 clearApiKey：留空仍沿用旧 key。
  const kept = applySettingsPatch(withCursor, {
    providers: withCursor.providers.map((item) => ({
      id: item.id, name: item.name, kind: item.kind, baseUrl: item.baseUrl, models: item.models,
    })),
  });
  assert.equal(cursorOf(kept)?.apiKey, "cr-secret");
  assert.equal(kept.providers.find((item) => item.name === "官方")?.apiKey, secret);

  // cursor + clearApiKey:true：显式清空密钥。
  const cleared = applySettingsPatch(withCursor, {
    providers: withCursor.providers.map((item) => ({
      id: item.id, name: item.name, kind: item.kind, baseUrl: item.baseUrl, models: item.models,
      ...(item.kind === "cursor" ? { clearApiKey: true } : {}),
    })),
  });
  assert.equal(cursorOf(cleared)?.apiKey, "");

  // 其它类型即使带 clearApiKey 也保持「留空沿用旧密钥」，不能被误清空。
  const ignored = applySettingsPatch(withCursor, {
    providers: withCursor.providers.map((item) => ({
      id: item.id, name: item.name, kind: item.kind, baseUrl: item.baseUrl, models: item.models,
      ...(item.kind === "anthropic" ? { clearApiKey: true } : {}),
    })),
  });
  assert.equal(ignored.providers.find((item) => item.name === "官方")?.apiKey, secret);
});

test("重复名称、重复模型和密钥进地址会被拒绝", () => {
  assert.throws(() => applySettingsPatch(sample(), {
    providers: [
      { id: "p1", name: "官方", baseUrl: "https://api.anthropic.com", models: ["sonnet"] },
      { name: "官方", baseUrl: "https://other.example", apiKey: "sk-other", models: ["x"] },
    ],
  }), /名称重复/);
  assert.throws(() => applySettingsPatch(sample(), {
    providers: [{ id: "p1", name: "官方", baseUrl: "https://api.anthropic.com", models: ["sonnet", "sonnet"] }],
  }), /模型名称重复/);
  assert.throws(() => applySettingsPatch(sample(), {
    providers: [{ id: "p1", name: "官方", baseUrl: "https://user:sk@api.anthropic.com", models: ["sonnet"] }],
  }), /密钥/);
});

test("旧格式没有价格字段时加载为 undefined，也不会凭空写回", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-pricing-"));
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({
    effort: "high",
    providers: [{
      id: "p1",
      name: "官方",
      baseUrl: "https://api.anthropic.com",
      apiKey: secret,
      models: ["sonnet"],
    }],
  }));
  const loaded = loadSettings(dir);
  assert.equal(loaded.providers[0]?.pricing, undefined);
  assert.equal("pricing" in (loaded.providers[0] ?? {}), false);
  const view = publicSettings(loaded);
  assert.equal(view.providers[0]?.pricing, undefined);
  saveSettings(dir, loaded);
  const raw = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")) as {
    providers: Array<Record<string, unknown>>;
  };
  assert.equal("pricing" in (raw.providers[0] ?? {}), false);
});

test("保存和重新加载会保留价格，0 也保留", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-pricing-"));
  const withPricing: StoredSettings = {
    ...sample(),
    providers: [{
      id: "p1",
      name: "官方",
      baseUrl: "https://api.anthropic.com",
      apiKey: secret,
      models: ["sonnet"],
      pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 },
    }],
  };
  saveSettings(dir, withPricing);
  const loaded = loadSettings(dir);
  assert.deepEqual(loaded.providers[0]?.pricing, {
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: 0,
  });
  const view = publicSettings(loaded);
  assert.deepEqual(view.providers[0]?.pricing, {
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: 0,
  });
  assert.equal(view.providers[0]?.apiKey, secret);
  assert.equal(view.providers[0]?.hasApiKey, true);
});

test("非法价格会被拒绝", () => {
  const bad = [
    { input: -1 },
    { input: 10001 },
    { output: Number.NaN },
    { output: Number.POSITIVE_INFINITY },
    { cacheRead: "3" },
    { cacheWrite: null },
  ];
  for (const pricing of bad) {
    assert.throws(() => applySettingsPatch(sample(), {
      providers: [{
        id: "p1",
        name: "官方",
        baseUrl: "https://api.anthropic.com",
        models: ["sonnet"],
        pricing,
      }],
    }), /价格必须是非负数/);
  }
  assert.throws(() => applySettingsPatch(sample(), {
    providers: [{
      id: "p1",
      name: "官方",
      baseUrl: "https://api.anthropic.com",
      models: ["sonnet"],
      pricing: "free",
    }],
  }), /价格必须是非负数/);
});

test("单个接口价格非法时只丢弃价格，保留接口和密钥，不隔离整份文件", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-pricing-"));
  const file = path.join(dir, "settings.json");
  fs.writeFileSync(file, JSON.stringify({
    providers: [{
      id: "p1",
      name: "官方",
      baseUrl: "https://api.anthropic.com",
      apiKey: secret,
      models: ["sonnet"],
      pricing: { input: -5 },
    }],
  }));

  const loaded = loadSettings(dir);
  // 价格是可选统计字段：坏了只丢这一项，接口和密钥必须还在。
  assert.equal(loaded.providers.length, 1);
  assert.equal(loaded.providers[0]?.apiKey, secret);
  assert.equal(loaded.providers[0]?.pricing, undefined);
  assert.equal(loaded.maxConcurrent, 4);
  // 字段级错误不能触发整文件隔离。
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.readdirSync(dir).filter((name) => name.startsWith("settings.json.corrupt.")).length, 0);
});

test("limits 单个字段非法时只回退该字段，保留接口和密钥", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-limits-tolerant-"));
  const file = path.join(dir, "settings.json");
  fs.writeFileSync(file, JSON.stringify({
    maxConcurrent: 999,
    approvalTimeoutMinutes: "10",
    limits: { historyPage: 500, transcriptMessages: -1 },
    archiveRetentionDays: 0,
    providers: [{
      id: "p1",
      name: "官方",
      baseUrl: "https://api.anthropic.com",
      apiKey: secret,
      models: ["sonnet"],
    }],
  }));

  const loaded = loadSettings(dir);
  assert.equal(loaded.providers.length, 1);
  assert.equal(loaded.providers[0]?.apiKey, secret);
  // 非法数值回退默认值，合法字段照常生效。
  assert.equal(loaded.maxConcurrent, 4);
  assert.equal(loaded.approvalTimeoutMinutes, 0);
  assert.equal(loaded.limits.historyPage, 500);
  assert.equal(loaded.limits.transcriptMessages, 5_000);
  assert.equal(loaded.archiveRetentionDays, 30);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.readdirSync(dir).filter((name) => name.startsWith("settings.json.corrupt.")).length, 0);
});

test("未知 kind 的接口被跳过，其它接口和密钥保留", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-provider-tolerant-"));
  const file = path.join(dir, "settings.json");
  fs.writeFileSync(file, JSON.stringify({
    providers: [
      {
        id: "p1",
        name: "官方",
        kind: "anthropic",
        baseUrl: "https://api.anthropic.com",
        apiKey: secret,
        models: ["sonnet"],
      },
      {
        id: "p2",
        name: "未知接口",
        kind: "mystery",
        baseUrl: "https://example.com",
        apiKey: "sk-other",
        models: ["x"],
      },
    ],
  }));

  const loaded = loadSettings(dir);
  assert.deepEqual(loaded.providers.map((provider) => provider.id), ["p1"]);
  assert.equal(loaded.providers[0]?.apiKey, secret);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.readdirSync(dir).filter((name) => name.startsWith("settings.json.corrupt.")).length, 0);
});

test("主文件损坏但备份可用时加载备份并隔离损坏文件", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-settings-backup-"));
  const file = path.join(dir, "settings.json");
  saveSettings(dir, { ...sample(), maxConcurrent: 5 });
  // 第二次保存会把上一版复制到 settings.json.bak。
  saveSettings(dir, { ...sample(), maxConcurrent: 6 });
  fs.writeFileSync(file, "{ not json");

  const loaded = loadSettings(dir);
  assert.equal(loaded.maxConcurrent, 5);
  assert.equal(loaded.providers.length, 1);
  assert.equal(loaded.providers[0]?.apiKey, secret);
  // 损坏的主文件必须被移走，否则后续保存会用坏数据覆盖 .bak。
  assert.equal(fs.existsSync(file), false);
  const corrupt = fs.readdirSync(dir).filter((name) => name.startsWith("settings.json.corrupt."));
  assert.equal(corrupt.length, 1);
});

test("主坏→读备份→再保存后 .bak 仍是完好的旧备份", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-settings-backup-"));
  const file = path.join(dir, "settings.json");
  saveSettings(dir, { ...sample(), maxConcurrent: 5 });
  saveSettings(dir, { ...sample(), maxConcurrent: 6 });
  fs.writeFileSync(file, "{ not json");

  const loaded = loadSettings(dir);
  assert.equal(loaded.maxConcurrent, 5);
  // 主文件已被隔离，再次保存不会把损坏内容复制进 .bak。
  saveSettings(dir, { ...loaded, maxConcurrent: 7 });

  const backupText = fs.readFileSync(`${file}.bak`, "utf8");
  assert.equal(backupText.includes("not json"), false);
  const backup = JSON.parse(backupText) as {
    maxConcurrent: number;
    providers: Array<{ apiKey: string }>;
  };
  assert.equal(backup.maxConcurrent, 5);
  assert.equal(backup.providers[0]?.apiKey, secret);
  const current = JSON.parse(fs.readFileSync(file, "utf8")) as { maxConcurrent: number };
  assert.equal(current.maxConcurrent, 7);
});

test("主文件无法隔离时用备份覆盖，保存后 .bak 仍完好", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-settings-backup-"));
  const file = path.join(dir, "settings.json");
  saveSettings(dir, { ...sample(), maxConcurrent: 5 });
  saveSettings(dir, { ...sample(), maxConcurrent: 6 });
  fs.writeFileSync(file, "{ not json");

  // 模拟 Windows 上文件被占用：只让「把主文件改名为 .corrupt」失败，
  // 原子写入临时文件的 rename 仍然可用。
  const originalRename = fs.renameSync;
  const patchedRename: typeof fs.renameSync = (oldPath, newPath) => {
    if (oldPath === file && String(newPath).includes(".corrupt.")) {
      throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
    }
    originalRename(oldPath, newPath);
  };
  (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = patchedRename;
  t.after(() => {
    (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = originalRename;
  });

  const loaded = loadSettings(dir);
  assert.equal(loaded.maxConcurrent, 5);
  assert.equal(loaded.providers[0]?.apiKey, secret);

  // 隔离失败后用备份内容原子覆盖主文件，不再是坏 JSON。
  const repaired = JSON.parse(fs.readFileSync(file, "utf8")) as { maxConcurrent: number };
  assert.equal(repaired.maxConcurrent, 5);

  // 再次保存时主文件可解析，坏内容不会进入 .bak。
  saveSettings(dir, { ...loaded, maxConcurrent: 7 });
  const backupText = fs.readFileSync(`${file}.bak`, "utf8");
  assert.equal(backupText.includes("not json"), false);
  const backup = JSON.parse(backupText) as {
    maxConcurrent: number;
    providers: Array<{ apiKey: string }>;
  };
  assert.equal(backup.maxConcurrent, 5);
  assert.equal(backup.providers[0]?.apiKey, secret);
});

test("saveSettings 遇到损坏主文件时直接覆盖，不污染现有 .bak", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-settings-backup-"));
  const file = path.join(dir, "settings.json");
  saveSettings(dir, { ...sample(), maxConcurrent: 5 });
  saveSettings(dir, { ...sample(), maxConcurrent: 6 });
  fs.writeFileSync(file, "{ not json");

  // 不经过 loadSettings，直接保存：主文件不可解析，必须保留旧 .bak。
  saveSettings(dir, { ...sample(), maxConcurrent: 8 });
  const backupText = fs.readFileSync(`${file}.bak`, "utf8");
  assert.equal(backupText.includes("not json"), false);
  const backup = JSON.parse(backupText) as { maxConcurrent: number };
  assert.equal(backup.maxConcurrent, 5);
  const current = JSON.parse(fs.readFileSync(file, "utf8")) as { maxConcurrent: number };
  assert.equal(current.maxConcurrent, 8);
});

test("主文件不存在但备份可用时加载备份，不静默丢配置", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-settings-backup-"));
  const file = path.join(dir, "settings.json");
  saveSettings(dir, { ...sample(), maxConcurrent: 5 });
  saveSettings(dir, { ...sample(), maxConcurrent: 6 });
  fs.rmSync(file);

  const loaded = loadSettings(dir);
  assert.equal(loaded.maxConcurrent, 5);
  assert.equal(loaded.providers[0]?.apiKey, secret);
});

test("主文件和备份都损坏时退回调用方默认值", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-settings-corrupt-"));
  const file = path.join(dir, "settings.json");
  fs.writeFileSync(file, "{ not json");
  fs.writeFileSync(`${file}.bak`, "also not json");

  const loaded = loadSettings(dir, { maxConcurrent: 9 });
  assert.deepEqual(loaded.providers, []);
  assert.equal(loaded.maxConcurrent, 9);
  assert.equal(fs.existsSync(file), false);
  // 备份也保留下来，便于人工恢复。
  assert.equal(fs.existsSync(`${file}.bak`), true);
});

test("保存设置会生成备份，且备份里是上一版内容", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-settings-backup-"));
  const file = path.join(dir, "settings.json");
  saveSettings(dir, sample());
  saveSettings(dir, {
    ...sample(),
    providers: [{ ...sample().providers[0]!, apiKey: "sk-new-secret" }],
  });

  const backup = JSON.parse(fs.readFileSync(`${file}.bak`, "utf8")) as {
    providers: Array<{ apiKey: string }>;
  };
  assert.equal(backup.providers[0]?.apiKey, secret);
  const current = JSON.parse(fs.readFileSync(file, "utf8")) as {
    providers: Array<{ apiKey: string }>;
  };
  assert.equal(current.providers[0]?.apiKey, "sk-new-secret");
});

test("补丁里只改价格时保留密钥和模型", () => {
  const next = applySettingsPatch(sample(), {
    providers: [{
      id: "p1",
      name: "官方",
      baseUrl: "https://api.anthropic.com",
      models: ["sonnet", "opus"],
      pricing: { input: 1.5 },
    }],
  });
  assert.equal(next.providers[0]?.apiKey, secret);
  assert.deepEqual(next.providers[0]?.models, ["sonnet", "opus"]);
  assert.deepEqual(next.providers[0]?.pricing, { input: 1.5 });
});

test("旧文件里的 agentLimit 会被忽略，统一使用并发上限", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-agent-limit-"));
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({
    effort: "high",
    agentLimit: 8,
    maxConcurrent: 6,
    providers: [],
  }));
  const loaded = loadSettings(dir);
  assert.equal(loaded.maxConcurrent, 6);
  assert.equal("agentLimit" in loaded, false);
  assert.equal("agentLimit" in publicSettings(loaded), false);
});

test("并发上限随设置保存、加载并出现在对外设置里", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-max-concurrent-"));
  saveSettings(dir, { ...sample(), maxConcurrent: 7 });
  const loaded = loadSettings(dir);
  assert.equal(loaded.maxConcurrent, 7);
  assert.equal(publicSettings(loaded).maxConcurrent, 7);
});

test("旧文件没有并发上限时使用调用方给的初始默认值", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-max-concurrent-"));
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({
    effort: "high",
    providers: [],
  }));
  // 没有注入默认值时退回内置的 4。
  assert.equal(loadSettings(dir).maxConcurrent, 4);
  // config.yaml / env 的值作为初始默认。
  assert.equal(loadSettings(dir, { maxConcurrent: 9 }).maxConcurrent, 9);
});

test("并发上限只接受 1 到 256 之间的整数", () => {
  for (const maxConcurrent of [1, 256, 12]) {
    assert.equal(applySettingsPatch(sample(), { maxConcurrent }).maxConcurrent, maxConcurrent);
  }
  for (const maxConcurrent of [0, 257, -1, 2.5, Number.NaN, "8", null]) {
    assert.throws(
      () => applySettingsPatch(sample(), { maxConcurrent }),
      /并发上限必须是 1 到 256 之间的整数/,
    );
  }
});

test("补丁只改并发上限时保留接口、effort 和密钥", () => {
  const next = applySettingsPatch(sample(), { maxConcurrent: 16 });
  assert.equal(next.maxConcurrent, 16);
  assert.equal(next.effort, "high");
  assert.equal(next.providers[0]?.apiKey, secret);
});

test("旧的单密钥文件会变成一套接口配置", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-settings-"));
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({
    apiKey: "sk-legacy-secret",
    model: "opus",
    effort: "max",
  }));
  const loaded = loadSettings(dir);
  assert.equal(loaded.providers.length, 1);
  assert.equal(loaded.providers[0]?.apiKey, "sk-legacy-secret");
  assert.equal(loaded.providers[0]?.name, "默认");
  assert.equal(loaded.providers[0]?.baseUrl, "https://api.anthropic.com");
  assert.deepEqual(loaded.providers[0]?.models, ["opus"]);
  assert.equal(loaded.effort, "max");
  const again = loadSettings(dir);
  assert.equal(again.providers[0]?.id, loaded.providers[0]?.id);
  const raw = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")) as Record<string, unknown>;
  assert.equal("apiKey" in raw, false);
  assert.equal(publicSettings(again).providers[0]?.apiKey, "sk-legacy-secret");
  assert.equal(publicSettings(again).providers[0]?.hasApiKey, true);
});

test("确认超时、限制和归档保留天数随设置保存、加载并出现在对外设置里", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-runtime-settings-"));
  saveSettings(dir, {
    ...sample(),
    approvalTimeoutMinutes: 0,
    limits: { ...sample().limits!, transcriptMessages: 8_000, historyPage: 500 },
    archiveRetentionDays: 90,
  });
  const loaded = loadSettings(dir);
  assert.equal(loaded.approvalTimeoutMinutes, 0);
  assert.equal(loaded.limits.transcriptMessages, 8_000);
  assert.equal(loaded.limits.historyPage, 500);
  // 只改了两项，其余保留默认值。
  assert.equal(loaded.limits.transcriptBytes, 8 * 1024 * 1024);
  assert.equal(loaded.archiveRetentionDays, 90);
  const view = publicSettings(loaded);
  assert.equal(view.approvalTimeoutMinutes, 0);
  assert.deepEqual(view.limits, loaded.limits);
  assert.equal(view.archiveRetentionDays, 90);
});

test("旧文件没有运行参数时使用调用方给的初始默认值", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-runtime-defaults-"));
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({
    effort: "high",
    maxConcurrent: 4,
    providers: [],
  }));
  const loaded = loadSettings(dir, {
    approvalTimeoutMinutes: 60,
    limits: { historyPage: 333 },
    archiveRetentionDays: 7,
  });
  assert.equal(loaded.approvalTimeoutMinutes, 60);
  assert.equal(loaded.limits.historyPage, 333);
  // 没给的 limits 字段仍用内置默认值。
  assert.equal(loaded.limits.transcriptBytes, 8 * 1024 * 1024);
  assert.equal(loaded.archiveRetentionDays, 7);
  // 没有注入时退回内置默认值。
  const fallback = loadSettings(dir);
  assert.equal(fallback.approvalTimeoutMinutes, 0);
  assert.equal(fallback.archiveRetentionDays, 30);
});

test("归档目录和命令行开关随设置保存、加载并出现在对外设置里", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-archive-settings-"));
  saveSettings(dir, {
    ...sample(),
    archiveDir: "/archive/qubius",
    archiveRetentionDays: 14,
    terminal: false,
  });
  const loaded = loadSettings(dir);
  assert.equal(loaded.archiveDir, "/archive/qubius");
  assert.equal(loaded.archiveRetentionDays, 14);
  assert.equal(loaded.terminal, false);
  const view = publicSettings(loaded);
  assert.equal(view.archiveDir, "/archive/qubius");
  assert.equal(view.terminal, false);

  // 清空表示关闭归档，仍要落盘为显式空串，重启后不能又继承 config.yaml。
  saveSettings(dir, { ...loaded, archiveDir: "" });
  assert.equal(loadSettings(dir).archiveDir, "");
});

test("旧设置文件没有归档目录和命令行开关时继承调用方默认值", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-archive-defaults-"));
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({
    effort: "high",
    maxConcurrent: 4,
    providers: [],
  }));
  const loaded = loadSettings(dir, { archiveDir: "/archive/from-config", terminal: false });
  assert.equal(loaded.archiveDir, "/archive/from-config");
  assert.equal(loaded.terminal, false);
  // 没有注入默认值时：不归档、命令行页默认开启。
  const fallback = loadSettings(dir);
  assert.equal(fallback.archiveDir, "");
  assert.equal(fallback.terminal, true);
});

test("归档目录只接受绝对路径或空串，命令行开关必须是布尔值", () => {
  assert.equal(applySettingsPatch(sample(), { archiveDir: "" }).archiveDir, "");
  assert.equal(applySettingsPatch(sample(), { archiveDir: "/archive/qubius" }).archiveDir, "/archive/qubius");
  for (const value of ["relative/archive", ".", "~/archive", 1, null]) {
    assert.throws(() => applySettingsPatch(sample(), { archiveDir: value }), /归档目录/);
  }
  assert.equal(applySettingsPatch(sample(), { terminal: false }).terminal, false);
  assert.throws(() => applySettingsPatch(sample(), { terminal: "false" }), /命令行页开关/);
});

test("确认超时、限制和归档保留天数只接受合法区间", () => {  for (const value of [0, 10, 1440]) {
    assert.equal(applySettingsPatch(sample(), { approvalTimeoutMinutes: value }).approvalTimeoutMinutes, value);
  }
  for (const value of [-1, 1.5, 1441, "10", null]) {
    assert.throws(() => applySettingsPatch(sample(), { approvalTimeoutMinutes: value }), /确认超时/);
  }

  for (const value of [1, 30, 3650]) {
    assert.equal(applySettingsPatch(sample(), { archiveRetentionDays: value }).archiveRetentionDays, value);
  }
  for (const value of [0, -1, 2.5, 3651, "30", null]) {
    assert.throws(() => applySettingsPatch(sample(), { archiveRetentionDays: value }), /归档保留天数/);
  }

  assert.equal(
    applySettingsPatch(sample(), { limits: { historyPage: 500 } }).limits.historyPage,
    500,
  );
  // 部分提交不会丢掉其他字段。
  assert.equal(
    applySettingsPatch(sample(), { limits: { historyPage: 500 } }).limits.transcriptBytes,
    8 * 1024 * 1024,
  );
  for (const limits of [
    { historyPage: 49 },
    { transcriptBytes: 1024 },
    { messageText: 1 },
    { requestBodyBytes: 100 },
    { transcriptMessages: 2.5 },
    [],
    null,
  ]) {
    assert.throws(() => applySettingsPatch(sample(), { limits }), /limits/);
  }
});

test("接口类型缺省按 anthropic 处理，Gemini 类型会保存并对外展示", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-provider-kind-"));
  saveSettings(dir, {
    ...sample(),
    providers: [{
      id: "p1",
      name: "Gemini",
      kind: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com",
      apiKey: "AIza-secret",
      models: ["gemini-2.5-pro"],
    }],
  });
  const loaded = loadSettings(dir);
  assert.equal(loaded.providers[0]?.kind, "gemini");
  assert.equal(publicSettings(loaded).providers[0]?.kind, "gemini");

  // 老文件没有 kind 字段时按 Anthropic 兼容接口处理，对外也返回明确类型。
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-provider-kind-legacy-"));
  fs.writeFileSync(path.join(legacyDir, "settings.json"), JSON.stringify({
    effort: "high",
    providers: [{
      id: "p1",
      name: "官方",
      baseUrl: "https://api.anthropic.com",
      apiKey: secret,
      models: ["sonnet"],
    }],
  }));
  const legacy = loadSettings(legacyDir);
  assert.equal(legacy.providers[0]?.kind, "anthropic");
  assert.equal(publicSettings(legacy).providers[0]?.kind, "anthropic");
});

test("本地模型接口允许私网地址且密钥可以为空", () => {
  // 新建配置：不传 apiKey 也能保存（本地 llama-server 未启用 --api-key 的场景）。
  const created = applySettingsPatch(sample(), {
    providers: [{
      name: "本地 Qwen4",
      kind: "local",
      baseUrl: "http://127.0.0.1:8080",
      models: ["qwen4-35b-a3b"],
    }],
  });
  const provider = created.providers[0];
  assert.equal(provider?.kind, "local");
  assert.equal(provider?.baseUrl, "http://127.0.0.1:8080");
  assert.equal(provider?.apiKey, "");

  // 落盘再读回，类型和空密钥都要保留。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-provider-local-"));
  saveSettings(dir, created);
  const loaded = loadSettings(dir);
  assert.equal(loaded.providers[0]?.kind, "local");
  assert.equal(loaded.providers[0]?.apiKey, "");
  assert.equal(publicSettings(loaded).providers[0]?.kind, "local");
});

test("本地模型池允许没有地址和密钥", () => {
  const created = applySettingsPatch(sample(), {
    providers: [
      {
        name: "Qwen4 A",
        kind: "local",
        baseUrl: "http://127.0.0.1:8095",
        models: ["qwen4-35b-a3b"],
      },
      {
        name: "Qwen4 Pool",
        kind: "local-pool",
        models: ["qwen4-35b-a3b"],
      },
    ],
  });
  const pool = created.providers[1];
  assert.equal(pool?.kind, "local-pool");
  assert.equal(pool?.baseUrl, "");
  assert.equal(pool?.apiKey, "");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-provider-pool-"));
  saveSettings(dir, created);
  const loaded = loadSettings(dir);
  assert.equal(loaded.providers[1]?.kind, "local-pool");
  assert.equal(loaded.providers[1]?.baseUrl, "");
  assert.equal(publicSettings(loaded).providers[1]?.kind, "local-pool");
});

test("旧版代理字段被忽略，保存时不再写回", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-proxy-drop-"));
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({
    effort: "high",
    maxConcurrent: 4,
    proxy: { domains: ["api.deepseek.com"], url: "http://127.0.0.1:7890" },
    providers: [
      {
        id: "p1",
        name: "DS",
        baseUrl: "https://api.deepseek.com/anthropic",
        apiKey: secret,
        models: ["deepseek-flash"],
        systemProxy: true,
      },
    ],
  }));

  const loaded = loadSettings(dir);
  assert.equal("proxy" in loaded, false);
  // 保存后旧字段从文件里消失，代理路由完全交给机器/部署环境。
  saveSettings(dir, loaded);
  const raw = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")) as {
    proxy?: unknown;
    providers: Array<Record<string, unknown>>;
  };
  assert.equal("proxy" in raw, false);
  assert.equal("systemProxy" in (raw.providers[0] ?? {}), false);
});

test("改接口类型且留空密钥时沿用旧密钥", () => {
  // 地址不变、只改类型也会沿用原来的密钥。
  const kept = applySettingsPatch(sample(), {
    providers: [{
      id: "p1",
      name: "官方",
      kind: "gemini",
      baseUrl: "https://api.anthropic.com",
      models: ["gemini-2.5-pro"],
    }],
  });
  assert.equal(kept.providers[0]?.kind, "gemini");
  assert.equal(kept.providers[0]?.apiKey, secret);

  const next = applySettingsPatch(sample(), {
    providers: [{
      id: "p1",
      name: "官方",
      kind: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com",
      apiKey: "AIza-new",
      models: ["gemini-2.5-pro"],
    }],
  });
  assert.equal(next.providers[0]?.kind, "gemini");
  assert.equal(next.providers[0]?.apiKey, "AIza-new");
});

/** 一份引用 p1/sonnet 的四角色默认团队；providerName 故意写错，验证会被刷新。 */
function roleTeamInput() {
  const binding = { providerId: "p1", providerName: "旧名字", model: "sonnet", effort: "high" as const };
  return {
    orchestrator: binding,
    executor: binding,
    subReviewer: binding,
    integrationReviewer: binding,
  };
}

test("角色团队：保存时按当前接口刷新 providerName", () => {
  const next = applySettingsPatch(sample(), { roleTeam: roleTeamInput() });
  assert.equal(next.roleTeam?.orchestrator.providerName, "官方");
  assert.equal(next.roleTeam?.executor.model, "sonnet");
  assert.equal(next.roleTeam?.integrationReviewer.effort, "high");
});

test("角色团队：省略字段保留原值，null 清除", () => {
  const withTeam = applySettingsPatch(sample(), { roleTeam: roleTeamInput() });
  const kept = applySettingsPatch(withTeam, { effort: "low" });
  assert.equal(kept.roleTeam?.orchestrator.model, "sonnet");
  assert.equal(kept.effort, "low");
  const cleared = applySettingsPatch(withTeam, { roleTeam: null });
  assert.equal(cleared.roleTeam, undefined);
});

test("角色团队：接口不存在、模型不属于接口或 effort 非法时拒绝", () => {
  const missingProvider = roleTeamInput();
  missingProvider.executor = { ...missingProvider.executor, providerId: "nope" };
  assert.throws(() => applySettingsPatch(sample(), { roleTeam: missingProvider }), /执行模型的接口不存在/);

  const missingModel = roleTeamInput();
  missingModel.subReviewer = { ...missingModel.subReviewer, model: "nope" };
  assert.throws(() => applySettingsPatch(sample(), { roleTeam: missingModel }), /子审核模型的模型/);

  const badEffort = roleTeamInput();
  // @ts-expect-error 故意传非法 effort，验证运行时校验。
  badEffort.orchestrator = { ...badEffort.orchestrator, effort: "max!" };
  assert.throws(() => applySettingsPatch(sample(), { roleTeam: badEffort }), /编排模型的 effort/);
});

test("角色团队：删除被引用的接口后丢弃失效的默认团队", () => {
  const withTeam = applySettingsPatch(sample(), { roleTeam: roleTeamInput() });
  const next = applySettingsPatch(withTeam, { providers: [] });
  assert.equal(next.roleTeam, undefined);
  assert.equal(next.providers.length, 0);
});

test("角色团队：保存后重新加载仍保留默认团队", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-settings-role-"));
  try {
    const saved = applySettingsPatch(sample(), { roleTeam: roleTeamInput() });
    saveSettings(dir, saved);
    const loaded = loadSettings(dir);
    assert.equal(loaded.roleTeam?.orchestrator.providerId, "p1");
    assert.equal(loaded.roleTeam?.integrationReviewer.providerName, "官方");
    assert.equal(publicSettings(loaded).roleTeam?.executor.model, "sonnet");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("普通对话记忆默认关闭，开启后持久化并对外可见", () => {
  const off = applySettingsPatch(sample(), {});
  assert.equal(off.sessionMemory, false);
  const on = applySettingsPatch(sample(), { sessionMemory: true });
  assert.equal(on.sessionMemory, true);
  assert.equal(applySettingsPatch(on, { sessionMemory: false }).sessionMemory, false);
  assert.throws(() => applySettingsPatch(sample(), { sessionMemory: "true" }), /记忆开关/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-settings-memory-"));
  try {
    saveSettings(dir, on);
    const loaded = loadSettings(dir);
    assert.equal(loaded.sessionMemory, true);
    assert.equal(publicSettings(loaded).sessionMemory, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("角色团队：设置文件里的失效默认团队加载时被忽略", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-settings-role-bad-"));
  try {
    const broken = applySettingsPatch(sample(), { roleTeam: roleTeamInput() });
    saveSettings(dir, broken);
    // 手工把模型改坏，模拟旧文件或手改。
    const file = path.join(dir, "settings.json");
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    raw.roleTeam = { ...roleTeamInput(), executor: { ...roleTeamInput().executor, model: "gone" } };
    fs.writeFileSync(file, JSON.stringify(raw));
    const loaded = loadSettings(dir);
    assert.equal(loaded.roleTeam, undefined);
    assert.equal(loaded.providers[0]?.id, "p1");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("分析库：对外只回发脱敏地址，未配置时标记为未配置", () => {
  const dsn = "postgres://analytics:s3cret-pass@db.example.com:5432/qubius";
  const stored: StoredSettings = { ...sample(), analytics: { postgresUrl: dsn } };
  const view = publicSettings(stored);
  assert.equal(view.analytics.configured, true);
  assert.match(view.analytics.maskedUrl, /\*\*\*/);
  assert.equal(view.analytics.maskedUrl.includes("s3cret-pass"), false);
  assert.equal(JSON.stringify(view).includes("s3cret-pass"), false);
  assert.deepEqual(publicSettings(sample()).analytics, { configured: false, maskedUrl: "" });
});

test("分析库：query 只给密码类参数打码，其余参数照常回显", () => {
  // pg-connection-string 也接受 ?password= / ?sslpassword=；这些值必须打码。
  const dsn = "postgres://u:secret@h/db?password=querysecret&sslpassword=hunter2&sslmode=require";
  const view = publicSettings({ ...sample(), analytics: { postgresUrl: dsn } });
  const json = JSON.stringify(view.analytics);
  assert.equal(view.analytics.configured, true);
  assert.equal(
    view.analytics.maskedUrl,
    "postgres://u:***@h/db?password=***&sslpassword=***&sslmode=require",
  );
  assert.equal(json.includes("secret"), false);
  assert.equal(json.includes("querysecret"), false);
  assert.equal(json.includes("hunter2"), false);
  assert.match(view.analytics.maskedUrl, /\*\*\*/);
});

test("分析库补丁：脱敏串里的 *** 沿用已保存密码，其它字段按新值保存", () => {
  const stored: StoredSettings = {
    ...sample(),
    analytics: { postgresUrl: "postgres://u:old-pass@h:5432/db?sslmode=disable" },
  };
  const next = applySettingsPatch(stored, {
    analytics: { postgresUrl: "postgres://u:***@h2:5432/db2?sslmode=require" },
  });
  assert.equal(
    next.analytics?.postgresUrl,
    "postgres://u:old-pass@h2:5432/db2?sslmode=require",
  );
});

test("分析库补丁：undefined 保留，null 或空串清除，合法 URL 保存", () => {
  const dsn = "postgres://u:p@localhost:5432/analytics";
  const configured = applySettingsPatch(sample(), { analytics: { postgresUrl: dsn } });
  assert.equal(configured.analytics?.postgresUrl, dsn);

  // patch.analytics 缺省、对象里缺 postgresUrl 都保留当前值。
  assert.equal(applySettingsPatch(configured, {}).analytics?.postgresUrl, dsn);
  assert.equal(applySettingsPatch(configured, { analytics: {} }).analytics?.postgresUrl, dsn);
  assert.equal(
    applySettingsPatch(configured, { analytics: { postgresUrl: undefined } }).analytics?.postgresUrl,
    dsn,
  );

  // null / 空串 / 纯空白都表示清除。
  assert.equal(applySettingsPatch(configured, { analytics: null }).analytics, undefined);
  assert.equal(applySettingsPatch(configured, { analytics: { postgresUrl: null } }).analytics, undefined);
  assert.equal(applySettingsPatch(configured, { analytics: { postgresUrl: "" } }).analytics, undefined);
  assert.equal(applySettingsPatch(configured, { analytics: { postgresUrl: "   " } }).analytics, undefined);
});

test("分析库补丁：非法协议、非字符串或错误类型抛出中文错误", () => {
  assert.throws(
    () => applySettingsPatch(sample(), { analytics: { postgresUrl: "https://db.example.com" } }),
    /postgres:\/\//,
  );
  assert.throws(
    () => applySettingsPatch(sample(), { analytics: { postgresUrl: 123 } }),
    /必须是字符串/,
  );
  assert.throws(() => applySettingsPatch(sample(), { analytics: "postgres://x" }), /analytics/);
  assert.throws(() => applySettingsPatch(sample(), { analytics: [] }), /analytics/);
});

test("分析库：保存后重新加载仍可用，旧文件没有 analytics 也能正常加载", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-settings-analytics-"));
  try {
    const dsn = "postgres://u:p@localhost:5432/analytics";
    saveSettings(dir, applySettingsPatch(sample(), { analytics: { postgresUrl: dsn } }));
    const loaded = loadSettings(dir);
    assert.equal(loaded.analytics?.postgresUrl, dsn);
    assert.equal(publicSettings(loaded).analytics.configured, true);
    // 连接串必须落盘到 0600 的 settings.json（服务端自用），不能只在内存。
    const raw = fs.readFileSync(path.join(dir, "settings.json"), "utf8");
    assert.equal(raw.includes(dsn), true);

    // 旧版设置文件完全没有 analytics 字段。
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({
      effort: "high",
      maxConcurrent: 4,
      providers: [],
    }));
    const legacy = loadSettings(dir);
    assert.equal(legacy.analytics, undefined);
    assert.deepEqual(publicSettings(legacy).analytics, { configured: false, maskedUrl: "" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("分析库：设置文件里的非法 URL 只丢弃该项，其余设置正常加载", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-settings-analytics-bad-"));
  try {
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({
      effort: "high",
      maxConcurrent: 6,
      analytics: { postgresUrl: "mysql://db.example.com/qubius" },
      providers: [],
    }));
    const loaded = loadSettings(dir);
    assert.equal(loaded.analytics, undefined);
    assert.equal(loaded.maxConcurrent, 6);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("通用 CLI 接口：保存/读取可执行文件、参数模板、环境变量和输出格式", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-settings-cli-"));
  try {
    const next = applySettingsPatch(sample(), {
      providers: [{
        id: "p1",
        name: "Codex",
        kind: "cli",
        baseUrl: "",
        models: ["gpt-5-codex"],
        cli: {
          preset: "codex",
          command: "codex",
          args: ["exec", "--json", "--model", "{model}", "{prompt}"],
          cwd: "subdir",
          env: { OPENAI_API_KEY: "sk-cli", CODEX_HOME: "/tmp/codex-home" },
          outputFormat: "jsonl",
        },
      }],
    });
    saveSettings(dir, next);
    const loaded = loadSettings(dir);
    const provider = loaded.providers[0];
    assert.equal(provider?.kind, "cli");
    assert.equal(provider?.baseUrl, "");
    assert.equal(provider?.apiKey, "");
    assert.deepEqual(provider?.cli, {
      preset: "codex",
      command: "codex",
      args: ["exec", "--json", "--model", "{model}", "{prompt}"],
      cwd: "subdir",
      env: { OPENAI_API_KEY: "sk-cli", CODEX_HOME: "/tmp/codex-home" },
      outputFormat: "jsonl",
    });
    const view = publicSettings(loaded).providers[0];
    assert.equal(view?.hasApiKey, false);
    // 读取接口只回传掩码，不回传 CLI 环境变量的明文。
    assert.deepEqual(view?.cli?.env, {
      OPENAI_API_KEY: CLI_ENV_MASK,
      CODEX_HOME: CLI_ENV_MASK,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI 环境变量提交掩码时沿用旧值，显式清空时删除", () => {
  const base: StoredSettings = {
    ...sample(),
    providers: [{
      id: "c1",
      name: "Codex",
      kind: "cli",
      baseUrl: "",
      apiKey: "",
      models: ["gpt-5-codex"],
      cli: {
        preset: "generic",
        command: "codex",
        args: [],
        env: { OPENAI_API_KEY: "sk-cli", CODEX_HOME: "/tmp/codex-home" },
        outputFormat: "text",
      },
    }],
  };
  assert.deepEqual(publicSettings(base).providers[0]?.cli?.env, {
    OPENAI_API_KEY: CLI_ENV_MASK,
    CODEX_HOME: CLI_ENV_MASK,
  });
  const kept = applySettingsPatch(base, {
    providers: [{
      id: "c1",
      name: "Codex",
      kind: "cli",
      baseUrl: "",
      models: ["gpt-5-codex"],
      cli: {
        preset: "generic",
        command: "codex",
        args: [],
        env: { OPENAI_API_KEY: CLI_ENV_MASK, CODEX_HOME: "/tmp/codex-home" },
        outputFormat: "text",
      },
    }],
  });
  assert.equal(kept.providers[0]?.cli?.env?.OPENAI_API_KEY, "sk-cli");
  assert.equal(kept.providers[0]?.cli?.env?.CODEX_HOME, "/tmp/codex-home");
  const cleared = applySettingsPatch(base, {
    providers: [{
      id: "c1",
      name: "Codex",
      kind: "cli",
      baseUrl: "",
      models: ["gpt-5-codex"],
      cli: {
        preset: "generic",
        command: "codex",
        args: [],
        env: {},
        outputFormat: "text",
      },
    }],
  });
  assert.equal(cleared.providers[0]?.cli?.env, undefined);
});

test("通用 CLI 接口：缺执行配置或非法环境变量名时拒绝保存", () => {
  assert.throws(
    () => applySettingsPatch(sample(), {
      providers: [{
        id: "p1",
        name: "Codex",
        kind: "cli",
        baseUrl: "",
        models: ["gpt-5-codex"],
      }],
    }),
    /CLI 接口缺少执行配置/,
  );
  assert.throws(
    () => applySettingsPatch(sample(), {
      providers: [{
        id: "p1",
        name: "Codex",
        kind: "cli",
        baseUrl: "",
        models: ["gpt-5-codex"],
        cli: {
          preset: "generic",
          command: "my-cli",
          args: ["{prompt}"],
          env: { "BAD-NAME": "x" },
          outputFormat: "text",
        },
      }],
    }),
    /环境变量名无效/,
  );
});

test("通用 CLI 接口：Codex 预设省略参数时补默认 exec --json 参数", () => {
  const next = applySettingsPatch(sample(), {
    providers: [{
      id: "p1",
      name: "Codex",
      kind: "cli",
      baseUrl: "",
      models: ["gpt-5-codex"],
      cli: { preset: "codex", command: "", outputFormat: "jsonl" },
    }],
  });
  assert.equal(next.providers[0]?.cli?.command, "codex");
  assert.deepEqual(next.providers[0]?.cli?.args.slice(0, 3), ["exec", "--json", "--skip-git-repo-check"]);
  assert.equal(next.providers[0]?.cli?.outputFormat, "jsonl");
});

test("旧版 secrets.json 仍可读取，并自动写到 settings.json", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-settings-legacy-name-"));
  try {
    fs.writeFileSync(path.join(dir, "secrets.json"), JSON.stringify({
      effort: "max",
      maxConcurrent: 7,
      providers: [{
        id: "p1",
        name: "官方",
        baseUrl: "https://api.anthropic.com",
        apiKey: secret,
        models: ["sonnet"],
      }],
    }));
    const loaded = loadSettings(dir);
    assert.equal(loaded.maxConcurrent, 7);
    assert.equal(loaded.providers[0]?.apiKey, secret);
    // 读到旧文件后立刻落一份新文件名的副本，下一次启动不再走回退。
    const canonical = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")) as {
      maxConcurrent: number;
    };
    assert.equal(canonical.maxConcurrent, 7);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("旧版设置位于 dataDir/secrets.json 时也能读取并写到配置目录", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rc-settings-legacy-data-"));
  try {
    const configDir = path.join(root, "config");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(configDir);
    fs.mkdirSync(dataDir);
    fs.writeFileSync(path.join(dataDir, "secrets.json"), JSON.stringify({
      maxConcurrent: 5,
      effort: "max",
    }));
    const loaded = loadSettings(configDir, undefined, "primary", dataDir);
    assert.equal(loaded.maxConcurrent, 5);
    assert.equal(loaded.effort, "max");
    const canonical = JSON.parse(fs.readFileSync(path.join(configDir, "settings.json"), "utf8")) as {
      maxConcurrent: number;
    };
    assert.equal(canonical.maxConcurrent, 5);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("副实例使用 settings-secondary.json，不覆盖主实例设置", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-settings-role-"));
  try {
    saveSettings(dir, { ...sample(), maxConcurrent: 4 });
    saveSettings(dir, { ...sample(), maxConcurrent: 9 }, "secondary");
    assert.equal(loadSettings(dir).maxConcurrent, 4);
    assert.equal(loadSettings(dir, undefined, "secondary").maxConcurrent, 9);
    assert.equal(fs.existsSync(path.join(dir, "settings-secondary.json")), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("settings.json 丢失但 .bak 仍在时从备份恢复，不回退到过期旧文件", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-settings-bak-legacy-"));
  try {
    saveSettings(dir, { ...sample(), maxConcurrent: 6 });
    // 模拟新文件丢失、备份仍完好，同时旧布局还残留一份更老的 secrets.json。
    fs.renameSync(path.join(dir, "settings.json"), path.join(dir, "settings.json.bak"));
    fs.writeFileSync(path.join(dir, "secrets.json"), JSON.stringify({
      maxConcurrent: 2,
      effort: "max",
    }));
    const loaded = loadSettings(dir);
    assert.equal(loaded.maxConcurrent, 6);
    // 恢复后写回新文件名，下一次启动不再依赖 .bak。
    const canonical = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")) as {
      maxConcurrent: number;
    };
    assert.equal(canonical.maxConcurrent, 6);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("副实例优先读自己的 dataDir/secrets.json，不读共享配置目录里的旧文件", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rc-settings-role-legacy-"));
  try {
    const configDir = path.join(root, "config");
    const dataDir = path.join(root, "secondary-data");
    fs.mkdirSync(configDir);
    fs.mkdirSync(dataDir);
    fs.writeFileSync(path.join(configDir, "secrets.json"), JSON.stringify({
      maxConcurrent: 1,
      effort: "low",
    }));
    fs.writeFileSync(path.join(dataDir, "secrets.json"), JSON.stringify({
      maxConcurrent: 9,
      effort: "max",
    }));
    const loaded = loadSettings(configDir, undefined, "secondary", dataDir);
    assert.equal(loaded.maxConcurrent, 9);
    assert.equal(loaded.effort, "max");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("项目根目录随设置保存、回发，并能清除或显式拒绝所有新增", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-settings-roots-"));
  try {
    saveSettings(dir, { ...sample(), projectRoots: ["/srv/repos", "~/code"] });
    const loaded = loadSettings(dir);
    assert.deepEqual(loaded.projectRoots, ["/srv/repos", "~/code"]);
    assert.deepEqual(publicSettings(loaded).projectRoots, ["/srv/repos", "~/code"]);

    // null 表示清除设置，沿用 config.yaml / 环境变量 / 默认目录。
    const cleared = applySettingsPatch(loaded, { projectRoots: null });
    assert.equal(cleared.projectRoots, undefined);

    // 空数组合法，表示拒绝所有新增（fail-closed），不能当成“未设置”丢掉。
    const denied = applySettingsPatch(loaded, { projectRoots: [] });
    assert.deepEqual(denied.projectRoots, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("设置页项目根目录去空白、去重，并拒绝非法条目", () => {
  assert.deepEqual(
    applySettingsPatch(sample(), {
      projectRoots: ["  /srv/repos  ", "/srv/repos", "~/code"],
    }).projectRoots,
    ["/srv/repos", "~/code"],
  );
  assert.throws(
    () => applySettingsPatch(sample(), { projectRoots: "/srv/repos" }),
    /项目根目录必须是路径数组/,
  );
  assert.throws(
    () => applySettingsPatch(sample(), { projectRoots: [""] }),
    /项目根目录第 1 项必须是非空字符串/,
  );
  assert.throws(
    () => applySettingsPatch(sample(), { projectRoots: ["~other/code"] }),
    /不支持 ~user 写法/,
  );
});

test("设置文件里非法的项目根目录只回退这一项，不丢接口和密钥", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-settings-roots-bad-"));
  try {
    saveSettings(dir, { ...sample(), projectRoots: ["/srv/repos"] });
    const file = path.join(dir, "settings.json");
    const record = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    record.projectRoots = "/srv/repos";
    fs.writeFileSync(file, JSON.stringify(record));
    const loaded = loadSettings(dir, { projectRoots: ["/fallback"] });
    assert.deepEqual(loaded.projectRoots, ["/fallback"]);
    assert.equal(loaded.providers[0]?.apiKey, secret);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
