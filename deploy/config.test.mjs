import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildInventory } from "./config.mjs";

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rc-config-cli-"));
  const repo = path.join(root, "repo");
  const configDir = path.join(root, "config");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, "config.yaml"),
    `dataDir: '${dataDir}'\nlisten: 127.0.0.1:8787\n`,
  );
  fs.writeFileSync(path.join(configDir, "env"), "QUBIUS_PRIMARY_PORT=8787\n");
  fs.writeFileSync(path.join(configDir, "projects.yaml"), "- id: demo\n");
  fs.writeFileSync(path.join(configDir, "settings.json"), "{}");
  fs.writeFileSync(path.join(configDir, "agents.json"), "[]");
  fs.writeFileSync(path.join(dataDir, "inbox.json"), "{}");
  const env = {
    HOME: root,
    QUBIUS_REPO_DIR: repo,
    QUBIUS_CONFIG_DIR: configDir,
    QUBIUS_SECONDARY: "0",
    QUBIUS_DATA_PRIMARY: dataDir,
  };
  return { root, repo, configDir, dataDir, env };
}

test("buildInventory 列出配置目录里的设置和偏好配置", async () => {
  const { root, configDir, dataDir, env } = fixture();
  try {
    const { settings, entries } = await buildInventory(env);
    assert.equal(settings.role, "primary");
    assert.equal(settings.configDir, configDir);
    assert.equal(settings.dataDir, dataDir);

    const byKey = new Map(entries.map((item) => [item.key, item]));
    assert.equal(byKey.get("settings")?.path, path.join(configDir, "settings.json"));
    assert.equal(byKey.get("settings")?.exists, true);
    assert.equal(byKey.get("settings")?.sensitive, true);
    // 另一实例的设置文件也列出来，方便在主实例里找到副实例的配置。
    assert.equal(byKey.get("settings:peer")?.path, path.join(configDir, "settings-secondary.json"));
    assert.equal(byKey.get("pref:agents.json")?.exists, true);
    assert.equal(byKey.get("pref:skills.json")?.exists, false);
    assert.equal(byKey.get("data:inbox")?.exists, true);
    // 数据目录本身不是文件，exists 为 false，但路径必须指向 dataDir。
    assert.equal(byKey.get("data:dir")?.path, dataDir);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("没有 QUBIUS_CONFIG_DIR 时按 checkout 根的 .qubius-root 指针找配置", async () => {
  const { root, repo, configDir, env } = fixture();
  try {
    fs.writeFileSync(path.join(repo, ".qubius-root"), `${configDir}\n`);
    const pointedEnv = { ...env };
    delete pointedEnv.QUBIUS_CONFIG_DIR;
    const { settings, entries } = await buildInventory(pointedEnv);
    assert.equal(settings.configDir, configDir);
    const settingsEntry = entries.find((item) => item.key === "settings");
    assert.equal(settingsEntry?.path, path.join(configDir, "settings.json"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("副实例使用 settings-secondary.json 和 QUBIUS_DATA_SECONDARY", async () => {
  const { root, configDir, env } = fixture();
  try {
    const secondaryData = path.join(root, "data-secondary");
    const { settings, entries } = await buildInventory({
      ...env,
      QUBIUS_SECONDARY: "1",
      QUBIUS_DATA_SECONDARY: secondaryData,
      QUBIUS_CONFIG_DIR: configDir + "-secondary",
    });
    assert.equal(settings.role, "secondary");
    assert.equal(settings.dataDir, secondaryData);
    const settingsEntry = entries.find((item) => item.key === "settings");
    assert.equal(settingsEntry?.path, path.join(configDir + "-secondary", "settings-secondary.json"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("QUBIUS_PROJECTS_FILE 与部署页一致：env 文件优先，其次进程环境", async () => {
  const { root, configDir, env } = fixture();
  try {
    fs.appendFileSync(path.join(configDir, "env"), "QUBIUS_PROJECTS_FILE=from-env.yaml\n");
    // 两者都有时以 env 文件为准（服务实际读取的也是它）。
    let { entries } = await buildInventory({ ...env, QUBIUS_PROJECTS_FILE: "custom.yaml" });
    assert.equal(
      entries.find((item) => item.key === "projects")?.path,
      path.join(configDir, "from-env.yaml"),
    );
    // env 文件没写时回落到进程环境；相对路径按配置目录解析。
    fs.writeFileSync(path.join(configDir, "env"), "QUBIUS_PRIMARY_PORT=8787\n");
    ({ entries } = await buildInventory({ ...env, QUBIUS_PROJECTS_FILE: "custom.yaml" }));
    assert.equal(
      entries.find((item) => item.key === "projects")?.path,
      path.join(configDir, "custom.yaml"),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("env 文件尚不存在时也显示将要写入的路径", async () => {
  const { root, configDir, dataDir, env } = fixture();
  try {
    fs.rmSync(path.join(configDir, "env"));
    const { entries } = await buildInventory(env);
    assert.equal(
      entries.find((item) => item.key === "env")?.path,
      path.join(configDir, "env"),
    );
    assert.equal(entries.find((item) => item.key === "env")?.exists, false);
    assert.ok(entries.some((item) => item.key === "data:inbox" && item.path.startsWith(dataDir)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
