/**
 * 单元独立工作区：prl 每个工作单元一个独立 git worktree 的唯一实现。
 *
 * 最终接口（冻结）：
 * - createUnitWorkspace({ projectPath, projectId, sessionId, unitIndex, baseCommit, dataDir? })
 *     → { id, unitIndex, cwd, branch, baseCommit, projectPath, dataDir }
 * - removeUnitWorkspace(ws) → Promise<void>
 * - readUnitDiff(ws, { files?, maxChars? }) → { text, uncovered?, isolated? }
 * - mergeUnitWorkspace(ws, targetCwd, { message? }?) → { ok, conflicts, reason? }
 * - unitWorkspaceBranch(sessionId, unitIndex) → 规范单元分支名 qubius/<sessionId>-unit-<n>
 * - listUnitWorkspaces({ dataDir, projectId, sessionId, projectPath }) → 按布局扫描遗留工作区
 *   服务重启后内存句柄丢失时，用它找回本会话遗留的单元工作区并清理，避免永久泄漏。
 *
 * 扫描语义：listUnitWorkspaces 对目录不存在、无读权限、非法 projectId/sessionId
 * 等一律返回 []，不抛错；只接受名字规范为 unit-<n> 且存在 .git 的目录。
 *
 * 存储路径：
 * - worktree：<dataDir>/unit-worktrees/<projectId>/<sessionId>/unit-<n>
 *   dataDir 缺省为 path.join(os.tmpdir(), "qubius-unit-worktrees")，生产环境应显式传入
 *   （通常用 qubius 数据目录），确保工作区落在会话 worktree 之外并可持久清理。
 * - 分支：qubius/<sessionId>-unit-<n>；id 为 <projectId>/<sessionId>/unit-<n>。
 *   单元分支刻意不平铺在会话分支 qubius/<sessionId> 之下：git ref 里
 *   `qubius/<sessionId>` 是叶子，不能再有 `qubius/<sessionId>/unit-<n>`，
 *   否则会报 "cannot lock ref ... exists; cannot create"。仍以 qubius/ 开头，
 *   便于现有会话分支清理策略识别。
 * - projectId / sessionId 必须是路径安全片段：拒绝空串、`.`/`..`、路径分隔符、
 *   绝对路径、盘符和控制字符；unitIndex 必须是非负整数。单元路径也不得落在
 *   projectPath 内部。
 *
 * 错误语义：
 * - 项目不是 git 仓库时 createUnitWorkspace 抛 UnitWorkspaceUnavailableError
 *   （code = "not-git"），调用方据此降级为在会话工作区直接执行；不会返回半成品对象。
 * - baseCommit 只接受 7-64 位十六进制 SHA，并用 `git rev-parse --verify <sha>^{commit}`
 *   校验；格式非法或解析不到提交时回退当前 HEAD，并打印 warn。返回的 baseCommit
 *   始终是解析后的完整提交 SHA，保证后续 diff 基线稳定。
 * - readUnitDiff 不抛错：worktree 不存在或不是 git 工作区时返回
 *   { text: "（单元工作区不可用：…）", isolated: false }，且不返回 uncovered。
 * - removeUnitWorkspace 尽力而为，每一步独立 catch，从不抛错（只打印 warn）。
 * - mergeUnitWorkspace 不抛错：目标不是 git 仓库、单元工作区不可用、合并冲突或
 *   目标有未提交改动导致合并无法开始时，都返回 { ok: false, conflicts, reason }；
 *   失败的合并会 `git merge --abort` 回滚，绝不在目标目录留下半合并状态。
 *
 * 非 git 回退规则：create 抛可识别错误让调用方降级；read 返回安全降级文本；
 * merge 在目标或单元工作区不可用时直接失败，不做任何破坏性 git 操作。
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { childEnv } from "./child-env.js";
import {
  READ_ONLY_GIT_CONFIG,
  SESSION_BRANCH_PREFIX,
  changedPaths,
  diffSummary,
  headCommit,
  normalizeReviewPaths,
  redactGitCredentials,
  removeDirWithRetry,
  untrackedText,
} from "./worktree.js";

const exec = promisify(execFile);

const PROBE_TIMEOUT_MS = 10_000;
const WORKTREE_TIMEOUT_MS = 120_000;
const DIFF_TIMEOUT_MS = 60_000;
const GIT_ACTION_TIMEOUT_MS = 120_000;
const PROBE_MAX_BUFFER = 1_000_000;
const WORKTREE_MAX_BUFFER = 2_000_000;
const DIFF_MAX_BUFFER = 10_000_000;
const GIT_ACTION_MAX_BUFFER = 2_000_000;

const DEFAULT_MAX_DIFF_CHARS = 60_000;
/** baseCommit 只接受完整或缩写的十六进制 SHA，拒绝分支名、选项和任意字符串。 */
const BASE_COMMIT_RE = /^[0-9a-f]{7,64}$/i;
const COMMIT_SHA_RE = /^[0-9a-f]{40,64}$/i;
/** tracked patch 与 untracked 内容各自最多分走总预算的 60% / 40%。 */
const TRACKED_BUDGET_RATIO = 0.6;
const MAX_UNIT_COMMIT_MESSAGE = 500;

