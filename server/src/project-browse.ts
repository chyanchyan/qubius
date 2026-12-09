import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandHomePath, isTildeUserPath } from "./home-path.js";

/**
 * 「添加项目 / 新建仓库」弹窗里的目录选择器：可以浏览整个文件系统，
 * 只列出子目录。这里不做项目根目录限制——选中的路径是否允许新增项目，
 * 仍由 POST /api/projects 校验，前端据 403 提示把目录加入白名单。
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

export interface BrowseShortcut {
  path: string;
  /** 展示用的短名称，通常是目录的最后一段。 */
  name: string;
  /** 该目录当前是否存在；不存在的快捷入口不能点进去。 */
  exists: boolean;
}

export interface BrowseEntry {
  name: string;
  path: string;
  /** 该目录下是否有 .git（仓库或 worktree 都算），方便挑选已有仓库。 */
  git: boolean;
}

export interface BrowseListing {
  /** 当前目录；没有任何可访问的目录时为 null。 */
  path: string | null;
  /** 上一级目录；已到文件系统根目录时为 null。 */
  parent: string | null;
  /** 快捷入口：允许新增项目的根目录、主目录、文件系统根目录等；不是浏览边界。 */
  shortcuts: BrowseShortcut[];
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

function realpathOr(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return target;
  }
}

function displayName(dir: string): string {
  const base = path.basename(dir);
  if (base) return base;
  // Windows 盘符根（D:\）的 basename 是空串，用去掉尾部分隔符的根作为名称。
  return dir.replace(/[\\/]+$/, "") || dir;
}

function homeDirectory(env: NodeJS.ProcessEnv): string {
  return env.HOME || env.USERPROFILE || os.homedir();
}

/** 本机存在的 Windows 盘符根（A:\ 到 Z:\）；其它平台返回空数组。 */
function windowsDrives(platform: NodeJS.Platform): string[] {
  if (platform !== "win32") return [];
  const drives: string[] = [];
  for (let code = 65; code <= 90; code += 1) {
    const root = `${String.fromCharCode(code)}:\\`;
    if (isDirectory(root)) drives.push(root);
  }
  return drives;
}

function shortcutKey(target: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(target);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * 快捷入口：允许的项目根目录排在前面，随后是主目录、文件系统根目录和
 * （Windows 上）各个盘符。只用于界面上快速跳转，不代表可浏览范围。
 */
function buildShortcuts(
  projectRoots: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): BrowseShortcut[] {
  const candidates: Array<{ path: string; name: string }> = projectRoots.map((root) => ({
    path: root,
    name: displayName(root),
  }));
  const home = homeDirectory(env);
  candidates.push({ path: home, name: "主目录" });
  const fsRoot = path.parse(path.resolve(home)).root;
  if (fsRoot) {
    candidates.push({ path: fsRoot, name: displayName(fsRoot) });
  }
  for (const drive of windowsDrives(platform)) {
    candidates.push({ path: drive, name: displayName(drive) });
  }

  const seen = new Set<string>();
  const shortcuts: BrowseShortcut[] = [];
  for (const candidate of candidates) {
    const key = shortcutKey(candidate.path, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    shortcuts.push({ ...candidate, exists: isDirectory(candidate.path) });
  }
  return shortcuts;
}

/**
 * 列出某个目录下的子目录。
 *
 * - `target` 为空时从主目录开始（主目录不可用时退回第一个存在的快捷入口）；
 * - 相对路径按 `baseDir`（配置目录）解析、支持 `~/`，和新增项目接口保持一致；
 * - 不做根目录限制，可以逐级浏览整个文件系统；是否允许新增项目仍由
 *   POST /api/projects 判断；
 * - 只返回目录，跳过普通文件和读不到权限的条目。
 */
export function browseProjectDirs(input: {
  target?: string;
  /** 快捷入口里的项目根目录；只是界面快捷方式，不是浏览边界。 */
  projectRoots?: readonly string[];
  baseDir: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): BrowseListing {
  const env = input.env ?? process.env;
  const platform = input.platform ?? process.platform;
  const shortcuts = buildShortcuts(input.projectRoots ?? [], env, platform);

  const raw = (input.target ?? "").trim();
  let current: string | null = null;
  if (raw) {
    if (isTildeUserPath(raw)) {
      throw new BrowseError(400, "不支持 ~user 写法，请使用 ~/... 或绝对路径");
    }
    const resolved = path.resolve(input.baseDir, expandHomePath(raw, env));
    if (!isDirectory(resolved)) {
      throw new BrowseError(404, `目录不存在或不可访问：${resolved}`);
    }
    // 统一按真实路径返回，软链接目录也显示实际位置，后续“上一级”不会跳回链接本身。
    current = realpathOr(resolved);
  } else {
    const home = homeDirectory(env);
    const first = isDirectory(home) ? home : shortcuts.find((item) => item.exists)?.path;
    current = first ? realpathOr(first) : null;
  }

  if (!current) {
    return { path: null, parent: null, shortcuts, entries: [], truncated: false };
  }

  // 到文件系统根目录（/ 或 D:\）后不再提供上一级。
  const up = path.dirname(current);
  const parent = up !== current && isDirectory(up) ? up : null;

  const entries: BrowseEntry[] = [];
  let truncated = false;
  try {
    const dirents = fs.readdirSync(current, { withFileTypes: true });
    const candidates = dirents
      .filter((dirent) => dirent.isDirectory() || dirent.isSymbolicLink())
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of candidates) {
      const full = path.join(current, dirent.name);
      // 软链接跟随后确认仍是目录；指向普通文件的链接不列出。
      if (!isDirectory(full)) continue;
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

  return { path: current, parent, shortcuts, entries, truncated };
}
