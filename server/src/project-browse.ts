import fs from "node:fs";
import path from "node:path";
import { expandHomePath, isTildeUserPath } from "./home-path.js";
import { isInside } from "./permissions.js";

/**
 * 「添加项目 / 新建仓库」弹窗里的目录选择器：只列出允许的项目根目录内的
 * 子目录，供远程浏览器点选，不暴露根目录以外的文件系统。
 */

/** 一次最多返回多少个子目录；超出时标记 truncated，避免超大目录拖慢页面。 */
export const BROWSE_MAX_ENTRIES = 300;

export class BrowseError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "BrowseError";
    this.status = status;
  }
}

export interface BrowseRoot {
  path: string;
  /** 展示用的短名称，通常是目录的最后一段。 */
  name: string;
  /** 根目录当前是否存在；不存在的根目录不能点进去。 */
  exists: boolean;
}

export interface BrowseEntry {
  name: string;
  path: string;
  /** 该目录下是否有 .git（仓库或 worktree 都算），方便挑选已有仓库。 */
  git: boolean;
}

export interface BrowseListing {
  /** 当前目录；没有任何可访问的根目录时为 null。 */
  path: string | null;
  /** 上一级目录；已到允许根目录的边缘时为 null。 */
  parent: string | null;
  roots: BrowseRoot[];
  entries: BrowseEntry[];
  truncated: boolean;
}

function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function displayName(root: string): string {
  const base = path.basename(root);
  return base || root;
}

function isInsideAnyRoot(roots: readonly string[], candidate: string): boolean {
  return roots.some((root) => isInside(root, candidate));
}

/**
 * 列出某个允许根目录下的子目录。
 *
 * - `target` 为空时从第一个存在的根目录开始；
 * - 相对路径按 `baseDir`（配置目录）解析、支持 `~/`，和新增项目接口保持一致；
 * - 目标必须在允许的根目录内（跟随软链接后），否则 403；
 * - 只返回目录，跳过普通文件、读不到权限的条目和指向根目录外的软链接。
 */
export function browseProjectDirs(input: {
  target?: string;
  roots: readonly string[];
  baseDir: string;
  env?: NodeJS.ProcessEnv;
}): BrowseListing {
  const env = input.env ?? process.env;
  const roots = [...new Set(input.roots)];
  const rootViews = roots.map((root) => ({
    path: root,
    name: displayName(root),
    exists: isDirectory(root),
  }));

  const raw = (input.target ?? "").trim();
  let current: string | null;
  if (raw) {
    if (isTildeUserPath(raw)) {
      throw new BrowseError(400, "不支持 ~user 写法，请使用 ~/... 或绝对路径");
    }
    const resolved = path.resolve(input.baseDir, expandHomePath(raw, env));
    if (!isInsideAnyRoot(roots, resolved)) {
      throw new BrowseError(403, `路径不在允许的项目根目录内：${resolved}`);
    }
    let isDir = false;
    try {
      isDir = fs.statSync(resolved).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      throw new BrowseError(404, `目录不存在或不可访问：${resolved}`);
    }
    // 统一按真实路径返回，软链接目录也显示实际位置，后续“上一级”不会跳回链接本身。
    try {
      current = fs.realpathSync.native(resolved);
    } catch {
      current = resolved;
    }
  } else {
    // 没有指定路径时落到第一个存在的根目录；全部不存在就返回空列表。
    const first = roots.find((root) => isDirectory(root));
    if (first) {
      try {
        current = fs.realpathSync.native(first);
      } catch {
        current = first;
      }
    } else {
      current = null;
    }
  }

  if (!current) {
    return { path: null, parent: null, roots: rootViews, entries: [], truncated: false };
  }

  // 上一级必须仍然落在某个允许根目录里；否则选择器不该把用户带出允许范围。
  let parent: string | null = null;
  const up = path.dirname(current);
  if (up !== current && isInsideAnyRoot(roots, up) && isDirectory(up)) parent = up;

  const entries: BrowseEntry[] = [];
  let truncated = false;
  try {
    const dirents = fs.readdirSync(current, { withFileTypes: true });
    const candidates = dirents
      .filter((dirent) => dirent.isDirectory() || dirent.isSymbolicLink())
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of candidates) {
      const full = path.join(current, dirent.name);
      // 软链接要跟随后再判断：指向根目录外的目录不能出现在列表里，
      // 否则点进去只会得到 403，或者把根目录外的结构暴露出来。
      if (!isDirectory(full) || !isInsideAnyRoot(roots, full)) continue;
      if (entries.length >= BROWSE_MAX_ENTRIES) {
        truncated = true;
        break;
      }
      entries.push({
        name: dirent.name,
        path: full,
        git: fs.existsSync(path.join(full, ".git")),
      });
    }
  } catch {
    throw new BrowseError(403, `无法读取目录：${current}`);
  }

  return { path: current, parent, roots: rootViews, entries, truncated };
}
