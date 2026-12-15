import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { childEnv } from "./child-env.js";
import { envCompat } from "./env.js";

const exec = promisify(execFile);

function timeoutFromEnv(name: string, fallback: number): number {
  // QUBIUS_* 优先，旧的 REMOTE_CODER_* 继续兼容。
  const value = Number(envCompat(name));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const PROBE_TIMEOUT_MS = 10_000;
// 大仓库首次 checkout / 删除大量文件可能超过一分钟，允许用环境变量调整。
const WORKTREE_TIMEOUT_MS = timeoutFromEnv("QUBIUS_WORKTREE_TIMEOUT_MS", 120_000);
const DIFF_TIMEOUT_MS = timeoutFromEnv("QUBIUS_DIFF_TIMEOUT_MS", 60_000);
// 会话列表轮询未提交改动：每 20 秒一次，单次探测要比刷新间隔短，
// 避免大仓库拖住下一次轮询。
const DIRTY_PROBE_TIMEOUT_MS = timeoutFromEnv("QUBIUS_DIRTY_PROBE_TIMEOUT_MS", 5_000);
const PROBE_MAX_BUFFER = 1_000_000;
const MAX_UNTRACKED_SHOWN = 200;
/** changedPaths 的输出上限；超出时返回已收集部分，避免超大工作区撑爆 prompt。 */
const MAX_CHANGED_PATHS = 1_000;
const WORKTREE_MAX_BUFFER = 2_000_000;
const DIFF_MAX_BUFFER = 10_000_000;

const URL_USERINFO_RE = /(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi;
const ACCESS_TOKEN_RE = /(x-access-token:)[^\s@]+/gi;

/**
 * 只读 git 查询统一禁用 fsmonitor，避免仓库配置里的外部监视进程被
 * 探测调用触发。写操作（add/commit/push/worktree add 等）保持原样，
 * 不改变用户正常提交时的 hook / 自定义配置行为。
 */
export const READ_ONLY_GIT_CONFIG = ["-c", "core.fsmonitor=false"] as const;

/** 新会话的分支前缀，用产品名区分 qubius 建的分支。 */
export const SESSION_BRANCH_PREFIX = "qubius/";
/**
 * 旧版本一直用的前缀。已有会话的 worktree、分支和 git 操作还在用
 * `remote-coder/<id>`，读、写、删都要继续接受，不能只认新前缀。
 */
export const LEGACY_SESSION_BRANCH_PREFIX = "remote-coder/";
/** 产品从 Qoder 改名 Qubius 之前创建的会话分支前缀，同样要继续兼容。 */
export const RENAMED_SESSION_BRANCH_PREFIX = "qoder/";

/** 当前前缀和所有历史前缀。 */
export const SESSION_BRANCH_PREFIXES = [
  SESSION_BRANCH_PREFIX,
  RENAMED_SESSION_BRANCH_PREFIX,
  LEGACY_SESSION_BRANCH_PREFIX,
] as const;

/** 分支名是否属于 qubius 自己创建或历史遗留的会话分支。 */
export function hasSessionBranchPrefix(name: string): boolean {
  return SESSION_BRANCH_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/** 这个会话自己的分支名。 */
export function sessionBranch(sessionId: string): string {
  return `${SESSION_BRANCH_PREFIX}${sessionId}`;
}

/**
 * 去掉 git 输出里的远端凭证：`https://user:pass@host` 和
 * `x-access-token:...` 都可能出现在 push 失败的 stderr 里。
 */
export function redactGitCredentials(text: string): string {
  return text
    .replace(URL_USERINFO_RE, "$1***@")
    .replace(ACCESS_TOKEN_RE, "$1***");
}

function gitError(error: unknown, fallback: string): Error {
  const err = error as
    | (NodeJS.ErrnoException & { killed?: boolean; signal?: string | null; stderr?: string | Buffer })
    | undefined;
  if (err?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return new Error(`${fallback}：输出超过上限`);
  }
  if (err?.signal) {
    return new Error(`${fallback}：进程被终止（${err.signal}）`);
  }
  if (err?.killed) {
    return new Error(`${fallback}：进程被终止`);
  }
  const stderr = typeof err?.stderr === "string" ? redactGitCredentials(err.stderr.trim()) : "";
  if (stderr) return new Error(`${fallback}：${stderr}`);
  const message = error instanceof Error ? redactGitCredentials(error.message) : fallback;
  return new Error(`${fallback}：${message}`);
}

interface GitRepoProbeOptions {
  /** 测试可注入的探测函数；默认真正 spawn git。 */
  probe?: (dir: string) => Promise<boolean>;
  /** 测试可注入的时钟（毫秒）。 */
  now?: () => number;
  /** 结果缓存时长；默认 30 秒。 */
  ttlMs?: number;
}

const GIT_REPO_CACHE_TTL_MS = 30_000;

// /api/projects 每次请求都会对每个项目探测 git；缓存结果避免反复 spawn。
const gitRepoCache = new Map<string, { value: boolean; at: number }>();

async function probeGitRepo(dir: string): Promise<boolean> {
  try {
    const { stdout } = await exec(
      "git",
      ["-C", dir, ...READ_ONLY_GIT_CONFIG, "rev-parse", "--is-inside-work-tree"],
      {
      windowsHide: true,
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: PROBE_MAX_BUFFER,
      env: childEnv(process.env),
    });
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

/** .git 在 worktree 里是文件而不是目录，用 lstat 判断存在即可。 */
async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.promises.lstat(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * 判断目录是否在 git worktree 里。结果按绝对路径缓存一个短 TTL，
 * 避免项目列表这种高频调用反复 spawn git。
 *
 * 目录在 TTL 内消失时立即失效，确保项目被删后马上反映为不可用。
 * 可选参数仅用于测试注入，正常调用 `isGitRepo(dir)` 即可。
 */
export async function isGitRepo(dir: string, options: GitRepoProbeOptions = {}): Promise<boolean> {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? GIT_REPO_CACHE_TTL_MS;
  const cached = gitRepoCache.get(dir);
  if (cached && now() - cached.at < ttlMs) {
    if (cached.value && !(await isDirectory(dir))) {
      // 之前是真仓库，但目录被删了：缓存作废，不要再报 git。
      gitRepoCache.delete(dir);
      return false;
    }
    return cached.value;
  }
  if (!(await isDirectory(dir))) {
    gitRepoCache.delete(dir);
    return false;
  }
  const value = await (options.probe ?? probeGitRepo)(dir);
  gitRepoCache.set(dir, { value, at: now() });
  return value;
}

export async function createWorktree(options: {
  projectPath: string;
  projectId: string;
  sessionId: string;
  dataDir: string;
  /**
   * 起始提交（分叉用）：只接受 qubius 自己建的会话分支，且必须能解析成
   * commit；否则回退 HEAD，避免把任意分支/引用 checkout 出来。
   */
  startPoint?: string;
}): Promise<{ cwd: string; branch: string }> {
  const branch = sessionBranch(options.sessionId);
  const cwd = path.join(options.dataDir, "worktrees", options.projectId, options.sessionId);
  fs.mkdirSync(path.dirname(cwd), { recursive: true });
  if (fs.existsSync(cwd)) {
    throw new Error(`worktree 目录已存在：${cwd}`);
  }
  let base = "HEAD";
  if (options.startPoint) {
    if (await isSessionCommit(options.projectPath, options.startPoint)) {
      base = options.startPoint;
    } else {
      console.warn(
        `[worktree] 起始点不可用，回退 HEAD：${options.startPoint}（${options.projectPath}）`,
      );
    }
  }
  try {
    await exec(
      "git",
      ["-C", options.projectPath, "worktree", "add", "-b", branch, cwd, base],
      {
        windowsHide: true,
        timeout: WORKTREE_TIMEOUT_MS,
        maxBuffer: WORKTREE_MAX_BUFFER,
        env: childEnv(process.env),
      },
    );
  } catch (error) {
    await removeWorktree(options.projectPath, cwd, branch, { sessionId: options.sessionId })
      .catch(() => undefined);
    throw gitError(error, "git worktree add 失败");
  }
  return { cwd, branch };
}

/**
 * 起始点是否是可用的会话分支提交。只认 qubius 自己的分支前缀，且必须能
 * 解析成 commit；任何一步失败都当作不可用（回退 HEAD）。
 */
async function isSessionCommit(projectPath: string, ref: string): Promise<boolean> {
  if (!hasSessionBranchPrefix(ref)) return false;
  try {
    await exec(
      "git",
      ["-C", projectPath, ...READ_ONLY_GIT_CONFIG, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
      {
        windowsHide: true,
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: PROBE_MAX_BUFFER,
        env: childEnv(process.env),
      },
    );
    return true;
  } catch {
    return false;
  }
}

/* 恢复归档时只接受 qubius/、旧 qoder/ 或 remote-coder/ 下的会话分支，避免把别人的分支 checkout 出来。 */
const BRANCH_RE = /^(?:qubius|qoder|remote-coder)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 恢复归档会话的工作目录。到期清理会删除 worktree 和分支；恢复时：
 * - 分支还在就从它建 worktree，否则从 HEAD 新建同名分支；
 * - 之前的未提交改动不会回来，只恢复对话上下文。
 * 返回是否新建了目录（失败清理时用）。
 */
export async function restoreWorktree(options: {
  projectPath: string;
  cwd: string;
  branch?: string;
  sessionId: string;
}): Promise<boolean> {
  const cwd = path.resolve(options.cwd);
  const root = path.resolve(options.projectPath);
  if (cwd === root) return false;
  if (await pathExists(path.join(cwd, ".git"))) return false;
  if (await pathExists(cwd)) {
    // 上次恢复失败可能留下半个目录；清掉后重建。异步删除避免卡住事件循环。
    await fs.promises.rm(cwd, { recursive: true, force: true });
  }
  const branch = options.branch && BRANCH_RE.test(options.branch)
    ? options.branch
    : sessionBranch(options.sessionId);
  await fs.promises.mkdir(path.dirname(cwd), { recursive: true });
  let exists = false;
  try {
    await exec("git", ["-C", root, ...READ_ONLY_GIT_CONFIG, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
      windowsHide: true,
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: PROBE_MAX_BUFFER,
      env: childEnv(process.env),
    });
    exists = true;
  } catch {
    exists = false;
  }
  try {
    if (exists) {
      await exec("git", ["-C", root, "worktree", "add", cwd, branch], {
        windowsHide: true,
        timeout: WORKTREE_TIMEOUT_MS,
        maxBuffer: WORKTREE_MAX_BUFFER,
        env: childEnv(process.env),
      });
    } else {
      await exec("git", ["-C", root, "worktree", "add", "-b", branch, cwd, "HEAD"], {
        windowsHide: true,
        timeout: WORKTREE_TIMEOUT_MS,
        maxBuffer: WORKTREE_MAX_BUFFER,
        env: childEnv(process.env),
      });
    }
  } catch (error) {
    throw gitError(error, "恢复 worktree 失败");
  }
  return true;
}

/** 会话 id 是 UUID；删除目录前用它确认 cwd 确实是 qubius 自己建的 worktree。 */
const SESSION_ID_LAYOUT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * 目录删除遇到占用时的退避间隔。Windows 上 `git worktree remove` 会先删注册项、
 * 再递归删目录；目录里的文件还被进程占着时第二步失败，目录会留在原地。
 * 前几次是给刚被杀掉的命令行/子进程收尾的时间；后面几次留给杀毒软件、索引
 * 服务这类可能占用几十秒的场景。全部用完后才把可重试的错误交给调用方；
 * 批量归档在后台跑，多等一会儿也优于留下删不掉的会话。
 */
const REMOVE_DIR_RETRY_DELAYS_MS = [100, 300, 800, 1_500, 3_000, 5_000, 8_000, 10_000];
const RETRYABLE_REMOVE_CODES = new Set(["EACCES", "EBUSY", "EPERM", "ENOTEMPTY", "EMFILE", "ENFILE"]);

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 递归删除目录。Node 的 fs.rm 只对部分错误自动重试；Windows 上常见的
 * EACCES / EBUSY / EPERM 需要自己退避，否则一次占用就会让会话永久删不掉。
 */
export async function removeDirWithRetry(dir: string): Promise<void> {
  let warned = false;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const delay = REMOVE_DIR_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !code || !RETRYABLE_REMOVE_CODES.has(code)) throw error;
      // 每个目录只提示一次；总窗口近 30 秒，逐次打印会把服务日志刷满。
      if (!warned) {
        warned = true;
        console.warn(`删除目录失败（${code}），将退避重试最长约 30 秒：${dir}`);
      }
      await sleepMs(delay);
    }
  }
}

/**
 * 只对 qubius 的会话 worktree 布局做“直接删目录”的降级：目录名必须等于
 * 会话 id（旧数据没有 sessionId 时至少必须是 UUID）。cwd 数据损坏时不会
 * 因为这条兜底误删别的目录。
 */
function isSessionWorktreeDir(cwd: string, sessionId?: string): boolean {
  const base = path.basename(cwd);
  return sessionId ? base === sessionId : SESSION_ID_LAYOUT_RE.test(base);
}

/**
 * 删除会话的 worktree 和分支。
 *
 * `git worktree remove` 在 Windows 上不是原子操作：它先删 `.git/worktrees/<id>`
 * 注册项，再递归删工作目录。目录被 CWD/打开的文件/子进程占用时第一步已经
 * 完成、第二步失败，重试只会得到 `fatal: '…' is not a working tree`（exit 128），
 * 会话就永远卡在“删不掉”状态。所以 git 删除失败时，只要路径确认是会话
 * worktree，就降级为直接递归删目录；下一次重试可以继续收尾。
 *
 * Windows 上更是经常以 `Directory not empty` 失败（被占用的文件、共享目录
 * 的 junction），失败后还要把整棵目录重删一遍；批量归档时一半时间花在重复
 * 遍历上。因此 Windows 对已确认布局的会话 worktree 直接删目录，再 prune
 * 清注册项，只遍历一次，也不再打印误导性的失败警告。
 *
 * 删除失败会抛错，调用方应保留会话以便重试。
 */
export async function removeWorktree(
  projectPath: string,
  cwd: string,
  branch?: string,
  options: { sessionId?: string; /** 测试注入；默认 process.platform。 */ platform?: NodeJS.Platform } = {},
): Promise<void> {
  const target = path.resolve(cwd);
  // 防御：配置或数据损坏时 cwd 可能指向项目根，绝不能递归删除。
  if (target === path.resolve(projectPath)) {
    throw new Error(`拒绝删除项目目录本身：${target}`);
  }
  const platform = options.platform ?? process.platform;
  const existed = fs.existsSync(target);
  // 是否绕过了 git worktree remove；绕过时注册项还在，需要 prune。
  let removedWithoutGit = false;

  if (existed) {
    // 直接删目录只对确认属于会话布局的路径生效；其它路径仍交给 git 校验。
    if (platform === "win32" && isSessionWorktreeDir(target, options.sessionId)) {
      try {
        await removeDirWithRetry(target);
        removedWithoutGit = true;
      } catch (removeError) {
        const reason = removeError instanceof Error ? removeError.message : String(removeError);
        throw new Error(`无法删除 worktree 目录 ${target}：${reason}`);
      }
    } else {
      let gitFailure: Error | undefined;
      try {
        await exec("git", ["-C", projectPath, "worktree", "remove", "--force", cwd], {
          windowsHide: true,
          timeout: WORKTREE_TIMEOUT_MS,
          maxBuffer: WORKTREE_MAX_BUFFER,
          env: childEnv(process.env),
        });
      } catch (error) {
        gitFailure = gitError(error, "git worktree remove 失败");
        if (!isSessionWorktreeDir(target, options.sessionId)) throw gitFailure;
        // 注册项可能已经被 git 删掉（见函数注释）。直接删目录，删掉了就算成功；
        // 删不掉时把两边的原因都带给用户，保留会话以便下次重试。
        try {
          await removeDirWithRetry(target);
          removedWithoutGit = true;
          console.warn(`git worktree remove 失败，已直接删除目录 ${target}：${gitFailure.message}`);
        } catch (removeError) {
          const reason = removeError instanceof Error ? removeError.message : String(removeError);
          throw new Error(`无法删除 worktree 目录 ${target}：${reason}（git: ${gitFailure.message}）`);
        }
      }
      // git 报成功但目录仍在（极少见的文件系统/权限场景）：同样兜底直接删。
      if (!gitFailure && fs.existsSync(target)) {
        if (!isSessionWorktreeDir(target, options.sessionId)) {
          throw new Error(`git worktree remove 后目录仍然存在：${target}`);
        }
        try {
          await removeDirWithRetry(target);
          removedWithoutGit = true;
          console.warn(`git worktree remove 后目录仍然存在，已直接删除 ${target}`);
        } catch (removeError) {
          const reason = removeError instanceof Error ? removeError.message : String(removeError);
          throw new Error(`无法删除 worktree 目录 ${target}：${reason}`);
        }
      }
    }
  }
  // 目录本来就不在、或绕过了 git worktree remove 时，注册项可能还挂在
  // .git/worktrees 下（旧版本删一半留下的 prunable 条目），需要 prune。
  // git worktree remove 成功时注册项已经删掉，跳过这次多余的进程启动。
  if (!existed || removedWithoutGit) {
    await exec("git", ["-C", projectPath, "worktree", "prune"], {
      windowsHide: true,
      timeout: WORKTREE_TIMEOUT_MS,
      maxBuffer: WORKTREE_MAX_BUFFER,
      env: childEnv(process.env),
    }).catch(() => undefined);
  }
  // 即使目录/分支清理有异常，也尝试清理分支；失败时由调用方保留可重试状态。
  if (branch) {
    await exec("git", ["-C", projectPath, "branch", "-D", branch], {
      windowsHide: true,
      timeout: WORKTREE_TIMEOUT_MS,
      maxBuffer: WORKTREE_MAX_BUFFER,
      env: childEnv(process.env),
    }).catch((error) => {
      console.warn(`无法删除分支 ${branch}：${error instanceof Error ? error.message : String(error)}`);
    });
  }
}

/**
 * 归一化评审文件清单：把调用方传进来的路径收敛成安全的仓库内相对 pathspec。
 * - 拒绝空串、绝对路径（含 Windows 盘符）、`..` 段；
 * - 拒绝以 `:` 开头的 pathspec magic（例如 `:(exclude)`），避免执行模型
 *   借排除规则让不想被评审的改动消失；
 * - 拒绝含 `*` / `?` / `[` / `]` 的通配路径：git pathspec 和清单比对对它们的
 *   语义不一致，保留会让「清单外改动」永远非空；调用方应给具体文件路径；
 * - 去掉开头的 `./`，统一分隔符并去重；保留目录前缀语义。
 * 返回可能为空数组；需要「没有过滤」语义时调用方自行把空数组当 undefined。
 * prl 的 diff 过滤、覆盖判断和 prompt 展示共用这一份口径。
 */
export function normalizeReviewPaths(paths: ReadonlyArray<string> | undefined): string[] {
  if (!paths || paths.length === 0) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    if (typeof raw !== "string") continue;
    let file = raw.trim();
    while (file.startsWith("./")) file = file.slice(2);
    if (!file || file.startsWith(":") || file.startsWith("\\")) continue;
    // 换行/控制字符会把额外行注入子审核提示词里的文件列表。
    if (/[\u0000-\u001f\u007f]/.test(file)) continue;
    // 通配路径在 git pathspec 和清单比对里的语义不一致，统一要求具体路径。
    if (/[*?[\]]/.test(file)) continue;
    if (path.isAbsolute(file) || /^[A-Za-z]:[\\/]/.test(file)) continue;
    const segments = file.split(/[\\/]+/);
    if (segments.some((segment) => segment === "..")) continue;
    file = segments.filter((segment) => segment.length > 0 && segment !== ".").join("/");
    if (!file || seen.has(file)) continue;
    seen.add(file);
    result.push(file);
  }
  return result;
}

function safePathspecs(paths: ReadonlyArray<string> | undefined): string[] | undefined {
  const normalized = normalizeReviewPaths(paths);
  return normalized.length > 0 ? normalized : undefined;
}

/** baseCommit 只接受完整或缩写的十六进制 SHA，拒绝分支名、选项和任意字符串。 */
const BASE_COMMIT_RE = /^[0-9a-f]{7,64}$/i;

/**
 * 读取当前 HEAD；非 git 仓库或读取失败（含还没有提交的 unborn 分支）返回 undefined。
 * 只读查询，失败时不打印原始错误，交给调用方按「没有基线」处理。
 */
export async function headCommit(cwd: string, git: boolean): Promise<string | undefined> {
  if (!git) return undefined;
  try {
    const { stdout } = await exec("git", ["-C", cwd, ...READ_ONLY_GIT_CONFIG, "rev-parse", "HEAD"], {
      windowsHide: true,
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: PROBE_MAX_BUFFER,
      // 只读查询不要刷新 index / 和 agent 的 git 操作抢锁，也不传服务凭据。
      env: { ...childEnv(process.env), GIT_OPTIONAL_LOCKS: "0" },
    });
    const sha = stdout.trim();
    return sha || undefined;
  } catch {
    return undefined;
  }
}

/**
 * 校验 baseCommit 的格式并确认它确实解析成提交。格式非法（分支名、选项、
 * 任意字符串）或对象不存在（bad object）都返回 undefined，由调用方回退到
 * staged/unstaged 行为。
 */
async function resolveBaseCommit(cwd: string, baseCommit?: string): Promise<string | undefined> {
  if (!baseCommit) return undefined;
  const sha = baseCommit.trim();
  if (!BASE_COMMIT_RE.test(sha)) return undefined;
  try {
    await exec(
      "git",
      ["-C", cwd, ...READ_ONLY_GIT_CONFIG, "rev-parse", "--verify", "--quiet", `${sha}^{commit}`],
      {
        windowsHide: true,
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: PROBE_MAX_BUFFER,
        env: { ...childEnv(process.env), GIT_OPTIONAL_LOCKS: "0" },
      },
    );
    return sha;
  } catch {
    return undefined;
  }
}

/**
 * 评审用的工作区改动摘要。
 *
 * 传入 baseCommit（工作流起始 HEAD）时，stat/patch 以该提交为基线，覆盖
 * `baseCommit..工作区`：已提交、已暂存、未暂存都算，避免执行者 commit 后
 * 后续评审读不到改动而「盲通过」。baseCommit 无效时完整回退到只看
 * staged/unstaged 的旧行为，不会静默返回「没有改动」。
 */
export async function diffSummary(
  cwd: string,
  git: boolean,
  paths?: string[],
  baseCommit?: string,
): Promise<{ stat: string; patch: string }> {
  if (!git) return { stat: "这个目录不是 git 仓库，没有 diff。", patch: "" };
  // 可选 pathspec：prl 单元评审只读该单元负责的文件，避免并行单元互相污染。
  // 先做净化，拒绝执行模型传入的绝对路径和 pathspec magic。
  const safePaths = safePathspecs(paths);
  const pathArgs = safePaths ? ["--", ...safePaths] : [];
  const base = await resolveBaseCommit(cwd, baseCommit);
  if (base) {
    const [statOut, patchOut, status] = await Promise.all([
      gitText(cwd, ["diff", "--stat", base, ...pathArgs]),
      // `git diff <commit>` 比较该提交与工作区，天然包含已提交 + 已暂存 + 未暂存。
      gitText(cwd, ["diff", base, ...pathArgs]),
      gitText(cwd, ["status", "--porcelain", "-z", "--untracked-files=normal", ...pathArgs]),
    ]);
    const untracked = untrackedFiles(status);
    const shown = untracked.slice(0, MAX_UNTRACKED_SHOWN);
    const untrackedStat = shown.length > 0
      ? `未跟踪\n${shown.map((file) => ` ${file}`).join("\n")}`
        + (untracked.length > shown.length ? `\n … 还有 ${untracked.length - shown.length} 项` : "")
      : "";
    const stat = [statOut.trim(), untrackedStat].filter(Boolean).join("\n\n");
    const patch = patchOut.trim();
    if (!stat && !patch) return { stat: "没有改动", patch: "" };
    return { stat: stat || "有改动", patch: clipPatch(patch) };
  }
  const [unstagedStat, stagedStat, unstaged, staged, status] = await Promise.all([
    gitText(cwd, ["diff", "--stat", ...pathArgs]),
    gitText(cwd, ["diff", "--cached", "--stat", ...pathArgs]),
    gitText(cwd, ["diff", ...pathArgs]),
    gitText(cwd, ["diff", "--cached", ...pathArgs]),
    // 只读查询，不会改动 index；-z 避免文件名里的空格/引号被转义。
    // normal 会把未跟踪目录折叠成一项，避免 node_modules 之类撑爆输出。
    gitText(cwd, ["status", "--porcelain", "-z", "--untracked-files=normal", ...pathArgs]),
  ]);
  const untracked = untrackedFiles(status);
  const shown = untracked.slice(0, MAX_UNTRACKED_SHOWN);
  const untrackedStat = shown.length > 0
    ? `未跟踪\n${shown.map((file) => ` ${file}`).join("\n")}`
      + (untracked.length > shown.length ? `\n … 还有 ${untracked.length - shown.length} 项` : "")
    : "";
  const stat = [
    stagedStat.trim() ? `已暂存\n${stagedStat.trim()}` : "",
    unstagedStat.trim() ? `未暂存\n${unstagedStat.trim()}` : "",
    untrackedStat,
  ].filter(Boolean).join("\n\n");
  const patch = [staged.trim() ? `已暂存\n${staged.trim()}` : "", unstaged.trim() ? `未暂存\n${unstaged.trim()}` : ""]
    .filter(Boolean)
    .join("\n\n");
  if (!stat && !patch) return { stat: "没有改动", patch: "" };
  return { stat: stat || "有改动", patch: clipPatch(patch) };
}

function untrackedFiles(status: string): string[] {
  return status
    .split("\0")
    .filter((entry) => entry.startsWith("?? "))
    .map((entry) => entry.slice(3))
    .filter((file) => file.length > 0);
}

async function gitText(cwd: string, args: string[]): Promise<string> {
  try {
    // -c core.quotepath=false：diff/stat 里的中文等非 ASCII 文件名按 UTF-8 原样
    // 输出，不再变成八进制转义，和 `git status -z` 得到的真实路径一致。
    const { stdout } = await exec(
      "git",
      ["-C", cwd, "-c", "core.quotepath=false", ...READ_ONLY_GIT_CONFIG, ...args],
      {
      windowsHide: true,
      timeout: DIFF_TIMEOUT_MS,
      maxBuffer: DIFF_MAX_BUFFER,
      // 只读查询不要顺手刷新 index，避免和 agent 的 git 操作抢锁。
      env: { ...childEnv(process.env), GIT_OPTIONAL_LOCKS: "0" },
    });
    return stdout;
  } catch (error) {
    return gitError(error, "git diff 失败").message;
  }
}

const MAX_UNTRACKED_FILE_BYTES = 200_000;
const MAX_UNTRACKED_TEXT_CHARS = 30_000;

/**
 * 把未跟踪文件的内容拼成伪 diff，供没有 Read 工具的只读审核（agy / cursor）使用。
 * `git diff` 只包含已跟踪文件的改动，新建模块/测试不会出现在 patch 里；
 * 这里按文件大小和总字数设上限，跳过二进制和目录，避免撑爆 prompt。
 */
export async function untrackedText(
  cwd: string,
  git: boolean,
  maxChars = MAX_UNTRACKED_TEXT_CHARS,
  paths?: string[],
): Promise<string> {
  if (!git) return "";
  const safePaths = safePathspecs(paths);
  const pathArgs = safePaths ? ["--", ...safePaths] : [];
  const list = await gitText(cwd, ["ls-files", "--others", "--exclude-standard", "-z", ...pathArgs]);
  const files = list.split("\0").filter(Boolean).slice(0, MAX_UNTRACKED_SHOWN);
  const chunks: string[] = [];
  let used = 0;
  for (const file of files) {
    if (used >= maxChars) break;
    const full = path.join(cwd, file);
    let stat: fs.Stats;
    try {
      // 用 lstat：未跟踪的符号链接可能指向仓库外的凭据文件，不能跟随读取。
      stat = await fs.promises.lstat(full);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (stat.size > MAX_UNTRACKED_FILE_BYTES) {
      const note = `--- 未跟踪文件 ${file}（${Math.ceil(stat.size / 1024)} KiB，过大未展开）`;
      chunks.push(note);
      used += note.length;
      continue;
    }
    let data: Buffer;
    try {
      data = await fs.promises.readFile(full);
    } catch {
      continue;
    }
    if (data.includes(0)) {
      const note = `--- 未跟踪文件 ${file}（二进制，未展开）`;
      chunks.push(note);
      used += note.length;
      continue;
    }
    let text = data.toString("utf8");
    const remaining = maxChars - used;
    if (text.length > remaining) text = `${text.slice(0, Math.max(0, remaining - 20))}\n… 内容已截断`;
    const block = [`--- 未跟踪文件 ${file}`, ...text.split("\n").map((line) => `+${line}`)].join("\n");
    chunks.push(block);
    used += block.length;
  }
  return chunks.join("\n\n");
}

function clipPatch(patch: string): string {
  const max = 60_000;
  if (patch.length <= max) return patch;
  return `${patch.slice(0, max)}\n… diff 已截断`;
}

export interface GitStatus {
  branch: string;
  clean: boolean;
  dirty: string[];
}

/**
 * 项目主检出的当前分支状态，供会话列表搜索栏右侧模仿命令行提示符展示。
 * 只给汇总信息，不返回具体改动文件，避免大仓库把响应撑大。
 */
export interface ProjectHeadStatus {
  /** 当前分支短名；分离 HEAD 时为 "HEAD"。 */
  branch: string;
  /** 未提交改动条目数（含未跟踪文件和目录）。 */
  dirty: number;
  /** 未提交改动里的新增条目数；未跟踪文件和目录也算新增。 */
  added: number;
  /** 未提交改动里的修改条目数（含改名/复制和未合并冲突）。 */
  modified: number;
  /** 未提交改动里的删除条目数。 */
  deleted: number;
  /** 相对上游分支的领先/落后提交数；没有上游时为 null。 */
  ahead: number | null;
  behind: number | null;
  /** 上游分支短名（如 origin/main）；没有上游时为 null。 */
  upstream: string | null;
}

export interface MergeStatus {
  /** 比较用的基准分支短名；仓库里找不到 main/master 时为 null。 */
  base: string | null;
  /** 已经合入基准分支的会话分支（qubius/、旧 qoder/ 与 remote-coder/）。 */
  merged: string[];
  /** 创建后从未提交过代码的会话分支：tip 仍是创建时的提交。 */
  untouched: string[];
  /**
   * 会话分支 tip 的提交时间（ISO），按分支名索引。列表用它和本轮开始时间
   * 比较，判断这一轮有没有产出提交：还没有产出时显示灰灯，已有提交时按
   * 合入状态着色，不能再用灰灯盖住「已提交 / 已合入」。
   */
  tipTimes: Record<string, string>;
}

/* 合入状态看本地基准分支，推送状态看远端同名分支；各自按顺序取第一个存在的。 */
const LOCAL_MERGE_BASE_CANDIDATES = [
  { ref: "refs/heads/main", name: "main" },
  { ref: "refs/heads/master", name: "master" },
] as const;
const REMOTE_MERGE_BASE_CANDIDATES = [
  { ref: "refs/remotes/origin/main", name: "origin/main" },
  { ref: "refs/remotes/origin/master", name: "origin/master" },
] as const;
/* 优先本地 main，其次 master，最后远端同名分支。 */
const MERGE_BASE_CANDIDATES = [
  ...LOCAL_MERGE_BASE_CANDIDATES,
  ...REMOTE_MERGE_BASE_CANDIDATES,
];

async function readRefs(projectPath: string, refs: readonly string[]): Promise<Set<string>> {
  try {
    const { stdout } = await exec(
      "git",
      ["-C", projectPath, ...READ_ONLY_GIT_CONFIG, "for-each-ref", "--format=%(refname)", ...refs],
      {
      windowsHide: true,
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: PROBE_MAX_BUFFER,
      // 只读查询不要刷新 index / 和 agent 的 git 操作抢锁。
      env: { ...childEnv(process.env), GIT_OPTIONAL_LOCKS: "0" },
    });
    return new Set(stdout.split("\n").map((line) => line.trim()).filter(Boolean));
  } catch {
    return new Set();
  }
}

/** ref 短名 → tip 提交 SHA；用来给合入结果生成随 ref 变化的缓存指纹。 */
async function readRefOids(projectPath: string, refs: readonly string[]): Promise<Map<string, string>> {
  try {
    const { stdout } = await exec(
      "git",
      [
        "-C",
        projectPath,
        ...READ_ONLY_GIT_CONFIG,
        "for-each-ref",
        "--format=%(refname)%00%(objectname)",
        ...refs,
      ],
      {
        windowsHide: true,
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: PROBE_MAX_BUFFER,
        env: { ...childEnv(process.env), GIT_OPTIONAL_LOCKS: "0" },
      },
    );
    const oids = new Map<string, string>();
    for (const line of stdout.split("\n")) {
      const [ref, oid] = line.split("\0");
      if (ref && oid) oids.set(ref, oid);
    }
    return oids;
  } catch {
    return new Map();
  }
}

/** 会话分支当前的 tip（提交 SHA 和提交时间）。 */
interface SessionBranchTip {
  sha: string;
  at: string;
}

async function sessionBranchTips(projectPath: string): Promise<Map<string, SessionBranchTip>> {
  try {
    const { stdout } = await exec(
      "git",
      [
        "-C",
        projectPath,
        ...READ_ONLY_GIT_CONFIG,
        "for-each-ref",
        "--format=%(refname:short)%00%(objectname)%00%(committerdate:iso-strict)",
        "refs/heads/",
      ],
      {
        windowsHide: true,
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: PROBE_MAX_BUFFER,
        env: { ...childEnv(process.env), GIT_OPTIONAL_LOCKS: "0" },
      },
    );
    const tips = new Map<string, SessionBranchTip>();
    for (const line of stdout.split("\n")) {
      const [branch, sha, at] = line.split("\0");
      if (branch && sha && hasSessionBranchPrefix(branch)) tips.set(branch, { sha, at: at ?? "" });
    }
    return tips;
  } catch {
    return new Map();
  }
}

/**
 * 每个会话分支创建时的提交。`git worktree add -b`（以及 checkout -b）会在
 * 分支 reflog 里留下一条「branch: Created from …」；它的新提交就是创建时的
 * tip。分支后来提交过代码，tip 就和这条记录不同。
 *
 * reflog 过期（默认 90 天）或仓库关闭了 core.logAllRefUpdates 时查不到，
 * 对应的分支按「未知」处理，不会误判成从未改动。
 */
async function sessionBranchCreations(projectPath: string): Promise<Map<string, string>> {
  try {
    const { stdout } = await exec(
      "git",
      [
        "-C",
        projectPath,
        ...READ_ONLY_GIT_CONFIG,
        "reflog",
        "show",
        "--all",
        "--grep-reflog=branch: Created from",
        "--format=%H%x00%gD",
      ],
      {
        windowsHide: true,
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: PROBE_MAX_BUFFER,
        env: { ...childEnv(process.env), GIT_OPTIONAL_LOCKS: "0" },
      },
    );
    const created = new Map<string, string>();
    for (const line of stdout.split("\n")) {
      const [sha, selector] = line.split("\0");
      if (!sha || !selector) continue;
      const at = selector.lastIndexOf("@{");
      if (at <= 0) continue;
      const ref = selector.slice(0, at);
      if (!ref.startsWith("refs/heads/")) continue;
      const branch = ref.slice("refs/heads/".length);
      if (hasSessionBranchPrefix(branch)) created.set(branch, sha);
    }
    return created;
  } catch {
    return new Map();
  }
}

/**
 * 分支 tip 不在基准分支的祖先链上，但领先的每个提交都有补丁等价的提交在
 * 基准分支上：rebase / cherry-pick 会重写 SHA，内容其实已经合入。
 *
 * `git cherry <base> <branch>` 列出分支领先基准的提交，`-` 表示基准分支里
 * 有补丁等价的提交，`+` 表示没有；合并提交不参与（会被跳过）。全部是 `-`
 * 才算补丁等价，空输出（没有领先提交）交给祖先判断处理，这里返回 false。
 */
async function patchEquivalentMergedProbe(
  projectPath: string,
  baseRef: string,
  branch: string,
): Promise<boolean | null> {
  try {
    const { stdout } = await exec(
      "git",
      ["-C", projectPath, ...READ_ONLY_GIT_CONFIG, "cherry", baseRef, branch],
      {
      windowsHide: true,
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: PROBE_MAX_BUFFER,
      // 只读查询不要刷新 index / 和 agent 的 git 操作抢锁。
      env: { ...childEnv(process.env), GIT_OPTIONAL_LOCKS: "0" },
    });
    const lines = stdout.split("\n").map((line) => line.trim()).filter(Boolean);
    return lines.length > 0 && lines.every((line) => line.startsWith("- "));
  } catch {
    // 超时、仓库损坏或分支刚好被删除：保守按未合入处理，下一次轮询再试。
    return null;
  }
}

async function patchEquivalentMerged(
  projectPath: string,
  baseRef: string,
  branch: string,
): Promise<boolean> {
  return (await patchEquivalentMergedProbe(projectPath, baseRef, branch)) ?? false;
}

/* 分支合入分析的缓存。git cherry 和全量 reflog 在大仓库里最贵，但结果只在
   分支 tip / 基准分支变化或新分支出现时才会变：
   - 合入结果按项目缓存，指纹由基准分支 OID 和全部分支 tip OID 组成；
   - 单个分支的补丁等价结论（cherry-pick / rebase 合入）按 base OID + tip OID
     缓存，避免每次轮询都重算；
   - reflog 创建提交表按分支集合缓存 60 秒。 */
const CREATIONS_CACHE_TTL_MS = 60_000;
const CHERRY_CACHE_MAX_ENTRIES = 10_000;
const creationsCache = new Map<string, { key: string; value: Map<string, string>; at: number }>();
const mergedStatusCache = new Map<string, { key: string; merged: string[] }>();
const cherryCache = new Map<string, boolean>();

/** 清空 worktree 只读探测缓存；测试在直接改仓库/工作区后调用，确保读到最新状态。 */
export function resetWorktreeProbeCaches(): void {
  creationsCache.clear();
  mergedStatusCache.clear();
  cherryCache.clear();
  dirtyStatusCache.clear();
  headStatusCache.clear();
}

async function sessionBranchCreationsCached(
  projectPath: string,
  branchesKey: string,
): Promise<Map<string, string>> {
  const now = Date.now();
  const cached = creationsCache.get(projectPath);
  if (cached && cached.key === branchesKey && now - cached.at < CREATIONS_CACHE_TTL_MS) {
    return cached.value;
  }
  const value = await sessionBranchCreations(projectPath);
  creationsCache.set(projectPath, { key: branchesKey, value, at: now });
  return value;
}

async function patchEquivalentMergedCached(
  projectPath: string,
  baseRef: string,
  baseOid: string,
  branch: string,
  tipSha: string,
): Promise<boolean> {
  const key = `${projectPath}\0${baseOid}\0${tipSha}`;
  const cached = cherryCache.get(key);
  if (cached !== undefined) return cached;
  const probed = await patchEquivalentMergedProbe(projectPath, baseRef, branch);
  if (probed === null) return false;
  if (cherryCache.size >= CHERRY_CACHE_MAX_ENTRIES) {
    const oldest = cherryCache.keys().next().value;
    if (oldest !== undefined) cherryCache.delete(oldest);
  }
  cherryCache.set(key, probed);
  return probed;
}

/**
 * 项目里已经合入 main（没有 main 时退回 master / 远端同名分支）的会话分支。
 *
 * 两种情形都算合入：
 * 1. 分支 tip 是基准分支的祖先（ttb / ttbm 直接收尾后就是这种）。
 * 2. 分支领先基准的提交全部有补丁等价提交（先 rebase / cherry-pick 到别的
 *    分支再合入 main，原分支的 SHA 被重写）。
 * 未提交的工作区改动不属于分支提交，不参与判断。
 *
 * 另外报告从未提交过代码的分支（untouched）：它们同样以「已合入」出现。
 * 列表据此把没改过代码的分支显示为青绿灯（做过答复但没有改动）；归档这类
 * 分支不会丢掉任何代码，全部归档按已合入处理。
 */
export async function mergedSessionBranches(projectPath: string): Promise<MergeStatus> {
  const [refOids, tips] = await Promise.all([
    readRefOids(projectPath, MERGE_BASE_CANDIDATES.map((candidate) => candidate.ref)),
    sessionBranchTips(projectPath),
  ]);
  const sortedBranches = [...tips.keys()].sort();
  const creations = await sessionBranchCreationsCached(projectPath, sortedBranches.join("\n"));
  const untouched = [...creations]
    .filter(([branch, createdSha]) => tips.get(branch)?.sha === createdSha)
    .map(([branch]) => branch)
    .sort();
  // 按分支名排序生成，响应内容稳定，前端比较时不会因为键顺序变化重渲染。
  const tipTimes: Record<string, string> = {};
  for (const branch of sortedBranches) {
    const at = tips.get(branch)?.at;
    if (at) tipTimes[branch] = at;
  }
  const base = MERGE_BASE_CANDIDATES.find((candidate) => refOids.has(candidate.ref));
  if (!base) return { base: null, merged: [], untouched, tipTimes };
  const baseOid = refOids.get(base.ref) ?? base.ref;
  const tipsKey = sortedBranches.map((branch) => `${branch}:${tips.get(branch)?.sha ?? ""}`).join("\n");
  const fingerprint = `${base.ref}\0${baseOid}\0${tipsKey}`;
  const cachedMerged = mergedStatusCache.get(projectPath);
  if (cachedMerged && cachedMerged.key === fingerprint) {
    return { base: base.name, merged: [...cachedMerged.merged], untouched, tipTimes };
  }
  try {
    const { stdout } = await exec(
      "git",
      ["-C", projectPath, ...READ_ONLY_GIT_CONFIG, "branch", "--merged", base.ref, "--format=%(refname:short)"],
      {
        windowsHide: true,
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: PROBE_MAX_BUFFER,
        env: { ...childEnv(process.env), GIT_OPTIONAL_LOCKS: "0" },
      },
    );
    const ancestorMerged = stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(hasSessionBranchPrefix);
    // 剩下的会话分支逐个判断补丁等价；祖先列表之外的才需要探测，避免每次都
    // 把所有分支扫一遍。并发限制在 4 个，和未提交改动探测保持一致。
    const known = new Set(ancestorMerged);
    const queue = [...tips.keys()].filter((branch) => !known.has(branch));
    const equivalent: string[] = [];
    const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
      for (;;) {
        const branch = queue.shift();
        if (!branch) return;
        const tipSha = tips.get(branch)?.sha ?? "";
        if (await patchEquivalentMergedCached(projectPath, base.ref, baseOid, branch, tipSha)) {
          equivalent.push(branch);
        }
      }
    });
    await Promise.all(workers);
    const merged = [...ancestorMerged, ...equivalent].sort();
    mergedStatusCache.set(projectPath, { key: fingerprint, merged });
    return { base: base.name, merged: [...merged], untouched, tipTimes };
  } catch {
    // 仓库还没有提交或基准分支损坏：保守返回空列表，界面按未合入显示。
    return { base: base.name, merged: [], untouched, tipTimes };
  }
}

/** 会话分支所在的 worktree；cwd 是列表里的会话工作目录。 */
export interface SessionWorktree {
  branch: string;
  cwd: string;
}

/** 未提交改动 / 主检出状态的短 TTL 缓存；HTTP 轮询传入，单元测试默认不缓存。 */
export interface ProbeCacheOptions {
  cacheTtlMs?: number;
}

interface DirtyStatusCacheEntry {
  dirty: boolean;
  at: number;
}

const dirtyStatusCache = new Map<string, DirtyStatusCacheEntry>();
const DIRTY_PROBE_CONCURRENCY = Math.min(8, Math.max(4, os.availableParallelism()));

/**
 * 有未提交改动（含未跟踪文件）的会话分支。逐个 worktree 跑 `git status`：
 * 分支没有新提交时也可能有改动，列表用橙灯提醒，归档会连带删掉这些文件。
 *
 * 只读探测，目录已删除、不是仓库或超时都按「没有改动」处理；并发按 CPU
 * 数量控制在 4–8 个，避免会话多时一次拉起大量 git 进程。
 *
 * 传了 cacheTtlMs 时按 worktree 目录缓存短时间的结果，让多个标签页/项目页
 * 的轮询共享探测；目录不存在时先 stat 跳过，不启动 git 进程。
 */
export async function dirtySessionBranches(
  worktrees: readonly SessionWorktree[],
  options?: ProbeCacheOptions,
): Promise<string[]> {
  // 正常每个会话一个 worktree；同一个 cwd 只查一次，结果按分支记录。
  const unique = new Map<string, string>();
  for (const { branch, cwd } of worktrees) {
    if (branch && cwd) unique.set(cwd, branch);
  }
  const candidates = [...unique];
  const present = await Promise.all(candidates.map(async (item) => {
    try {
      const info = await fs.promises.stat(item[0]);
      return info.isDirectory() ? item : null;
    } catch {
      return null;
    }
  }));
  const queue = present.filter((item): item is [string, string] => item !== null);
  const cacheTtlMs = options?.cacheTtlMs ?? 0;
  const dirty: string[] = [];
  const workers = Array.from({ length: Math.min(DIRTY_PROBE_CONCURRENCY, queue.length) }, async () => {
    for (;;) {
      const next = queue.shift();
      if (!next) return;
      const [cwd, branch] = next;
      const now = Date.now();
      const cached = dirtyStatusCache.get(cwd);
      if (cacheTtlMs > 0 && cached && now - cached.at < cacheTtlMs) {
        if (cached.dirty) dirty.push(branch);
        continue;
      }
      try {
        const isDirty = (await readStatusEntries(cwd, DIRTY_PROBE_TIMEOUT_MS)).length > 0;
        dirtyStatusCache.set(cwd, { dirty: isDirty, at: Date.now() });
        if (isDirty) dirty.push(branch);
      } catch {
        // 目录不存在或 git 不可用：按没有改动处理，下一次轮询再试。
      }
    }
  });
  await Promise.all(workers);
  return dirty.sort();
}

/**
 * 会话分支的落地状态：改动是否已提交、是否合入本地基准分支、是否推送到
 * origin 的基准分支、当前实例的构建是否已经包含这条分支。
 *
 * 只读探测；分支不存在、仓库损坏或目录已删除时返回 null 字段，界面据此
 * 隐藏对应胶囊或按未知处理，不会把探测失败误报成「未提交 / 未合入」。
 */
export interface SessionLandingStatus {
  git: boolean;
  branch: string | null;
  /** 合入判断用的本地基准分支名（main / master）；仓库里没有时为 null。 */
  base: string | null;
  /** 推送判断用的远端基准分支名（origin/main / origin/master）；没有 origin 时为 null。 */
  originBase: string | null;
  /** 会话 worktree 有未提交改动（含未跟踪文件）；读取失败为 null。 */
  dirty: boolean | null;
  /** 分支创建后从未提交过代码；reflog 过期时无法判断，为 null。 */
  untouched: boolean | null;
  /**
   * 已合入基准分支：本地 main/master 包含它，或远端 main/master / 主实例部署的
   * 构建已经包含它（本地还没 fetch 时也能判对）。无法判断为 null。
   */
  merged: boolean | null;
  /** 已推送到远端基准分支；仓库没有远端时为 null。 */
  pushed: boolean | null;
  /** 当前实例的构建包含这条分支；没有构建信息或提交不在仓库里时为 null。 */
  deployed: boolean | null;
  /** 当前实例构建的提交；没有构建信息时省略。 */
  deployedHead?: string;
}

/** 分支 tip 的提交 SHA；分支不存在或读取失败返回 undefined。 */
async function branchTipSha(projectPath: string, branch: string): Promise<string | undefined> {
  if (!hasSessionBranchPrefix(branch)) return undefined;
  try {
    const { stdout } = await exec(
      "git",
      [
        "-C",
        projectPath,
        ...READ_ONLY_GIT_CONFIG,
        "rev-parse",
        "--verify",
        "--quiet",
        `refs/heads/${branch}^{commit}`,
      ],
      {
        windowsHide: true,
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: PROBE_MAX_BUFFER,
        env: { ...childEnv(process.env), GIT_OPTIONAL_LOCKS: "0" },
      },
    );
    const sha = stdout.trim();
    return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

/** 分支创建时的提交；reflog 过期或关闭 ref 日志时返回 undefined。 */
async function branchCreationSha(projectPath: string, branch: string): Promise<string | undefined> {
  if (!hasSessionBranchPrefix(branch)) return undefined;
  try {
    const { stdout } = await exec(
      "git",
      [
        "-C",
        projectPath,
        ...READ_ONLY_GIT_CONFIG,
        "reflog",
        "show",
        "-n",
        "1",
        "--grep-reflog=branch: Created from",
        "--format=%H",
        `refs/heads/${branch}`,
      ],
      {
        windowsHide: true,
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: PROBE_MAX_BUFFER,
        env: { ...childEnv(process.env), GIT_OPTIONAL_LOCKS: "0" },
      },
    );
    const sha = stdout.trim();
    return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

/** 提交是否是另一个 ref / 提交的祖先；不存在或读取失败按「否」处理。 */
async function isAncestor(projectPath: string, ancestor: string, descendant: string): Promise<boolean> {
  try {
    await exec(
      "git",
      ["-C", projectPath, ...READ_ONLY_GIT_CONFIG, "merge-base", "--is-ancestor", ancestor, descendant],
      {
        windowsHide: true,
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: PROBE_MAX_BUFFER,
        env: { ...childEnv(process.env), GIT_OPTIONAL_LOCKS: "0" },
      },
    );
    return true;
  } catch {
    return false;
  }
}

/** 提交对象是否在当前仓库里（远端和主实例的构建提交不一定存在）。 */
async function commitInRepo(projectPath: string, sha: string): Promise<boolean> {
  if (!/^[0-9a-f]{7,64}$/i.test(sha)) return false;
  try {
    await exec(
      "git",
      ["-C", projectPath, ...READ_ONLY_GIT_CONFIG, "rev-parse", "--verify", "--quiet", `${sha}^{commit}`],
      {
        windowsHide: true,
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: PROBE_MAX_BUFFER,
        env: { ...childEnv(process.env), GIT_OPTIONAL_LOCKS: "0" },
      },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * 分支是否已经到达 targetRef：祖先关系，或领先的每个提交都有补丁等价提交
 * （rebase / cherry-pick 后 SHA 被重写）。
 */
async function landedIn(
  projectPath: string,
  tip: string,
  targetRef: string,
  branch: string,
): Promise<boolean> {
  if (await isAncestor(projectPath, tip, targetRef)) return true;
  return patchEquivalentMerged(projectPath, targetRef, branch);
}

export async function sessionLandingStatus(options: {
  projectPath: string;
  cwd?: string;
  branch?: string;
  /** 当前实例（副实例看主实例）正在运行的构建提交。 */
  deployedHead?: string;
}): Promise<SessionLandingStatus> {
  const { projectPath, cwd, branch, deployedHead } = options;
  const status: SessionLandingStatus = {
    git: true,
    branch: branch ?? null,
    base: null,
    originBase: null,
    dirty: null,
    untouched: null,
    merged: null,
    pushed: null,
    deployed: null,
  };
  if (deployedHead) status.deployedHead = deployedHead;
  if (!branch || !hasSessionBranchPrefix(branch)) return status;

  const [refs, tip, created, dirty] = await Promise.all([
    readRefs(projectPath, [
      ...LOCAL_MERGE_BASE_CANDIDATES.map((candidate) => candidate.ref),
      ...REMOTE_MERGE_BASE_CANDIDATES.map((candidate) => candidate.ref),
    ]),
    branchTipSha(projectPath, branch),
    branchCreationSha(projectPath, branch),
    cwd
      ? readStatusEntries(cwd, DIRTY_PROBE_TIMEOUT_MS).then(
        (entries) => entries.length > 0,
        () => null,
      )
      : Promise.resolve(null),
  ]);
  status.dirty = dirty;
  const base = LOCAL_MERGE_BASE_CANDIDATES.find((candidate) => refs.has(candidate.ref));
  const remote = REMOTE_MERGE_BASE_CANDIDATES.find((candidate) => refs.has(candidate.ref));
  if (base) status.base = base.name;
  if (remote) status.originBase = remote.name;
  // 分支不存在时无法判断合入/推送/部署，保留 null 让界面隐藏这些胶囊。
  if (!tip) return status;
  // reflog 查不到创建提交时不猜测，别把「无法判断」显示成「无改动」。
  status.untouched = created ? created === tip : null;

  const deployedProbe = deployedHead
    ? (async () => (await commitInRepo(projectPath, deployedHead))
      ? landedIn(projectPath, tip, deployedHead, branch)
      : null)()
    : Promise.resolve(null);
  const [mergedLocal, pushed, deployed] = await Promise.all([
    base ? landedIn(projectPath, tip, base.ref, branch) : Promise.resolve(null),
    remote ? landedIn(projectPath, tip, remote.ref, branch) : Promise.resolve(null),
    deployedProbe,
  ]);
  status.pushed = pushed;
  status.deployed = deployed;
  // 本地 main 可能还没 fetch：远端 main 或部署的构建已经包含这条分支时同样
  // 算合入，避免出现「未合入 + 已推送 / 已部署」这种自相矛盾的胶囊。
  const reached = mergedLocal === true || pushed === true || deployed === true;
  status.merged = reached
    ? true
    : mergedLocal === null && pushed === null
      ? null
      : false;
  return status;
}

export interface GitPushResult {
  branch: string;
  committed: boolean;
  pushed: boolean;
  output: string;
}

// commit/push 是写操作，超时和输出上限都比只读查询宽松。
const GIT_ACTION_TIMEOUT_MS = 120_000;
const GIT_ACTION_MAX_BUFFER = 2_000_000;
const STATUS_MAX_BUFFER = 10_000_000;
const MAX_COMMIT_MESSAGE = 500;
const MAX_GIT_OUTPUT = 4_000;

/**
 * 只允许 commit/push 会话自己的分支；旧 qoder/ 与 remote-coder/ 会话继续可用。
 * 创建 PR/MR 前的 push 也会复用这个判断，避免把用户当前分支（如 main）推走。
 */
export function isSessionBranch(branch: string): boolean {
  return hasSessionBranchPrefix(branch);
}

async function runGit(
  cwd: string,
  args: string[],
  fallback: string,
): Promise<{ stdout: string; stderr: string }> {
  try {
    return await exec("git", ["-C", cwd, ...args], {
      windowsHide: true,
      timeout: GIT_ACTION_TIMEOUT_MS,
      maxBuffer: GIT_ACTION_MAX_BUFFER,
      env: { ...childEnv(process.env), GIT_TERMINAL_PROMPT: "0" },
    });
  } catch (error) {
    throw gitError(error, fallback);
  }
}

async function currentBranch(cwd: string): Promise<string> {
  try {
    const { stdout } = await runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], "读取当前分支失败");
    const branch = stdout.trim();
    if (branch) return branch;
  } catch {
    // 还没有提交的 unborn branch 上 rev-parse 会失败，退回 branch --show-current。
  }
  const { stdout } = await runGit(cwd, ["branch", "--show-current"], "读取当前分支失败");
  const branch = stdout.trim();
  if (!branch) throw new Error("当前不在分支上");
  return branch;
}

/**
 * 解析 `git status --porcelain=v1 -z`。条目以 NUL 分隔；改名/复制条目在
 * -z 下把新路径放在条目里，旧路径作为下一个 NUL 字段跟在后面，需要跳过。
 */
function parseStatusEntries(output: string): string[] {
  const entries = output.split("\0");
  const files: string[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry) continue;
    const status = entry.slice(0, 2);
    const file = entry.slice(3);
    // -z 下改名/复制的新路径就在条目里，旧路径是紧随其后的一个 NUL 字段。
    if (status.includes("R") || status.includes("C")) index += 1;
    if (file) files.push(file);
  }
  return files;
}

async function readStatusEntries(cwd: string, timeoutMs = DIFF_TIMEOUT_MS): Promise<string[]> {
  try {
    const { stdout } = await exec(
      "git",
      ["-C", cwd, ...READ_ONLY_GIT_CONFIG, "status", "--porcelain=v1", "-z"],
      {
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: STATUS_MAX_BUFFER,
      // 只读查询不抢 index 锁。
      env: { ...childEnv(process.env), GIT_OPTIONAL_LOCKS: "0" },
    });
    return parseStatusEntries(stdout);
  } catch (error) {
    throw gitError(error, "读取 git 状态失败");
  }
}

/**
 * 工作区里有改动（暂存、未暂存、未跟踪）的所有路径，去重并保持 git 输出顺序。
 * prl 单元评审用它发现开发在文件清单之外新建/修改了哪些文件；非 git 或读取
 * 失败时返回空数组，调用方按「没有额外改动」处理。
 *
 * 传入有效 baseCommit（工作流起始 HEAD）时，改为以该提交为基线：
 * `git diff --name-only <base>` 覆盖已提交 + 已暂存 + 未暂存，再并上未跟踪
 * 文件。这样执行者中途 git commit 后，清单外改动仍能被发现。baseCommit
 * 缺失或无效时保持原来的 git status 行为。
 *
 * 未跟踪文件用 --untracked-files=all 展开到具体文件：normal 会把新目录
 * 折叠成 `dir/`，既会让「单元文件在目录里」被误报成清单外 `dir`，也会丢掉
 * 真实文件路径。
 *
 * 路径数超过上限时返回已收集部分，避免超大工作区把 prompt 撑爆。
 */
export async function changedPaths(
  cwd: string,
  git: boolean,
  baseCommit?: string,
): Promise<string[]> {
  if (!git) return [];
  const base = await resolveBaseCommit(cwd, baseCommit);
  if (!base) return statusChangedPaths(cwd);
  try {
    const [diffOut, statusOut] = await Promise.all([
      gitNameOnly(cwd, ["diff", "--name-only", "-z", base]),
      gitNameOnly(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
    ]);
    // diff 输出的是仓库内相对路径；未跟踪文件从 status 取，合并后统一净化、
    // 去重并保序，与评审路径共用同一套口径。
    const combined = [
      ...diffOut.split("\0").filter((file) => file.length > 0),
      ...untrackedFiles(statusOut),
    ];
    return capChangedPaths(normalizeReviewPaths(combined));
  } catch (error) {
    warnChangedPathsFailed(error);
    return [];
  }
}

/** baseCommit 缺失/无效时的旧行为：只看 git status 的暂存、未暂存和未跟踪。 */
async function statusChangedPaths(cwd: string): Promise<string[]> {
  let stdout: string;
  try {
    stdout = await gitNameOnly(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  } catch (error) {
    // 超大未跟踪目录下 --untracked-files=all 可能超时或超过 maxBuffer；这时
    // 只能降级返回空数组，prl 的「清单外改动」提示会缺失。记录一条告警让
    // 运维能发现，不打印任何文件内容。
    warnChangedPathsFailed(error);
    return [];
  }
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const file of parseStatusEntries(stdout)) {
    if (seen.has(file)) continue;
    seen.add(file);
    paths.push(file);
    if (paths.length >= MAX_CHANGED_PATHS) break;
  }
  return paths;
}

/** 只读执行 git 查询；失败抛出，由 changedPaths 统一降级并告警。 */
async function gitNameOnly(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec(
    "git",
    ["-C", cwd, ...READ_ONLY_GIT_CONFIG, "-c", "core.quotepath=false", ...args],
    {
      windowsHide: true,
      timeout: DIFF_TIMEOUT_MS,
      maxBuffer: DIFF_MAX_BUFFER,
      // 只读查询不抢 index 锁，也不把服务凭据传给仓库配置里的外部进程。
      env: { ...childEnv(process.env), GIT_OPTIONAL_LOCKS: "0" },
    },
  );
  return stdout;
}

function capChangedPaths(paths: string[]): string[] {
  return paths.length > MAX_CHANGED_PATHS ? paths.slice(0, MAX_CHANGED_PATHS) : paths;
}

function warnChangedPathsFailed(error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  console.warn(`[worktree] 读取改动路径失败，清单外文件提示将缺失：${detail}`);
}

export async function gitStatus(cwd: string): Promise<GitStatus> {
  const [branch, dirty] = await Promise.all([
    currentBranch(cwd),
    readStatusEntries(cwd),
  ]);
  return { branch, clean: dirty.length === 0, dirty };
}

/**
 * 读取主检出的分支、未提交改动数（按新增/修改/删除分类）和与上游的
 * 领先/落后关系。
 *
 * 用 `--porcelain=v2 --branch` 一次拿到所有字段：上游、ahead/behind 和
 * XY 状态码都是机器可读格式，不受 git 输出的本地化影响。读取失败（不是
 * 仓库、超时、大仓库输出超限）时返回 null，界面隐藏这一块，不影响会话列表。
 */
const headStatusCache = new Map<string, { value: ProjectHeadStatus | null; at: number }>();

export async function projectHeadStatus(
  projectPath: string,
  options?: ProbeCacheOptions,
): Promise<ProjectHeadStatus | null> {
  const cacheTtlMs = options?.cacheTtlMs ?? 0;
  if (cacheTtlMs > 0) {
    const cached = headStatusCache.get(projectPath);
    if (cached && Date.now() - cached.at < cacheTtlMs) return cached.value;
  }
  const value = await readProjectHeadStatus(projectPath);
  if (cacheTtlMs > 0) {
    headStatusCache.set(projectPath, { value, at: Date.now() });
  }
  return value;
}

async function readProjectHeadStatus(projectPath: string): Promise<ProjectHeadStatus | null> {
  let stdout: string;
  try {
    ({ stdout } = await exec(
      "git",
      [
        "-C",
        projectPath,
        ...READ_ONLY_GIT_CONFIG,
        "status",
        "--porcelain=v2",
        "--branch",
        "-z",
        "--untracked-files=normal",
      ],
      {
        windowsHide: true,
        timeout: DIRTY_PROBE_TIMEOUT_MS,
        maxBuffer: PROBE_MAX_BUFFER,
        // 只读查询不要刷新 index / 和 agent 的 git 操作抢锁。
        env: { ...childEnv(process.env), GIT_OPTIONAL_LOCKS: "0" },
      },
    ));
  } catch {
    return null;
  }

  let branch = "HEAD";
  let upstream: string | null = null;
  let ahead: number | null = null;
  let behind: number | null = null;
  let dirty = 0;
  let added = 0;
  let modified = 0;
  let deleted = 0;
  const tokens = stdout.split("\0");
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;
    if (token.startsWith("# ")) {
      const space = token.indexOf(" ", 2);
      const key = space === -1 ? token.slice(2) : token.slice(2, space);
      const value = space === -1 ? "" : token.slice(space + 1);
      if (key === "branch.head") branch = value && value !== "(detached)" ? value : "HEAD";
      else if (key === "branch.upstream") upstream = value || null;
      else if (key === "branch.ab") {
        const ab = /^\+(\d+) -(\d+)$/.exec(value);
        if (ab) {
          ahead = Number(ab[1]);
          behind = Number(ab[2]);
        }
      }
      continue;
    }
    // 未跟踪条目形如 `? <path>`，没有 XY 状态码；按新增计，和 posh-git
    // 的 `+` 含义一致。忽略条目（`!`）不会出现在默认输出里，保险起见过滤。
    if (token.startsWith("?")) {
      added += 1;
      dirty += 1;
      continue;
    }
    if (token.startsWith("!")) continue;
    // 改名/复制条目在 -z 下占两个字段：第二个是原路径，不是新条目。
    if (token.startsWith("2 ")) index += 1;
    dirty += 1;
    // 普通（`1`）、改名（`2`）和未合并（`u`）条目的 XY 都从第 3 个字符
    // 开始。删除优先于新增：先加了又删掉的文件最终算删除。
    const changes = token.slice(2, 4);
    if (changes.includes("D")) deleted += 1;
    else if (changes.includes("A")) added += 1;
    else modified += 1;
  }
  return { branch, dirty, added, modified, deleted, ahead, behind, upstream };
}

/**
 * 提交并可选推送。分支、提交信息和远端都在执行前校验，避免留下半完成的操作。
 * message 为空且 push 为真时表示只推送，不创建提交。
 */
export async function commitAndPush(
  cwd: string,
  options: { message: string; push: boolean },
): Promise<GitPushResult> {
  const branch = await currentBranch(cwd);
  if (!isSessionBranch(branch)) {
    throw new Error("只允许操作会话分支（qubius/、qoder/ 或 remote-coder/）");
  }

  const message = options.message.trim();
  if (message.length > MAX_COMMIT_MESSAGE) {
    throw new Error(`提交信息不能超过 ${MAX_COMMIT_MESSAGE} 字`);
  }
  const shouldCommit = message.length > 0;
  if (!shouldCommit && !options.push) {
    throw new Error("提交信息不能为空");
  }

  if (options.push) {
    try {
      await exec("git", ["-C", cwd, "remote", "get-url", "origin"], {
        windowsHide: true,
        timeout: GIT_ACTION_TIMEOUT_MS,
        maxBuffer: GIT_ACTION_MAX_BUFFER,
        env: { ...childEnv(process.env), GIT_TERMINAL_PROMPT: "0" },
      });
    } catch {
      throw new Error("这个仓库没有 origin 远端");
    }
  }

  const chunks: string[] = [];
  let committed = false;
  let pushed = false;

  if (shouldCommit) {
    const dirty = await readStatusEntries(cwd);
    if (dirty.length === 0) throw new Error("没有可提交的改动");
    chunks.push(...outputParts(await runGit(cwd, ["add", "-A"], "git add 失败")));
    chunks.push(...outputParts(await runGit(cwd, ["commit", "-m", message], "git commit 失败")));
    committed = true;
  }

  if (options.push) {
    try {
      chunks.push(...outputParts(await runGit(cwd, ["push", "-u", "origin", "HEAD"], "git push 失败")));
    } catch (error) {
      if (committed) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`已提交但推送失败：${detail}`);
      }
      throw error;
    }
    pushed = true;
  }

  return {
    branch,
    committed,
    pushed,
    output: redactGitCredentials(chunks.join("\n").trim()).slice(0, MAX_GIT_OUTPUT),
  };
}

function outputParts(result: { stdout: string; stderr: string }): string[] {
  return [result.stdout.trim(), result.stderr.trim()].filter((part) => part.length > 0);
}
