import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_SWARM_MAX_UNITS,
  SWARM_MAX_UNITS_MAX,
  SWARM_MAX_UNITS_MIN,
} from "./swarm-role.js";

/**
 * 项目级 swarm 单元上限的持久化。
 *
 * 单独写在 dataDir 下的 JSON 里，而不是改 config.yaml / projects.yaml：
 * - 内置「普通对话」和 config.yaml 里的项目也能配置，不需要用户改配置文件；
 * - 与 project-permissions.json 同一模式，读取失败按空映射降级；
 * - 只有 swarm 拆解读取它，不进入 prl / ser / plan 的并发参数。
 */

export const PROJECT_SWARM_FILE = "project-swarm.json";

/** 是否是合法的项目级 swarm 上限（1..256 的整数）。 */
export function isValidSwarmMaxUnits(value: unknown): value is number {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= SWARM_MAX_UNITS_MIN
    && value <= SWARM_MAX_UNITS_MAX;
}

/** 非法/缺失回退默认 8。 */
export function normalizeSwarmMaxUnits(value: unknown): number {
  return isValidSwarmMaxUnits(value) ? value : DEFAULT_SWARM_MAX_UNITS;
}

export function loadProjectSwarmLimits(dataDir: string): Record<string, number> {
  const file = path.join(dataDir, PROJECT_SWARM_FILE);
  if (!fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const saved: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (isValidSwarmMaxUnits(value)) saved[key] = value;
    }
    return saved;
  } catch {
    return {};
  }
}

export function saveProjectSwarmLimits(
  dataDir: string,
  saved: Record<string, number>,
): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, PROJECT_SWARM_FILE);
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(saved, null, 2)}\n`);
  try {
    fs.chmodSync(temp, 0o600);
  } catch {
    // Windows 上 chmod 可能无效，文件仍然只放在 dataDir。
  }
  fs.renameSync(temp, file);
}

/** 读取项目的有效上限；未配置/非法时回退 8。 */
export function resolveSwarmMaxUnits(
  projectId: string,
  saved: Record<string, number>,
): number {
  return normalizeSwarmMaxUnits(saved[projectId]);
}
