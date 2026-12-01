import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  isValidSwarmMaxUnits,
  loadProjectSwarmLimits,
  normalizeSwarmMaxUnits,
  PROJECT_SWARM_FILE,
  resolveSwarmMaxUnits,
  saveProjectSwarmLimits,
} from "./project-swarm.js";

function tempDir(): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qubius-project-swarm-"));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test("项目级 swarm 上限：合法范围 1..256，缺失/非法回退 8", () => {
  assert.equal(normalizeSwarmMaxUnits(undefined), 8);
  assert.equal(normalizeSwarmMaxUnits(0), 8);
  assert.equal(normalizeSwarmMaxUnits(-1), 8);
  assert.equal(normalizeSwarmMaxUnits(4.5), 8);
  assert.equal(normalizeSwarmMaxUnits(Number.NaN), 8);
  assert.equal(normalizeSwarmMaxUnits(Number.POSITIVE_INFINITY), 8);
  assert.equal(normalizeSwarmMaxUnits(257), 8);
  assert.equal(normalizeSwarmMaxUnits(1), 1);
  assert.equal(normalizeSwarmMaxUnits(8), 8);
  assert.equal(normalizeSwarmMaxUnits(256), 256);
  assert.equal(isValidSwarmMaxUnits(8), true);
  assert.equal(isValidSwarmMaxUnits("8"), false);
});

test("项目级 swarm 上限：保存、读取并按项目解析；非法条目被忽略", () => {
  const { dir, cleanup } = tempDir();
  try {
    assert.deepEqual(loadProjectSwarmLimits(dir), {});
    assert.equal(resolveSwarmMaxUnits("qubius", {}), 8);

    saveProjectSwarmLimits(dir, { qubius: 6, chat: 12 });
    assert.deepEqual(loadProjectSwarmLimits(dir), { qubius: 6, chat: 12 });
    assert.equal(resolveSwarmMaxUnits("qubius", loadProjectSwarmLimits(dir)), 6);
    assert.equal(resolveSwarmMaxUnits("missing", loadProjectSwarmLimits(dir)), 8);

    // 手工改坏文件时只丢非法条目，不影响其它项目。
    fs.writeFileSync(
      path.join(dir, PROJECT_SWARM_FILE),
      JSON.stringify({ qubius: 6, broken: 0, text: "8", tooBig: 999 }),
    );
    assert.deepEqual(loadProjectSwarmLimits(dir), { qubius: 6 });
  } finally {
    cleanup();
  }
});

test("项目级 swarm 上限：损坏 JSON 按空映射降级", () => {
  const { dir, cleanup } = tempDir();
  try {
    fs.writeFileSync(path.join(dir, PROJECT_SWARM_FILE), "{ not json");
    assert.deepEqual(loadProjectSwarmLimits(dir), {});
    fs.writeFileSync(path.join(dir, PROJECT_SWARM_FILE), "[]");
    assert.deepEqual(loadProjectSwarmLimits(dir), {});
  } finally {
    cleanup();
  }
});