/** 单元工作区对象；后续 diff / merge / remove 都以它为句柄。 */
export interface UnitWorkspace {
  /** `<projectId>/<sessionId>/unit-<n>`，用于日志和去重。 */
  id: string;
  unitIndex: number;
  /** 独立 worktree 的绝对路径。 */
  cwd: string;
  /** 单元分支名 `qubius/<sessionId>-unit-<n>`（与会话分支 `qubius/<sessionId>` 不嵌套）。 */
  branch: string;
  /** 创建时的基线提交（完整 SHA）；readUnitDiff 以它为基线。 */
  baseCommit: string;
  /** 所属项目仓库路径（git 命令的注册目标）。 */
  projectPath: string;
  /** unit-worktrees 的根数据目录（绝对路径）。 */
  dataDir: string;
}

export interface UnitDiffResult {
  text: string;
  /**
   * files 过滤清单之外、但该 worktree 相对基线确实改动了的路径。
   * files 为空（或过滤后为空）时不返回该字段。
   */
  uncovered?: string[];
  /** true 表示内容来自独立工作区；false 表示工作区不可用、已降级。 */
  isolated?: boolean;
}

export interface UnitMergeResult {
  ok: boolean;
  /** 合并失败时无法自动解决的冲突路径；非冲突失败为空数组。 */
  conflicts: string[];
  reason?: string;
}

export type UnitWorkspaceUnavailableCode = "not-git";

/** 项目不是 git 仓库，调用方应降级到会话工作区。 */
export class UnitWorkspaceUnavailableError extends Error {
  readonly code: UnitWorkspaceUnavailableCode = "not-git";
  constructor(message: string) {
    super(message);
    this.name = "UnitWorkspaceUnavailableError";
  }
}

function readOnlyEnv(): NodeJS.ProcessEnv {
  // 只读查询禁用 fsmonitor，且不刷新 index、不和 agent 的 git 操作抢锁。
  return { ...childEnv(process.env), GIT_OPTIONAL_LOCKS: "0" };
}

function writeEnv(): NodeJS.ProcessEnv {
  // 写操作不交互、不让 git 打开编辑器；merge 的提交信息用 --no-edit 保持。
  return {
    ...childEnv(process.env),
    GIT_TERMINAL_PROMPT: "0",
    GIT_MERGE_AUTOEDIT: "no",
  };
}

