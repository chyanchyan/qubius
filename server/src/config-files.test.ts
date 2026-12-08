import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { mock } from "node:test";
import {
  SHARED_CONFIG_FILES,
  backupDir,
  buildConfigInventory,
  groupConfigInventory,
  migrateConfigFiles,
  settingsFile,
  settingsFileName,
} from "./config-files.js";

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "rc-config-files-"));
}

test("迁移把 dataDir 里的设置和偏好配置搬到配置目录", () => {
  const root = tmp();
  try {
    const configDir = path.join(root, "config");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, "secrets.json"), JSON.stringify({ maxConcurrent: 7 }));
    fs.writeFileSync(path.join(dataDir, "agents.json"), JSON.stringify([{ id: "a" }]));
    fs.writeFileSync(path.join(dataDir, "project-permissions.json"), JSON.stringify({ p: "auto" }));

    const report = migrateConfigFiles({ configDir, dataDir, role: "primary" });
    assert.equal(report.errors.length, 0);
    assert.equal(report.moved.length, 3);

    assert.equal(
      JSON.parse(fs.readFileSync(settingsFile(configDir, "primary"), "utf8")).maxConcurrent,
      7,
    );
    assert.equal(fs.existsSync(path.join(configDir, "agents.json")), true);
    assert.equal(fs.existsSync(path.join(configDir, "project-permissions.json")), true);
    // 旧位置不再保留配置文件。
    assert.equal(fs.existsSync(path.join(dataDir, "secrets.json")), false);
    assert.equal(fs.existsSync(path.join(dataDir, "agents.json")), false);

    // 幂等：再跑一次什么都不搬。
    const again = migrateConfigFiles({ configDir, dataDir, role: "primary" });
    assert.equal(again.moved.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("副实例的设置文件是 settings-secondary.json，不覆盖主实例", () => {
  const root = tmp();
  try {
    const configDir = path.join(root, "config");
    const primaryData = path.join(root, "data-primary");
    const secondaryData = path.join(root, "data-secondary");
    fs.mkdirSync(primaryData, { recursive: true });
    fs.mkdirSync(secondaryData, { recursive: true });
    fs.writeFileSync(path.join(primaryData, "secrets.json"), JSON.stringify({ maxConcurrent: 4 }));
    fs.writeFileSync(path.join(secondaryData, "secrets.json"), JSON.stringify({ maxConcurrent: 9 }));

    migrateConfigFiles({ configDir, dataDir: primaryData, role: "primary" });
    migrateConfigFiles({ configDir, dataDir: secondaryData, role: "secondary" });

    assert.equal(settingsFileName("primary"), "settings.json");
    assert.equal(settingsFileName("secondary"), "settings-secondary.json");
    assert.equal(
      JSON.parse(fs.readFileSync(settingsFile(configDir, "primary"), "utf8")).maxConcurrent,
      4,
    );
    assert.equal(
      JSON.parse(fs.readFileSync(settingsFile(configDir, "secondary"), "utf8")).maxConcurrent,
      9,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("目标已存在时保留目标且不删除旧文件", () => {
  const root = tmp();
  try {
    const configDir = path.join(root, "config");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, "agents.json"), JSON.stringify([{ id: "new" }]));
    fs.writeFileSync(path.join(dataDir, "agents.json"), JSON.stringify([{ id: "old" }]));

    const report = migrateConfigFiles({ configDir, dataDir, role: "primary" });
    assert.equal(report.moved.length, 0);
    assert.equal(report.skipped.length, 1);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(configDir, "agents.json"), "utf8"))[0].id,
      "new",
    );
    assert.equal(fs.existsSync(path.join(dataDir, "agents.json")), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("配置目录根下的时间戳备份收进 backups/，fixed .bak 不动", () => {
  const root = tmp();
  try {
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, "config.yaml.bak.2026-12-01T00-00-00-000Z"), "old");
    fs.writeFileSync(path.join(configDir, "env.bak.remove-co-qubius-20261203T193020"), "old");
    fs.writeFileSync(path.join(configDir, "settings.json.bak"), "fixed");
    fs.writeFileSync(path.join(configDir, "settings.json"), "{}");

    const report = migrateConfigFiles({
      configDir,
      dataDir: path.join(root, "data"),
      role: "primary",
    });
    assert.equal(report.errors.length, 0);
    assert.equal(
      fs.existsSync(path.join(backupDir(configDir), "config.yaml.bak.2026-12-01T00-00-00-000Z")),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(backupDir(configDir), "env.bak.remove-co-qubius-20261203T193020")),
      true,
    );
    // 恢复逻辑固定读 settings.json.bak，不能被搬走。
    assert.equal(fs.existsSync(path.join(configDir, "settings.json.bak")), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("配置清单覆盖部署配置、运行设置、偏好配置和实例数据", () => {
  const root = tmp();
  try {
    const configDir = path.join(root, "config");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, "settings.json"), "{}");
    fs.writeFileSync(path.join(configDir, "projects.yaml"), "[]\n");

    const entries = buildConfigInventory({
      configDir,
      dataDir,
      role: "primary",
      configFile: path.join(configDir, "config.yaml"),
      envFile: path.join(configDir, "env"),
      projectsFile: path.join(configDir, "projects.yaml"),
      credentialsFile: path.join(configDir, "lan-proxy.credentials"),
      archiveDir: path.join(root, "archive"),
    });
    const byKey = new Map(entries.map((item) => [item.key, item]));
    assert.equal(byKey.get("settings")?.path, path.join(configDir, "settings.json"));
    assert.equal(byKey.get("settings")?.sensitive, true);
    assert.equal(byKey.get("settings")?.exists, true);
    assert.equal(byKey.get("projects")?.exists, true);
    assert.equal(byKey.get("env")?.exists, false);
    assert.equal(byKey.get("data:archive")?.path, path.join(root, "archive"));
    for (const file of SHARED_CONFIG_FILES) {
      assert.ok(byKey.has(`pref:${file.name}`), `缺少 ${file.name}`);
    }

    const groups = groupConfigInventory(entries);
    assert.equal(groups[0]?.title, "部署配置");
    assert.ok(groups.some((group) => group.kind === "preference" && group.entries.length > 0));
    assert.ok(groups.some((group) => group.kind === "data" && group.entries.length > 0));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("迁移不覆盖已存在的目标，旧文件保留", () => {
  const root = tmp();
  try {
    const configDir = path.join(root, "config");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, "agents.json"), JSON.stringify([{ id: "old" }]));
    fs.writeFileSync(path.join(configDir, "agents.json"), JSON.stringify([{ id: "keep" }]));

    const report = migrateConfigFiles({ configDir, dataDir, role: "primary" });

    assert.equal(report.errors.length, 0);
    assert.equal(report.moved.length, 0);
    assert.ok(report.skipped.some((item) => item.path.endsWith("agents.json")));
    // 目标内容不变；源文件也还在，便于人工确认。
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(configDir, "agents.json"), "utf8")),
      [{ id: "keep" }],
    );
    assert.equal(fs.existsSync(path.join(dataDir, "agents.json")), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("跨盘迁移（硬链接 EXDEV）复制并归档旧文件，不因 rename 失败丢配置", () => {
  const root = tmp();
  try {
    const configDir = path.join(root, "config");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, "secrets.json"), JSON.stringify({ maxConcurrent: 3 }));

    const link = mock.method(fs, "linkSync", () => {
      throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
    });
    try {
      const report = migrateConfigFiles({ configDir, dataDir, role: "primary" });
      assert.equal(report.errors.length, 0);
      assert.equal(report.moved.length, 1);
      assert.equal(
        JSON.parse(fs.readFileSync(settingsFile(configDir, "primary"), "utf8")).maxConcurrent,
        3,
      );
      assert.equal(fs.existsSync(path.join(dataDir, "secrets.json")), false);
      const archives = fs.readdirSync(backupDir(configDir));
      assert.ok(archives.some((name) => name.startsWith("secrets.json.migrated-")));
      const mode = fs.statSync(settingsFile(configDir, "primary")).mode & 0o777;
      assert.equal(mode, 0o600);
    } finally {
      link.mock.restore();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("跨盘归档失败时目标仍收紧到 0600", () => {
  const root = tmp();
  try {
    const configDir = path.join(root, "config");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, "secrets.json"), JSON.stringify({ maxConcurrent: 3 }));
    fs.chmodSync(path.join(dataDir, "secrets.json"), 0o644);

    const link = mock.method(fs, "linkSync", () => {
      throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
    });
    const originalCopy = fs.copyFileSync;
    const copy = mock.method(fs, "copyFileSync", (
      from: Parameters<typeof fs.copyFileSync>[0],
      to: Parameters<typeof fs.copyFileSync>[1],
      flags?: number,
    ) => {
      if (String(to).includes(`${path.sep}backups${path.sep}`)) {
        throw Object.assign(new Error("archive blocked"), { code: "EACCES" });
      }
      return originalCopy(from, to, flags);
    });
    try {
      const report = migrateConfigFiles({ configDir, dataDir, role: "primary" });
      assert.equal(report.errors.length, 1);
      const target = settingsFile(configDir, "primary");
      assert.equal(fs.existsSync(target), true);
      // 归档失败提前返回也不能留下 0644 的密钥文件。
      assert.equal(fs.statSync(target).mode & 0o777, 0o600);
    } finally {
      copy.mock.restore();
      link.mock.restore();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("dataDir 与 configDir 相同时不产生多余的 skipped 记录", () => {
  const root = tmp();
  try {
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, "agents.json"), JSON.stringify([{ id: "a" }]));
    const report = migrateConfigFiles({ configDir, dataDir: configDir, role: "primary" });
    assert.equal(report.skipped.length, 0);
    assert.equal(report.errors.length, 0);
    assert.equal(report.moved.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("跨盘迁移在归档失败时保留源文件，目标已经可用", () => {
  const root = tmp();
  try {
    const configDir = path.join(root, "config");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, "agents.json"), JSON.stringify([{ id: "a" }]));

    const link = mock.method(fs, "linkSync", () => {
      throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
    });
    const originalCopy = fs.copyFileSync;
    // 目标复制正常，复制进 backups/ 时失败（例如权限不足）。
    const copy = mock.method(fs, "copyFileSync", (
      from: Parameters<typeof fs.copyFileSync>[0],
      to: Parameters<typeof fs.copyFileSync>[1],
      flags?: number,
    ) => {
      if (String(to).includes(`${path.sep}backups${path.sep}`)) {
        throw Object.assign(new Error("archive blocked"), { code: "EACCES" });
      }
      return originalCopy(from, to, flags);
    });
    try {
      const report = migrateConfigFiles({ configDir, dataDir, role: "primary" });
      assert.equal(report.moved.length, 0);
      assert.equal(report.errors.length, 1);
      // 新目标已写入，旧文件仍在，不会丢配置。
      assert.deepEqual(
        JSON.parse(fs.readFileSync(path.join(configDir, "agents.json"), "utf8")),
        [{ id: "a" }],
      );
      assert.equal(fs.existsSync(path.join(dataDir, "agents.json")), true);
    } finally {
      copy.mock.restore();
      link.mock.restore();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
