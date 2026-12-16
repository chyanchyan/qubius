import fs from "node:fs";
import path from "node:path";

/**
 * 项目顺序的持久化。
 *
 * 单独写在配置目录下的 JSON 里，而不是改 config.yaml / projects.yaml：
 * - 内置「普通对话」、config.yaml 里的项目和运行期添加的项目都能一起排序；
 * - 与 project-permissions.json / project-swarm.json 同一模式，读取失败按空顺序降级；
 * - 内置项目始终固定在最前面，其余项目按保存的顺序排列，未知的新项目追加在末尾。
 */

export const PROJECT_ORDER_FILE = "project-order.json";

export function loadProjectOrder(configDir: string): string[] {
  const file = path.join(configDir, PROJECT_ORDER_FILE);
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    const order: string[] = [];
    const seen = new Set<string>();
    for (const value of parsed) {
      if (typeof value !== "string") continue;
      const id = value.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      order.push(id);
    }
    return order;
  } catch {
    return [];
  }
}

export function saveProjectOrder(configDir: string, order: readonly string[]): void {
  fs.mkdirSync(configDir, { recursive: true });
  const file = path.join(configDir, PROJECT_ORDER_FILE);
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(order, null, 2)}\n`);
  try {
    fs.chmodSync(temp, 0o600);
  } catch {
    // Windows 上 chmod 可能无效，文件仍然只放在 configDir。
  }
  fs.renameSync(temp, file);
}

/**
 * 按保存的顺序排列项目：内置项目固定在最前，然后是保存过顺序的项目，
 * 没出现在顺序里的项目（例如刚添加还没参与排序）保持原相对顺序追加在末尾。
 */
export function orderProjects<T extends { id: string; builtin?: boolean }>(
  projects: readonly T[],
  order: readonly string[],
): T[] {
  const known = new Set(projects.map((project) => project.id));
  const rank = new Map<string, number>();
  for (const [index, id] of order.entries()) {
    if (known.has(id) && !rank.has(id)) rank.set(id, index);
  }

  const sortGroup = (items: T[]): T[] => items
    .map((project, index) => ({ project, index }))
    .sort((a, b) => {
      const ai = rank.get(a.project.id);
      const bi = rank.get(b.project.id);
      if (ai !== undefined && bi !== undefined) return ai - bi;
      if (ai !== undefined) return -1;
      if (bi !== undefined) return 1;
      return a.index - b.index;
    })
    .map((item) => item.project);

  const builtin = sortGroup(projects.filter((project) => project.builtin));
  const rest = sortGroup(projects.filter((project) => !project.builtin));
  return [...builtin, ...rest];
}