/** 与 worktree.ts 内部 gitError 等价的错误整理；后者没有导出，这里保留同一口径。 */
function formatGitError(error: unknown, fallback: string): Error {
  const err = error as
    | (NodeJS.ErrnoException & { killed?: boolean; signal?: string | null; stderr?: string | Buffer })
    | undefined;
  if (err?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return new Error(`${fallback}：输出超过上限`);
  }
  if (err?.signal) return new Error(`${fallback}：进程被终止（${err.signal}）`);
  if (err?.killed) return new Error(`${fallback}：进程被终止`);
  const stderr = typeof err?.stderr === "string" ? redactGitCredentials(err.stderr.trim()) : "";
  if (stderr) return new Error(`${fallback}：${stderr}`);
  const message = error instanceof Error ? redactGitCredentials(error.message) : fallback;
  return new Error(`${fallback}：${message}`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? redactGitCredentials(error.message) : String(error);
}

function assertSafeSegment(label: string, value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} 不能为空`);
  }
  if (value === "." || value === "..") {
    throw new Error(`${label} 不能是 ${value}`);
  }
  // 换行/控制字符会污染日志与分支名；路径分隔符和盘符会把目录带出布局。
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`${label} 不能包含控制字符`);
  }
  if (/[\\/]/.test(value) || path.isAbsolute(value) || /^[A-Za-z]:/.test(value)) {
    throw new Error(`${label} 不能包含路径分隔符或绝对路径：${value}`);
  }
  if (value.length > 200) {
    throw new Error(`${label} 过长`);
  }
}

function assertUnitIndex(unitIndex: unknown): asserts unitIndex is number {
  if (!Number.isInteger(unitIndex) || (unitIndex as number) < 0) {
    throw new Error(`unitIndex 必须是非负整数：${String(unitIndex)}`);
  }
}

function unitBranch(sessionId: string, unitIndex: number): string {
  // 不能用 qubius/<sessionId>/unit-<n>：会话分支 qubius/<sessionId> 已占住
  // refs/heads 下的叶子，git 不允许再建它的子路径。用连字符平铺避免 D/F 冲突。
  return `${SESSION_BRANCH_PREFIX}${sessionId}-unit-${unitIndex}`;
}

/**
 * 规范单元分支名 `qubius/<sessionId>-unit-<n>`。非法 sessionId / unitIndex
 * 直接抛错；扫描和清理侧使用 listUnitWorkspaces / 从 ws.id 推导。
 */
export function unitWorkspaceBranch(sessionId: string, unitIndex: number): string {
  assertSafeSegment("sessionId", sessionId);
  assertUnitIndex(unitIndex);
  return unitBranch(sessionId, unitIndex);
}

/** 单元目录名 `unit-<n>`；只接受规范写法（拒绝 `unit-01` 之类，便于回构布局）。 */
const UNIT_DIR_RE = /^unit-(\d+)$/;

function parseUnitDirName(name: string): number | undefined {
  const match = UNIT_DIR_RE.exec(name);
  if (!match) return undefined;
  const index = Number(match[1]);
  if (!Number.isSafeInteger(index) || index < 0) return undefined;
  if (name !== `unit-${index}`) return undefined;
  return index;
}

function unitWorkspaceId(projectId: string, sessionId: string, unitIndex: number): string {
  return `${projectId}/${sessionId}/unit-${unitIndex}`;
}

function unitWorkspacePath(
  dataDir: string,
  projectId: string,
  sessionId: string,
  unitIndex: number,
): string {
  return path.join(dataDir, "unit-worktrees", projectId, sessionId, `unit-${unitIndex}`);
}

/**
 * `path.relative` 的结果是否表示「子路径在父路径内部」。
 *
 * 不能只写 `!rel.startsWith("..")`：`..data`、`..foo` 是合法的普通目录名，
 * 但相对路径恰好以 `..` 开头。必须按路径段判断：只有单独的 `..` 或以
 * `..<sep>` 开头才是跳出父目录。
 */
function isRelativeInside(rel: string): boolean {
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function isInside(parent: string, child: string): boolean {
  return isRelativeInside(path.relative(parent, child));
}

/** 判断目录是否在 git 工作区里；目录不存在、不是仓库都返回 false，不抛错。 */
async function isGitWorkTree(dir: string): Promise<boolean> {
  if (typeof dir !== "string" || dir.length === 0) return false;
  try {
    const { stdout } = await exec(
      "git",
      ["-C", dir, ...READ_ONLY_GIT_CONFIG, "rev-parse", "--is-inside-work-tree"],
      {
        windowsHide: true,
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: PROBE_MAX_BUFFER,
        env: readOnlyEnv(),
      },
    );
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

/** 把 ref 解析成提交 SHA；格式非法或不存在都返回 undefined。 */
async function resolveCommit(cwd: string, ref: string): Promise<string | undefined> {
  try {
    const { stdout } = await exec(
      "git",
      ["-C", cwd, ...READ_ONLY_GIT_CONFIG, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
      {
        windowsHide: true,
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: PROBE_MAX_BUFFER,
        env: readOnlyEnv(),
      },
    );
    const sha = stdout.trim();
    return COMMIT_SHA_RE.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 解析基线提交。非法 baseCommit 回退当前 HEAD（与 createWorktree 的语义一致），
 * 返回解析后的完整 SHA；仓库还没有提交时抛普通错误。
 */
async function resolveBaseCommit(projectPath: string, requested: string): Promise<string> {
  const candidate = typeof requested === "string" ? requested.trim() : "";
  if (candidate) {
    if (BASE_COMMIT_RE.test(candidate)) {
      const sha = await resolveCommit(projectPath, candidate);
      if (sha) return sha;
    }
    console.warn(
      `[unit-workspace] baseCommit 不可用，回退 HEAD：${candidate}（${projectPath}）`,
    );
  }
  const head = await headCommit(projectPath, true);
  if (!head) {
    throw new Error(`无法解析 HEAD，仓库可能还没有提交：${projectPath}`);
  }
  return head;
}

/** 本地分支（refs/heads 下的引用）是否已存在；只读探测，失败按不存在处理。 */
async function refExists(cwd: string, ref: string): Promise<boolean> {
  try {
    await exec(
      "git",
      ["-C", cwd, ...READ_ONLY_GIT_CONFIG, "rev-parse", "--verify", "--quiet", ref],
      {
        windowsHide: true,
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: PROBE_MAX_BUFFER,
        env: readOnlyEnv(),
      },
    );
    return true;
  } catch {
    return false;
  }
}

/** 目录里是否已经有进行中的合并（MERGE_HEAD 存在）。 */
async function hasMergeInProgress(cwd: string): Promise<boolean> {
  return refExists(cwd, "MERGE_HEAD");
}

async function runGitWrite(
  cwd: string,
  args: string[],
  fallback: string,
  timeout = GIT_ACTION_TIMEOUT_MS,
  maxBuffer = GIT_ACTION_MAX_BUFFER,
): Promise<{ stdout: string; stderr: string }> {
  try {
    return await exec("git", ["-C", cwd, ...args], {
      windowsHide: true,
      timeout,
      maxBuffer,
      env: writeEnv(),
    });
  } catch (error) {
    throw formatGitError(error, fallback);
  }
}

async function runGitRead(cwd: string, args: string[], fallback: string): Promise<string> {
  try {
    const { stdout } = await exec(
      "git",
      ["-C", cwd, "-c", "core.quotepath=false", ...READ_ONLY_GIT_CONFIG, ...args],
      {
        windowsHide: true,
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: PROBE_MAX_BUFFER,
        env: readOnlyEnv(),
      },
    );
    return stdout;
  } catch (error) {
    throw formatGitError(error, fallback);
  }
}

/** 只删除空目录；非空、不存在或权限不足都静默跳过，不抛错。 */
async function removeEmptyDirsBestEffort(dirs: readonly string[]): Promise<void> {
  for (const dir of dirs) {
    try {
      await fs.promises.rmdir(dir);
    } catch {
      // 非空或已不存在：留给后续清理，best-effort 不抛。
    }
  }
}

/**
 * 创建单元独立工作区。
 *
 * @throws {UnitWorkspaceUnavailableError} projectPath 不是 git 工作区
 * @throws {Error} 参数不安全、工作区目录已存在、分支创建失败或仓库没有提交
 */
export async function createUnitWorkspace(options: {
  projectPath: string;
  projectId: string;
  sessionId: string;
  unitIndex: number;
  baseCommit: string;
  dataDir?: string;
}): Promise<UnitWorkspace> {
  if (typeof options?.projectPath !== "string" || options.projectPath.trim() === "") {
    throw new Error("projectPath 不能为空");
  }
  assertSafeSegment("projectId", options.projectId);
  assertSafeSegment("sessionId", options.sessionId);
  assertUnitIndex(options.unitIndex);
  if (options.dataDir !== undefined && (typeof options.dataDir !== "string" || options.dataDir.trim() === "")) {
    throw new Error("dataDir 不能为空");
  }

  const projectPath = path.resolve(options.projectPath);
  const dataDir = path.resolve(
    options.dataDir ?? path.join(os.tmpdir(), "qubius-unit-worktrees"),
  );

  if (!(await isGitWorkTree(projectPath))) {
    throw new UnitWorkspaceUnavailableError(`项目目录不是 git 仓库：${projectPath}`);
  }

  const baseCommit = await resolveBaseCommit(projectPath, options.baseCommit);
  const branch = unitBranch(options.sessionId, options.unitIndex);
  const cwd = unitWorkspacePath(dataDir, options.projectId, options.sessionId, options.unitIndex);

  // 单元工作区必须落在项目/会话 worktree 之外，避免项目清理时被一起删掉。
  if (isInside(projectPath, cwd)) {
    throw new Error(`单元工作区不能放在项目目录内：${cwd}`);
  }
  if (fs.existsSync(cwd)) {
    throw new Error(`单元工作区目录已存在：${cwd}`);
  }
  // 分支已存在时直接失败，不能把它当作「创建失败要清理」的分支删掉。
  if (await refExists(projectPath, `refs/heads/${branch}`)) {
    throw new Error(`单元分支已存在：${branch}`);
  }
  // 所有前置检查通过后再建父目录，失败时统一在 catch 里清理空目录。
  fs.mkdirSync(path.dirname(cwd), { recursive: true });

  try {
    await runGitWrite(
      projectPath,
      ["worktree", "add", "-b", branch, cwd, baseCommit],
      "git worktree add 失败",
      WORKTREE_TIMEOUT_MS,
      WORKTREE_MAX_BUFFER,
    );
  } catch (error) {
    // 失败时尽量回滚，别留下半个 worktree 或空分支。
    await exec("git", ["-C", projectPath, "worktree", "remove", "--force", cwd], {
      windowsHide: true,
      timeout: WORKTREE_TIMEOUT_MS,
      maxBuffer: WORKTREE_MAX_BUFFER,
      env: writeEnv(),
    }).catch(() => undefined);
    await exec("git", ["-C", projectPath, "worktree", "prune"], {
      windowsHide: true,
      timeout: WORKTREE_TIMEOUT_MS,
      maxBuffer: WORKTREE_MAX_BUFFER,
      env: writeEnv(),
    }).catch(() => undefined);
    await exec("git", ["-C", projectPath, "branch", "-D", branch], {
      windowsHide: true,
      timeout: GIT_ACTION_TIMEOUT_MS,
      maxBuffer: GIT_ACTION_MAX_BUFFER,
      env: writeEnv(),
    }).catch(() => undefined);
    // 失败回滚后清掉本次可能建出的空父目录（只删空目录，best-effort，不抛）。
    const sessionDir = path.dirname(cwd);
    await removeEmptyDirsBestEffort([
      sessionDir,
      path.dirname(sessionDir),
      path.join(dataDir, "unit-worktrees"),
    ]);
    // runGitWrite 已经格式化过错误，这里不要再套一层前缀。
    throw error instanceof Error ? error : new Error(errorMessage(error));
  }

  return {
    id: unitWorkspaceId(options.projectId, options.sessionId, options.unitIndex),
    unitIndex: options.unitIndex,
    cwd,
    branch,
    baseCommit,
    projectPath,
    dataDir,
  };
}

/**
 * 扫描某个会话在规范布局下遗留的单元工作区：
 * `<dataDir>/unit-worktrees/<projectId>/<sessionId>/unit-<n>`。
 *
 * 服务重启后内存里的 ws 句柄丢失，运行时用它找回遗留工作区并交给
 * removeUnitWorkspace 清理，避免永久泄漏。
 *
 * - 只接受名字规范为 `unit-<n>`（n 为非负整数、无前导零）且存在 `.git`
 *   的目录；无关目录/文件、其它 session/project 的目录一律忽略；
 * - baseCommit 用 `git -C cwd rev-parse HEAD` 读取，失败时为空字符串，
 *   扫描/清理不因它失败；
 * - 目录不存在、无读权限、非法 projectId/sessionId 等一律返回 []，不抛错。
 */
export async function listUnitWorkspaces(options: {
  dataDir: string;
  projectId: string;
  sessionId: string;
  projectPath: string;
}): Promise<UnitWorkspace[]> {
  if (
    !options
    || typeof options.dataDir !== "string"
    || options.dataDir.trim() === ""
    || typeof options.projectPath !== "string"
    || options.projectPath.trim() === ""
  ) {
    return [];
  }
  try {
    assertSafeSegment("projectId", options.projectId);
    assertSafeSegment("sessionId", options.sessionId);
  } catch {
    // 非法 segment 直接视为没有可扫描的工作区，与 fieldGuidePath 的口径一致。
    return [];
  }

  const dataDir = path.resolve(options.dataDir);
  const projectPath = path.resolve(options.projectPath);
  const sessionDir = path.join(
    dataDir,
    "unit-worktrees",
    options.projectId,
    options.sessionId,
  );

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(sessionDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const workspaces: UnitWorkspace[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const unitIndex = parseUnitDirName(entry.name);
    if (unitIndex === undefined) continue;
    const cwd = path.join(sessionDir, entry.name);
    try {
      // worktree 的 .git 是文件；这里只要求存在，路径来自目录扫描不会越界。
      await fs.promises.lstat(path.join(cwd, ".git"));
    } catch {
      continue;
    }
    // resolveCommit 内部已 catch；读不到 HEAD（损坏/未提交）时留空字符串。
    const baseCommit = (await resolveCommit(cwd, "HEAD")) ?? "";
    workspaces.push({
      id: unitWorkspaceId(options.projectId, options.sessionId, unitIndex),
      unitIndex,
      cwd,
      branch: unitBranch(options.sessionId, unitIndex),
      baseCommit,
      projectPath,
      dataDir,
    });
  }
  // 按单元序号升序，运行时清理顺序稳定。
  workspaces.sort((a, b) => a.unitIndex - b.unitIndex);
  return workspaces;
}

/** 归一化 maxChars；非法值回退默认 60000。 */
function normalizeMaxChars(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : DEFAULT_MAX_DIFF_CHARS;
}

function clipSection(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = "\n… diff 已截断";
  const keep = Math.max(0, maxChars - marker.length);
  return `${text.slice(0, keep)}${marker}`;
}

function clampText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = "\n… 已截断";
  const keep = Math.max(0, maxChars - marker.length);
  return `${text.slice(0, keep)}${marker}`.slice(0, maxChars);
}

/** 路径是否命中评审清单：精确匹配或目录前缀匹配。 */
function matchesReviewPath(file: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => file === pattern || file.startsWith(`${pattern}/`));
}

function unavailableReason(cwd: unknown): string {
  if (typeof cwd !== "string" || cwd.length === 0) return "工作区路径无效";
  if (!fs.existsSync(cwd)) return `目录不存在：${cwd}`;
  return `不是 git 工作区：${cwd}`;
}

/**
 * 读取单元 worktree 相对 baseCommit 的 diff（已提交 + 已暂存 + 未暂存），
 * 附带未跟踪文件内容；files 先经 normalizeReviewPaths 过滤。
 *
 * 总长度受 maxChars（默认 60000）限制，tracked patch 与 untracked 各自分配
 * 子预算，避免一段吃满；最后再整体截断兜底。
 *
 * uncovered 是 worktree 相对基线的全部改动路径里不匹配 files 的部分；
 * files 为空时不返回该字段。工作区不可用时安全降级，不抛错。
 */
export async function readUnitDiff(
  ws: UnitWorkspace,
  options: { files?: readonly string[]; maxChars?: number } = {},
): Promise<UnitDiffResult> {
  const files = normalizeReviewPaths(options?.files);
  const maxChars = normalizeMaxChars(options?.maxChars);
  const cwd = ws?.cwd;

  if (typeof cwd !== "string" || !(await isGitWorkTree(cwd))) {
    return { text: `（单元工作区不可用：${unavailableReason(cwd)}）`, isolated: false };
  }

  const pathFilter = files.length > 0 ? files : undefined;
  const trackedBudget = Math.max(1, Math.floor(maxChars * TRACKED_BUDGET_RATIO));
  const untrackedBudget = Math.max(1, maxChars - trackedBudget);

  let tracked = "";
  try {
    const summary = await diffSummary(cwd, true, pathFilter ? [...pathFilter] : undefined, ws.baseCommit);
    tracked = summary.patch.trim();
  } catch (error) {
    // diffSummary 内部通常已降级；这里再兜一层，保证 readUnitDiff 永不抛错。
    tracked = `（读取已跟踪改动失败：${errorMessage(error)}）`;
  }
  tracked = clipSection(tracked, trackedBudget);

  let untracked = "";
  try {
    untracked = (await untrackedText(cwd, true, untrackedBudget, pathFilter ? [...pathFilter] : undefined)).trim();
  } catch {
    untracked = "";
  }

  let uncovered: string[] | undefined;
  if (files.length > 0) {
    try {
      const all = await changedPaths(cwd, true, ws.baseCommit);
      uncovered = all.filter((file) => !matchesReviewPath(file, files));
    } catch {
      uncovered = [];
    }
  }

  const sections: string[] = [];
  if (tracked) sections.push(`已跟踪改动\n${tracked}`);
  if (untracked) sections.push(`未跟踪文件\n${untracked}`);
  const text = sections.length > 0 ? clampText(sections.join("\n\n"), maxChars) : "没有改动";
  return { text, uncovered, isolated: true };
}

/** 目标目录里合并失败后还有哪些未解决冲突。 */
async function conflictPaths(target: string): Promise<string[]> {
  try {
    const { stdout } = await exec(
      "git",
      [
        "-C",
        target,
        "-c",
        "core.quotepath=false",
        ...READ_ONLY_GIT_CONFIG,
        "diff",
        "--name-only",
        "--diff-filter=U",
      ],
      {
        windowsHide: true,
        timeout: DIFF_TIMEOUT_MS,
        maxBuffer: DIFF_MAX_BUFFER,
        env: readOnlyEnv(),
      },
    );
    return stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

/** 回滚进行中的合并；没有 MERGE_HEAD（merge 一开始就被拒绝）时保持原状。 */
async function abortMerge(target: string): Promise<void> {
  await exec("git", ["-C", target, "merge", "--abort"], {
    windowsHide: true,
    timeout: GIT_ACTION_TIMEOUT_MS,
    maxBuffer: GIT_ACTION_MAX_BUFFER,
    env: writeEnv(),
  }).catch(() => undefined);
}

/**
 * 把单元 worktree 的改动合入 targetCwd。
 *
 * 先 `git add -A` 并提交单元 worktree 的未提交改动（服务端提交，显式带
 * user.name/user.email，避免目标机器缺配置导致失败）；分支相对 base 没有
 * 新提交时直接返回 ok:true。随后在 targetCwd 执行 `git merge --no-edit`：
 * 允许快进、不打开编辑器。失败时收集冲突路径并 `git merge --abort` 回滚，
 * 返回 { ok:false, conflicts, reason }；targetCwd 不是 git 仓库时不做任何
 * 破坏性操作，直接返回失败。
 */
export async function mergeUnitWorkspace(
  ws: UnitWorkspace,
  targetCwd: string,
  options: { message?: string } = {},
): Promise<UnitMergeResult> {
  const target = typeof targetCwd === "string" && targetCwd.trim() !== ""
    ? path.resolve(targetCwd)
    : "";
  if (!target || !(await isGitWorkTree(target))) {
    return {
      ok: false,
      conflicts: [],
      reason: `目标目录不是 git 仓库：${typeof targetCwd === "string" ? targetCwd : ""}`,
    };
  }
  if (!ws || typeof ws.cwd !== "string" || !(await isGitWorkTree(ws.cwd))) {
    return {
      ok: false,
      conflicts: [],
      reason: `单元工作区不可用：${ws?.cwd ?? ""}`,
    };
  }
  // 不要 abort 不是我们发起的合并：目标或单元工作区有进行中的合并时直接拒绝。
  if (await hasMergeInProgress(target)) {
    return {
      ok: false,
      conflicts: [],
      reason: "目标目录有进行中的合并，请先处理后再合并单元",
    };
  }
  if (await hasMergeInProgress(ws.cwd)) {
    return {
      ok: false,
      conflicts: [],
      reason: "单元工作区有进行中的合并，请先处理后再合并",
    };
  }

  const parts = unitWorkspaceParts(ws);
  // 与 remove 的 isUnitBranch 同口径：分支名必须是由 id 推导出的规范单元分支，
  // 避免 state 篡改成别的分支后绕过下面的当前分支检查。
  const canonicalBranch = parts ? unitBranch(parts.sessionId, ws.unitIndex) : "";
  if (!canonicalBranch || ws.branch !== canonicalBranch) {
    return {
      ok: false,
      conflicts: [],
      reason: `单元分支名与工作区标识不匹配：${typeof ws.branch === "string" ? ws.branch : ""}`,
    };
  }
  const branch = canonicalBranch;
  const requested = typeof options?.message === "string" ? options.message.trim() : "";
  const message = (requested || `qubius: merge unit ${ws.unitIndex}`).slice(0, MAX_UNIT_COMMIT_MESSAGE);

  // 0. 当前 worktree 必须仍检出于单元分支。agent 若在 worktree 里 checkout 到
  // 别的分支再提交，继续 add/commit 会把改动写到错误分支，后续合并 ws.branch
  // 只是 Already up to date，最终静默漏合；这里直接拒绝。
  let currentBranch: string;
  try {
    currentBranch = (await runGitRead(
      ws.cwd,
      ["rev-parse", "--abbrev-ref", "HEAD"],
      "读取单元当前分支失败",
    )).trim();
  } catch (error) {
    return { ok: false, conflicts: [], reason: errorMessage(error) };
  }
  if (currentBranch !== branch) {
    return {
      ok: false,
      conflicts: [],
      reason: `单元工作区当前不在 ${branch} 分支上`,
    };
  }
  // 空/非法的 baseCommit 会让 `git rev-list --count <base>..HEAD` 退化成
  // `..HEAD` 并返回 0，进而静默跳过合并；这里直接拒绝。
  const baseCommit = typeof ws.baseCommit === "string" ? ws.baseCommit.trim() : "";
  if (!BASE_COMMIT_RE.test(baseCommit)) {
    return {
      ok: false,
      conflicts: [],
      reason: "单元工作区的基线提交无效，无法确定要合并的改动",
    };
  }

  // 1. 提交单元 worktree 里的未提交改动（已暂存、未暂存、未跟踪）。
  try {
    await runGitWrite(ws.cwd, ["add", "-A"], "git add 失败");
    const staged = await runGitWrite(
      ws.cwd,
      ["diff", "--cached", "--name-only", "-z"],
      "读取暂存改动失败",
    );
    const hasStaged = staged.stdout.split("\0").some((entry) => entry.length > 0);
    if (hasStaged) {
      await runGitWrite(
        ws.cwd,
        [
          "-c",
          "user.name=qubius",
          "-c",
          "user.email=qubius@localhost",
          "commit",
          "-m",
          message,
        ],
        "git commit 失败",
      );
    }
  } catch (error) {
    return { ok: false, conflicts: [], reason: errorMessage(error) };
  }

  // 2. 分支相对 base 没有新提交：无需合并，直接成功。
  let ahead: number;
  try {
    const { stdout } = await runGitWrite(
      ws.cwd,
      ["rev-list", "--count", `${baseCommit}..HEAD`],
      "读取单元提交失败",
    );
    ahead = Number.parseInt(stdout.trim(), 10);
  } catch (error) {
    return { ok: false, conflicts: [], reason: errorMessage(error) };
  }
  if (!Number.isFinite(ahead) || ahead <= 0) {
    return { ok: true, conflicts: [] };
  }

  // 3. 合入目标；失败时收集冲突并回滚。
  // 并行单元先后合入时会产生非 fast-forward 的 merge commit，必须像单元提交
  // 一样强制身份，否则服务账号缺 user.name/user.email 的机器会直接失败。
  try {
    await runGitWrite(
      target,
      [
        "-c",
        "user.name=qubius",
        "-c",
        "user.email=qubius@localhost",
        "merge",
        "--no-edit",
        branch,
      ],
      "git merge 失败",
    );
    return { ok: true, conflicts: [] };
  } catch (error) {
    const conflicts = await conflictPaths(target);
    await abortMerge(target);
    return { ok: false, conflicts, reason: errorMessage(error) };
  }
}

/**
 * 从 ws.id（`<projectId>/<sessionId>/unit-<n>`）还原路径段。返回对象不含
 * projectId/sessionId 字段（冻结契约），删除和布局校验只能靠 id 的稳定格式。
 */
function unitWorkspaceParts(
  ws: UnitWorkspace,
): { projectId: string; sessionId: string } | undefined {
  if (typeof ws?.id !== "string") return undefined;
  const parts = ws.id.split("/");
  if (parts.length !== 3) return undefined;
  const [projectId, sessionId, unit] = parts;
  if (!projectId || !sessionId || unit !== `unit-${ws.unitIndex}`) return undefined;
  return { projectId, sessionId };
}

/**
 * 目标目录是否确实位于我们的 `<dataDir>/unit-worktrees/<projectId>/<sessionId>/unit-<n>`
 * 布局下。只有满足这个形状才允许在 git worktree remove 失败后直接删目录。
 */
function isUnitWorktreeLayout(ws: UnitWorkspace, target: string): boolean {
  if (typeof ws.dataDir !== "string" || ws.dataDir.trim() === "") return false;
  const parts = unitWorkspaceParts(ws);
  if (!parts) return false;
  const root = path.resolve(ws.dataDir, "unit-worktrees");
  const rel = path.relative(root, target);
  if (rel === "" || !isRelativeInside(rel)) return false;
  const segments = rel.split(path.sep).filter((segment) => segment.length > 0);
  return (
    segments.length === 3
    && segments[0] === parts.projectId
    && segments[1] === parts.sessionId
    && segments[2] === `unit-${ws.unitIndex}`
  );
}

/** 只允许删除由本模块命名的单元分支。 */
function isUnitBranch(ws: UnitWorkspace): boolean {
  const parts = unitWorkspaceParts(ws);
  return Boolean(
    parts
    && typeof ws.branch === "string"
    && ws.branch === unitBranch(parts.sessionId, ws.unitIndex),
  );
}

/**
 * 尽力删除单元 worktree 和分支。每一步独立 catch，从不抛错：
 * 删除前先校验路径确实位于单元工作区布局、分支确实是本模块命名的单元分支，
 * 不满足时只 warn 并直接返回，不执行任何 git 删除（防止 state 被篡改后误删
 * 同项目下其它会话的 worktree）。`git worktree remove --force` 失败时，仅当
 * 路径确实位于单元工作区布局下才直接递归删目录；随后尽量 prune 并删除分支。
 * ws.cwd 与 projectPath 相同，或位于 projectPath 内部时拒绝删除。
 *
 * Windows 上 git worktree remove 先删注册项再递归删目录，遇到占用或共享目录
 * 的 junction 常以 `Directory not empty` 失败，随后还要整棵重删一遍。布局和
 * 分支归属已经在上面校验过，Windows 直接删目录再 prune 注册项即可，只遍历一次。
 */
export async function removeUnitWorkspace(
  ws: UnitWorkspace,
  options: { /** 测试注入；默认 process.platform。 */ platform?: NodeJS.Platform } = {},
): Promise<void> {
  if (!ws || typeof ws.cwd !== "string" || ws.cwd.length === 0) {
    console.warn("[unit-workspace] 拒绝删除：工作区路径无效");
    return;
  }
  if (typeof ws.projectPath !== "string" || ws.projectPath.length === 0) {
    console.warn(`[unit-workspace] 跳过删除：缺少项目路径（${ws.cwd}）`);
    return;
  }
  const target = path.resolve(ws.cwd);
  const project = path.resolve(ws.projectPath);
  if (target === project) {
    console.warn(`[unit-workspace] 拒绝删除项目目录本身：${target}`);
    return;
  }
  // dataDir 被篡改成项目内路径时，布局校验仍可能通过；这里再加一层，绝不
  // 删除项目目录内部的内容。
  if (isInside(project, target)) {
    console.warn(`[unit-workspace] 拒绝删除项目目录内部的工作区：${target}`);
    return;
  }
  // 布局和分支归属都必须对得上，才允许执行 git worktree remove —— 否则
  // 被篡改的 ws 可以把同项目下另一个会话的 worktree 当成单元工作区删掉。
  if (!isUnitWorktreeLayout(ws, target) || !isUnitBranch(ws)) {
    console.warn(`[unit-workspace] 拒绝删除不在单元工作区布局内的目录：${target}`);
    return;
  }

  if (fs.existsSync(target)) {
    if ((options.platform ?? process.platform) === "win32") {
      // 布局与分支归属已在上方校验；直接删目录，注册项稍后由 prune 清掉。
      try {
        await removeDirWithRetry(target);
      } catch (removeError) {
        console.warn(
          `[unit-workspace] 无法删除单元工作区目录 ${target}：${errorMessage(removeError)}`,
        );
      }
    } else {
      try {
        await runGitWrite(
          project,
          ["worktree", "remove", "--force", target],
          "git worktree remove 失败",
          WORKTREE_TIMEOUT_MS,
          WORKTREE_MAX_BUFFER,
        );
      } catch (error) {
        // runGitWrite 已经格式化过，避免再次加前缀。
        const failure = error instanceof Error ? error : new Error(errorMessage(error));
        if (isUnitWorktreeLayout(ws, target)) {
          // Windows 上 worktree remove 可能已经删掉注册项，只剩目录；直接删。
          try {
            await removeDirWithRetry(target);
            console.warn(
              `[unit-workspace] git worktree remove 失败，已直接删除目录 ${target}：${failure.message}`,
            );
          } catch (removeError) {
            console.warn(
              `[unit-workspace] 无法删除单元工作区目录 ${target}：${errorMessage(removeError)}（git: ${failure.message}）`,
            );
          }
        } else {
          console.warn(
            `[unit-workspace] 拒绝直接删除非单元工作区目录 ${target}：${failure.message}`,
          );
        }
      }
    }
  }

  await exec("git", ["-C", project, "worktree", "prune"], {
    windowsHide: true,
    timeout: WORKTREE_TIMEOUT_MS,
    maxBuffer: WORKTREE_MAX_BUFFER,
    env: writeEnv(),
  }).catch((error) => {
    console.warn(`[unit-workspace] git worktree prune 失败：${errorMessage(error)}`);
  });

  if (typeof ws.branch === "string" && ws.branch.length > 0) {
    if (isUnitBranch(ws)) {
      await exec("git", ["-C", project, "branch", "-D", ws.branch], {
        windowsHide: true,
        timeout: GIT_ACTION_TIMEOUT_MS,
        maxBuffer: GIT_ACTION_MAX_BUFFER,
        env: writeEnv(),
      }).catch((error) => {
        console.warn(`[unit-workspace] 无法删除单元分支 ${ws.branch}：${errorMessage(error)}`);
      });
    } else {
      console.warn(`[unit-workspace] 跳过删除不属于单元工作区的分支：${ws.branch}`);
    }
  }
}
