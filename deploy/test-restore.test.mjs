// deploy/restore.mjs 的角色选择单元测试：主/副实例共用配置目录时，
// 恢复归档目录必须读当前角色自己的设置文件。
import { test } from "node:test";
import assert from "node:assert/strict";
import { selectSnapshotSettingsFile } from "./restore.mjs";

const files = [
  { path: "config/settings.json", source: "/backup/primary/settings.json" },
  { path: "config/settings-secondary.json", source: "/backup/secondary/settings.json" },
];

test("副实例恢复优先选 settings-secondary.json", () => {
  assert.equal(
    selectSnapshotSettingsFile(files, "secondary")?.path,
    "config/settings-secondary.json",
  );
});

test("主实例恢复优先选 settings.json", () => {
  assert.equal(selectSnapshotSettingsFile(files, "primary")?.path, "config/settings.json");
});

test("缺少对应角色时先回退旧版 data/secrets.json，再回退另一份", () => {
  assert.equal(
    selectSnapshotSettingsFile([files[0]], "secondary")?.path,
    "config/settings.json",
  );
  // 同时存在旧版自身设置和另一角色的设置时，必须选自己那份。
  assert.equal(
    selectSnapshotSettingsFile(
      [files[0], { path: "data/secrets.json", source: "/old" }],
      "secondary",
    )?.path,
    "data/secrets.json",
  );
  assert.equal(
    selectSnapshotSettingsFile([{ path: "data/secrets.json", source: "/old" }], "primary")?.path,
    "data/secrets.json",
  );
  assert.equal(selectSnapshotSettingsFile([], "primary"), undefined);
});
