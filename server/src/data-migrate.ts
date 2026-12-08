import fs from "node:fs";
import path from "node:path";

/**
 * 部署切换数据目录时的辅助迁移：把旧数据目录里的实例数据复制到新目录。
 *
 * 只复制、不删除旧目录。同名文件只有源比目标新时才覆盖：新目录里可能有
 * 更新的会话，迁移失败或中途放弃时旧数据也仍然完整。git worktree 目录（worktrees/、
 * unit-worktrees/）体积大且可以由 git 重建，默认不迁移；旧目录里留下的
 * worktree 路径对旧会话仍然有效。
 */

/** 数据目录顶层只在运行期使用的文件：新实例启动时会重新生成，不迁移。 */
const RUNTIME_FILE_NAMES = new Set([
  "qubius.pid",
  "lan-proxy.pid",
  "shutdown-token",
  "secondary.json",
  "secondary.lock",
  "deploy.lock",
  ".deploy-stamp",
]);

/** 日志/锁/pid 文件同样只在运行期有意义。 */
const RUNTIME_FILE_SUFFIXES = [".log", ".pid", ".lock"];

/** 可由 git 重建、体积通常很大的工作区目录，默认不迁移。 */
const REBUILDABLE_DIR_NAMES = new Set(["worktrees", "unit-worktrees"]);

export interface DataDirMigrationOptions {
  /** 连 worktrees/、unit-worktrees/ 一起复制；默认 false。 */
  includeWorktrees?: boolean;
}

export interface DataDirMigrationResult {
  from: string;
  to: string;
  /** 复制成功的文件数。 */
  files: number;
  /** 复制成功的字节数。 */
  bytes: number;
  /** 目标目录已有且不比源文件旧、因此未覆盖的数量。 */
  skipped: number;
  /** 目标同名文件比源文件旧、已用源文件覆盖的数量（重复迁移时追平增量）。 */
  updated: number;
  /** 运行期文件（pid/log/锁）未迁移的数量。 */
  excluded: number;
  /** 可重建的 worktree 目录未迁移的数量。 */
  worktrees: number;
  /** 符号链接等非普通文件未迁移的数量。 */
  ignored: number;
}

/** 迁移参数或目标目录不符合要求；部署页会把文案直接展示给用户。 */
export class DataDirMigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DataDirMigrationError";
  }
}

/**
 * 把 from 目录里的文件递归复制到 to；目标里不比源旧的文件保持原样。
 * from 不存在时返回零计数（没有旧数据可迁移，不算失败）。
 */
export async function migrateDataDir(
  from: string,
  to: string,
  options: DataDirMigrationOptions = {},
): Promise<DataDirMigrationResult> {
  const fromResolved = validateDataDir(from, "旧数据目录");
  const toResolved = validateDataDir(to, "新数据目录");
  // path.relative 在 Windows 上不区分大小写，能同时拦住“同一个目录”和互相包含。
  if (isInside(fromResolved, toResolved) || isInside(toResolved, fromResolved)) {
    throw new DataDirMigrationError("新旧数据目录不能相同或互相包含");
  }

  const result: DataDirMigrationResult = {
    from: fromResolved,
    to: toResolved,
    files: 0,
    bytes: 0,
    skipped: 0,
    updated: 0,
    excluded: 0,
    worktrees: 0,
    ignored: 0,
  };

  let sourceStat: fs.Stats;
  try {
    sourceStat = await fs.promises.lstat(fromResolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return result;
    throw error;
  }
  if (!sourceStat.isDirectory()) {
    throw new DataDirMigrationError(`旧数据目录不是目录：${fromResolved}`);
  }

  try {
    await fs.promises.mkdir(toResolved, { recursive: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new DataDirMigrationError(`新数据目录不是目录：${toResolved}`);
    }
    throw error;
  }
  await copyTree(fromResolved, toResolved, 0, result, options);
  return result;
}

function validateDataDir(value: string, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new DataDirMigrationError(`${label}不能为空`);
  if (!path.isAbsolute(value)) throw new DataDirMigrationError(`${label}必须是绝对路径`);
  const resolved = path.resolve(value);
  if (resolved === path.parse(resolved).root) {
    throw new DataDirMigrationError(`${label}不能是文件系统根目录`);
  }
  return resolved;
}

/** child 与 parent 相同或位于其内部。 */
function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** 顶层运行期文件；只在数据目录根上判断，避免误伤 worktree 里的同名项目文件。 */
function isRuntimeFile(name: string): boolean {
  return RUNTIME_FILE_NAMES.has(name)
    || RUNTIME_FILE_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

async function copyTree(
  sourceDir: string,
  targetDir: string,
  depth: number,
  result: DataDirMigrationResult,
  options: DataDirMigrationOptions,
): Promise<void> {
  const entries = await fs.promises.readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    if (depth === 0 && isRuntimeFile(entry.name)) {
      result.excluded += 1;
      continue;
    }
    if (depth === 0 && !options.includeWorktrees && REBUILDABLE_DIR_NAMES.has(entry.name)) {
      result.worktrees += 1;
      continue;
    }
    const source = path.join(sourceDir, entry.name);
    if (entry.isSymbolicLink()) {
      // 不跟随链接：可能指向数据目录之外，复制内容或删旧时容易误伤。
      result.ignored += 1;
      continue;
    }
    const target = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      await ensureDirectory(target);
      await copyTree(source, target, depth + 1, result, options);
      continue;
    }
    if (!entry.isFile()) {
      result.ignored += 1;
      continue;
    }
    await copyFileIfMissing(source, target, result);
  }
}

async function ensureDirectory(target: string): Promise<void> {
  let stat: fs.Stats | undefined;
  try {
    stat = await fs.promises.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (stat && !stat.isDirectory()) {
    throw new DataDirMigrationError(`新数据目录里的同名路径不是目录：${target}`);
  }
  await fs.promises.mkdir(target, { recursive: true });
}

async function copyFileIfMissing(
  source: string,
  target: string,
  result: DataDirMigrationResult,
): Promise<void> {
  const sourceStat = await fs.promises.lstat(source);
  let targetStat: fs.Stats | undefined;
  try {
    targetStat = await fs.promises.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  if (targetStat) {
    if (!targetStat.isFile()) {
      throw new DataDirMigrationError(`新数据目录里的同名路径不是文件：${target}`);
    }
    // 目标不比源旧就不覆盖：新实例可能已经在目标目录里写过更新的会话。
    // 重复迁移时源文件更新（例如上次迁移后旧实例又落盘）则追平。
    if (sourceStat.mtimeMs <= targetStat.mtimeMs) {
      result.skipped += 1;
      return;
    }
  }

  try {
    // 目标不存在时用 COPYFILE_EXCL：即使探测之后被创建，也不会覆盖。
    await fs.promises.copyFile(
      source,
      target,
      targetStat ? 0 : fs.constants.COPYFILE_EXCL,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      result.skipped += 1;
      return;
    }
    throw error;
  }
  // 尽量保留权限位和修改时间：secrets 是 0600，会话/图片也靠 mtime 判断新旧。
  await fs.promises.chmod(target, sourceStat.mode & 0o777).catch(() => undefined);
  await fs.promises.utimes(target, sourceStat.atime, sourceStat.mtime).catch(() => undefined);
  if (targetStat) result.updated += 1;
  else result.files += 1;
  result.bytes += sourceStat.size;
}
