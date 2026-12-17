import { randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { constants as zlibConstants, createGzip } from "node:zlib";
import { readAccessEntries } from "./access-entries.js";
import { readPostgresUrl } from "./analytics/sanitize.js";
import type { AnalyticsServiceLike, PostgresTestResult } from "./analytics/types.js";
import { applyUnifiedDiff, MAX_APPLY_DIFF_CHARS } from "./apply-diff.js";
import {
  ArchiveError,
  migrateArchiveRoot,
  removeArchiveRoot,
  type ArchiveStore,
} from "./archive.js";
import {
  ArchiveBatchBusyError,
  ArchiveBatchRunner,
  MAX_ARCHIVE_BATCH_IDS,
} from "./archive-batch.js";
import type { BatchWatchManager } from "./batch-watch.js";
import { queryProviderBalance, supportsBalance } from "./balance.js";
import { readBuildInfo, resolveBuildInfo } from "./build-info.js";
import {
  CHAT_PROJECT_ID,
  DEFAULT_ALLOWED_HOSTS,
  DEFAULT_LIMITS,
  type AppConfig,
  type ProjectConfig,
} from "./config.js";
import { DataDirMigrationError, type DataDirMigrationResult } from "./data-migrate.js";
import { expandHomePath, isTildeUserPath } from "./home-path.js";
import {
  DeployDataDirChangeError,
  DeployValidationError,
  applyDeploy,
  deployBusy,
  deployConfigDir,
  migrateDeployData,
  readDeployEnvValue,
  readDeployJob,
  readDeployState,
  redeployWithPull,
  saveGithubRepo,
  type ApplyDeployResult,
} from "./deploy.js";
import {
  LegacyMigrationError,
  findLegacyConfig,
  migrateLegacyConfig,
  setLegacyConfigIgnored,
} from "./legacy-config.js";
import { setLanPassword, validateLanPassword } from "./credential-reset.js";
import type { EdgeActionDeps } from "./edge/actions.js";
import { handleEdgeRequest } from "./edge/http.js";
import { envFlag } from "./env.js";
import type { AgentStore } from "./agents.js";
import type { ProjectContextStore } from "./project-context.js";
import { handleFeatureRoutes } from "./feature-routes.js";
import { GitActionBusyError, withGitAction } from "./git-lock.js";
import { fetchGithubVersion } from "./github-version.js";
import {
  copyImageRefs,
  findImage,
  imageFilePath,
  ImageInputError,
  isImageMediaType,
  MAX_IMAGES,
  parseIncomingImages,
  readSavedImages,
  removeSessionImages,
  saveImages,
  type IncomingImage,
} from "./images.js";
import { createAuthThrottle, isLoopbackAddress } from "./auth-throttle.js";
import { isInside, isPermission, type PermissionLevel } from "./permissions.js";
import { browseProjectDirs, BrowseError } from "./project-browse.js";
import { loadProjectOrder, orderProjects, saveProjectOrder } from "./project-order.js";
import { resolvePermission, saveProjectPermissions } from "./project-permissions.js";
import {
  isValidSwarmMaxUnits,
  resolveSwarmMaxUnits,
  saveProjectSwarmLimits,
} from "./project-swarm.js";
import { appendProjectToFile, readProjectsFile, removeProjectFromFile } from "./project-source.js";
import { describeProject } from "./projects.js";
import {
  createGitRepo,
  gitRepoName,
  projectIdFromName,
  RepoCreateError,
  resolveNewRepoPath,
} from "./repo-create.js";
import { testProvider } from "./provider-test.js";
import { PushError, type PushSendResult, type PushService } from "./push.js";
import { redact, type Approval, type Runtime, type RuntimePrompt } from "./runtime.js";
import { clip, configureLimits, detectWorkflowSkill } from "./status.js";
import { MAX_DISCUSSION_PARTICIPANTS, MAX_DISCUSSION_ROUNDS } from "./discussion.js";
import { MAX_ROLE_ROUNDS } from "./prl-role.js";
import type { InboxStore } from "./inbox.js";
import type { ScheduleRunner, ScheduleStore } from "./schedules.js";
import { ScheduleWebhookService } from "./webhooks.js";
import { handleScheduleWebhookHttp } from "./webhooks-http.js";
import { resolveTimeZone } from "./cron.js";
import { AgyLoginManager } from "./agy-login.js";
import { CursorLoginManager } from "./cursor-login.js";
import type { ArchiveSweeper } from "./retention.js";
import { readSecondaryStatus, startSecondaryAction } from "./secondary.js";
import { readSubagentTranscript } from "./subagent-detail.js";
import {
  entriesFromSdkMessages,
  findUserMessageIndex,
  remapForks,
  ROOT_FORK_POINT,
  sliceBefore,
  sliceThrough,
} from "./session-rewind.js";
import { titleFromPrompt } from "./session-title.js";
import {
  relocateSdkSession,
  removeSdkSessionFilesForIds,
  sdkProjectSlug,
  sessionSdkIds,
  SUBAGENT_TASK_ID_RE,
} from "./sdk-files.js";
import { removeDiffComments } from "./diff-comments.js";
import { removeSessionWorkspace, sessionWorkspace } from "./session-cleanup.js";
import {
  createSkill,
  findSkillDomain,
  listSkills,
  readSkill,
  SkillError,
  SkillSettings,
  skillKey,
  writeSkill,
} from "./skills.js";
import {
  installSkill,
  listInstalledSkills,
  uninstallInstalledSkill,
  updateInstalledSkill,
  type InstallSkillRequest,
  type SkillRegistryOptions,
} from "./skills-registry.js";
import {
  deleteMcpServer,
  listMcpServers,
  McpError,
  McpSettings,
  testMcpServer,
  writeMcpServer,
} from "./mcp-servers.js";
import { isSessionBusy, tryLockSession, unlockSession } from "./session-lock.js";
import {
  applySettingsPatch,
  findProvider,
  providerKind,
  publicSettings,
  readRoleTeam,
  resolveSettings,
  saveSettings,
  type StoredSettings,
} from "./settings.js";
import { SseQueue } from "./sse.js";
import type { SessionEvent, Store } from "./store.js";
import { pickPoolMember } from "./local-pool.js";
import { TerminalLimitError } from "./terminal.js";
import type { TerminalController } from "./terminal-http.js";
import {
  isAgentCliProviderKind,
  isEffort,
  isLocalCliProviderKind,
  isLocalPoolProviderKind,
  isLocalProviderKind,
  isReviewLevel,
  type DiscussionParticipant,
  type Effort,
  type Executor,
  type ImageMediaType,
  type ImageRef,
  type ProjectInfo,
  type ReviewLevel,
  type SessionCore,
  type SessionSummary,
  type TranscriptItem,
  type WorkflowSkill,
} from "./types.js";
import {
  commitAndPush,
  createWorktree,
  diffSummary,
  dirtySessionBranches,
  gitStatus,
  isGitRepo,
  mergedSessionBranches,
  projectHeadStatus,
  removeWorktree,
  resetWorktreeProbeCaches,
  sessionBranch,
  sessionLandingStatus,
  type MergeStatus,
  type ProjectHeadStatus,
} from "./worktree.js";
import { prepareWorktree } from "./worktree-prep.js";

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 应用 diff 后发进新会话的第一条消息；服务端会在这行后面补修改文件概要。 */
const APPLY_DIFF_PROMPT = "应用diff成功";
/** 文件概要进会话消息的上限；超大补丁不该把首条消息撑到几十万字符。 */
const MAX_APPLIED_STAT_CHARS = 20_000;
const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
const NO_CACHE = "no-cache";

/* 项目分支/改动状态是轮询接口：多个标签页和项目页会同时请求。按项目路径 +
   worktree 集合做短 TTL 缓存与 singleflight，避免重复 spawn 一批 git 进程；
   新会话创建/移除会改变 worktree 集合，立即绕过缓存。 */
const PROJECT_STATUS_CACHE_TTL_MS = 1_500;
const DIRTY_PROBE_CACHE_TTL_MS = 1_500;
type ProjectMergeStatusPayload = MergeStatus & { dirty: string[] };
const mergeStatusProbeCache = new Map<string, { value: ProjectMergeStatusPayload; at: number }>();
const mergeStatusInflight = new Map<string, Promise<ProjectMergeStatusPayload>>();
const headStatusProbeCache = new Map<string, { value: ProjectHeadStatus | null; at: number }>();
const headStatusInflight = new Map<string, Promise<ProjectHeadStatus | null>>();

function singleFlightCache<T>(
  cache: Map<string, { value: T; at: number }>,
  inflight: Map<string, Promise<T>>,
  ttlMs: number,
  key: string,
  compute: () => Promise<T>,
): Promise<T> {
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < ttlMs) return Promise.resolve(cached.value);
  const pending = inflight.get(key);
  if (pending) return pending;
  const startedAt = Date.now();
  let promise: Promise<T>;
  promise = compute().then(
    (value) => {
      // fresh 请求可能在本请求执行期间写入了更新的结果，不能用旧结果覆盖。
      const existing = cache.get(key);
      if (!existing || existing.at <= startedAt) {
        cache.set(key, { value, at: Date.now() });
        if (cache.size > 200) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
      }
      if (inflight.get(key) === promise) inflight.delete(key);
      return value;
    },
    (error) => {
      if (inflight.get(key) === promise) inflight.delete(key);
      throw error;
    },
  );
  inflight.set(key, promise);
  return promise;
}

function cachedProjectHeadStatus(projectPath: string): Promise<ProjectHeadStatus | null> {
  return singleFlightCache(
    headStatusProbeCache,
    headStatusInflight,
    PROJECT_STATUS_CACHE_TTL_MS,
    projectPath,
    () => projectHeadStatus(projectPath),
  );
}

/** 清空项目状态探测缓存；测试直接改仓库/工作区后调用，确保读到最新状态。 */
export function resetProjectStatusCaches(): void {
  mergeStatusProbeCache.clear();
  mergeStatusInflight.clear();
  headStatusProbeCache.clear();
  headStatusInflight.clear();
  resetWorktreeProbeCaches();
}

// 保守的 CSP：生产构建只加载同源的 /assets/*.js，没有内联脚本。
// style 放开内联，img 允许 data:/blob:（附件预览），避免误伤前端。
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  // Markdown 允许渲染 http(s) 图片，这里保持同样的来源范围。
  "img-src 'self' data: blob: http: https:",
  "font-src 'self' data:",
  "media-src 'self' blob:",
  // 命令行用同源 SSE/POST（普通 HTTP），'self' 已经覆盖。
  "connect-src 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");

// 编译后的 http.js 与 build.json 同在 server/dist 下；开发时读 server/src，通常不存在。
const here = path.dirname(fileURLToPath(import.meta.url));
const BUILD_INFO_FILE = path.join(here, "build.json");
// src 和 dist 往上两级都是 checkout 根，开发环境据此回退到 package.json 的版本号。
const PACKAGE_FILE = path.join(here, "..", "..", "package.json");

function securityHeaders(): Record<string, string> {
  return {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": CSP,
  };
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** 额外响应头；目前用于限速的 Retry-After 和登录 Set-Cookie。 */
    readonly headers?: Record<string, string>,
    /** 结构化错误字段；和 error 一起放进响应体（例如技能冲突的 code）。 */
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** 部署提交的统一响应：202 表示任务已启动，409 区分 busy 与残留进程。 */
function sendDeployResult(res: ServerResponse, result: ApplyDeployResult): void {
  if ("jobId" in result) {
    sendJson(res, 202, {
      ok: true,
      jobId: result.jobId,
      // 首次启用局域网入口时自动生成的登录密码只在这条响应里出现一次。
      ...(result.oneTime ? { oneTime: result.oneTime } : {}),
      // 数据目录切换时顺手迁移的统计；旧页面不读这个字段也不影响部署。
      ...(result.dataDirMigration ? { dataDirMigration: result.dataDirMigration } : {}),
    });
    return;
  }
  // busy 保持旧文案兼容；residual 用独立文案，避免前端按 busy 误判。
  sendJson(res, 409, {
    error:
      result.code === "residual"
        ? "部署锁空闲但存在残留进程，请先回收"
        : "已有部署任务在运行",
    code: result.code,
    ...(result.kind ? { kind: result.kind } : {}),
    ...(result.remainingPids ? { remainingPids: result.remainingPids } : {}),
  });
}

/** 数据目录变化且旧目录有会话：结构化 409，前端据此弹二次确认。 */
function sendDataDirConflict(res: ServerResponse, error: DeployDataDirChangeError): void {
  sendJson(res, 409, {
    error: error.message,
    code: "data-dir-change",
    currentDataDir: error.currentDataDir,
    targetDataDir: error.targetDataDir,
    sessions: error.sessions,
  });
}

function isApiPath(pathname: string): boolean {
  return pathname === "/api" || pathname.startsWith("/api/");
}

function bodyRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function requireString(value: unknown, field: string, label: string): string {
  const item = bodyRecord(value)[field];
  if (typeof item !== "string") throw new HttpError(400, `缺少${label}`);
  return item;
}

function requireBoolean(value: unknown, field: string, label: string): boolean {
  const item = bodyRecord(value)[field];
  if (typeof item !== "boolean") throw new HttpError(400, `${label} 必须是布尔值`);
  return item;
}

function optionalString(value: unknown, field: string, label: string): string | undefined {
  const item = bodyRecord(value)[field];
  if (item === undefined || item === null) return undefined;
  if (typeof item !== "string") throw new HttpError(400, `${label} 必须是字符串`);
  return item;
}

function optionalBoolean(value: unknown, field: string, label: string): boolean | undefined {
  const item = bodyRecord(value)[field];
  if (item === undefined || item === null) return undefined;
  if (typeof item !== "boolean") throw new HttpError(400, `${label} 必须是布尔值`);
  return item;
}

function throwSkillError(error: unknown): never {
  if (error instanceof SkillError) {
    throw new HttpError(error.status, error.message, undefined, error.details);
  }
  throw error;
}

function throwMcpError(error: unknown): never {
  if (error instanceof McpError) throw new HttpError(error.status, error.message);
  throw error;
}

function headerValue(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? "";
  return value ?? "";
}

/** 常量时间比较内部令牌（部署停机等本机接口使用）。 */
function secretMatches(expected: string, provided: string): boolean {
  if (!expected || !provided) return false;
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(provided, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function splitHost(value: string): { host: string; hostname: string; hasPort: boolean } {
  const host = value.trim().toLowerCase();
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end >= 0) {
      return { host, hostname: host.slice(0, end + 1), hasPort: host.length > end + 1 };
    }
  }
  const colon = host.lastIndexOf(":");
  // 只有一个冒号才当作端口；裸 IPv6（如 `::1`）整体作为主机名。
  if (colon > 0 && host.indexOf(":") === colon && /^\d+$/.test(host.slice(colon + 1))) {
    return { host, hostname: host.slice(0, colon), hasPort: true };
  }
  return { host, hostname: host, hasPort: false };
}

function hostAllowed(allowed: readonly string[] | undefined, hostHeader: string): boolean {
  // 空数组等同于“没有允许的主机”，必须 fail-closed，不能当成关闭校验。
  if (!allowed || allowed.length === 0) return false;
  const request = splitHost(hostHeader);
  if (!request.host) return false;
  return allowed.some((entry) => {
    const rule = splitHost(entry);
    // 配置项带端口时精确比较；不带端口时允许同主机名的任意端口。
    return rule.hasPort ? rule.host === request.host : rule.hostname === request.hostname;
  });
}

/** Origin/Referer 的主机是否等于 lan-proxy 改写前的原始 Host。 */
function forwardedHostMatches(forwardedHost: string, origin: URL): boolean {
  const forwarded = splitHost(forwardedHost);
  if (!forwarded.host) return false;
  // 与 hostAllowed 的规则一致：原始 Host 带端口时精确比较，不带端口时只比主机名。
  return forwarded.hasPort
    ? forwarded.host === origin.host
    : forwarded.hostname === origin.hostname;
}

export interface OriginSource {
  origin?: string;
  referer?: string;
  remoteAddress?: string;
  forwardedHost?: string;
  allowedHosts?: readonly string[];
}

/**
 * 缺少 Sec-Fetch-Site 时的 Origin/Referer 回退校验：
 * - Origin（没有则 Referer）都没有时放行，兼容 curl/原生客户端；
 * - 主机在 allowedHosts 里直接放行；
 * - 经 lan-proxy 转发（来源是回环）且 Origin 主机等于改写前原 Host
 *   （x-forwarded-host）时也放行，局域网入口改 Host 后不会误杀；
 * - 解析失败或 Origin 为 "null" 时报 403。
 *
 * 独立成纯函数便于测试非回环来源伪造 x-forwarded-host 的代码路径。
 */
export function originSourceAllowed({
  origin = "",
  referer = "",
  remoteAddress,
  forwardedHost = "",
  allowedHosts,
}: OriginSource): boolean {
  const source = origin.trim() || referer.trim();
  if (!source) return true;
  if (source.toLowerCase() === "null") return false;
  let parsed: URL;
  try {
    parsed = new URL(source);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (!parsed.host) return false;
  if (hostAllowed(allowedHosts, parsed.host)) return true;
  if (!isLoopbackAddress(remoteAddress)) return false;
  const forwarded = forwardedHost.trim();
  return Boolean(forwarded) && forwardedHostMatches(forwarded, parsed);
}

function originAllowed(req: IncomingMessage, allowedHosts: readonly string[] | undefined): boolean {
  return originSourceAllowed({
    origin: headerValue(req.headers.origin),
    referer: headerValue(req.headers.referer),
    remoteAddress: req.socket.remoteAddress,
    forwardedHost: headerValue(req.headers["x-forwarded-host"]),
    allowedHosts,
  });
}

/** 除 x-forwarded-* 之外，代理还可能注入的转发头。 */
const PROXY_HEADER_NAMES = ["forwarded", "x-real-ip", "x-qubius-proxied"] as const;

/** 任何 x-forwarded-*（含 proto/host/for）或其它转发头都说明经过了代理。 */
function hasProxyHeaders(req: IncomingMessage): boolean {
  for (const name of PROXY_HEADER_NAMES) {
    if (headerValue(req.headers[name]).trim() !== "") return true;
  }
  return Object.entries(req.headers).some(([name, value]) => (
    name.startsWith("x-forwarded-") && headerValue(value).trim() !== ""
  ));
}

/**
 * 真正的本机直连（fail-closed）：回环来源，且没有任何代理转发头。
 * lan-proxy 对 HTTP/1.0 等请求可能不写 x-forwarded-host，但会始终注入
 * `x-qubius-proxied: 1`；缺少任一协议标记时不能当作本机，否则局域网请求
 * 会被误判为直连，拿到 health 详情和运维写权限。
 */
export function isDirectLocalRequest(req: IncomingMessage): boolean {
  return isLoopbackAddress(req.socket.remoteAddress) && !hasProxyHeaders(req);
}

/** allowedHosts 里只有回环主机名（含端口写法）才算本机访问。 */
export function isLoopbackHostEntry(entry: string): boolean {
  let host = entry.trim().toLowerCase();
  if (!host) return false;
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end >= 0) host = host.slice(1, end);
  } else {
    const colon = host.lastIndexOf(":");
    if (colon > 0 && host.indexOf(":") === colon && /^\d+$/.test(host.slice(colon + 1))) {
      host = host.slice(0, colon);
    }
  }
  if (host.startsWith("::ffff:")) host = host.slice("::ffff:".length);
  return host === "127.0.0.1" || host === "::1" || host === "localhost" || host.endsWith(".localhost");
}

/** 取 X-Forwarded-For 第一个地址；只接受合法 IP，非法值返回 undefined。 */
function forwardedClientIp(header: string | string[] | undefined): string | undefined {
  let candidate = headerValue(header).split(",")[0]?.trim() ?? "";
  if (!candidate) return undefined;
  if (candidate.startsWith("[")) {
    const end = candidate.indexOf("]");
    if (end >= 0) candidate = candidate.slice(1, end);
  } else {
    const colon = candidate.lastIndexOf(":");
    // 仅当形如 1.2.3.4:5678 时去掉端口；裸 IPv6 不动。
    if (colon > 0 && candidate.indexOf(":") === colon && /^\d+$/.test(candidate.slice(colon + 1))) {
      candidate = candidate.slice(0, colon);
    }
  }
  // 带 zone 的链路本地 IPv6（fe80::1%eth0）先去掉 %zone 再校验。
  const zone = candidate.indexOf("%");
  if (zone > 0) candidate = candidate.slice(0, zone);
  return isIP(candidate) ? candidate : undefined;
}

/**
 * 认证失败限速的客户端 key：
 * - 非回环来源直接用 remoteAddress；
 * - 回环 + `x-qubius-proxied: 1` 表示经代理转发，取 X-Forwarded-For 中第一个
 *   **合法 IP** 作为 key（lan-proxy 会把它设为真实客户端 IP），这样局域网客户端
 *   按各自的 IP 计数；
 * - XFF 缺失或不是合法 IP 时回退 remoteAddress；回环地址在限速器内部豁免。
 *   也就是说 marker 存在但 XFF 缺失时不会凭空造 key，而是退回 127.0.0.1 并放行，
 *   避免代理配置不完整时把所有局域网用户锁在一起。
 */
function authThrottleKey(req: IncomingMessage): string | undefined {
  const remote = req.socket.remoteAddress;
  if (!isLoopbackAddress(remote)) return remote;
  if (headerValue(req.headers["x-qubius-proxied"]).trim() !== "1") return remote;
  return forwardedClientIp(req.headers["x-forwarded-for"]) ?? remote;
}

/**
 * 部署/Edge 等运维写操作的管理边界：
 * - QUBIUS_ADMIN_API=1/true/yes 时显式允许（适用于远程管理且已由代理终止认证的场景）；
 * - 否则只允许真正的本机直连，不接受经 lan-proxy/edge 转发来的请求。
 */
export function adminApiAllowed(
  req: IncomingMessage,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const flag = (env.QUBIUS_ADMIN_API ?? "").trim().toLowerCase();
  if (flag === "1" || flag === "true" || flag === "yes") return true;
  return isDirectLocalRequest(req);
}

function isAdminApiPath(pathname: string): boolean {
  return pathname === "/api/deploy"
    || pathname.startsWith("/api/deploy/")
    || pathname === "/api/edge"
    || pathname.startsWith("/api/edge/")
    || pathname === "/api/secondary/sync"
    || pathname === "/api/secondary/rollback";
}

/**
 * 允许创建项目的根目录：设置页保存的 projectRoots 优先，其次是 config.yaml 的
 * projectRoots、QUBIUS_PROJECT_ROOTS（path.delimiter 分隔），否则 home + 配置/数据目录。
 */
function projectRoots(
  config: Pick<AppConfig, "configDir" | "dataDir" | "projectRoots">,
  env: NodeJS.ProcessEnv,
  settings?: Pick<StoredSettings, "projectRoots">,
): string[] {
  // 设置页里显式保存的根目录优先；null/未设置表示回退到配置文件或环境变量。
  // 相对路径按配置目录解析，支持 ~/，与 config.yaml 的写法保持一致。
  if (settings?.projectRoots !== undefined) {
    return settings.projectRoots.map((item) => (
      path.resolve(config.configDir, expandHomePath(item, env))
    ));
  }
  // config.yaml 里显式写了 projectRoots 就完全以它为准（空数组 = 全部拒绝），
  // 不再读取环境变量，避免两处配置互相覆盖、结果难以预料。
  if (config.projectRoots !== undefined) return config.projectRoots;
  const raw = env.QUBIUS_PROJECT_ROOTS ?? "";
  // 未设置或显式置空视为“沿用默认根目录”；只写分隔符/空白也算显式配置，
  // 不能悄悄回退到更宽的家目录默认值，否则打成空值的配置会变成放行。
  if (!raw.trim()) {
    return [os.homedir(), config.configDir, config.dataDir];
  }
  const items = raw
    .split(path.delimiter)
    .map((item) => item.trim())
    .filter(Boolean);
  // `~user` 没有可靠解析方式，配置里出现时忽略，避免被当成 cwd 下的相对目录。
  const configured = items
    .filter((item) => !isTildeUserPath(item))
    .map((item) => path.resolve(expandHomePath(item, env)));
  if (configured.length === 0) {
    // 显式配置了根目录但全部无效时不能回退到更宽的家目录默认值：宁可全拒绝。
    console.warn(
      `[projects] QUBIUS_PROJECT_ROOTS 没有可用条目（${raw}）；新增项目将全部被拒绝`,
    );
    return [];
  }
  return configured;
}

function projectPathAllowed(
  target: string,
  config: Pick<AppConfig, "configDir" | "dataDir" | "projectRoots">,
  env: NodeJS.ProcessEnv,
  settings?: Pick<StoredSettings, "projectRoots">,
): boolean {
  return projectRoots(config, env, settings).some((root) => (
    isInside(root, target)
    // isInside 依赖 realpath：目标的父路径是普通文件时会因 ENOTDIR 判为 false。
    // 这种情况下创建目录必然失败（后续会给 400），按字面位置放行以便报出真实原因。
    || (lexicallyInside(root, target) && blockedByRegularFile(target))
  ));
}

/**
 * 目标路径不在允许根目录内时的 403。除文案外附带结构化字段，设置页之外的
 * 调用方（例如「管理项目」弹窗）可以据此提示用户把建议的根目录加入白名单。
 * 建议值是目标的父目录：它通常就是用户填写的仓库母目录，加入后重试即可。
 */
function projectRootDenied(target: string): HttpError {
  return new HttpError(
    403,
    `目标路径不在允许的项目根目录内：${target}；可在「设置 → 其他 → 允许新增项目的根目录」里添加，或在 config.yaml 设置 projectRoots / 设置 QUBIUS_PROJECT_ROOTS（${path.delimiter} 分隔）`,
    undefined,
    {
      code: "project-root-denied",
      path: target,
      suggestedRoot: path.dirname(target),
    },
  );
}

/** 纯字面路径判断；不跟随软链接，只用于上面 ENOTDIR 的兜底。 */
function lexicallyInside(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === ""
    || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

/** 目标最近的已存在祖先是否为非符号链接的普通文件（此时无法在其下创建目录）。 */
function blockedByRegularFile(target: string): boolean {
  let dir = path.dirname(path.resolve(target));
  for (;;) {
    try {
      const stat = fs.lstatSync(dir);
      // 符号链接一律不放行，避免绕过 isInside 的 realpath 校验。
      return !stat.isDirectory() && !stat.isSymbolicLink();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return false;
      const parent = path.dirname(dir);
      if (parent === dir) return false;
      dir = parent;
    }
  }
}

function requireAdminForBypass(req: IncomingMessage, permission: unknown): void {
  if (permission !== "bypassPermissions") return;
  if (adminApiAllowed(req, process.env)) return;
  throw new HttpError(
    403,
    "只有管理接口可以设置 bypassPermissions；远程管理可设置 QUBIUS_ADMIN_API=1",
  );
}

/**
 * 项目路径只允许展开 `~` 和 `~/`；`~user` 无法可靠解析，继续按字面量走会
 * 在配置目录下建出 `~user` 目录甚至 git init，这里直接拒绝。
 */
function expandProjectPath(value: string, label: string): string {
  if (isTildeUserPath(value)) {
    throw new HttpError(400, `${label}不支持 ~user 写法，请使用 ~/... 或绝对路径`);
  }
  return expandHomePath(value);
}

/**
 * 请求边界校验：跨站 / Origin / Host / JSON。
 * 登录认证由 lan-proxy 在更外层完成，这里不再处理访问令牌。
 */
function validateApiRequest(
  req: IncomingMessage,
  method: string,
  allowedHosts: readonly string[] | undefined,
  pathname: string,
): void {
  const fetchSite = headerValue(req.headers["sec-fetch-site"]).trim().toLowerCase();
  if (fetchSite === "cross-site") {
    throw new HttpError(403, "跨站请求被拒绝");
  }
  if (fetchSite === "same-site") {
    // 同站其它子域不能直接信任，必须通过 allowedHosts 校验；写请求还必须带 Origin，
    // 避免只靠 Referer 或无来源头的同站写请求。
    if (!originAllowed(req, allowedHosts)) {
      throw new HttpError(403, "来源不被允许");
    }
    if (
      method !== "GET"
      && method !== "HEAD"
      && !headerValue(req.headers.origin).trim()
    ) {
      throw new HttpError(403, "同站写请求必须携带 Origin");
    }
  } else if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    // 白名单之外的取值（包括拼写错误）一律拒绝，不能因为不认识就放行。
    throw new HttpError(403, "来源不被允许");
  } else if (!fetchSite && !originAllowed(req, allowedHosts)) {
    // 浏览器没带 Sec-Fetch-Site 时回退到 Origin/Referer。
    throw new HttpError(403, "来源不被允许");
  }
  if (!hostAllowed(allowedHosts, headerValue(req.headers.host))) {
    throw new HttpError(403, "Host 不被允许");
  }
  // /api/hooks/ 用 URL 里的高熵 token 鉴权，外部服务不经过浏览器登录。
  const isWebhookPath = pathname === "/api/hooks" || pathname.startsWith("/api/hooks/");
  // 写请求统一要求 JSON。
  // webhook 例外：空 body 允许且不带 JSON 头也应成功；错误方法要由路由返回
  // 405，不能被 415 抢先。非空 body 仍由适配层强制 JSON 解析。
  if (!isWebhookPath && method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    const contentType = headerValue(req.headers["content-type"]).trim().toLowerCase();
    if (!contentType.startsWith("application/json")) {
      throw new HttpError(415, "请求必须使用 application/json");
    }
  }
}

// 启动时读一次，health 描述的是正在运行的那份代码。每次请求都重新读文件
// 会让“重新构建但没重启”的旧进程也报告新 build，从而骗过部署校验。
const BUILD_INFO = resolveBuildInfo(BUILD_INFO_FILE, PACKAGE_FILE);
const BUILD_HEAD = BUILD_INFO.head;

/**
 * 「部署」指的是生产主实例正在运行的构建：主实例用启动时读到的自身构建，
 * 副实例读主检出里的 build.json。页面上的会话可能跑在副实例，但收尾流程
 * （ttb / ttbm）部署的是主实例，胶囊要和它对齐。
 *
 * 只有会话所属项目就是主实例的检出时才算部署状态：别的仓库即使碰巧有相同
 * 提交（例如镜像/克隆）也不代表它的改动被部署了。读不到构建信息时返回
 * undefined，界面隐藏部署胶囊而不是误报未部署。
 */
function primaryDeployment(config: AppConfig, projectPath: string): string | undefined {
  if (config.role === "primary") {
    const repo = path.resolve(here, "..", "..");
    return path.resolve(projectPath) === repo ? BUILD_HEAD : undefined;
  }
  const repo = config.secondary?.primaryRepo;
  if (!repo) return undefined;
  const resolved = path.resolve(repo);
  if (path.resolve(projectPath) !== resolved) return undefined;
  return readBuildInfo(path.join(resolved, "server", "dist", "build.json")).head;
}

function isWritable(dir: string): boolean {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** 进程内存用量（MB，四舍五入）；健康检查用来观察长会话/慢连接是否撑大堆。 */
function memoryMb(): {
  rss: number;
  heapUsed: number;
  heapTotal: number;
  external: number;
  arrayBuffers: number;
} {
  const usage = process.memoryUsage();
  const mb = (value: number): number => Math.round(value / (1024 * 1024));
  return {
    rss: mb(usage.rss),
    heapUsed: mb(usage.heapUsed),
    heapTotal: mb(usage.heapTotal),
    external: mb(usage.external),
    arrayBuffers: mb(usage.arrayBuffers),
  };
}

/** 归档目录变更时对旧数据的处理方式；只作用于本次保存，不写入设置文件。 */
type ArchiveRelocateAction = "move" | "keep" | "delete";

function readArchiveAction(value: unknown): ArchiveRelocateAction | undefined {
  if (value === undefined) return undefined;
  if (value === "move" || value === "keep" || value === "delete") return value;
  throw new HttpError(400, "旧归档数据处理方式无效");
}

/**
 * 设置页视图：分析库连接串只回发脱敏地址；机器标识来自启动配置（不是设置文件），
 * 只读展示当前生效值和覆盖来源，保存设置时也不会回写。
 */
function settingsView(current: StoredSettings, config: AppConfig, archive?: ArchiveStore) {
  const view = publicSettings(current);
  const instance = archive?.instance
    ?? config.archive?.instance
    ?? (config.role === "secondary" ? "bak" : "main");
  const dir = view.archiveDir;
  return {
    ...view,
    // 设置页需要知道旧归档数据在哪里、是否非空，才能决定是否提示迁移。
    archive: {
      dir,
      instance,
      root: dir ? path.join(dir, instance) : "",
      hasData: archive?.hasData() ?? false,
    },
    analytics: {
      ...view.analytics,
      machineId: config.machineId ?? "",
      machineIdSource: config.machineIdSource ?? "hostname",
    },
  };
}

export function createAppServer(options: {
  config: AppConfig;
  store: Store;
  runtime: Runtime;
  webDist: string;
  settings: { current: StoredSettings };
  permissions: { current: Record<string, PermissionLevel> };
  /** 项目级 swarm 单元上限；缺省时按默认 8 展示。 */
  swarmLimits?: { current: Record<string, number> };
  repoRoot: string;
  archive?: ArchiveStore;
  sweeper?: ArchiveSweeper;
  push?: PushService;
  schedules?: ScheduleStore;
  scheduleRunner?: ScheduleRunner;
  /** 定时任务 webhook；未注入时按 schedules + scheduleRunner 自动构造。 */
  webhookService?: ScheduleWebhookService;
  /** agy 登录编排；未注入时登录接口返回 503。 */
  agyLogin?: AgyLoginManager;
  /** cursor 登录编排；未注入时登录接口返回 503。 */
  cursorLogin?: CursorLoginManager;
  batchWatches?: BatchWatchManager;
  /** agent 档案存储；未注入时 /api/agents 返回 503，新建会话也不能选 agent。 */
  agents?: AgentStore;
  /** 项目上下文存储；未注入时 /api/projects/<id>/context 返回 503。 */
  projectContexts?: ProjectContextStore;
  /** 收件箱状态存储；未注入时 /api/inbox 返回 503。 */
  inbox?: InboxStore;
  /** 会话分析服务；未注入时 /api/analytics/status 返回 disabled，测试接口 503。 */
  analytics?: AnalyticsServiceLike;
  /** 配置文件不存在（冷启动）时为 true，部署页据此引导填写。 */
  setupRequired?: boolean;
  /** 公网入口依赖注入（测试）；生产使用默认实现。 */
  edge?: Partial<EdgeActionDeps>;
  /** 技能管理；configDir 用于测试时指向临时 Claude 配置目录。 */
  skills?: {
    store: SkillSettings;
    configDir?: string;
    /** 仅测试：允许从本地 git 仓库路径安装，避免访问真实网络。 */
    allowLocalGitSources?: boolean;
  };
  /**
   * MCP 服务器管理；globalConfigFile 用于测试时指向临时的 `.claude.json`。
   * 未注入时按数据目录和 `$CLAUDE_CONFIG_DIR` / `~` 推导。
   */
  mcpServers?: { store: McpSettings; configDir?: string; globalConfigFile?: string };
  /** 读取子任务 transcript 的 Claude 配置目录；测试时指向临时目录。 */
  sdkConfigDir?: string;
  /** 当前配置文件的绝对路径；/api/deploy 用它展示「配置在哪」（支持 --config 自定义路径）。 */
  configFile?: string;
  /** 开发机命令行；未注入时 /api/terminal 返回 503。 */
  terminal?: TerminalController;
  /**
   * 部署任务请求优雅退出用的令牌；只有配置了它才暴露
   * POST /api/internal/shutdown。只接受本机回环连接。
   */
  shutdownToken?: string;
  /** 校验通过后触发收尾退出；由 index.ts 接到 runShutdown。 */
  shutdown?: (reason: string) => void;
}) {
  const { config, store, runtime, webDist, repoRoot } = options;
  /**
   * webhook 路径用 URL 里的高熵 token 鉴权，不经过浏览器登录；
   * 无效 token 的尝试按 IP 限速（1 分钟 10 次后锁 1 分钟）。
   * 回环来源豁免（见 auth-throttle.ts）。
   */
  const webhookTokenThrottle = createAuthThrottle({
    maxFailures: 10,
    windowMs: 60_000,
    lockMs: 60_000,
  });
  /** 技能开关落在配置目录；测试也可以注入独立的 store/configDir。 */
  const skillStore = options.skills?.store ?? new SkillSettings(config.configDir);
  const skillConfigDir = options.skills?.configDir;
  const skillsOptions = () => ({
    config,
    ...(skillConfigDir ? { configDir: skillConfigDir } : {}),
    disabled: skillStore.snapshot(),
  });
  /** 技能安装记录放在 dataDir；allowLocalGitSources 只由测试注入。 */
  const skillRegistryOptions = (): SkillRegistryOptions => ({
    dataDir: config.dataDir,
    skills: skillsOptions(),
    ...(options.skills?.allowLocalGitSources ? { allowLocalGitSources: true } : {}),
  });
  /** MCP 开关同样落在配置目录；来源文件由 listMcpServers 按项目路径解析。 */
  const mcpStore = options.mcpServers?.store ?? new McpSettings(config.configDir);
  const mcpOptions = () => ({
    config,
    ...(options.mcpServers?.configDir ? { configDir: options.mcpServers.configDir } : {}),
    ...(options.mcpServers?.globalConfigFile
      ? { globalConfigFile: options.mcpServers.globalConfigFile }
      : {}),
    disabled: mcpStore.snapshot(),
  });
  /**
   * 运行期上限以设置文件为准（首次启动时继承 config.yaml）；测试夹具没有这些字段时
   * 退回配置或默认值。每次请求现读，设置页保存后立即生效。
   */
  const currentLimits = () => ({
    ...DEFAULT_LIMITS,
    ...(config.limits ?? {}),
    ...(options.settings.current.limits ?? {}),
  });
  const readJson = (req: IncomingMessage): Promise<unknown> => readJsonBody(req, currentLimits().requestBodyBytes);
  // webhook 投递记录与限流和定时任务共用数据目录；测试也可以注入独立实例。
  const webhookService = options.webhookService
    ?? (options.schedules && options.scheduleRunner
      ? new ScheduleWebhookService({
        store: options.schedules,
        runner: options.scheduleRunner,
        dataDir: config.dataDir,
      })
      : undefined);
  /**
   * web/dist 构建产物就绪后不再回退，所以只缓存 true；false 继续重探，
   * 避免服务先启动、之后再构建前端时 /api/health 一直报 false。
   * dataDirWritable 是探活信号，必须每次检查，不能缓存。
   */
  let webDistReady = false;
  const hasWebDist = (): boolean => {
    if (!webDistReady) webDistReady = fs.existsSync(path.join(webDist, "index.html"));
    return webDistReady;
  };

  /**
   * 批量归档任务：状态保存在服务进程里，浏览器刷新后仍能通过
   * GET /api/archive/batch 恢复进度。复用单会话删除的完整流程。
   */
  const archiveBatches = new ArchiveBatchRunner({
    getSession: (id) => store.get(id),
    deleteSession: (id) => deleteSession(id, options),
  });

  /** 列表/详情事件都补上运行时队列和文件检查点状态；测试 stub 可能没有这些方法。 */
  function withQueue(summary: SessionEvent): SessionEvent {
    if (summary.removed) return summary;
    const snapshot = typeof runtime.queueSnapshot === "function" ? runtime.queueSnapshot(summary.id) : [];
    return {
      ...summary,
      queue: snapshot,
      canRewindFiles: typeof runtime.canRewindFiles === "function"
        ? Boolean(runtime.canRewindFiles(summary.id))
        : false,
    };
  }
  return createServer(async (req, res) => {
    try {
      await route(req, res, options);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof Error ? error.message : "服务器错误";
      const headers = error instanceof HttpError ? error.headers : undefined;
      const details = error instanceof HttpError ? error.details : undefined;
      sendJson(
        res,
        status,
        {
          error: redact(message, options.settings.current.providers.map((provider) => provider.apiKey)),
          ...(details ?? {}),
        },
        headers,
      );
    }
  });

  async function route(req: IncomingMessage, res: ServerResponse, ctx: typeof options): Promise<void> {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const method = req.method || "GET";
    // 部署任务在 Windows 上需要让旧进程优雅收尾（Windows 的 SIGTERM 是硬杀）。
    // 这条路由先于通用的 Host 校验：令牌来自 dataDir 里的随机文件，
    // 且只接受本机回环连接。
    if (url.pathname === "/api/internal/shutdown" && method === "POST") {
      const expected = options.shutdownToken;
      const provided = headerValue(req.headers["x-qubius-shutdown-token"]);
      if (!expected || !options.shutdown) throw new HttpError(404, "未启用");
      // 只认真正的本机直连；经代理转发（哪怕来源是回环）不能触发停机。
      if (!isDirectLocalRequest(req)) throw new HttpError(403, "只允许本机连接");
      if (!secretMatches(expected, provided)) throw new HttpError(403, "令牌不正确");
      sendJson(res, 202, { ok: true });
      // 先让响应发出去，再开始收尾；收尾会关掉监听套接字并最终退出进程。
      setImmediate(() => options.shutdown?.("deploy-shutdown"));
      return;
    }
    if (isApiPath(url.pathname)) {
      // 直接构造 AppConfig 的测试夹具没写 allowedHosts 时也使用默认回环白名单；
      // 显式空数组同样回退到默认白名单（而不是关闭校验）。
      const allowedHosts = config.allowedHosts?.length ? config.allowedHosts : DEFAULT_ALLOWED_HOSTS;
      validateApiRequest(req, method, allowedHosts, url.pathname);
      // 部署/Edge 的写操作是运维接口：鉴权后、进入路由前再检查管理边界。
      // 修改登录密码例外：它本身就是登录凭据的轮换，外网/局域网入口后面
      // 已经通过 lan-proxy 的密码校验，登录用户应能在当前入口直接改密。
      const passwordRotation = url.pathname === "/api/deploy/lan-credentials";
      if (
        method !== "GET"
        && method !== "HEAD"
        && isAdminApiPath(url.pathname)
        && !passwordRotation
        && !adminApiAllowed(req, process.env)
      ) {
        throw new HttpError(
          403,
          "该运维接口只允许本机直连；远程管理可设置 QUBIUS_ADMIN_API=1",
        );
      }
    }
    const scheduleHook = url.pathname.match(/^\/api\/hooks\/schedules\/([^/]+)\/?$/);
    if (scheduleHook) {
      if (!webhookService) throw new HttpError(404, "找不到 webhook");
      // 先校验 token 再读请求体：无效 token 直接 404，未认证方无法用大 JSON 反复
      // 消耗内存/CPU。无效尝试按 IP 单独限速（有效 token 不受影响）。
      const webhookToken = scheduleHook[1] || "";
      if (!webhookService.findByToken(webhookToken)) {
        const throttleKey = authThrottleKey(req);
        const gate = webhookTokenThrottle.check(throttleKey);
        if (!gate.allowed) {
          throw new HttpError(429, "请求过于频繁，请稍后再试", {
            "Retry-After": String(gate.retryAfter),
          });
        }
        webhookTokenThrottle.fail(throttleKey);
        throw new HttpError(404, "找不到 webhook");
      }
      // 方法、请求体大小/JSON 校验和状态码都在适配层完成；这里只负责发出响应。
      const result = await handleScheduleWebhookHttp(
        webhookService,
        webhookToken,
        req,
        method,
      );
      sendJson(res, result.status, result.body);
      return;
    }
    if (url.pathname === "/api/health" && method === "GET") {
      // 部署脚本探活用；外网/局域网访问先经过 lan-proxy 的登录校验。
      sendJson(res, 200, {
        ok: true,
        role: config.role,
        ...(BUILD_HEAD ? { head: BUILD_HEAD } : {}),
        ...(BUILD_INFO.version ? { version: BUILD_INFO.version } : {}),
        pid: process.pid,
        uptime: Math.round(process.uptime()),
        dataDirWritable: isWritable(config.dataDir),
        webDist: hasWebDist(),
        memory: memoryMb(),
        // 排队/运行/等待确认的会话数；部署脚本据此避免静默打断正在工作的 agent。
        activeSessions: store.activeCount(),
      });
      return;
    }
    if (url.pathname === "/api/instance" && method === "GET") {
      // 重启副实例会中断进行中的会话，页面用它提示同步的影响。
      const activeSessions = store.activeCount();
      sendJson(res, 200, {
        role: config.role,
        secondary: readSecondaryStatus(config, repoRoot, BUILD_HEAD),
        terminal: ctx.terminal?.enabled === true,
        activeSessions,
        // 顶栏据此在「当前入口」图标旁标出实例还开放了哪些入口。
        access: readAccessEntries({
          config,
          repoRoot,
          env: process.env,
          ...(ctx.edge ? { edge: ctx.edge } : {}),
        }),
        ...(BUILD_INFO.version ? { version: BUILD_INFO.version } : {}),
      });
      return;
    }
    if (url.pathname === "/api/deploy/github-version" && method === "GET") {
      // env 文件里的 QUBIUS_GITHUB_REPO 是部署页直接可改的设置；以文件为准，
      // 这样保存后无需重启就能反映到版本对照（进程环境只作回落）。
      const githubEnv = { ...process.env };
      const configured = readDeployEnvValue(process.env, process.platform, repoRoot, "QUBIUS_GITHUB_REPO");
      if (configured !== undefined) {
        if (configured.trim()) githubEnv.QUBIUS_GITHUB_REPO = configured;
        else delete githubEnv.QUBIUS_GITHUB_REPO;
      }
      // 外网不可用时不报 5xx，页面显示为“无法获取”即可。
      sendJson(res, 200, await fetchGithubVersion({
        repoRoot,
        current: BUILD_INFO.version,
        env: githubEnv,
      }));
      return;
    }
    if (url.pathname === "/api/deploy" && method === "GET") {
      const runtimeSettings = resolveSettings(ctx.settings.current);
      sendJson(res, 200, await readDeployState({
        role: config.role,
        repoRoot,
        port: config.port,
        setupRequired: options.setupRequired,
        config,
        runtime: {
          archiveDir: runtimeSettings.archiveDir,
          archiveRetentionDays: runtimeSettings.archiveRetentionDays,
          terminal: runtimeSettings.terminal,
        },
        ...(options.configFile ? { configFile: options.configFile } : {}),
      }));
      return;
    }
    if (url.pathname === "/api/deploy/status" && method === "GET") {
      sendJson(res, 200, { job: readDeployJob(deployConfigDir(process.env, process.platform, repoRoot)) });
      return;
    }
    if (url.pathname === "/api/deploy/lan-credentials" && method === "POST") {
      const configDir = deployConfigDir(process.env, process.platform, repoRoot);
      if (deployBusy(configDir)) throw new HttpError(409, "已有部署任务在运行");
      const body = asRecord(await readJson(req));
      const password = typeof body.password === "string" ? body.password : "";
      const confirm = typeof body.confirm === "string" ? body.confirm : "";
      try {
        validateLanPassword(password);
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : "登录密码不合法");
      }
      // 两次输入必须一致；空密码已在长度校验里拒绝。
      if (password !== confirm) throw new HttpError(400, "两次输入的密码不一致");
      const { result } = setLanPassword({
        config,
        configDir,
        repoRoot,
        env: process.env,
        password,
      });
      // lan-proxy 每个请求前重读凭据文件，主副实例都会立即用上新密码，
      // 不需要重启代理；旧登录 Cookie 随会话密钥变化自动失效。
      sendJson(res, 200, { ok: true, lan: result });
      return;
    }
    if (url.pathname === "/api/deploy/legacy-migrate" && method === "POST") {
      const configDir = deployConfigDir(process.env, process.platform, repoRoot);
      if (deployBusy(configDir)) throw new HttpError(409, "已有部署任务在运行");
      const body = await readJson(req);
      const record = body && typeof body === "object" && !Array.isArray(body)
        ? body as Record<string, unknown>
        : {};
      const requested = record.path;
      if (typeof requested !== "string" || !requested.trim()) {
        throw new HttpError(400, "缺少旧配置目录路径");
      }
      if (record.confirm !== true) {
        throw new HttpError(400, "迁移会删除旧目录里的配置文件，需要确认后执行");
      }
      try {
        const result = migrateLegacyConfig({
          requestedPath: requested,
          currentConfigDir: configDir,
          overwrite: record.overwrite === true,
        });
        sendJson(res, 200, { ok: true, result });
      } catch (error) {
        if (error instanceof LegacyMigrationError) throw new HttpError(error.status, error.message);
        throw error;
      }
      return;
    }
    if (url.pathname === "/api/deploy/legacy-ignore" && method === "POST") {
      const configDir = deployConfigDir(process.env, process.platform, repoRoot);
      const body = await readJson(req);
      const record = body && typeof body === "object" && !Array.isArray(body)
        ? body as Record<string, unknown>
        : {};
      const requested = record.path;
      if (typeof requested !== "string" || !requested.trim()) {
        throw new HttpError(400, "缺少旧配置目录路径");
      }
      const candidate = findLegacyConfig(requested, { currentConfigDir: configDir });
      if (!candidate) throw new HttpError(404, "没有找到这个旧配置目录");
      setLegacyConfigIgnored(configDir, candidate.path, record.ignored !== false);
      sendJson(res, 200, { ok: true, path: candidate.path, ignored: record.ignored !== false });
      return;
    }
    if (url.pathname === "/api/deploy/apply" && method === "POST") {
      const body = await readJson(req);
      let result;
      try {
        // 数据目录切换：部署页确认迁移后先复制旧数据，再按同一份表单提交部署。
        // 复制只增不删、同名不覆盖，失败时直接中止，不留下改了一半的部署配置。
        let dataDirMigration: DataDirMigrationResult | undefined;
        if (bodyRecord(body).dataDirAction === "migrate") {
          try {
            dataDirMigration = await migrateDeployData({
              body,
              repoRoot,
              ...(options.configFile ? { configFile: options.configFile } : {}),
              role: config.role,
            });
          } catch (error) {
            if (error instanceof DeployValidationError) throw error;
            if (error instanceof DataDirMigrationError) throw new HttpError(400, error.message);
            throw new HttpError(
              500,
              `迁移旧数据失败：${error instanceof Error ? error.message : "未知错误"}`,
            );
          }
        }
        result = applyDeploy({
          body,
          repoRoot,
          ...(options.configFile ? { configFile: options.configFile } : {}),
          role: config.role,
          dataDir: config.dataDir,
          port: config.port,
          // 经 lan-proxy/edge 转发的远程运维（QUBIUS_ADMIN_API=1）不能改 Node 路径，
          // 否则等于允许远程指定任意可执行文件参与部署。
          remote: !isDirectLocalRequest(req),
        });
        if (dataDirMigration && "jobId" in result) {
          result = { ...result, dataDirMigration };
        }
      } catch (error) {
        if (error instanceof DeployDataDirChangeError) {
          sendDataDirConflict(res, error);
          return;
        }
        if (error instanceof DeployValidationError) throw new HttpError(400, error.message);
        throw error;
      }
      sendDeployResult(res, result);
      return;
    }
    if (url.pathname === "/api/deploy/update" && method === "POST") {
      // 「从 GitHub 更新并部署」：按服务端当前保存的配置重新部署，构建前拉取。
      // 不接受页面表单，避免把未保存的改动或客户端伪造的配置写进 env。
      if (options.setupRequired) throw new HttpError(400, "还没有部署配置，请先完成首次部署");
      // 动作本身不需要配置参数；只接受“已确认停止当前实例”和“强制重启”两个布尔值。
      const body = await readJson(req);
      const record = body && typeof body === "object" && !Array.isArray(body)
        ? body as { confirmStopInstance?: unknown; forceRestart?: unknown }
        : {};
      let result;
      try {
        result = redeployWithPull({
          repoRoot,
          ...(options.configFile ? { configFile: options.configFile } : {}),
          role: config.role,
          dataDir: config.dataDir,
          port: config.port,
          confirmStopInstance: record.confirmStopInstance === true,
          forceRestart: record.forceRestart === true,
        });
      } catch (error) {
        if (error instanceof DeployDataDirChangeError) {
          sendDataDirConflict(res, error);
          return;
        }
        if (error instanceof DeployValidationError) throw new HttpError(400, error.message);
        throw error;
      }
      sendDeployResult(res, result);
      return;
    }
    if (url.pathname === "/api/deploy/github-repo" && method === "POST") {
      // 部署页「GitHub 仓库」快捷设置：只改 env 里的一个键，不触发重新部署。
      if (options.setupRequired) throw new HttpError(400, "还没有部署配置，请先完成首次部署");
      const body = await readJson(req);
      const configDir = deployConfigDir(process.env, process.platform, repoRoot);
      if (deployBusy(configDir)) throw new HttpError(409, "已有部署任务在运行");
      try {
        sendJson(res, 200, {
          ok: true,
          ...saveGithubRepo({ repoRoot, repo: bodyRecord(body).repo }),
        });
      } catch (error) {
        if (error instanceof DeployValidationError) throw new HttpError(400, error.message);
        throw error;
      }
      return;
    }
    if (url.pathname === "/api/edge" || url.pathname.startsWith("/api/edge/")) {
      const handled = await handleEdgeRequest(req, res, url, method, {
        repoRoot,
        role: config.role,
        ...ctx.edge,
      });
      if (handled) return;
    }
    if (url.pathname === "/api/secondary/sync" && method === "POST") {
      requireSecondary(config);
      if (startSecondaryAction(config, repoRoot, "sync") === "busy") {
        throw new HttpError(409, "已有维护任务在运行");
      }
      sendJson(res, 202, { ok: true });
      return;
    }
    if (url.pathname === "/api/secondary/rollback" && method === "POST") {
      requireSecondary(config);
      if (startSecondaryAction(config, repoRoot, "rollback") === "busy") {
        throw new HttpError(409, "已有维护任务在运行");
      }
      sendJson(res, 202, { ok: true });
      return;
    }
    if (url.pathname === "/api/terminal" && method === "POST") {
      const terminal = ctx.terminal;
      if (!terminal?.enabled) throw new HttpError(404, "命令行已关闭");
      const body = asRecord(await readJson(req));
      /* 从项目页点「命令行」时带上 project，PTY 直接在该项目仓库路径下打开；
         从会话详情点工作目录时带上 session，在会话自己的 worktree（或隔离目录）
         下打开。两者都只接受服务端已知的 id，避免把任意路径暴露给终端。 */
      const sessionId = typeof body.session === "string" ? body.session.trim() : "";
      const projectId = typeof body.project === "string" ? body.project.trim() : "";
      let cwd: string | undefined;
      if (sessionId) {
        const target = store.get(sessionId);
        if (!target) throw new HttpError(404, "对话不存在");
        let available = false;
        try {
          available = fs.statSync(target.cwd).isDirectory();
        } catch {
          available = false;
        }
        if (!available) throw new HttpError(400, `会话工作目录不可用：${target.cwd}`);
        cwd = target.cwd;
      } else if (projectId) {
        const project = config.projects.find((item) => item.id === projectId);
        if (!project) throw new HttpError(404, "项目不存在");
        let available = false;
        try {
          available = fs.statSync(project.path).isDirectory();
        } catch {
          available = false;
        }
        if (!available) throw new HttpError(400, `项目目录不可用：${project.path}`);
        cwd = project.path;
      }
      try {
        sendJson(res, 201, terminal.create({
          cols: body.cols,
          rows: body.rows,
          ...(cwd ? { cwd } : {}),
        }));
      } catch (error) {
        if (error instanceof TerminalLimitError) throw new HttpError(503, error.message);
        throw error;
      }
      return;
    }
    const terminalRoute = url.pathname.match(
      /^\/api\/terminal\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\/stream|\/input|\/resize)?$/i,
    );
    if (terminalRoute) {
      const terminal = ctx.terminal;
      if (!terminal?.enabled) throw new HttpError(404, "命令行已关闭");
      const id = terminalRoute[1] as string;
      const action = terminalRoute[2] ?? "";
      if (action === "/stream") {
        if (method !== "GET") throw new HttpError(405, "方法不被允许");
        if (!terminal.stream(id, req, res)) throw new HttpError(404, "命令行不存在");
        return;
      }
      if (action === "/input" || action === "/resize") {
        if (method !== "POST") throw new HttpError(405, "方法不被允许");
        const body = asRecord(await readJson(req));
        const ok = action === "/input"
          ? typeof body.data === "string" && body.data.length > 0 && terminal.input(id, body.data)
          : terminal.resize(id, body.cols, body.rows);
        if (!ok) throw new HttpError(400, "输入无效或命令行已结束");
        res.writeHead(204, securityHeaders());
        res.end();
        return;
      }
      if (method !== "DELETE") throw new HttpError(405, "方法不被允许");
      if (!terminal.close(id)) throw new HttpError(404, "命令行不存在");
      res.writeHead(204, securityHeaders());
      res.end();
      return;
    }
    if (url.pathname === "/api/analytics/status" && method === "GET") {
      // 未接入分析服务时按未配置处理，前端顶栏直接显示「未配置」。
      sendJson(res, 200, ctx.analytics?.status ?? {
        state: "disabled",
        configured: false,
        queued: 0,
        dropped: 0,
        written: 0,
      });
      return;
    }
    if (url.pathname === "/api/settings" && method === "GET") {
      sendJson(res, 200, settingsView(ctx.settings.current, config, ctx.archive));
      return;
    }
    if (url.pathname === "/api/settings" && method === "PUT") {
      const body = await readJson(req);
      if (!body || typeof body !== "object") throw new HttpError(400, "请求不是 JSON 对象");
      const record = body as Record<string, unknown>;
      let next: ReturnType<typeof applySettingsPatch>;
      try {
        next = applySettingsPatch(ctx.settings.current, record);
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : "设置无效");
      }
      const previous = resolveSettings(ctx.settings.current);
      const resolved = resolveSettings(next);
      const archiveAction = readArchiveAction(record.archiveAction);
      const archiveInstance = ctx.archive?.instance
        ?? config.archive?.instance
        ?? (config.role === "secondary" ? "bak" : "main");
      const archiveDirChanged = resolved.archiveDir !== previous.archiveDir;
      const oldArchiveRoot = previous.archiveDir
        ? path.join(previous.archiveDir, archiveInstance)
        : "";
      const newArchiveRoot = resolved.archiveDir
        ? path.join(resolved.archiveDir, archiveInstance)
        : "";
      let movedFrom: string | undefined;
      if (archiveDirChanged) {
        // 旧目录里有归档时，切换目录必须显式处理：迁移、保留还是删除。
        // 否则新目录看起来“少了归档”，旧数据还留在原处却没有任何入口。
        const hasData = Boolean(oldArchiveRoot) && (ctx.archive?.hasData() ?? false);
        if (hasData) {
          if (!archiveAction) {
            throw new HttpError(400, "归档目录已变更，请选择迁移、保留或删除旧归档数据");
          }
          // 等当前整理结束，避免一边迁移一边写入旧目录。
          await ctx.sweeper?.waitForIdle();
          try {
            if (archiveAction === "move") {
              if (!newArchiveRoot) throw new HttpError(400, "未设置新的归档目录，无法迁移旧数据");
              await migrateArchiveRoot(oldArchiveRoot, newArchiveRoot);
              movedFrom = oldArchiveRoot;
            } else if (archiveAction === "delete") {
              await removeArchiveRoot(oldArchiveRoot);
            }
            // keep：保留旧目录原地不动。
          } catch (error) {
            if (error instanceof HttpError) throw error;
            throw new HttpError(
              500,
              `处理旧归档数据失败：${error instanceof Error ? error.message : "未知错误"}`,
            );
          }
        }
      }
      // 先落盘再改内存：写盘失败时返回 500，运行参数保持旧值，
      // 避免内存里已是新设置、重启后又退回旧文件的不一致状态。
      const previousAnalyticsUrl = ctx.settings.current.analytics?.postgresUrl;
      try {
        saveSettings(config.configDir, next, config.role);
      } catch (error) {
        // 已经移动过数据时尽力移回去，别让设置文件和归档内容分居两地。
        if (movedFrom && newArchiveRoot) {
          await migrateArchiveRoot(newArchiveRoot, movedFrom).catch(() => undefined);
        }
        throw error;
      }
      ctx.settings.current = next;
      // 运行参数即时生效：并发上限调高后立即启动排队中的对话；确认超时、
      // 会话/请求上限、归档目录/保留天数和命令行页开关同样不需要重启。
      ctx.runtime.setMaxConcurrent(resolved.maxConcurrent);
      ctx.runtime.setApprovalTimeoutMinutes(resolved.approvalTimeoutMinutes);
      configureLimits(resolved.limits);
      ctx.sweeper?.setRetentionDays(resolved.archiveRetentionDays);
      ctx.archive?.setRetentionDays(resolved.archiveRetentionDays);
      ctx.archive?.setDir(resolved.archiveDir);
      ctx.terminal?.setEnabled(resolved.terminal);
      // 分析库已先落盘；只有连接串真的变了才重连，避免保存无关字段时
      // 反复建连。热切换失败只记录固定文案（错误对象可能含 DSN/密码），
      // 不回滚已保存的配置；服务内部会继续退避重试，重复保存同一连接串
      // 不会触发重连。
      if (resolved.analytics?.postgresUrl !== previousAnalyticsUrl) {
        try {
          await ctx.analytics?.reconfigure(resolved.analytics?.postgresUrl);
        } catch (error) {
          const code = (error as { code?: unknown } | undefined)?.code;
          console.warn(
            "[analytics] 切换 PostgreSQL 分析库失败，配置已保存"
              + (typeof code === "string" ? `（${code}）` : ""),
          );
        }
      }
      sendJson(res, 200, settingsView(next, config, ctx.archive));
      return;
    }
    if (url.pathname === "/api/settings/project-roots" && method === "POST") {
      // 「管理项目」被项目根目录拦下后，用户确认即可把建议的根目录追加到白名单。
      // 只追加不替换：当前生效的目录（含 config.yaml / 环境变量 / 默认值）继续有效。
      const body = asRecord(await readJson(req));
      const raw = typeof body.root === "string" ? body.root.trim() : "";
      if (!raw) throw new HttpError(400, "根目录不能为空");
      if (isTildeUserPath(raw)) {
        throw new HttpError(400, "根目录不支持 ~user 写法，请使用 ~/... 或绝对路径");
      }
      const root = path.resolve(config.configDir, expandHomePath(raw, process.env));
      const effective = projectRoots(config, process.env, ctx.settings.current);
      if (effective.some((item) => isInside(item, root))) {
        sendJson(res, 200, { ok: true, added: false, projectRoots: effective });
        return;
      }
      // 已保存过设置时沿用原始写法（例如 ~/code）；没有设置过时把当前生效的
      // 绝对路径固化下来，避免保存后丢失 config.yaml / 环境变量里的其它目录。
      const base = ctx.settings.current.projectRoots !== undefined
        ? [...ctx.settings.current.projectRoots]
        : [...effective];
      let next: ReturnType<typeof applySettingsPatch>;
      try {
        next = applySettingsPatch(ctx.settings.current, { projectRoots: [...base, root] });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : "根目录无效");
      }
      saveSettings(config.configDir, next, config.role);
      ctx.settings.current = next;
      sendJson(res, 200, {
        ok: true,
        added: true,
        projectRoots: projectRoots(config, process.env, next),
      });
      return;
    }
    if (url.pathname === "/api/settings/postgres/test" && method === "POST") {
      if (!ctx.analytics) throw new HttpError(503, "分析服务不可用");
      const body = asRecord(await readJson(req));
      let candidate: string | undefined;
      if (body.postgresUrl !== undefined && body.postgresUrl !== null) {
        try {
          candidate = readPostgresUrl(body.postgresUrl);
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : "PostgreSQL 连接串无效");
        }
      }
      // 省略或空串时测当前已保存的 DSN；两者都没有则无法测试。
      const saved = ctx.settings.current.analytics?.postgresUrl;
      if (!candidate && !saved) throw new HttpError(400, "还没有配置 PostgreSQL");
      // 连接失败按 200 + ok:false 返回固定文案，不把可能含 DSN/密码的原始错误外发。
      let result: PostgresTestResult;
      try {
        // 还原 *** 用页面同源的已保存设置，而不是可能未同步的活动连接。
        result = await ctx.analytics.testConnection(candidate, saved);
      } catch {
        result = { ok: false, detail: "连接失败或权限不足" };
      }
      sendJson(res, 200, result);
      return;
    }
    if (url.pathname === "/api/settings/agy-login" && method === "POST") {
      if (!ctx.agyLogin) throw new HttpError(503, "agy 登录不可用");
      try {
        sendJson(res, 200, await ctx.agyLogin.start());
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : "无法开始 agy 登录");
      }
      return;
    }
    if (url.pathname === "/api/settings/agy-login/complete" && method === "POST") {
      if (!ctx.agyLogin) throw new HttpError(503, "agy 登录不可用");
      const body = asRecord(await readJson(req));
      const id = typeof body.id === "string" ? body.id.trim() : "";
      const code = typeof body.code === "string" ? body.code : "";
      if (!id) throw new HttpError(400, "缺少登录会话 id");
      sendJson(res, 200, await ctx.agyLogin.complete(id, code));
      return;
    }
    if (url.pathname === "/api/settings/agy-login/cancel" && method === "POST") {
      if (!ctx.agyLogin) throw new HttpError(503, "agy 登录不可用");
      const body = asRecord(await readJson(req));
      const id = typeof body.id === "string" ? body.id.trim() : "";
      await ctx.agyLogin.cancel(id);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (url.pathname === "/api/settings/cursor-login" && method === "POST") {
      if (!ctx.cursorLogin) throw new HttpError(503, "cursor 登录不可用");
      try {
        sendJson(res, 200, await ctx.cursorLogin.start());
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : "无法开始 cursor 登录");
      }
      return;
    }
    if (url.pathname === "/api/settings/cursor-login/status" && method === "GET") {
      if (!ctx.cursorLogin) throw new HttpError(503, "cursor 登录不可用");
      const id = url.searchParams.get("id")?.trim() ?? "";
      if (!id) throw new HttpError(400, "缺少登录会话 id");
      sendJson(res, 200, ctx.cursorLogin.status(id));
      return;
    }
    if (url.pathname === "/api/settings/cursor-login/cancel" && method === "POST") {
      if (!ctx.cursorLogin) throw new HttpError(503, "cursor 登录不可用");
      const body = asRecord(await readJson(req));
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) throw new HttpError(400, "缺少登录会话 id");
      await ctx.cursorLogin.cancel(id);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (url.pathname === "/api/settings/test" && method === "POST") {
      const body = asRecord(await readJson(req));
      const providerId = typeof body.providerId === "string" ? body.providerId.trim() : "";
      const provider = findProvider(ctx.settings.current, providerId);
      if (!provider) throw new HttpError(404, "接口配置不存在");
      const model = typeof body.model === "string" && body.model.trim()
        ? body.model.trim()
        : provider.models[0] || "";
      if (!model) throw new HttpError(400, "这套配置还没有模型");
      if (!provider.models.includes(model)) throw new HttpError(400, "模型不在这套配置里");
      // local-pool 没有固定地址：挑一个当前最空的 local 实例做连通性测试。
      let target = provider;
      let prefix = "";
      if (isLocalPoolProviderKind(providerKind(provider))) {
        const members = ctx.settings.current.providers.filter(
          (item) => providerKind(item) === "local" && item.models.includes(model),
        );
        const member = pickPoolMember(
          members,
          new Map(),
          ctx.store.activeCountsByProvider(),
          new Map(),
        );
        if (!member) {
          sendJson(res, 200, {
            ok: false,
            detail: `本地模型池没有可用的 local 接口支持模型 ${model}`,
          });
          return;
        }
        target = member;
        prefix = `已调度到 ${member.name}：`;
      }
      if (!target.apiKey.trim() && !isLocalProviderKind(providerKind(target))) {
        sendJson(res, 200, { ok: false, detail: "这套配置还没有 API key" });
        return;
      }
      // 测试结果即使用户的 key/地址有问题也按 200 返回，前端直接展示分类文案。
      const result = await testProvider({
        kind: providerKind(target),
        baseUrl: target.baseUrl,
        apiKey: target.apiKey,
        model,
      });
      sendJson(res, 200, { ...result, detail: prefix + result.detail });
      return;
    }
    if (url.pathname === "/api/settings/balance" && method === "POST") {
      const body = asRecord(await readJson(req));
      const providerId = typeof body.providerId === "string" ? body.providerId.trim() : "";
      const provider = findProvider(ctx.settings.current, providerId);
      if (!provider) throw new HttpError(404, "接口配置不存在");
      const kind = providerKind(provider);
      if (!provider.apiKey.trim() && !isLocalProviderKind(kind)) {
        sendJson(res, 200, {
          ok: false,
          supported: supportsBalance(kind, provider.baseUrl),
          detail: "这套配置还没有 API key",
        });
        return;
      }
      // 查询结果即使失败也按 200 返回，前端直接展示分类文案。
      sendJson(res, 200, await queryProviderBalance({
        kind,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
      }));
      return;
    }
    if (url.pathname === "/api/usage" && method === "GET") {
      // 由 Store 在内部遍历（可缓存），避免这里再做一次全表 listAll + get 的扫描。
      const providers = ctx.settings.current.providers.map((provider) => ({
        id: provider.id,
        name: provider.name,
        pricing: provider.pricing,
      }));
      sendJson(res, 200, store.usageReport(providers));
      return;
    }
    if (url.pathname === "/api/skills" && method === "GET") {
      sendJson(res, 200, listSkills(skillsOptions()));
      return;
    }
    if (url.pathname === "/api/skills/registry" && method === "GET") {
      sendJson(res, 200, { installs: listInstalledSkills(skillRegistryOptions()) });
      return;
    }
    if (url.pathname === "/api/skills/registry/install" && method === "POST") {
      const body = await readJson(req);
      const source = requireString(body, "source", "Git 地址或本地目录");
      const sourceType = optionalString(body, "sourceType", "sourceType");
      if (sourceType !== undefined && sourceType !== "git" && sourceType !== "local") {
        throw new HttpError(400, "sourceType 只能是 git 或 local");
      }
      const domain = optionalString(body, "domain", "来源域");
      const name = optionalString(body, "name", "技能名");
      const subdir = optionalString(body, "subdir", "子目录");
      const ref = optionalString(body, "ref", "分支或标签");
      const overwrite = optionalBoolean(body, "overwrite", "overwrite");
      const request: InstallSkillRequest = {
        source,
        ...(sourceType ? { sourceType } : {}),
        ...(domain ? { domain } : {}),
        ...(name ? { name } : {}),
        ...(subdir ? { subdir } : {}),
        ...(ref ? { ref } : {}),
        ...(overwrite !== undefined ? { overwrite } : {}),
      };
      try {
        const result = await installSkill(skillRegistryOptions(), request);
        skillStore.touch();
        sendJson(res, 201, {
          skill: result.skill,
          record: result.record,
          renamed: result.renamed,
          ...(result.backup ? { backup: result.backup } : {}),
        });
      } catch (error) {
        throwSkillError(error);
      }
      return;
    }
    if (url.pathname === "/api/skills/registry/update" && method === "POST") {
      const body = await readJson(req);
      const domain = requireString(body, "domain", "来源域");
      const dir = requireString(body, "dir", "技能名");
      const force = optionalBoolean(body, "force", "force");
      try {
        const result = await updateInstalledSkill(skillRegistryOptions(), {
          domain,
          dir,
          ...(force !== undefined ? { force } : {}),
        });
        skillStore.touch();
        sendJson(res, 200, result);
      } catch (error) {
        throwSkillError(error);
      }
      return;
    }
    if (url.pathname === "/api/skills/registry/uninstall" && method === "POST") {
      const body = await readJson(req);
      const domain = requireString(body, "domain", "来源域");
      const dir = requireString(body, "dir", "技能名");
      const force = optionalBoolean(body, "force", "force");
      try {
        const result = uninstallInstalledSkill(skillRegistryOptions(), {
          domain,
          dir,
          ...(force !== undefined ? { force } : {}),
        });
        skillStore.touch();
        sendJson(res, 200, result);
      } catch (error) {
        throwSkillError(error);
      }
      return;
    }
    if (url.pathname === "/api/skills" && method === "POST") {
      const body = await readJson(req);
      const domain = requireString(body, "domain", "来源域");
      const name = requireString(body, "name", "技能名");
      const content = requireString(body, "content", "内容");
      try {
        const skill = createSkill(skillsOptions(), domain, name, content);
        skillStore.touch();
        sendJson(res, 201, { skill });
      } catch (error) {
        throwSkillError(error);
      }
      return;
    }
    const skillPath = url.pathname.match(/^\/api\/skills\/([^/]+)\/([^/]+)$/);
    if (skillPath) {
      let domainId: string;
      let dir: string;
      try {
        domainId = decodeURIComponent(skillPath[1] ?? "");
        dir = decodeURIComponent(skillPath[2] ?? "");
      } catch {
        throw new HttpError(400, "技能路径不合法");
      }
      if (method === "GET") {
        try {
          sendJson(res, 200, readSkill(skillsOptions(), domainId, dir));
        } catch (error) {
          throwSkillError(error);
        }
        return;
      }
      if (method === "PUT") {
        const body = await readJson(req);
        const content = requireString(body, "content", "内容");
        // 可选乐观锁：页面带上读取时的 updatedAt，文件被其他会话改过时返回 409。
        // 字段存在但类型不对时必须报 400，不能静默当成“未提供”让锁失效。
        const expectedUpdatedAt = bodyRecord(body).expectedUpdatedAt;
        if (expectedUpdatedAt !== undefined && typeof expectedUpdatedAt !== "string") {
          throw new HttpError(400, "expectedUpdatedAt 必须是字符串");
        }
        try {
          const skill = writeSkill(
            skillsOptions(),
            domainId,
            dir,
            content,
            expectedUpdatedAt && expectedUpdatedAt.trim() ? expectedUpdatedAt.trim() : undefined,
          );
          skillStore.touch();
          sendJson(res, 200, { skill });
        } catch (error) {
          throwSkillError(error);
        }
        return;
      }
      if (method === "PATCH") {
        const body = await readJson(req);
        const enabled = requireBoolean(body, "enabled", "enabled");
        // 只允许切换真实存在的技能，避免把拼错的 key 写进 skills.json。
        const current = listSkills(skillsOptions());
        if (!findSkillDomain(current.domains, domainId)) {
          throw new HttpError(404, "没有这个技能来源域");
        }
        if (!current.skills.some((skill) => skill.id === skillKey(domainId, dir))) {
          throw new HttpError(404, "没有这个技能");
        }
        skillStore.setEnabled(domainId, dir, enabled);
        const refreshed = listSkills(skillsOptions());
        const skill = refreshed.skills.find((item) => item.id === skillKey(domainId, dir));
        if (!skill) throw new HttpError(404, "没有这个技能");
        sendJson(res, 200, { skill });
        return;
      }
      throw new HttpError(405, "不支持的方法");
    }
    if (url.pathname.startsWith("/api/skills/")) {
      throw new HttpError(404, "没有这个接口");
    }
    if (url.pathname === "/api/mcp-servers" && method === "GET") {
      sendJson(res, 200, listMcpServers(mcpOptions()));
      return;
    }
    /** 路径里的域 id（可能是 `project:xxx`）和服务器名都要按单段解码。 */
    const decodeMcpPath = (match: RegExpMatchArray): { domainId: string; name: string } => {
      try {
        return {
          domainId: decodeURIComponent(match[1] ?? ""),
          name: decodeURIComponent(match[2] ?? ""),
        };
      } catch {
        throw new HttpError(400, "MCP 配置路径不合法");
      }
    };
    const mcpTestPath = url.pathname.match(/^\/api\/mcp-servers\/([^/]+)\/([^/]+)\/test$/);
    if (mcpTestPath) {
      if (method !== "POST") throw new HttpError(405, "不支持的方法");
      const { domainId, name } = decodeMcpPath(mcpTestPath);
      try {
        const result = await testMcpServer(mcpOptions(), domainId, name);
        sendJson(res, 200, { result });
      } catch (error) {
        throwMcpError(error);
      }
      return;
    }
    const mcpPath = url.pathname.match(/^\/api\/mcp-servers\/([^/]+)\/([^/]+)$/);
    if (mcpPath) {
      const { domainId, name } = decodeMcpPath(mcpPath);
      if (method === "PUT") {
        const body = bodyRecord(await readJson(req));
        const command = requireString(body, "command", "command");
        if (!Array.isArray(body.args)) throw new HttpError(400, "args 必须是字符串数组");
        if (!body.env || typeof body.env !== "object" || Array.isArray(body.env)) {
          throw new HttpError(400, "env 必须是键值对象");
        }
        const expectedUpdatedAt = body.expectedUpdatedAt;
        if (expectedUpdatedAt !== undefined && typeof expectedUpdatedAt !== "string") {
          throw new HttpError(400, "expectedUpdatedAt 必须是字符串");
        }
        try {
          const server = writeMcpServer(mcpOptions(), domainId, name, {
            command,
            args: body.args,
            env: body.env as Record<string, string>,
            ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
          });
          sendJson(res, 200, { server });
        } catch (error) {
          throwMcpError(error);
        }
        return;
      }
      if (method === "PATCH") {
        const body = await readJson(req);
        const enabled = requireBoolean(body, "enabled", "enabled");
        // 只允许切换真实存在的条目，避免把拼错的 key 写进状态文件。
        const current = listMcpServers(mcpOptions());
        const exists = current.servers.some((server) => server.domain === domainId && server.name === name);
        if (!exists) throw new HttpError(404, "没有这个 MCP 服务器");
        mcpStore.setEnabled(domainId, name, enabled);
        const refreshed = listMcpServers(mcpOptions());
        const server = refreshed.servers.find((item) => item.domain === domainId && item.name === name);
        if (!server) throw new HttpError(404, "没有这个 MCP 服务器");
        sendJson(res, 200, { server });
        return;
      }
      if (method === "DELETE") {
        const body = bodyRecord(await readJson(req));
        const expectedUpdatedAt = body.expectedUpdatedAt;
        if (expectedUpdatedAt !== undefined && typeof expectedUpdatedAt !== "string") {
          throw new HttpError(400, "expectedUpdatedAt 必须是字符串");
        }
        try {
          deleteMcpServer(
            mcpOptions(),
            domainId,
            name,
            expectedUpdatedAt && expectedUpdatedAt.trim() ? expectedUpdatedAt.trim() : undefined,
          );
          mcpStore.forget(domainId, name);
          sendJson(res, 200, { ok: true });
        } catch (error) {
          throwMcpError(error);
        }
        return;
      }
      throw new HttpError(405, "不支持的方法");
    }
    if (url.pathname.startsWith("/api/mcp-servers/")) {
      throw new HttpError(404, "没有这个接口");
    }
    if (url.pathname === "/api/push") {
      const push = requirePush(ctx);
      if (method !== "GET") throw new HttpError(405, "不支持的方法");
      sendJson(res, 200, push.status());
      return;
    }
    if (url.pathname === "/api/push/subscriptions") {
      const push = requirePush(ctx);
      if (method === "POST") {
        const body = await readJson(req);
        let count: number;
        try {
          ({ count } = await push.subscribe(body));
        } catch (error) {
          if (error instanceof PushError) throw new HttpError(400, error.message);
          throw error;
        }
        sendJson(res, 201, { ok: true, count });
        return;
      }
      if (method === "DELETE") {
        const body = await readJson(req);
        let count: number;
        try {
          ({ count } = push.unsubscribe(body));
        } catch (error) {
          if (error instanceof PushError) throw new HttpError(400, error.message);
          throw error;
        }
        sendJson(res, 200, { ok: true, count });
        return;
      }
      throw new HttpError(405, "不支持的方法");
    }
    if (url.pathname === "/api/push/test") {
      const push = requirePush(ctx);
      if (method !== "POST") throw new HttpError(405, "不支持的方法");
      let result: PushSendResult;
      try {
        result = await push.sendTest();
      } catch (error) {
        if (error instanceof PushError) throw new HttpError(400, error.message);
        throw error;
      }
      sendJson(res, 200, { ok: true, sent: result.sent, failed: result.failed });
      return;
    }
    if (url.pathname === "/api/projects" && method === "GET") {
      const removable = removableProjectIds(config);
      const ordered = orderProjects(config.projects, loadProjectOrder(config.configDir));
      const projects = await Promise.all(ordered.map((project) => (
        projectView(
          project,
          ctx.permissions.current,
          removable.has(project.id),
          ctx.swarmLimits?.current,
        )
      )));
      sendJson(res, 200, { projects });
      return;
    }
    if (url.pathname === "/api/projects/order" && method === "PUT") {
      // 「管理项目」里调整项目顺序：order 是完整的项目 id 列表；未列出的项目
      // （例如并发新增的）保持现有顺序追加在末尾，内置项目固定在最前。
      const body = asRecord(await readJson(req));
      if (
        !Array.isArray(body.order)
        || body.order.some((id) => typeof id !== "string" || !id.trim())
      ) {
        throw new HttpError(400, "order 必须是项目 id 数组");
      }
      const currentIds = new Set(config.projects.map((project) => project.id));
      const order: string[] = [];
      const seen = new Set<string>();
      for (const raw of body.order as string[]) {
        const id = raw.trim();
        if (!currentIds.has(id)) throw new HttpError(400, `项目不存在：${id}`);
        if (seen.has(id)) continue;
        seen.add(id);
        order.push(id);
      }
      for (const project of config.projects) {
        if (!seen.has(project.id)) order.push(project.id);
      }
      const removable = removableProjectIds(config);
      const ordered = orderProjects(config.projects, order);
      saveProjectOrder(config.configDir, ordered.map((project) => project.id));
      const projects = await Promise.all(ordered.map((project) => (
        projectView(
          project,
          ctx.permissions.current,
          removable.has(project.id),
          ctx.swarmLimits?.current,
        )
      )));
      sendJson(res, 200, { projects });
      return;
    }
    if (url.pathname === "/api/projects/browse" && method === "GET") {
      // 添加/新建仓库弹窗里的目录选择器：可以浏览整个文件系统，只列子目录。
      // 允许的项目根目录只作为快捷入口；真正新增时仍由 POST /api/projects 校验，
      // 被拒时前端会提示把建议的目录加入白名单并重试。
      try {
        sendJson(res, 200, browseProjectDirs({
          target: url.searchParams.get("path") ?? "",
          projectRoots: projectRoots(config, process.env, ctx.settings.current),
          baseDir: config.configDir,
        }));
      } catch (error) {
        if (error instanceof BrowseError) throw new HttpError(error.status, error.message);
        throw error;
      }
      return;
    }
    if (url.pathname === "/api/projects" && method === "POST") {
      // 运行期新增项目：目录不存在时自动创建并初始化 git 仓库，已有目录必须是 git 仓库；
      // 写入额外项目文件后立即生效。id 和名称都可以省略：名称取 git 仓库名，
      // id 由名称推导并自动避开冲突。
      const body = asRecord(await readJson(req));
      const explicitId = typeof body.id === "string" ? body.id.trim() : "";
      const explicitName = typeof body.name === "string" ? body.name.trim() : "";
      const rawPath = typeof body.path === "string" ? body.path.trim() : "";
      const permission = body.permission === undefined ? "acceptEdits" : body.permission;
      if (explicitId && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(explicitId)) {
        throw new HttpError(400, "项目 id 只能用小写字母、数字和连字符");
      }
      if (explicitId === CHAT_PROJECT_ID) {
        throw new HttpError(400, "「普通对话」是内置项目，不能重复添加");
      }
      if (!rawPath) throw new HttpError(400, "路径不能为空");
      if (!isPermission(permission)) {
        throw new HttpError(400, "permission 必须是 default、acceptEdits、plan、auto 或 bypassPermissions");
      }
      requireAdminForBypass(req, permission);
      if (explicitId && config.projects.some((project) => project.id === explicitId)) {
        throw new HttpError(409, `项目 id 已存在：${explicitId}`);
      }
      // 允许 ~/ 写法：与部署 env 的路径展开一致，避免把 ~ 当作配置目录下的名字。
      const projectPath = path.resolve(config.configDir, expandProjectPath(rawPath, "路径"));
      // 只允许在受控根目录下新增项目，防止把任意路径（含 ../、符号链接逃逸）暴露给 agent。
      if (!projectPathAllowed(projectPath, config, process.env, ctx.settings.current)) {
        throw projectRootDenied(projectPath);
      }
      // 先预检额外项目文件：文件损坏或 id 已占用时不要先在磁盘上建出目录/仓库。
      const projectsFile = config.projectsFile ?? path.join(config.configDir, "projects.yaml");
      const precheck = readProjectsFile(projectsFile, config.configDir);
      if (precheck.error) {
        throw new HttpError(400, `项目文件无法读取，先修复 ${projectsFile}：${precheck.error}`);
      }
      if (explicitId && precheck.projects.some((project) => project.id === explicitId)) {
        throw new HttpError(409, `项目 id 已存在：${explicitId}`);
      }

      let isDir = false;
      let pathExists = false;
      try {
        isDir = fs.statSync(projectPath).isDirectory();
        pathExists = true;
      } catch {
        // stat 会跟随符号链接；悬空链接需要用 lstat 才能识别成「已存在但不是目录」。
        try {
          fs.lstatSync(projectPath);
          pathExists = true;
        } catch {
          pathExists = false;
        }
      }
      if (pathExists && !isDir) {
        throw new HttpError(409, `路径已存在但不是目录：${projectPath}`);
      }
      let autoCreated = false;
      if (!isDir) {
        // 目录不存在时自动创建并初始化 git 仓库；已有目录仍要求是 git 仓库。
        try {
          await createGitRepo(projectPath, { createParents: true });
          autoCreated = true;
        } catch (error) {
          if (error instanceof RepoCreateError) throw new HttpError(error.status, error.message);
          throw error;
        }
      }
      /** 后续校验失败时回收本次自动创建的仓库，已有目录一律不删。 */
      const discardAutoCreated = (): void => {
        if (autoCreated) fs.rmSync(projectPath, { recursive: true, force: true });
      };
      // 绕过 30 秒缓存：刚 git init 的目录也要能立即加入。
      if (!(await isGitRepo(projectPath, { ttlMs: 0 }))) {
        discardAutoCreated();
        throw new HttpError(400, `不是 git 仓库：${projectPath}`);
      }
      // 名称取 git 仓库根目录名（输入子目录时也得到真正的仓库名），
      // 拿不到时退回路径本身的最后一段。
      const name = explicitName
        || (await gitRepoName(projectPath))?.trim()
        || path.basename(projectPath).trim();
      if (!name) {
        discardAutoCreated();
        throw new HttpError(400, "无法从仓库推导名称，请显式提供 name");
      }
      const existing = readProjectsFile(projectsFile, config.configDir);
      if (existing.error) {
        discardAutoCreated();
        throw new HttpError(400, `项目文件无法读取，先修复 ${projectsFile}：${existing.error}`);
      }
      const idTaken = (candidate: string): boolean => (
        candidate === CHAT_PROJECT_ID
        || existing.projects.some((project) => project.id === candidate)
        || config.projects.some((project) => project.id === candidate)
      );
      // 探测 git 期间可能有另一个请求写入同一 id，落盘前再查一次；
      // 自动生成的 id 在这里重新取一个可用值，显式 id 则报冲突。
      const id = explicitId || autoProjectId(name, idTaken);
      if (explicitId && idTaken(explicitId)) {
        discardAutoCreated();
        throw new HttpError(409, `项目 id 已存在：${explicitId}`);
      }
      const project: ProjectConfig = { id, name, path: projectPath, permission, isolated: false };
      try {
        appendProjectToFile(projectsFile, project);
      } catch (error) {
        discardAutoCreated();
        throw error;
      }
      config.projects.push(project);
      sendJson(res, 201, {
        project: await projectView(project, ctx.permissions.current, true, ctx.swarmLimits?.current),
      });
      return;
    }
    if (url.pathname === "/api/projects/new" && method === "POST") {
      // 在机器上新建 git 仓库并加入项目列表：只填仓库名称和母目录。
      const body = asRecord(await readJson(req));
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const rawParent = typeof body.parent === "string" ? body.parent.trim() : "";
      const permission = body.permission === undefined ? "acceptEdits" : body.permission;
      if (!name) throw new HttpError(400, "仓库名称不能为空");
      if (!rawParent) throw new HttpError(400, "目录路径不能为空");
      if (!isPermission(permission)) {
        throw new HttpError(400, "permission 必须是 default、acceptEdits、plan、auto 或 bypassPermissions");
      }
      requireAdminForBypass(req, permission);
      const projectsFile = config.projectsFile ?? path.join(config.configDir, "projects.yaml");
      const existing = readProjectsFile(projectsFile, config.configDir);
      if (existing.error) {
        throw new HttpError(400, `项目文件无法读取，先修复 ${projectsFile}：${existing.error}`);
      }
      const id = newRepoProjectId(name, config, existing.projects);
      let target: string;
      try {
        target = resolveNewRepoPath(
          path.resolve(config.configDir, expandProjectPath(rawParent, "目录路径")),
          name,
        );
        if (!projectPathAllowed(target, config, process.env, ctx.settings.current)) {
          throw projectRootDenied(target);
        }
        await createGitRepo(target);
      } catch (error) {
        if (error instanceof RepoCreateError) throw new HttpError(error.status, error.message);
        throw error;
      }
      // git init 期间可能有另一个请求写入同一 id；删掉刚建的目录后报冲突。
      if (
        config.projects.some((project) => project.id === id)
        || existing.projects.some((project) => project.id === id)
      ) {
        fs.rmSync(target, { recursive: true, force: true });
        throw new HttpError(409, `项目 id 已存在：${id}`);
      }
      const project: ProjectConfig = { id, name, path: target, permission, isolated: false };
      appendProjectToFile(projectsFile, project);
      config.projects.push(project);
      sendJson(res, 201, {
        project: await projectView(project, ctx.permissions.current, true, ctx.swarmLimits?.current),
      });
      return;
    }
    if (url.pathname === "/api/sessions" && method === "GET") {
      const query = (url.searchParams.get("q") || "").trim();
      const sessions = query ? store.search(query) : store.listAll();
      sendJson(res, 200, { sessions: sessions.map(withQueue) });
      return;
    }
    // 项目级 swarm 单元上限；只影响 swarm 拆解，不碰全局并发或 prl 参数。
    const projectSwarm = url.pathname.match(
      /^\/api\/projects\/([a-z0-9][a-z0-9-]{0,62})\/swarm-limits$/,
    );
    if (projectSwarm && method === "PUT") {
      const project = findProject(config, projectSwarm[1] || "");
      const body = asRecord(await readJson(req));
      if (!isValidSwarmMaxUnits(body.swarmMaxUnits)) {
        throw new HttpError(400, "swarmMaxUnits 必须是 1 到 256 的整数");
      }
      const limits = {
        ...(ctx.swarmLimits?.current ?? {}),
        [project.id]: body.swarmMaxUnits,
      };
      saveProjectSwarmLimits(config.configDir, limits);
      if (ctx.swarmLimits) ctx.swarmLimits.current = limits;
      sendJson(res, 200, {
        project: await projectView(
          project,
          ctx.permissions.current,
          removableProjectIds(config).has(project.id),
          limits,
        ),
      });
      return;
    }
    const projectPermission = url.pathname.match(/^\/api\/projects\/([a-z0-9][a-z0-9-]{0,62})$/);
    if (projectPermission && method === "PUT") {
      const project = findProject(config, projectPermission[1] || "");
      const body = asRecord(await readJson(req));
      if (!isPermission(body.permission)) {
        throw new HttpError(400, "permission 必须是 default、acceptEdits、plan、auto 或 bypassPermissions");
      }
      requireAdminForBypass(req, body.permission);
      ctx.permissions.current = { ...ctx.permissions.current, [project.id]: body.permission };
      saveProjectPermissions(config.configDir, ctx.permissions.current);
      // 正在等待确认的工具调用按新级别重新判断：切到「接受编辑」/「全部允许」后
      // 已经弹出的确认直接放行，切到「只规划」等拒绝级别时直接拒绝。
      if (typeof ctx.runtime.recheckProjectPermissions === "function") {
        ctx.runtime.recheckProjectPermissions(project.id);
      }
      sendJson(res, 200, {
        project: await projectView(
          project,
          ctx.permissions.current,
          removableProjectIds(config).has(project.id),
          ctx.swarmLimits?.current,
        ),
      });
      return;
    }
    if (projectPermission && method === "DELETE") {
      // 只删除额外项目文件里的条目；config.yaml 自带的项目和内置项目不可删。
      const id = projectPermission[1] || "";
      const project = findProject(config, id);
      if (project.builtin) throw new HttpError(400, "内置项目不能删除");
      if ((config.projectsBase ?? []).some((item) => item.id === id)) {
        throw new HttpError(400, "该项目来自 config.yaml，请在配置文件里删除后重启；这里只能删除运行期添加的项目");
      }
      const projectsFile = config.projectsFile ?? path.join(config.configDir, "projects.yaml");
      const existing = readProjectsFile(projectsFile, config.configDir);
      if (existing.error) {
        throw new HttpError(400, `项目文件无法读取，先修复 ${projectsFile}：${existing.error}`);
      }
      if (!existing.projects.some((item) => item.id === id)) {
        throw new HttpError(400, "该项目不在运行期项目文件里，无法在这里删除");
      }
      if (!removeProjectFromFile(projectsFile, id)) {
        throw new HttpError(400, `无法从项目文件移除 ${id}：${projectsFile} 的格式无法识别，请手动编辑`);
      }
      const index = config.projects.findIndex((item) => item.id === id);
      if (index !== -1) config.projects.splice(index, 1);
      if (id in ctx.permissions.current) {
        const next = { ...ctx.permissions.current };
        delete next[id];
        ctx.permissions.current = next;
        try {
          saveProjectPermissions(config.configDir, next);
        } catch {
          // 权限文件写失败不影响删除；残留的 id 下次保存时会被覆盖。
        }
      }
      if (ctx.swarmLimits && id in ctx.swarmLimits.current) {
        const next = { ...ctx.swarmLimits.current };
        delete next[id];
        ctx.swarmLimits.current = next;
        try {
          saveProjectSwarmLimits(config.configDir, next);
        } catch {
          // 清理失败不影响删除；下次保存同一 id 时会覆盖。
        }
      }
      sendJson(res, 200, { ok: true });
      return;
    }
    if (url.pathname === "/api/events" && method === "GET") {
      // DetailPage 用 ?session=<uuid> 只订阅自己的会话；不带参数时是 BoardPage 的全量订阅。
      // ID_RE 带 /i 接受大写，但事件里的 id 是小写；统一转小写后再校验和过滤。
      const rawSession = url.searchParams.get("session");
      const session = rawSession === null ? null : rawSession.toLowerCase();
      if (session !== null && !ID_RE.test(session)) throw new HttpError(400, "对话 id 无效");
      // 打开会话时先补一次回滚截断点：被停止/抢占的轮次没有 user 回显，
      // 消息会一直不可回滚；首帧必须带上修好的状态，气泡才能点。
      if (session !== null) {
        // repairForkPoints 可能耗时；等待期间客户端可能已经断开。这里先登记
        // 关闭状态，await 后复查，避免对已销毁的响应建立 SSE（ping 定时器和
        // store 订阅将永远没有机会清理）。req 的 close 只在真正断开时才算数，
        // 正常读完 GET 请求不会把它置位。
        let clientClosed = req.destroyed || res.destroyed || res.writableEnded;
        const markClosed = (): void => {
          clientClosed = true;
        };
        const markRequestClosed = (): void => {
          if (req.destroyed) clientClosed = true;
        };
        res.on("close", markClosed);
        req.on("close", markRequestClosed);
        try {
          await ctx.runtime.repairForkPoints(session);
        } finally {
          res.off("close", markClosed);
          req.off("close", markRequestClosed);
        }
        if (clientClosed || req.destroyed || res.destroyed || res.writableEnded) return;
      }
      // 已在进入前登记，令牌轮换时主动断开；normal 结束/断开时自动移除。
      streamEvents(req, res, store, session, withQueue, currentLimits().historyPage);
      return;
    }
    const projectSessions = url.pathname.match(/^\/api\/projects\/([a-z0-9][a-z0-9-]{0,62})\/sessions$/);
    if (projectSessions && method === "GET") {
      const project = findProject(config, projectSessions[1] || "");
      sendJson(res, 200, { sessions: store.list(project.id).map(withQueue) });
      return;
    }
    if (projectSessions && method === "POST") {
      const project = findProject(config, projectSessions[1] || "");
      if (ctx.runtime.isShuttingDown()) throw new HttpError(503, "服务正在退出");
      const body = await readJson(req);
      const session = await createSession(project, body, ctx);
      sendJson(res, 201, { session: withQueue(store.summary(session.id, true)) });
      return;
    }
    // 应用 diff：先建会话和 worktree，再把粘贴的补丁写进工作区，最后把
    // 「应用diff成功」和修改文件概要作为首条消息发给 agent。
    const projectApplyDiff = url.pathname.match(
      /^\/api\/projects\/([a-z0-9][a-z0-9-]{0,62})\/apply-diff$/,
    );
    if (projectApplyDiff) {
      if (method !== "POST") throw new HttpError(405, "不支持的方法");
      const project = findProject(config, projectApplyDiff[1] || "");
      if (ctx.runtime.isShuttingDown()) throw new HttpError(503, "服务正在退出");
      const body = asRecord(await readJson(req));
      const diff = typeof body.diff === "string" ? body.diff : "";
      if (!diff.trim()) throw new HttpError(400, "请先粘贴 diff 内容");
      if (diff.length > MAX_APPLY_DIFF_CHARS) {
        throw new HttpError(400, `diff 过大：上限 ${MAX_APPLY_DIFF_CHARS} 字符`);
      }
      const session = await createSession(project, {
        prompt: APPLY_DIFF_PROMPT,
        providerId: body.providerId,
        model: body.model,
        effort: body.effort,
        ...(body.executor !== undefined ? { executor: body.executor } : {}),
        ...(body.reviewLevel !== undefined ? { reviewLevel: body.reviewLevel } : {}),
        ...(body.agentId !== undefined ? { agentId: body.agentId } : {}),
      }, ctx, { applyDiff: diff });
      sendJson(res, 201, { session: withQueue(store.summary(session.id, true)) });
      return;
    }
    // 主检出当前分支状态单独成接口，主检出 git status 慢时不再阻塞分支灯。
    const projectHeadStatusRoute = url.pathname.match(
      /^\/api\/projects\/([a-z0-9][a-z0-9-]{0,62})\/head-status$/,
    );
    if (projectHeadStatusRoute) {
      if (method !== "GET") throw new HttpError(405, "不支持的方法");
      const project = findProject(config, projectHeadStatusRoute[1] || "");
      const info = await describeProject(project);
      if (!info.git) {
        sendJson(res, 200, { head: null });
        return;
      }
      const fresh = url.searchParams.get("fresh") === "1";
      if (fresh) {
        const head = await projectHeadStatus(project.path);
        headStatusProbeCache.set(project.path, { value: head, at: Date.now() });
        sendJson(res, 200, { head });
        return;
      }
      sendJson(res, 200, { head: await cachedProjectHeadStatus(project.path) });
      return;
    }
    // 会话列表用来显示分支是否已合入 main，也供「全部归档」过滤未合入的会话。
    const projectMergeStatus = url.pathname.match(
      /^\/api\/projects\/([a-z0-9][a-z0-9-]{0,62})\/merge-status$/,
    );
    if (projectMergeStatus) {
      if (method !== "GET") throw new HttpError(405, "不支持的方法");
      const project = findProject(config, projectMergeStatus[1] || "");
      const info = await describeProject(project);
      // 兼容旧客户端：带 head=1 时仍附带主检出状态；新前端改用独立接口。
      const withHead = url.searchParams.get("head") === "1";
      // 会话回合结束等事件触发的刷新带 fresh=1，跳过 1.5 秒轮询缓存，避免
      // 刚提交/合并的状态被上一次轮询的旧结果挡住。
      const fresh = url.searchParams.get("fresh") === "1";
      if (!info.git) {
        sendJson(res, 200, {
          base: null,
          merged: [],
          untouched: [],
          dirty: [],
          tipTimes: {},
          ...(withHead ? { head: null } : {}),
        });
        return;
      }
      // 未提交改动按每个会话自己的 worktree 探测，和分支合入状态一起下发。
      const worktrees = store.list(project.id).flatMap((session) => (
        session.branch ? [{ branch: session.branch, cwd: session.cwd }] : []
      ));
      const worktreeKey = worktrees
        .map((item) => `${item.branch}\0${item.cwd}`)
        .sort()
        .join("\n");
      const cacheKey = `${project.path}\0${worktreeKey}`;
      if (fresh) {
        const [status, dirty, head] = await Promise.all([
          mergedSessionBranches(project.path),
          dirtySessionBranches(worktrees),
          withHead ? projectHeadStatus(project.path) : Promise.resolve(null),
        ]);
        const core = { ...status, dirty };
        mergeStatusProbeCache.set(cacheKey, { value: core, at: Date.now() });
        if (withHead) headStatusProbeCache.set(project.path, { value: head, at: Date.now() });
        sendJson(res, 200, { ...core, ...(withHead ? { head } : {}) });
        return;
      }
      const corePromise = singleFlightCache(
        mergeStatusProbeCache,
        mergeStatusInflight,
        PROJECT_STATUS_CACHE_TTL_MS,
        cacheKey,
        async () => {
          const [status, dirty] = await Promise.all([
            mergedSessionBranches(project.path),
            dirtySessionBranches(worktrees, { cacheTtlMs: DIRTY_PROBE_CACHE_TTL_MS }),
          ]);
          return { ...status, dirty };
        },
      );
      if (!withHead) {
        sendJson(res, 200, await corePromise);
        return;
      }
      const [core, head] = await Promise.all([corePromise, cachedProjectHeadStatus(project.path)]);
      sendJson(res, 200, { ...core, head });
      return;
    }
    const projectSchedules = url.pathname.match(/^\/api\/projects\/([a-z0-9][a-z0-9-]{0,62})\/schedules$/);
    if (projectSchedules) {
      const project = findProject(config, projectSchedules[1] || "");
      const schedules = ctx.schedules;
      if (!schedules) throw new HttpError(503, "定时任务不可用");
      if (method === "GET") {
        // timeZone 让前端把 local 预览按服务器时区计算，避免与浏览器时区不一致。
        sendJson(res, 200, {
          schedules: schedules.list(project.id),
          timeZone: resolveTimeZone("local"),
        });
        return;
      }
      if (method === "POST") {
        const body = asRecord(await readJson(req));
        const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
        const providerId = typeof body.providerId === "string" ? body.providerId.trim() : "";
        const provider = findProvider(ctx.settings.current, providerId);
        if (!provider) throw new HttpError(400, "先选择一套接口配置");
        const model = typeof body.model === "string" ? body.model.trim() : "";
        if (!provider.models.includes(model)) throw new HttpError(400, "模型不在这套配置里");
        const effort = body.effort === undefined ? ctx.settings.current.effort : body.effort;
        if (!isEffort(effort)) throw new HttpError(400, "effort 必须是 low、medium、high、xhigh 或 max");
        const intervalMinutes = body.intervalMinutes;
        if (intervalMinutes !== undefined && typeof intervalMinutes !== "number") {
          throw new HttpError(400, "间隔必须是数字");
        }
        const cron = body.cron;
        if (cron !== undefined && typeof cron !== "string") {
          throw new HttpError(400, "cron 必须是字符串");
        }
        // cron 优先于固定间隔；两者至少给一个。
        if (cron === undefined && intervalMinutes === undefined) {
          throw new HttpError(400, "需要间隔或 cron 表达式");
        }
        const cronTimezone = body.cronTimezone;
        if (cronTimezone !== undefined && typeof cronTimezone !== "string") {
          throw new HttpError(400, "时区必须是字符串");
        }
        const skipIfRunning = body.skipIfRunning;
        if (skipIfRunning !== undefined && typeof skipIfRunning !== "boolean") {
          throw new HttpError(400, "skipIfRunning 必须是布尔值");
        }
        const autoPauseAfter = body.autoPauseAfter;
        if (autoPauseAfter !== undefined && typeof autoPauseAfter !== "number") {
          throw new HttpError(400, "自动暂停次数必须是数字");
        }
        try {
          const schedule = schedules.create({
            projectId: project.id,
            prompt,
            providerId: provider.id,
            model,
            effort,
            ...(intervalMinutes === undefined ? {} : { intervalMinutes }),
            ...(cron === undefined ? {} : { cron }),
            ...(cronTimezone === undefined ? {} : { cronTimezone }),
            ...(skipIfRunning === undefined ? {} : { skipIfRunning }),
            ...(autoPauseAfter === undefined ? {} : { autoPauseAfter }),
          });
          sendJson(res, 201, { schedule });
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : "无法创建定时任务");
        }
        return;
      }
      throw new HttpError(405, "不支持的方法");
    }
    const projectSchedule = url.pathname.match(
      /^\/api\/projects\/([a-z0-9][a-z0-9-]{0,62})\/schedules\/([0-9a-f-]{36})(\/run)?$/i,
    );
    if (projectSchedule) {
      const project = findProject(config, projectSchedule[1] || "");
      const schedules = ctx.schedules;
      if (!schedules) throw new HttpError(503, "定时任务不可用");
      const id = (projectSchedule[2] || "").toLowerCase();
      const action = projectSchedule[3] || "";
      const existing = schedules.list(project.id).find((item) => item.id === id);
      if (!existing) throw new HttpError(404, "找不到定时任务");
      if (action === "/run") {
        if (method !== "POST") throw new HttpError(405, "不支持的方法");
        if (!ctx.scheduleRunner) throw new HttpError(503, "定时任务不可用");
        const result = await ctx.scheduleRunner.runNow(id);
        if (!result.ok) {
          const status = result.error === "找不到定时任务" ? 404 : result.error === "定时任务正在运行" ? 409 : 400;
          throw new HttpError(status, result.error || "运行失败");
        }
        sendJson(res, 200, result);
        return;
      }
      if (method === "PATCH") {
        const body = asRecord(await readJson(req));
        const patch: {
          enabled?: boolean;
          intervalMinutes?: number;
          prompt?: string;
          cron?: string | null;
          cronTimezone?: string;
          skipIfRunning?: boolean;
          autoPauseAfter?: number;
          webhookEnabled?: boolean;
          webhookIncludePayload?: boolean;
          rotateWebhookToken?: boolean;
        } = {};
        if (body.enabled !== undefined) patch.enabled = body.enabled as boolean;
        if (body.intervalMinutes !== undefined) patch.intervalMinutes = body.intervalMinutes as number;
        if (body.prompt !== undefined) patch.prompt = body.prompt as string;
        if (body.cron !== undefined) {
          if (body.cron !== null && typeof body.cron !== "string") {
            throw new HttpError(400, "cron 必须是字符串");
          }
          patch.cron = body.cron as string | null;
        }
        if (body.cronTimezone !== undefined) patch.cronTimezone = body.cronTimezone as string;
        if (body.skipIfRunning !== undefined) patch.skipIfRunning = body.skipIfRunning as boolean;
        if (body.autoPauseAfter !== undefined) patch.autoPauseAfter = body.autoPauseAfter as number;
        if (body.webhookEnabled !== undefined) patch.webhookEnabled = body.webhookEnabled as boolean;
        if (body.webhookIncludePayload !== undefined) {
          patch.webhookIncludePayload = body.webhookIncludePayload as boolean;
        }
        if (body.rotateWebhookToken !== undefined) {
          patch.rotateWebhookToken = body.rotateWebhookToken as boolean;
        }
        try {
          sendJson(res, 200, { schedule: schedules.update(id, patch) });
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : "无法更新定时任务");
        }
        return;
      }
      if (method === "DELETE") {
        schedules.remove(id);
        sendJson(res, 200, { ok: true });
        return;
      }
      throw new HttpError(405, "不支持的方法");
    }
    if (url.pathname === "/api/archive/batch/cancel") {
      if (method !== "POST") throw new HttpError(405, "不支持的方法");
      const batch = archiveBatches.cancel();
      if (!batch) throw new HttpError(404, "没有归档任务");
      sendJson(res, 200, { batch });
      return;
    }
    if (url.pathname === "/api/archive/batch") {
      if (method === "GET") {
        sendJson(res, 200, { batch: archiveBatches.get() });
        return;
      }
      if (method === "DELETE") {
        if (!archiveBatches.dismiss()) throw new HttpError(409, "归档任务还在进行中");
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method === "POST") {
        const body = asRecord(await readJson(req));
        const projectId = typeof body.projectId === "string" ? body.projectId.trim() : "";
        const project = findProject(config, projectId);
        if (!Array.isArray(body.ids)) throw new HttpError(400, "ids 必须是数组");
        if (body.ids.length > MAX_ARCHIVE_BATCH_IDS) {
          throw new HttpError(400, `一次最多${MAX_ARCHIVE_BATCH_IDS}个对话`);
        }
        const ids: string[] = [];
        const seen = new Set<string>();
        for (const raw of body.ids) {
          if (typeof raw !== "string" || !ID_RE.test(raw)) throw new HttpError(400, "对话 id 无效");
          const id = raw.toLowerCase();
          if (seen.has(id)) continue;
          seen.add(id);
          // 只能删除本项目自己的会话；数据损坏或请求伪造不能跨项目删。
          const session = store.get(id);
          if (session && session.projectId !== project.id) {
            throw new HttpError(400, "对话不属于这个项目");
          }
          ids.push(id);
        }
        if (ids.length === 0) throw new HttpError(400, "没有可归档的对话");
        if (ctx.runtime.isShuttingDown()) throw new HttpError(503, "服务正在退出");
        try {
          const batch = archiveBatches.start({
            projectId: project.id,
            archiveEnabled: ctx.archive?.enabled === true,
            ids,
          });
          sendJson(res, 202, { batch });
        } catch (error) {
          if (error instanceof ArchiveBatchBusyError) throw new HttpError(409, error.message);
          throw error;
        }
        return;
      }
      throw new HttpError(405, "不支持的方法");
    }
    if (url.pathname === "/api/archive/status") {
      if (method !== "GET") throw new HttpError(405, "不支持的方法");
      if (!ctx.archive) {
        sendJson(res, 200, { archive: { enabled: false } });
        return;
      }
      const status = await ctx.archive.status();
      // 保留天数以设置页为准（首次启动时继承部署配置），归档目录同样在设置页管理。
      sendJson(res, 200, {
        archive: {
          ...status,
          retentionDays: ctx.settings.current.archiveRetentionDays ?? status.retentionDays,
        },
      });
      return;
    }
    if (url.pathname === "/api/archive/sessions") {
      if (method !== "GET") throw new HttpError(405, "不支持的方法");
      if (!ctx.archive?.enabled) {
        sendJson(res, 200, { enabled: false, sessions: [] });
        return;
      }
      const projectId = url.searchParams.get("projectId") || undefined;
      const sessions = (await ctx.archive.list(projectId))
        // local 告诉前端本机是否还有同名会话：恢复/清理的按钮要看它。
        .map((entry) => ({ ...entry, local: Boolean(store.get(entry.id)) }))
        // 到期前会做快照；还在 SSD 上的会话默认不必重复显示在归档列表里。
        // 但手动删除时冷备已完成、本机清理失败（pendingDelete）的条目必须
        // 露出来，否则用户既删不掉会话、也看不到归档，只能手工修磁盘。
        .filter((entry) => !entry.local || entry.pendingDelete === true);
      sendJson(res, 200, { enabled: true, sessions });
      return;
    }
    const archiveSession = url.pathname.match(/^\/api\/archive\/sessions\/([^/]+)(\/restore)?$/);
    if (archiveSession) {
      if (!ctx.archive?.enabled) throw new HttpError(503, "未配置归档目录");
      const id = (archiveSession[1] || "").toLowerCase();
      if (!ID_RE.test(id)) throw new HttpError(400, "对话 id 无效");
      const action = archiveSession[2] || "";
      if (!action && method === "GET") {
        try {
          sendJson(res, 200, await ctx.archive.detail(id));
        } catch (error) {
          throw archiveHttpError(error, "找不到归档");
        }
        return;
      }
      if (!action && method === "DELETE") {
        if (!tryLockSession(id)) throw new HttpError(409, "对话正在归档或清理，请稍后再试");
        try {
          const removed = await ctx.archive.remove(id);
          if (!removed) throw new HttpError(404, "找不到归档");
          sendJson(res, 200, { ok: true });
        } finally {
          unlockSession(id);
        }
        return;
      }
      if (action === "/restore" && method === "POST") {
        if (!tryLockSession(id)) throw new HttpError(409, "对话正在归档或清理，请稍后再试");
        try {
          const meta = await ctx.archive.meta(id);
          if (!meta) throw new HttpError(404, "找不到归档");
          const project = config.projects.find((item) => item.id === meta.projectId);
          if (!project) throw new HttpError(409, "归档所属项目已不在配置里");
          if (ctx.store.get(id)) throw new HttpError(409, "同名对话还在，先归档它或等它过期");
          const info = await describeProject(project);
          if (!info.available) throw new HttpError(409, "归档所属项目目录不存在");
          // 恢复路径只从当前配置推导，绝不使用归档 JSON 里的 cwd/projectPath。
          const cwd = info.git
            ? path.join(config.dataDir, "worktrees", project.id, id)
            : info.isolated
              ? path.join(project.path, id)
              : project.path;
          try {
            await ctx.archive.restore(id, {
              projectId: project.id,
              projectPath: project.path,
              cwd,
              git: info.git,
              branch: info.git ? sessionBranch(id) : undefined,
            });
          } catch (error) {
            throw archiveHttpError(error, "无法恢复归档");
          }
          const session = ctx.store.loadFromDisk(id);
          if (!session) throw new HttpError(500, "恢复后无法重新载入对话");
          sendJson(res, 200, { session: withQueue(ctx.store.summary(id, true)) });
        } finally {
          unlockSession(id);
        }
        return;
      }
      throw new HttpError(405, "不支持的方法");
    }
    if (url.pathname.startsWith("/api/archive/sessions/")) {
      throw new HttpError(404, "没有这个接口");
    }
    if (url.pathname === "/api/archive/sweep") {
      if (method !== "POST") throw new HttpError(405, "不支持的方法");
      if (!ctx.sweeper || !ctx.archive?.enabled) throw new HttpError(503, "未配置归档目录");
      void ctx.sweeper.run().catch((error) => {
        console.error("[archive] 手动整理失败:", error);
      });
      sendJson(res, 202, { ok: true, sweeping: true });
      return;
    }
    const imagePath = url.pathname.match(/^\/api\/sessions\/([^/]+)\/images\/([^/]+)$/);
    if (imagePath && method === "GET") {
      const session = requireSession(store, imagePath[1] || "");
      const image = findImage(session, imagePath[2] || "");
      if (!image) throw new HttpError(404, "找不到图片");
      const file = imageFilePath(config.dataDir, session.id, image);
      if (!file || !fs.existsSync(file)) throw new HttpError(404, "找不到图片");
      sendImage(res, file, image.mediaType);
      return;
    }
    /* 排队消息：GET 取完整正文用于编辑，PATCH 改写，POST .../send 提前发送，
       DELETE 从队列和对话记录里一起删除。promptId 是运行时生成的 id。 */
    const queuePath = url.pathname.match(/^\/api\/sessions\/([^/]+)\/queue\/([^/]+)(\/send)?$/);
    if (queuePath) {
      const id = queuePath[1] || "";
      const promptId = queuePath[2] || "";
      const promoting = queuePath[3] === "/send";
      if (!ID_RE.test(id)) throw new HttpError(400, "对话 id 无效");
      if (typeof runtime.promptEntry !== "function" || typeof runtime.cancelPrompt !== "function") {
        throw new HttpError(503, "排队消息操作不可用");
      }
      if (method === "GET" && !promoting) {
        requireSession(store, id);
        const entry = runtime.promptEntry(id, promptId);
        if (!entry) throw new HttpError(404, "这条消息已经开始执行");
        sendJson(res, 200, {
          entry: {
            id: entry.id,
            text: entry.text,
            images: entry.images.length,
            createdAt: entry.createdAt,
          },
        });
        return;
      }
      if (method === "PATCH" && !promoting) {
        requireWritableSession(store, id);
        const body = asRecord(await readJson(req));
        const text = typeof body.text === "string" ? body.text.trim() : "";
        if (!text) throw new HttpError(400, "消息内容不能为空");
        if (text.length > 160_000) throw new HttpError(400, "内容过长");
        if (typeof runtime.editPrompt !== "function" || !runtime.editPrompt(id, promptId, text)) {
          throw new HttpError(404, "这条消息已经开始执行，无法编辑");
        }
        const entry = runtime.promptEntry(id, promptId);
        if (entry?.uuid) store.editUserMessage(id, entry.uuid, text);
        sendJson(res, 200, { session: withQueue(store.summary(id, true)) });
        return;
      }
      if (method === "POST" && promoting) {
        requireWritableSession(store, id);
        if (typeof runtime.promotePrompt !== "function" || !runtime.promotePrompt(id, promptId)) {
          throw new HttpError(404, "这条消息已经开始执行，无法提前发送");
        }
        sendJson(res, 200, { session: withQueue(store.summary(id, true)) });
        return;
      }
      if (method === "DELETE" && !promoting) {
        requireWritableSession(store, id);
        const entry = runtime.promptEntry(id, promptId);
        if (!entry) throw new HttpError(404, "这条消息已经开始执行，无法删除");
        if (!runtime.cancelPrompt(id, promptId)) {
          throw new HttpError(404, "这条消息已经开始执行，无法删除");
        }
        // 排队消息还没发给 agent，删除时要连对话记录一起移除，否则会留下一句
        // 永远不会执行的用户消息。
        if (entry.uuid) store.removeUserMessage(id, entry.uuid);
        sendJson(res, 200, { session: withQueue(store.summary(id, true)) });
        return;
      }
      throw new HttpError(405, "不支持的方法");
    }
    const gitPath = url.pathname.match(/^\/api\/sessions\/([^/]+)\/git$/);
    if (gitPath) {
      const id = gitPath[1] || "";
      if (!ID_RE.test(id)) throw new HttpError(400, "对话 id 无效");
      const session = requireWritableSession(store, id);
      if (!session.git) throw new HttpError(400, "这个目录不是 git 仓库");
      if (method === "GET") {
        sendJson(res, 200, await gitStatus(session.cwd));
        return;
      }
      if (method !== "POST") throw new HttpError(405, "不支持的方法");
      // agent 正在跑的时候提交容易和它抢工作区；等这一轮结束再操作。
      if (session.phase === "queued" || session.phase === "running" || session.phase === "needs_input") {
        throw new HttpError(409, "对话进行中，完成后再提交或推送");
      }
      const body = asRecord(await readJson(req));
      const action = body.action;
      if (action !== "commit" && action !== "commit-push" && action !== "push") {
        throw new HttpError(400, "action 必须是 commit、commit-push 或 push");
      }
      const message = typeof body.message === "string" ? body.message : "";
      if (action !== "push" && !message.trim()) throw new HttpError(400, "提交信息不能为空");
      try {
        // 与创建 PR/MR 共用同一把锁，避免两个流程同时抢工作区或分支。
        sendJson(res, 200, await withGitAction(id, () => commitAndPush(session.cwd, {
          message: action === "push" ? "" : message,
          push: action !== "commit",
        })));
      } catch (error) {
        if (error instanceof GitActionBusyError) throw new HttpError(409, error.message);
        throw new HttpError(400, error instanceof Error ? error.message : "git 操作失败");
      }
      return;
    }
    // 详情页 Diff 栏的落地状态胶囊：是否提交 / 合入 main / 推送 / 部署。
    const landingPath = url.pathname.match(/^\/api\/sessions\/([^/]+)\/landing$/);
    if (landingPath) {
      if (method !== "GET") throw new HttpError(405, "不支持的方法");
      const id = landingPath[1] || "";
      if (!ID_RE.test(id)) throw new HttpError(400, "对话 id 无效");
      const session = requireSession(store, id);
      if (!session.git) {
        sendJson(res, 200, {
          git: false,
          branch: null,
          base: null,
          originBase: null,
          dirty: null,
          untouched: null,
          merged: null,
          pushed: null,
          deployed: null,
        });
        return;
      }
      const projectPath = session.projectPath || session.cwd;
      sendJson(res, 200, await sessionLandingStatus({
        projectPath,
        cwd: session.cwd,
        branch: session.branch,
        deployedHead: primaryDeployment(config, projectPath),
      }));
      return;
    }
    // 后台任务：/tasks/:taskId/output、/tasks/:taskId/stop、/tasks/background。
    // 放在 sessionPath 之前，避免 /tasks 被当成会话子动作。
    const taskPath = url.pathname.match(
      /^\/api\/sessions\/([^/]+)\/tasks(?:\/([^/]+))?(?:\/(output|stop))?$/,
    );
    if (taskPath) {
      // session id 不解码，和 sessionPath/images/queue/git 路由保持一致。
      const id = taskPath[1] || "";
      if (!ID_RE.test(id)) throw new HttpError(400, "对话 id 无效");
      const rawSegment = taskPath[2] === undefined ? "" : taskPath[2];
      const action = taskPath[3] || "";
      if (action === "output" || action === "stop") {
        // 方法不匹配优先 404，此时不校验也不解码 taskId。
        if (action === "output" ? method !== "GET" : method !== "POST") {
          throw new HttpError(404, "没有这个接口");
        }
        const segment = decodeTaskId(rawSegment);
        if (!segment) throw new HttpError(404, "没有这个接口");
        if (segment.length > 200) throw new HttpError(400, "任务 id 过长");
        if (action === "output") {
          requireSession(store, id);
          let result;
          try {
            result = await runtime.taskOutput(id, segment);
          } catch (error) {
            throw new HttpError(409, error instanceof Error ? error.message : "读取后台任务输出失败");
          }
          sendJson(res, 200, {
            output: result.output,
            totalBytes: result.totalBytes,
            truncated: result.truncated,
          });
          return;
        }
        requireWritableSession(store, id);
        try {
          await runtime.stopTask(id, segment);
        } catch (error) {
          throw new HttpError(409, error instanceof Error ? error.message : "停止后台任务失败");
        }
        sendJson(res, 200, { ok: true });
        return;
      }
      // `/tasks/background`：把前台任务转到后台运行（这里不是 taskId，不解码）。
      if (rawSegment === "background") {
        if (method !== "POST") throw new HttpError(404, "没有这个接口");
        requireWritableSession(store, id);
        const body = asRecord(await readJson(req));
        const toolUseId = typeof body.toolUseId === "string" ? body.toolUseId.trim() : "";
        if (!toolUseId) throw new HttpError(400, "缺少 toolUseId");
        if (toolUseId.length > 200) throw new HttpError(400, "toolUseId 过长");
        let backgrounded: boolean;
        try {
          backgrounded = await runtime.backgroundTask(id, toolUseId);
        } catch (error) {
          throw new HttpError(409, error instanceof Error ? error.message : "转后台失败");
        }
        sendJson(res, 200, { ok: true, backgrounded: backgrounded === true });
        return;
      }
      throw new HttpError(404, "没有这个接口");
    }
    // `/tasks` 命名下所有未识别形态（裸 /tasks、多余段、未知动作等）都必须是
    // JSON 404，不能落到静态回退返回 index.html。
    if (/^\/api\/sessions\/[^/]+\/tasks(?:\/|$)/.test(url.pathname)) {
      throw new HttpError(404, "没有这个接口");
    }
    // 子任务详情：读取 SDK 写在磁盘上的 sidechain transcript（只读尾部）。
    const subagentPath = url.pathname.match(
      /^\/api\/sessions\/([^/]+)\/subagents\/([^/]+)$/,
    );
    if (subagentPath) {
      if (method !== "GET") throw new HttpError(404, "没有这个接口");
      const id = subagentPath[1] || "";
      if (!ID_RE.test(id)) throw new HttpError(400, "对话 id 无效");
      const taskId = subagentPath[2] || "";
      // 非法 id 按不存在的接口处理，同时避免它被拼进文件路径。
      if (!SUBAGENT_TASK_ID_RE.test(taskId)) throw new HttpError(404, "没有这个接口");
      requireSession(store, id);
      let transcript;
      try {
        transcript = await readSubagentTranscript(id, taskId, options.sdkConfigDir);
      } catch (error) {
        throw new HttpError(409, error instanceof Error ? error.message : "读取子任务记录失败");
      }
      if (!transcript) throw new HttpError(404, "找不到这个子任务的记录");
      sendJson(res, 200, transcript);
      return;
    }
    if (/^\/api\/sessions\/[^/]+\/subagents(?:\/|$)/.test(url.pathname)) {
      throw new HttpError(404, "没有这个接口");
    }
    // 回滚/分叉必须在通用会话路由之前匹配，否则会被当成未知子路径落到静态回退。
    const rewindPath = url.pathname.match(/^\/api\/sessions\/([^/]+)\/rewind$/);
    if (rewindPath) {
      const id = rewindPath[1] || "";
      if (!ID_RE.test(id)) throw new HttpError(400, "对话 id 无效");
      if (method !== "POST") throw new HttpError(405, "方法不被允许");
      const body = asRecord(await readJson(req));
      const result = await rewindSession(id, body, ctx);
      sendJson(res, 200, {
        session: withQueue(store.summary(id, true)),
        prompt: result.prompt,
      });
      return;
    }
    const forkPath = url.pathname.match(/^\/api\/sessions\/([^/]+)\/fork$/);
    if (forkPath) {
      const id = forkPath[1] || "";
      if (!ID_RE.test(id)) throw new HttpError(400, "对话 id 无效");
      if (method !== "POST") throw new HttpError(405, "方法不被允许");
      const body = asRecord(await readJson(req));
      const newId = await forkSession(id, body, ctx);
      sendJson(res, 201, { session: withQueue(store.summary(newId, true)) });
      return;
    }
    // 未识别的 rewind/fork 形态（多余段等）也必须是 JSON 404。
    if (/^\/api\/sessions\/[^/]+\/(?:rewind|fork)(?:\/|$)/.test(url.pathname)) {
      throw new HttpError(404, "没有这个接口");
    }
    // 多模型讨论：保存参与者并开始一轮讨论。
    const discussionStart = url.pathname.match(/^\/api\/sessions\/([^/]+)\/discussion\/start$/);
    if (discussionStart) {
      const id = discussionStart[1] || "";
      if (!ID_RE.test(id)) throw new HttpError(400, "对话 id 无效");
      if (method !== "POST") throw new HttpError(405, "方法不被允许");
      requireWritableSession(store, id);
      requireNotBusy(id);
      const body = asRecord(await readJson(req));
      // 读请求体是异步的，期间归档/删除可能已经拿走会话锁；写入/启动前再同步检查一次。
      requireNotBusy(id);
      const participants = readDiscussionParticipants(body.participants, ctx.settings.current);
      // 整个异步 startDiscussion（含释放空闲进程）期间占位会话锁，避免启动到一半被归档/删除。
      if (!tryLockSession(id)) throw new HttpError(409, "对话正在归档或清理，请稍后再试");
      try {
        const session = store.require(id);
        if (runtime.isDiscussing(id)) throw new HttpError(409, "讨论已经在进行中");
        if (
          session.phase === "running"
          || session.phase === "needs_input"
          || session.turnActive
        ) {
          throw new HttpError(409, "对话正在运行，等这一轮结束再开始讨论");
        }
        // 讨论可以随时开始：普通会话也允许直接发起，主题取最后一条用户消息
        // （或进入讨论模式时记下的第一条消息）。发送区选的模式决定是否并行。
        const requested = readWorkflow(body.workflow);
        const strategy = requested === "dis-prl"
          || (!requested && (session.workflow?.skill === "dis-prl" || session.discussion?.strategy === "parallel"))
          ? "parallel"
          : "flat";
        // 轮数校验失败是 400，不能被下面的「无法开始讨论」统一改成 409。
        const maxRounds = readDiscussionRounds(body.maxRounds);
        try {
          await runtime.startDiscussion(id, participants, strategy, maxRounds);
        } catch (error) {
          throw new HttpError(409, error instanceof Error ? error.message : "无法开始讨论");
        }
        sendJson(res, 200, { session: withQueue(store.summary(id, true)) });
      } finally {
        unlockSession(id);
      }
      return;
    }
    if (/^\/api\/sessions\/[^/]+\/discussion(?:\/|$)/.test(url.pathname)) {
      throw new HttpError(404, "没有这个接口");
    }
    // prl-role 角色团队：保存四角色配置并开始串行运行。
    const roleStart = url.pathname.match(/^\/api\/sessions\/([^/]+)\/role-run\/start$/);
    if (roleStart) {
      const id = roleStart[1] || "";
      if (!ID_RE.test(id)) throw new HttpError(400, "对话 id 无效");
      if (method !== "POST") throw new HttpError(405, "方法不被允许");
      requireWritableSession(store, id);
      requireNotBusy(id);
      const body = asRecord(await readJson(req));
      // 读请求体是异步的，期间归档/删除可能已经拿走会话锁；写入/启动前再同步检查一次。
      requireNotBusy(id);
      let team;
      try {
        team = readRoleTeam(body.team, ctx.settings.current.providers);
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : "角色团队配置无效");
      }
      // 整个异步 startRoleRun（含释放空闲进程）期间占位会话锁，避免启动到一半被归档/删除。
      if (!tryLockSession(id)) throw new HttpError(409, "对话正在归档或清理，请稍后再试");
      try {
        const session = store.require(id);
        // 只认当前轮显式处于 prl-role 的会话：roleRun 已完成但用户已切到普通/
        // plan/ser 时不能再启动整支角色团队去改代码。
        if (session.workflow?.skill !== "prl-role") {
          throw new HttpError(409, "这个对话不是角色团队模式");
        }
        if (
          runtime.isRoleRunning(id)
          || session.roleRun?.phase === "running"
          || session.turnActive
        ) {
          throw new HttpError(409, "角色团队已经在进行中");
        }
        try {
          await runtime.startRoleRun(id, team, MAX_ROLE_ROUNDS);
        } catch (error) {
          throw new HttpError(409, error instanceof Error ? error.message : "无法开始角色团队");
        }
        sendJson(res, 200, { session: withQueue(store.summary(id, true)) });
      } finally {
        unlockSession(id);
      }
      return;
    }
    if (/^\/api\/sessions\/[^/]+\/role-run(?:\/|$)/.test(url.pathname)) {
      throw new HttpError(404, "没有这个接口");
    }
    const sessionPath = url.pathname.match(/^\/api\/sessions\/([^/]+)(\/messages|\/answer|\/stop|\/diff)?$/);
    if (sessionPath) {
      const id = sessionPath[1] || "";
      if (!ID_RE.test(id)) throw new HttpError(400, "对话 id 无效");
      const action = sessionPath[2] || "";
      if (!action && method === "GET") {
        requireSession(store, id);
        // 和详情 SSE 一样：先补回滚截断点，再返回带 rewindable 的消息。
        await ctx.runtime.repairForkPoints(id);
        sendJson(res, 200, { session: withQueue(store.summary(id, true)) });
        return;
      }
      if (!action && method === "PATCH") {
        const session = requireWritableSession(store, id);
        const body = asRecord(await readJson(req));
        try {
          // 先校验全部字段，再统一提交；任一字段非法时不能留下半截更新。
          const title = body.title;
          if (title !== undefined && (typeof title !== "string" || !title.trim())) {
            throw new HttpError(400, "标题不能为空");
          }
          const pinned = body.pinned;
          if (pinned !== undefined && typeof pinned !== "boolean") {
            throw new HttpError(400, "pinned 必须是布尔值");
          }

          let runConfig: { providerId: string; providerName: string; model: string; effort: Effort } | undefined;
          if (body.providerId !== undefined || body.model !== undefined || body.effort !== undefined) {
            const providerId = body.providerId === undefined ? session.providerId : body.providerId;
            if (typeof providerId !== "string") throw new HttpError(400, "providerId 必须是字符串");
            const provider = findProvider(ctx.settings.current, providerId);
            if (!provider) throw new HttpError(400, "接口配置不存在");
            const model = body.model === undefined ? session.model : body.model;
            if (typeof model !== "string" || !provider.models.includes(model)) {
              throw new HttpError(400, "模型不在这套配置里");
            }
            const effort = body.effort === undefined ? session.effort : body.effort;
            if (!isEffort(effort)) throw new HttpError(400, "effort 必须是 low、medium、high、xhigh 或 max");
            runConfig = { providerId: provider.id, providerName: provider.name, model, effort };
          }

          // 执行模型：null 表示清除，省略表示不变。允许暂时不满足「纯文本主模型
          // 必须有执行模型」——配置切换是分步的，真正发消息时再校验。
          const executor = readExecutor(
            body.executor,
            ctx.settings.current,
            !envFlag("QUBIUS_FAKE_AGENT"),
          );
          const reviewLevel = readReviewLevel(body.reviewLevel);

          // 校验通过后再提交；store 的更新方法本身也会再校验一次。
          let updated = session;
          if (title !== undefined || pinned !== undefined) {
            updated = store.updateMeta(id, {
              title: title === undefined ? undefined : title as string,
              pinned: pinned === undefined ? undefined : pinned as boolean,
            });
          }
          if (runConfig) updated = store.updateRunConfig(id, runConfig);
          if (executor !== undefined) updated = store.updateExecutor(id, executor);
          if (reviewLevel !== undefined) updated = store.updateReviewLevel(id, reviewLevel);
          if (updated === session) throw new HttpError(400, "没有可更新的字段");
          sendJson(res, 200, { session: withQueue(store.summary(id, true)) });
          return;
        } catch (error) {
          if (error instanceof HttpError) throw error;
          throw new HttpError(400, error instanceof Error ? error.message : "更新失败");
        }
      }
      if (!action && method === "DELETE") {
        await deleteSession(id, ctx);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (action === "/messages" && method === "GET") {
        // 历史分页：before 是完整数组的排他上界，返回 [start, before) 的一页。
        const session = requireSession(store, id);
        const count = session.messages.length;
        const beforeRaw = url.searchParams.get("before");
        let before = count;
        if (beforeRaw !== null) {
          before = parsePageIndex(beforeRaw, "before");
        }
        before = Math.max(0, Math.min(before, count));
        const limitRaw = url.searchParams.get("limit");
        const historyPage = currentLimits().historyPage;
        const limit = Math.min(500, Math.max(1, limitRaw === null ? historyPage : parsePageIndex(limitRaw, "limit")));
        const start = Math.max(0, before - limit);
        const slice = store.detailSlice(id, start, before);
        if (!slice) throw new HttpError(404, "找不到对话");
        sendJson(res, 200, { start, messageCount: slice.messageCount, messages: slice.messages });
        return;
      }
      if (action === "/messages" && method === "POST") {
        requireWritableSession(store, id);
        const body = await readJson(req);
        const input = readPrompt(body);
        // 读请求体期间 sweeper 可能刚好开始归档/删除，写前再同步检查一次。
        requireNotBusy(id);
        // discuss 不经过 SDK 队列：消息先落库，再由 runtime 依次调用各个模型。
        const skill = input.workflow ?? detectWorkflowSkill(input.text) ?? undefined;
        if (skill === "discuss" || skill === "dis-prl") {
          const current = store.require(id);
          // 讨论进行中、还有排队消息或运行中的后台任务时不能改写主题进入配置：
          // 否则会和正在跑的讨论/任务打架，或者点「开始」时被后台任务挡住。
          if (
            runtime.isDiscussing(id)
            || current.phase === "running"
            || current.phase === "needs_input"
            || current.phase === "queued"
            || current.turnActive
            || current.queued
            || current.backgroundTasks?.some((item) => item.status === "running")
          ) {
            throw new HttpError(409, "讨论进行中、有排队消息或后台任务仍在运行，等结束后再发消息");
          }
          const images = saveImages(config.dataDir, id, input.images);
          // 讨论的触发消息不经过 SDK 队列：直接补回滚截断点，气泡才能重发。
          store.addLocalUserMessage(id, input.text, images);
          // 发送只定主题并进入配置阶段；模型调用由用户点「开始讨论」触发，
          // 这样切到讨论模式后可以随时决定什么时候开始。
          store.prepareDiscussion(id, undefined, skill);
          sendJson(res, 200, { session: withQueue(store.summary(id, true)) });
          return;
        }
        // prl-role 也不经过 SDK 队列：消息先落库，由用户在前端确认四角色后开始。
        if (skill === "prl-role") {
          const current = store.require(id);
          // 还有排队中的普通消息或运行中的后台任务时不能切到 setup：
          // 否则前端弹出配置框后点「开始」会被 roleRunBlockedBy 永远 409。
          if (
            runtime.isRoleRunning(id)
            || current.phase === "running"
            || current.phase === "needs_input"
            || current.phase === "queued"
            || current.turnActive
            || current.queued
            || current.backgroundTasks?.some((item) => item.status === "running")
          ) {
            throw new HttpError(409, "角色团队进行中、有排队消息或后台任务仍在运行，等结束后再发消息");
          }
          const images = saveImages(config.dataDir, id, input.images);
          // 角色团队的触发消息同样不经过 SDK 队列：补上回滚截断点。
          store.addLocalUserMessage(id, input.text, images);
          store.prepareRoleRun(id, current.roleRun?.team);
          sendJson(res, 200, { session: withQueue(store.summary(id, true)) });
          return;
        }
        // 先检查上限再写用户消息；否则消息进了对话却排不到执行。
        const check = runtime.canSubmit(id);
        if (!check.ok) throw new HttpError(check.status, check.error);
        const images = saveImages(config.dataDir, id, input.images);
        // 每条用户消息都带一个 uuid：SDK 会把它作为 transcript 的 chain uuid，
        // 回滚/分叉依赖它。
        const sdkUuid = randomUUID();
        // 没有活跃 query 时，立即把工作流写进 summary，前端不必等 agent 消费
        // prompt。已有 live query 时让 submit 先走配置重启判断，工作流仍由
        // runtime 在 prompt 被消费/轮末时切换。
        if (!runtime.isActive(id)) store.previewWorkflow(id, input.workflow, input.text);
        // 记录由 runtime 统一写入：排队中的消息带内部标记，固定排在正在运行
        // 那一轮的输出之后，而不是插在发送位置。
        runtime.submit(id, toRuntimePrompt(input, sdkUuid, images), { interject: input.interject });
        sendJson(res, 200, { session: withQueue(store.summary(id, true)) });
        return;
      }
      if (action === "/answer" && method === "POST") {
        requireWritableSession(store, id);
        const body = await readJson(req);
        requireNotBusy(id);
        const approval = readApproval(body);
        const requestId = body && typeof body === "object" && typeof (body as { requestId?: unknown }).requestId === "string"
          ? (body as { requestId: string }).requestId
          : "";
        if (!requestId) throw new HttpError(400, "缺少 requestId");
        try {
          runtime.answer(id, requestId, approval);
        } catch (error) {
          throw new HttpError(409, error instanceof Error ? error.message : "没有等待中的确认");
        }
        sendJson(res, 200, { session: withQueue(store.summary(id, true)) });
        return;
      }
      if (action === "/stop" && method === "POST") {
        requireWritableSession(store, id);
        /* 消息操作（回滚/编辑重发/分叉）会先停止当前轮。排队消息可能来自
           不经过 store 的入口（例如 PR 自动跟进），前端快照未必知道；这里
           在同步阶段最后核对一次运行时队列，避免停止把它一起丢掉。 */
        if (url.searchParams.get("requireEmptyQueue") === "1") {
          const queued = typeof runtime.queueSnapshot === "function" ? runtime.queueSnapshot(id) : [];
          if (queued.length > 0) {
            throw new HttpError(409, "还有排队中的消息，停止会丢弃它们；先等它们执行完或删除后再操作");
          }
        }
        await runtime.stop(id);
        // 停止期间可能被并发 DELETE 移除。
        if (!store.get(id)) throw new HttpError(404, "找不到对话");
        sendJson(res, 200, { session: withQueue(store.summary(id, true)) });
        return;
      }
      if (action === "/diff" && method === "GET") {
        // 只读，不受归档/删除期间的 busy 锁影响。
        const session = requireSession(store, id);
        const diff = await diffSummary(session.cwd, session.git);
        sendJson(res, 200, diff);
        return;
      }
    }
    // 独立功能路由（diff 行级评论、PR/MR）各自处理自己的路径；返回 null
    // 表示没匹配到，继续走静态资源或 404。
    const feature = await handleFeatureRoutes({
      req,
      res,
      url,
      method,
      config,
      store,
      runtime,
      settings: ctx.settings,
      batchWatches: ctx.batchWatches,
      schedules: ctx.schedules,
      inbox: ctx.inbox,
      agents: ctx.agents,
      projectContexts: ctx.projectContexts,
      // PR/MR 自动跟进 mode=new：复用正常建会话流程（含 worktree、首条消息）。
      createFollowUpSession: async (input) => {
        const project = findProject(config, input.projectId);
        const created = await createSession(project, {
          prompt: input.prompt,
          title: input.title,
          providerId: input.providerId,
          model: input.model,
          effort: input.effort,
        }, ctx);
        return { id: created.id };
      },
      readJson,
      sendJson,
    });
    if (feature) {
      sendJson(res, feature.status, feature.body);
      return;
    }
    // 未识别的 API 必须返回 JSON 404，不能落到静态回退把 index.html 当成
    // 成功响应（例如已经移除的 /api/config/token）。
    if (isApiPath(url.pathname)) throw new HttpError(404, "没有这个接口");
    if (method === "GET") {
      await serveStatic(req, res, webDist, url.pathname);
      return;
    }
    throw new HttpError(404, "没有这个接口");
  }
}

export async function createSession(
  project: ProjectConfig,
  body: unknown,
  ctx: {
    config: AppConfig;
    store: Store;
    runtime: Runtime;
    settings: { current: StoredSettings };
    agents?: AgentStore;
  },
  options: {
    /** 在 worktree 建好后、会话落库前应用这段 diff；失败则回滚工作区。 */
    applyDiff?: string;
  } = {},
) {
  const info = await describeProject(project);
  if (!info.available) throw new HttpError(400, "项目目录不存在");
  // 应用 diff 依赖 git worktree：只有 git 项目才有可写的工作区。
  if (options.applyDiff !== undefined && !info.git) {
    throw new HttpError(400, "应用 diff 需要 git 项目");
  }
  const input = readPrompt(body);
  let prompt = input.text;
  const record = asRecord(body);
  // agent 档案：先校验存在，再把它的默认配置当作「请求没给时」的回退值。
  if (record.agentId !== undefined && record.agentId !== null && typeof record.agentId !== "string") {
    throw new HttpError(400, "agentId 必须是字符串");
  }
  const agentId = typeof record.agentId === "string" ? record.agentId.trim() : "";
  const agent = agentId ? ctx.agents?.get(agentId) : undefined;
  if (agentId && !agent) throw new HttpError(400, "找不到所选的 agent");
  const requestedProviderId = typeof record.providerId === "string" ? record.providerId.trim() : "";
  const requestedModel = typeof record.model === "string" ? record.model.trim() : "";
  const effort = record.effort === undefined
    ? (agent?.effort ?? ctx.settings.current.effort)
    : record.effort;
  if (!isEffort(effort)) throw new HttpError(400, "effort 必须是 low、medium、high、xhigh 或 max");
  const providerId = requestedProviderId || agent?.providerId || "";
  const provider = findProvider(ctx.settings.current, providerId);
  if (!provider) throw new HttpError(400, "先选择一套接口配置");
  // agent 的默认模型只对它自己的接口有意义；请求换了接口就不能套用。
  const model = requestedModel || (providerId === agent?.providerId ? agent?.model ?? "" : "");
  if (!provider.models.includes(model)) throw new HttpError(400, "模型不在这套配置里");
  // 执行模型可选；不选时由主模型自己执行。
  const executor = readExecutor(
    record.executor,
    ctx.settings.current,
    !envFlag("QUBIUS_FAKE_AGENT"),
  );
  const reviewLevel = readReviewLevel(record.reviewLevel);
  const fake = envFlag("QUBIUS_FAKE_AGENT");
  // 实际运行工具循环的是执行模型；主模型只做纯文本规划时，不要求它有 API key。
  const executionProvider = executor
    ? findProvider(ctx.settings.current, executor.providerId)
    : provider;
  // agy / cursor / 通用 CLI 走本机 CLI 登录，API key 可选；其它接口仍然要求密钥。
  if (
    !fake
    && executionProvider !== undefined
    && !isLocalCliProviderKind(providerKind(executionProvider))
    && !isLocalProviderKind(providerKind(executionProvider))
    && !executionProvider.apiKey.trim()
  ) {
    throw new HttpError(400, "这套配置还没有 API key");
  }
  // 主模型规划也要走它自己的接口，同样需要 API key（本机 CLI / 本地模型除外）。
  if (
    !fake
    && !isLocalCliProviderKind(providerKind(provider))
    && !isLocalProviderKind(providerKind(provider))
    && !provider.apiKey.trim()
  ) {
    throw new HttpError(400, "主模型这套配置还没有 API key");
  }
  // 隔离项目每个对话有独立目录，多个对话可以同时进行。
  if (!info.git && !info.isolated) {
    const busy = ctx.store.list(project.id).some((session) =>
      session.phase === "queued" || session.phase === "running" || session.phase === "needs_input"
    );
    if (busy) throw new HttpError(409, "非 git 项目同时只能有一个进行中的对话");
  }
  const id = randomUUID();
  let cwd = project.path;
  let branch: string | undefined;
  if (info.git) {
    try {
      const created = await createWorktree({
        projectPath: project.path,
        projectId: project.id,
        sessionId: id,
        dataDir: ctx.config.dataDir,
      });
      cwd = created.cwd;
      branch = created.branch;
    } catch (error) {
      throw new HttpError(500, error instanceof Error ? error.message : "无法创建 worktree");
    }
  } else if (info.isolated) {
    cwd = path.join(project.path, id);
    try {
      fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new HttpError(500, error instanceof Error ? error.message : "无法创建对话目录");
    }
  }
  // 创建目录/ worktree 可能耗时；如果此时开始退出，回滚并拒绝。
  const discardWorkspace = async () => {
    if (info.git) {
      await removeWorktree(project.path, cwd, branch, { sessionId: id }).catch(() => undefined);
    } else if (info.isolated) {
      try {
        fs.rmSync(cwd, { recursive: true, force: true });
      } catch {
        // 尽力清理；进程退出时不再阻塞。
      }
    }
  };
  if (ctx.runtime.isShuttingDown()) {
    await discardWorkspace();
    throw new HttpError(503, "服务正在退出");
  }
  // 新 worktree 是干净 checkout：复制 .env 等 gitignored 文件、链接共享目录、
  // 执行项目配置的 setup。失败时不留下半成品 worktree。
  if (info.git) {
    try {
      const prep = await prepareWorktree({ project, worktreePath: cwd });
      for (const warning of prep.warnings) console.warn(`[worktree] ${warning}`);
    } catch (error) {
      await discardWorkspace();
      throw new HttpError(
        500,
        `worktree 准备失败：${error instanceof Error ? error.message : "未知错误"}`,
      );
    }
  }
  // 应用 diff 必须在会话落库、agent 启动之前完成：agent 一启动就应该看到
  // 已经写入工作区的改动。补丁无法应用时连同新建的 worktree 一起回滚。
  let appliedFiles: string[] = [];
  if (options.applyDiff !== undefined) {
    try {
      const applied = await applyUnifiedDiff(cwd, options.applyDiff);
      appliedFiles = applied.files;
      const stat = applied.stat.trim();
      const shown = stat.length > MAX_APPLIED_STAT_CHARS
        ? `${stat.slice(0, MAX_APPLIED_STAT_CHARS)}\n…（文件概要保持前 ${MAX_APPLIED_STAT_CHARS} 字符）`
        : stat;
      prompt = `${APPLY_DIFF_PROMPT}\n\n修改文件概要：\n${shown}`;
    } catch (error) {
      await discardWorkspace();
      const message = error instanceof Error ? error.message : "未知错误";
      throw new HttpError(400, `应用 diff 失败：${message}`);
    }
  }
  // 调用方（定时任务/API）显式给标题时直接采用；否则先用用户首条消息的原文
  // 做标题，首个成功轮次结束后再由 agent 总结成更贴合实际的标题。
  // 应用 diff 的会话标题先说明来源，不让 agent 首轮把它改成泛泛的总结。
  const explicitTitle = typeof record.title === "string" && record.title.trim()
    ? record.title.trim()
    : undefined;
  const title = explicitTitle ?? (options.applyDiff !== undefined
    ? `应用 diff · ${appliedFiles.length} 个文件`
    : titleFromPrompt(prompt));
  let images;
  try {
    images = saveImages(ctx.config.dataDir, id, input.images);
  } catch (error) {
    await discardWorkspace();
    throw new HttpError(500, error instanceof Error ? error.message : "无法保存图片");
  }
  const sdkUuid = randomUUID();
  const session = ctx.store.create({
    id,
    projectId: project.id,
    projectPath: project.path,
    title,
    titlePending: explicitTitle === undefined && options.applyDiff === undefined,
    providerId: provider.id,
    providerName: provider.name,
    model,
    effort,
    ...(executor ? { executor } : {}),
    ...(reviewLevel ? { reviewLevel } : {}),
    ...(agent ? { agentId: agent.id, agentName: agent.name } : {}),
    cwd,
    branch,
    git: info.git,
    prompt,
    images,
    sdkUuid,
    workflow: input.workflow,
  });
  // 工作流只看用户原始输入；应用 diff 追加的文件概要不能触发工作流。
  const skill = input.workflow ?? detectWorkflowSkill(input.text) ?? undefined;
  // 讨论模式先停在配置阶段：用户添加参与模型并点「开始讨论」后才调用模型。
  if (skill === "discuss" || skill === "dis-prl") {
    return ctx.store.prepareDiscussion(session.id, undefined, skill);
  }
  // prl-role 同样先停在配置阶段：用户选好四角色并点「开始」后才调用模型。
  if (skill === "prl-role") {
    return ctx.store.prepareRoleRun(session.id);
  }
  ctx.runtime.submit(session.id, toRuntimePrompt(
    options.applyDiff === undefined ? input : { ...input, text: prompt },
    sdkUuid,
    images,
  ));
  return session;
}

function requireSession(store: Store, id: string) {
  const session = store.get(id);
  if (!session) throw new HttpError(404, "找不到对话");
  return session;
}

/** 归档/删除进行中时禁止写操作；只读的 summary/图片仍允许。 */
function requireNotBusy(id: string): void {
  if (isSessionBusy(id)) throw new HttpError(409, "对话正在归档或清理，请稍后再试");
}

function requireWritableSession(store: Store, id: string) {
  requireNotBusy(id);
  return requireSession(store, id);
}

/** 归档相关错误：未配置 → 503，找不到 → 404，内容损坏/不一致 → 409，其余 → 500。 */
function archiveHttpError(error: unknown, fallback: string): HttpError {
  if (error instanceof ArchiveError) {
    if (/未配置归档目录/.test(error.message)) return new HttpError(503, error.message);
    return new HttpError(/找不到归档|没有找到归档/.test(error.message) ? 404 : 409, error.message);
  }
  return new HttpError(500, error instanceof Error ? error.message : fallback);
}

async function deleteSession(
  id: string,
  ctx: {
    config: AppConfig;
    store: Store;
    runtime: Runtime;
    archive?: ArchiveStore;
    /** 关闭占用会话目录的命令行，避免 Windows 上删目录 EBUSY。 */
    terminal?: TerminalController;
  },
): Promise<void> {
  const session = requireSession(ctx.store, id);
  if (!tryLockSession(id)) throw new HttpError(409, "对话正在归档或清理，请稍后再试");
  try {
    // 归档盘已知不可写时先失败，不要把用户正在跑的轮次停掉。
    if (ctx.archive?.enabled) {
      const status = await ctx.archive.status();
      if (!status.writable) {
        throw new HttpError(500, `归档失败，会话仍在：归档目录不可写 ${status.dir}`);
      }
    }
    // 必须等 start() 真正退出，之后才能动 worktree / 目录 / store。
    await ctx.runtime.stop(id);
    if (typeof ctx.runtime.forgetApprovals === "function") ctx.runtime.forgetApprovals(id);
    // stop() 收尾期间 SDK 仍可能提交最后的消息，Store 是写时复制，必须重新读。
    const latest = ctx.store.get(id) ?? session;
    // 顺序：冷备份 → transcript → workspace → store。归档副本保留，可在归档
    // 面板恢复或永久删除；前一步失败时会话和后续资源都还在，用户可以重试 DELETE。
    if (ctx.archive?.enabled) {
      try {
        await ctx.archive.archiveBeforeDelete(latest);
      } catch (error) {
        // 归档盘不可写等情况下中止删除，不删除 SSD 上的会话/图片/目录/transcript
        //（stop() 会提交停止状态）。
        throw new HttpError(
          500,
          `归档失败，会话仍在：${error instanceof Error ? error.message : "无法写入归档"}`,
        );
      }
      await ctx.archive.removeSdkIdsAsync(sessionSdkIds(latest));
    } else {
      removeSdkSessionFilesForIds(sessionSdkIds(latest));
    }
    // Windows 上只要还有进程把会话目录当作 CWD，递归删目录就会 EBUSY。
    // 浏览器断开才会回收 PTY，用户把命令行页留在别的标签页、或在里面跑着
    // 后台进程时目录会一直被占用；这里先把它自己的命令行连同子进程收掉。
    const workspace = sessionWorkspace(latest);
    const closedTerminals = workspace ? ctx.terminal?.closeUnder(workspace) ?? 0 : 0;
    if (closedTerminals > 0) {
      console.log(`[archive] 已关闭 ${closedTerminals} 个占用会话目录的命令行：${workspace}`);
    }
    try {
      await removeSessionWorkspace(latest);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "无法清理对话目录";
      // 冷备已经在上面完成，这里失败只差本机副本；归档列表会把它显示成
      // 「待清理」，用户结束占用目录的进程后可以直接重试（不会重复冷备）。
      throw new HttpError(
        500,
        `无法清理对话目录 ${latest.cwd}：${reason}。`
        + "已尝试关闭本实例在该目录下打开的命令行；如果仍失败，请结束在该目录中运行的外部终端、"
        + "编辑器或后台进程，再在归档面板点「重试清理」",
      );
    }
    // 评论文件不属于会话 JSON；本机副本删除成功后直接移除文件，避免孤儿
    // 文件长期积累。失败只记警告，不阻断会话删除。
    await removeDiffComments(ctx.config.dataDir, id).catch((error) => {
      console.warn(`[diff-comments] 清理会话评论失败 ${id}:`, error);
    });
    ctx.store.remove(id);
    // 本机副本已删除：把归档条目标记回普通归档（失败不影响删除结果）。
    if (ctx.archive?.enabled) {
      await ctx.archive.clearPendingDelete(id).catch((error) => {
        console.warn(`[archive] 清理待删除标记失败 ${id}:`, error);
      });
    }
  } finally {
    unlockSession(id);
  }
}

interface RewindRequest {
  messageId: string;
  files: boolean;
  /** 只有字段存在时才表示“回滚后编辑重发”；空字符串表示纯图片消息。 */
  prompt?: string;
  keepImages: Array<{ id: string; mediaType: ImageMediaType }>;
  editing: boolean;
  workflow?: WorkflowSkill;
}

function readRewindRequest(body: Record<string, unknown>): RewindRequest {
  const messageId = typeof body.messageId === "string" ? body.messageId : "";
  if (!messageId) throw new HttpError(400, "缺少 messageId");
  if (messageId.length > 200) throw new HttpError(400, "messageId 过长");
  const files = body.files === undefined ? false : body.files;
  if (typeof files !== "boolean") throw new HttpError(400, "files 必须是布尔值");

  let prompt: string | undefined;
  if (body.prompt !== undefined) {
    if (typeof body.prompt !== "string") throw new HttpError(400, "prompt 必须是字符串");
    // 和 POST /messages 一致：落库和发给 agent 的都是去掉首尾空白后的文本。
    const text = body.prompt.trim();
    if (text.length > 160_000) throw new HttpError(400, "内容过长");
    prompt = text;
  }
  const keepImages: RewindRequest["keepImages"] = [];
  if (body.keepImages !== undefined) {
    if (!Array.isArray(body.keepImages)) throw new HttpError(400, "keepImages 必须是数组");
    if (body.keepImages.length > MAX_IMAGES) {
      throw new HttpError(400, `一条消息最多 ${MAX_IMAGES} 张图片`);
    }
    body.keepImages.forEach((item, index) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new HttpError(400, `第 ${index + 1} 张图片格式无效`);
      }
      const record = item as Record<string, unknown>;
      if (typeof record.id !== "string" || !record.id.trim()) {
        throw new HttpError(400, `第 ${index + 1} 张图片缺少 id`);
      }
      if (!isImageMediaType(record.mediaType)) {
        throw new HttpError(400, `第 ${index + 1} 张图片只支持 JPEG、PNG、GIF、WebP`);
      }
      keepImages.push({ id: record.id.trim(), mediaType: record.mediaType });
    });
  }
  // 只有 prompt 字段存在才是编辑重发；文本可以为空（纯图片），此时必须有图片。
  const editing = prompt !== undefined;
  if (body.keepImages !== undefined && !editing) {
    throw new HttpError(400, "keepImages 需要配合 prompt 使用");
  }
  if (editing && !(prompt ?? "").trim() && keepImages.length === 0) {
    throw new HttpError(400, "请填写要做的事或保留图片");
  }
  const rawWorkflow = body.workflow;
  if (
    rawWorkflow !== undefined
    && rawWorkflow !== "prl"
    && rawWorkflow !== "ser"
    && rawWorkflow !== "plan"
    && rawWorkflow !== "prl-role"
    && rawWorkflow !== "swarm"
  ) {
    throw new HttpError(400, "回滚重发只支持 prl、ser、plan、prl-role、swarm 或省略");
  }
  return {
    messageId,
    files,
    ...(prompt !== undefined ? { prompt } : {}),
    keepImages,
    editing,
    ...(rawWorkflow !== undefined ? { workflow: rawWorkflow as WorkflowSkill } : {}),
  };
}

/** 会话是否完全落定：没有排队/运行中的轮次、确认请求、子 agent、后台任务或排队消息。 */
function assertSessionSettled(session: SessionCore, runtime: Runtime): void {
  const runningSubagent = session.subagents.some((item) => item.status === "running");
  // 回滚会关闭 query，进而杀掉后台 shell 任务；有任务在跑时先让用户主动停止，
  // 不要静默终止。
  const runningBackground = (session.backgroundTasks ?? []).some((item) => item.status === "running");
  const queue = typeof runtime.queueSnapshot === "function" ? runtime.queueSnapshot(session.id) : [];
  const busy = session.phase === "queued"
    || session.phase === "running"
    || session.phase === "needs_input"
    || Boolean(session.pending)
    || session.turnActive
    || runningSubagent
    || runningBackground
    || queue.length > 0;
  if (busy) throw new HttpError(409, "对话进行中，完成或停止后再操作");
}

/**
 * 校验 keepImages 必须是目标消息自己的图片，且文件仍在磁盘上。
 * 返回目标消息里的原始 ImageRef（带 name），不信任请求体里的额外字段。
 */
function resolveKeepImages(
  target: TranscriptItem,
  requested: RewindRequest["keepImages"],
  dataDir: string,
  sessionId: string,
): ImageRef[] {
  if (requested.length === 0) return [];
  const available = target.images ?? [];
  const out: ImageRef[] = [];
  const seen = new Set<string>();
  for (const item of requested) {
    const key = `${item.id}:${item.mediaType}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const match = available.find((image) => image.id === item.id && image.mediaType === item.mediaType);
    if (!match) throw new HttpError(400, "原消息的图片已不存在");
    const file = imageFilePath(dataDir, sessionId, match);
    if (!file || !fs.existsSync(file)) throw new HttpError(400, "原消息的图片已不存在");
    out.push(match);
  }
  return out;
}

/** 这个会话当前是否由本机 CLI（agy / cursor-agent / 通用 CLI）执行（没有 SDK transcript，也不能 fork SDK 会话）。 */
function sessionExecutesViaLocalCli(
  session: Pick<SessionCore, "providerId" | "executor">,
  settings: StoredSettings,
): boolean {
  const executor = session.executor
    ? findProvider(settings, session.executor.providerId)
    : undefined;
  const provider = executor ?? findProvider(settings, session.providerId);
  return provider !== undefined && isAgentCliProviderKind(providerKind(provider));
}

/** cursor 会话没有 SDK chain，回滚/分叉后把指针落到最后一条助手正文所在的本地 id。 */
function lastAssistantPointer(messages: TranscriptItem[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const item = messages[index]!;
    if (item.role === "assistant" && item.id) return item.id;
  }
  return undefined;
}

/** 去掉本地消息上指向旧 SDK transcript 的指针；重映射失败时使用。 */
function clearSdkPointers(messages: TranscriptItem[]): TranscriptItem[] {
  return messages.map((item) => {
    if (item.sdkUuid === undefined && item.forkPoint === undefined) return item;
    const copy = { ...item };
    delete copy.sdkUuid;
    delete copy.forkPoint;
    return copy;
  });
}

/**
 * 按新 SDK transcript 重映射回滚/分叉后的本地指针；transcript 读不到或为空时
 * 降级清空，绝不能保留指向旧 uuid 的指针。
 */
async function remapViaSdk(
  runtime: Runtime,
  messages: TranscriptItem[],
  sdkId: string,
  cwd: string,
  label: string,
): Promise<{ messages: TranscriptItem[]; lastSdkUuid?: string }> {
  try {
    const sdkMessages = await runtime.sdkSessionMessages(sdkId, cwd);
    const entries = entriesFromSdkMessages(sdkMessages);
    if (entries.length > 0) return remapForks(messages, entries);
    console.warn(`[${label}] SDK transcript 为空，已清除本地回滚标记`);
  } catch (error) {
    console.warn(`[${label}] 无法读取 SDK transcript，已清除本地回滚标记:`, error);
  }
  return { messages: clearSdkPointers(messages) };
}

async function rewindSession(
  id: string,
  body: Record<string, unknown>,
  ctx: { config: AppConfig; store: Store; runtime: Runtime; settings: { current: StoredSettings } },
): Promise<{ prompt: { text: string; images: ImageRef[] } }> {
  const request = readRewindRequest(body);
  if (!tryLockSession(id)) throw new HttpError(409, "对话正在归档或清理，请稍后再试");
  try {
    // 读请求体/等锁期间 SSE 可能刚更新过状态，重新读最新会话。
    const latest = ctx.store.get(id);
    if (!latest) throw new HttpError(404, "找不到对话");
    assertSessionSettled(latest, ctx.runtime);

    const index = findUserMessageIndex(latest.messages, request.messageId);
    if (index < 0) {
      if (latest.messages.some((item) => item.id === request.messageId)) {
        throw new HttpError(409, "只能回滚用户消息");
      }
      throw new HttpError(404, "找不到这条消息");
    }
    const target = latest.messages[index];
    if (!target.sdkUuid || !target.forkPoint) {
      throw new HttpError(409, "这条消息不支持回滚（旧消息缺少 SDK 标记）");
    }
    // agy / cursor / 通用 CLI 执行过的会话没有 SDK transcript：回滚只截断对话，
    // 不 fork SDK 会话，也不能恢复文件检查点。下一轮会按截断后的对话正文重新带上下文。
    const cursorSession = sessionExecutesViaLocalCli(latest, ctx.settings.current);
    // 讨论/角色团队的触发消息不经过 SDK transcript，没有对应的文件检查点。
    if (request.files && target.local) {
      throw new HttpError(409, "这条消息不经过代码检查点，只能回滚对话");
    }
    const keepImages = resolveKeepImages(target, request.keepImages, ctx.config.dataDir, id);
    // 图片必须在任何破坏性操作（dryRun/fork/rewind/stop/applyRewind）之前读完：
    // 否则文件恰好消失时会返回 400，但会话已经被回滚。
    let resendImages: IncomingImage[] = [];
    if (request.editing && keepImages.length > 0) {
      try {
        resendImages = readSavedImages(ctx.config.dataDir, id, keepImages);
      } catch (error) {
        if (error instanceof ImageInputError) throw new HttpError(400, error.message);
        throw error;
      }
    }
    if (request.editing) {
      const check = ctx.runtime.canSubmit(id);
      if (!check.ok) throw new HttpError(check.status, check.error);
    }

    if (request.files) {
      if (!ctx.runtime.canRewindFiles(id)) {
        throw new HttpError(409, "当前对话进程已结束或没有文件检查点，无法回滚代码；可以只回滚对话");
      }
      let dryRun;
      try {
        dryRun = await ctx.runtime.rewindFiles(id, target.sdkUuid, true);
      } catch (error) {
        throw new HttpError(409, error instanceof Error ? error.message : "无法回滚代码");
      }
      if (!dryRun.canRewind) throw new HttpError(409, dryRun.error || "无法回滚代码");
    }

    // forkPoint 指向目标消息之前的最后一条 chain 条目；root 表示全新会话。
    let newSdkId: string;
    let newSdkSession = false;
    if (cursorSession) {
      newSdkId = randomUUID();
      newSdkSession = true;
    } else if (target.forkPoint === ROOT_FORK_POINT) {
      newSdkId = randomUUID();
      newSdkSession = true;
    } else {
      const sourceSdkId = latest.claudeSessionId;
      if (!sourceSdkId) throw new HttpError(409, "这个对话没有 SDK 上下文，无法回滚");
      try {
        newSdkId = await ctx.runtime.forkSdkSession(sourceSdkId, target.forkPoint, latest.cwd);
      } catch (error) {
        // SDK 抛错时可能已经写入半份 fork；拿不到 id，只能记录后明确失败，
        // 不能继续回滚到一半。
        console.warn("[rewind] 创建 SDK 分叉失败:", error);
        throw new HttpError(500, error instanceof Error ? error.message : "无法创建 SDK 分叉");
      }
      if (!newSdkId) throw new HttpError(500, "无法创建 SDK 分叉");
    }

    if (request.files) {
      let result;
      try {
        result = await ctx.runtime.rewindFiles(id, target.sdkUuid, false);
      } catch (error) {
        try {
          removeSdkSessionFilesForIds([newSdkId]);
        } catch (cleanupError) {
          console.warn("[rewind] 无法删除新建的 fork transcript:", cleanupError);
        }
        throw new HttpError(409, error instanceof Error ? error.message : "无法回滚代码");
      }
      if (!result.canRewind) {
        // 真实回滚失败：撤掉刚建的 fork，会话状态保持不变。
        try {
          removeSdkSessionFilesForIds([newSdkId]);
        } catch (cleanupError) {
          console.warn("[rewind] 无法删除新建的 fork transcript:", cleanupError);
        }
        throw new HttpError(409, result.error || "无法回滚代码");
      }
    }

    // 关闭空闲 query：新上下文由回滚后的 claudeSessionId 决定。
    await ctx.runtime.stop(id);

    const kept = sliceBefore(latest.messages, index);
    let messages: TranscriptItem[];
    let lastSdkUuid: string | undefined;
    if (cursorSession) {
      messages = kept;
      lastSdkUuid = lastAssistantPointer(kept);
    } else if (ctx.runtime.isFake()) {
      // 假运行没有真实 transcript，无法精确推算 chain uuid，保留本地指针即可。
      messages = kept;
      lastSdkUuid = latest.lastSdkUuid;
    } else {
      const remapped = await remapViaSdk(ctx.runtime, kept, newSdkId, latest.cwd, "rewind");
      messages = remapped.messages;
      lastSdkUuid = remapped.lastSdkUuid;
    }

    ctx.store.applyRewind(id, {
      messages,
      claudeSessionId: newSdkId,
      ...(newSdkSession ? { newSdkSession: true } : {}),
      forkedSdkId: newSdkId,
      ...(lastSdkUuid ? { lastSdkUuid } : {}),
      summary: "已回滚，可以继续",
      cutAt: target.at,
    });

    // 旧 SDK 会话文件已经没有任何本地消息指向，删掉避免留下孤儿 transcript。
    const oldSdkId = latest.claudeSessionId;
    if (!ctx.runtime.isFake() && oldSdkId && oldSdkId !== newSdkId) {
      try {
        removeSdkSessionFilesForIds([oldSdkId]);
      } catch (error) {
        console.warn(`[rewind] 无法删除旧 SDK 会话 ${oldSdkId}:`, error);
      }
    }

    if (request.editing) {
      const prompt = request.prompt ?? "";
      const skill = request.workflow ?? detectWorkflowSkill(prompt) ?? undefined;
      const sdkUuid = randomUUID();
      if (skill === "prl-role") {
        // 角色团队不经过 SDK 队列：和 /messages 一样进入配置阶段，等用户选好四角色再开始。
        ctx.store.addLocalUserMessage(id, prompt, keepImages, sdkUuid);
        ctx.store.prepareRoleRun(id);
      } else {
        ctx.store.addUserMessage(id, prompt, keepImages, sdkUuid);
        const input: PromptInput = {
          text: prompt,
          images: resendImages,
          ...(request.workflow ? { workflow: request.workflow } : {}),
        };
        if (!ctx.runtime.isActive(id)) ctx.store.previewWorkflow(id, request.workflow, prompt);
        ctx.runtime.submit(id, toRuntimePrompt(input, sdkUuid));
      }
    }

    return { prompt: { text: target.text, images: target.images ?? [] } };
  } finally {
    unlockSession(id);
  }
}

/** 收集前缀消息里的所有图片引用，按 id+mediaType 去重。 */
function collectImageRefs(messages: TranscriptItem[]): ImageRef[] {
  const out: ImageRef[] = [];
  const seen = new Set<string>();
  for (const item of messages) {
    for (const image of item.images ?? []) {
      const key = `${image.id}:${image.mediaType}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(image);
    }
  }
  return out;
}

async function forkSession(
  id: string,
  body: Record<string, unknown>,
  ctx: { config: AppConfig; store: Store; runtime: Runtime; settings: { current: StoredSettings } },
): Promise<string> {
  const messageId = typeof body.messageId === "string" ? body.messageId : "";
  if (!messageId) throw new HttpError(400, "缺少 messageId");
  if (messageId.length > 200) throw new HttpError(400, "messageId 过长");
  if (!tryLockSession(id)) throw new HttpError(409, "对话正在归档或清理，请稍后再试");
  try {
    const latest = ctx.store.get(id);
    if (!latest) throw new HttpError(404, "找不到对话");
    assertSessionSettled(latest, ctx.runtime);

    const index = findUserMessageIndex(latest.messages, messageId);
    if (index < 0) {
      if (latest.messages.some((item) => item.id === messageId)) {
        throw new HttpError(409, "只能分叉用户消息");
      }
      throw new HttpError(404, "找不到这条消息");
    }
    const target = latest.messages[index];
    // 和回滚一样要求两个指针，但两种缺失的提示分开：真正旧消息没有 sdkUuid；
    // 只有 sdkUuid 没有 forkPoint 说明消息还没被 agent 取走，拿它调 forkSession
    // 只会得到 SDK 500。
    if (!target.sdkUuid) {
      throw new HttpError(409, "这条消息不支持分叉（旧消息缺少 SDK 标记）");
    }
    if (!target.forkPoint) {
      throw new HttpError(409, "这条消息尚未被 agent 取走，暂时不能分叉");
    }

    const project = ctx.config.projects.find((item) => item.id === latest.projectId);
    if (!project) throw new HttpError(409, "项目已不在配置里");
    const info = await describeProject(project);
    if (!info.available) throw new HttpError(409, "项目目录不存在");
    // agy / cursor / 通用 CLI 执行过的会话没有 SDK transcript，只复制对话前缀，不 fork SDK 会话。
    const cursorSession = sessionExecutesViaLocalCli(latest, ctx.settings.current);
    // 真实模式必须有可以 fork 的源 transcript；假模式忽略 SDK 参数。
    if (!ctx.runtime.isFake() && !latest.claudeSessionId && !cursorSession) {
      throw new HttpError(409, "这个对话没有 SDK 上下文，无法分叉");
    }

    const newId = randomUUID();
    const title = `${latest.title}（分叉）`;
    const summary = clip(target.text, 160) || "图片对话";

    let cwd = project.path;
    let branch: string | undefined;
    let workspaceCreated = false;
    let newSdkId: string | undefined;
    try {
      if (info.git) {
        const created = await createWorktree({
          projectPath: project.path,
          projectId: project.id,
          sessionId: newId,
          dataDir: ctx.config.dataDir,
          startPoint: latest.branch,
        });
        cwd = created.cwd;
        branch = created.branch;
        workspaceCreated = true;
        // 分叉出的新 worktree 也是干净 checkout：重复创建会话时的准备步骤
        //（复制 .env、链接共享目录、执行 setup）。失败由下面的 catch 清理。
        const prep = await prepareWorktree({ project, worktreePath: cwd });
        for (const warning of prep.warnings) console.warn(`[worktree] ${warning}`);
      } else if (info.isolated) {
        cwd = path.join(project.path, newId);
        fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
        workspaceCreated = true;
      }

      if (!cursorSession) {
        newSdkId = await ctx.runtime.forkSdkSession(
          latest.claudeSessionId ?? "",
          target.sdkUuid,
          latest.cwd,
          title,
        );
        if (!newSdkId) throw new Error("无法创建 SDK 分叉");

        if (!ctx.runtime.isFake() && path.resolve(cwd) !== path.resolve(latest.cwd)) {
          // 路径 slug 超过 SDK 的 200 字符上限时无法推算目标目录，这是确定性失败：
          // 让外层清理 worktree/图片/fork 文件并返回 500，不能静默返回一个不可
          // resume 的会话。
          sdkProjectSlug(cwd);
          // 其他搬运失败（权限/磁盘等）仍可回退到源目录读取 transcript。
          try {
            await relocateSdkSession(newSdkId, cwd);
          } catch (error) {
            console.warn("[fork] 无法移动 SDK 会话文件，后续从源目录读取:", error);
          }
        }
      }

      const kept = sliceThrough(latest.messages, index);
      let messages: TranscriptItem[];
      let lastSdkUuid: string | undefined;
      if (cursorSession) {
        messages = kept;
        lastSdkUuid = lastAssistantPointer(kept);
      } else if (ctx.runtime.isFake()) {
        // 假运行无法精确推算 chain uuid，沿用父会话的本地指针。
        messages = kept;
        lastSdkUuid = latest.lastSdkUuid;
      } else {
        if (!newSdkId) throw new Error("无法创建 SDK 分叉");
        const dirs = path.resolve(cwd) === path.resolve(latest.cwd) ? [cwd] : [cwd, latest.cwd];
        let remapped: { messages: TranscriptItem[]; lastSdkUuid?: string } | undefined;
        for (const dir of dirs) {
          try {
            const entries = entriesFromSdkMessages(await ctx.runtime.sdkSessionMessages(newSdkId, dir));
            if (entries.length > 0) {
              remapped = remapForks(kept, entries);
              break;
            }
          } catch (error) {
            console.warn("[fork] 无法读取 SDK transcript:", error);
          }
        }
        if (remapped) {
          messages = remapped.messages;
          lastSdkUuid = remapped.lastSdkUuid;
        } else {
          console.warn("[fork] 分叉后的 SDK transcript 为空，已清除本地回滚标记");
          messages = clearSdkPointers(kept);
          lastSdkUuid = undefined;
        }
      }

      copyImageRefs(ctx.config.dataDir, latest.id, newId, collectImageRefs(kept));

      ctx.store.createBranch({
        id: newId,
        projectId: latest.projectId,
        projectPath: project.path,
        title,
        titlePending: latest.titlePending === true,
        providerId: latest.providerId,
        providerName: latest.providerName,
        model: latest.model,
        effort: latest.effort,
        ...(latest.executor ? { executor: latest.executor } : {}),
        ...(latest.reviewLevel ? { reviewLevel: latest.reviewLevel } : {}),
        ...(latest.agentId ? { agentId: latest.agentId } : {}),
        ...(latest.agentId && latest.agentName ? { agentName: latest.agentName } : {}),
        cwd,
        branch,
        git: info.git,
        messages,
        ...(cursorSession ? {} : { claudeSessionId: newSdkId as string }),
        ...(lastSdkUuid ? { lastSdkUuid } : {}),
        summary,
      });
      return newId;
    } catch (error) {
      // 尽力清理已经建好的 worktree/目录、图片副本和 fork transcript。
      if (workspaceCreated) {
        if (info.git) {
          await removeWorktree(project.path, cwd, branch, { sessionId: newId }).catch(() => undefined);
        } else {
          try {
            fs.rmSync(cwd, { recursive: true, force: true });
          } catch {
            // 尽力清理；失败时保留错误返回给调用方。
          }
        }
      }
      removeSessionImages(ctx.config.dataDir, newId);
      if (newSdkId) {
        try {
          removeSdkSessionFilesForIds([newSdkId]);
        } catch (cleanupError) {
          console.warn("[fork] 无法删除新建的 fork transcript:", cleanupError);
        }
      }
      if (error instanceof HttpError) throw error;
      throw new HttpError(500, error instanceof Error ? error.message : "无法分叉对话");
    }
  } finally {
    unlockSession(id);
  }
}

/**
 * 自动生成项目 id：优先用名称推导的 slug；已被占用时依次尝试 `slug-2`、
 * `slug-3`…，推不出（例如纯中文）时用随机 id。调用方负责提供占用判断，
 * 这样自动生成的 id 不会和已有项目（含 config.yaml 与 projects.yaml）冲突。
 */
function autoProjectId(name: string, taken: (id: string) => boolean): string {
  const slug = projectIdFromName(name);
  if (slug) {
    if (!taken(slug)) return slug;
    for (let suffix = 2; suffix <= 999; suffix += 1) {
      const tail = `-${suffix}`;
      const candidate = `${slug.slice(0, 63 - tail.length).replace(/-+$/, "")}${tail}`;
      if (!taken(candidate)) return candidate;
    }
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const id = `repo-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    if (!taken(id)) return id;
  }
  throw new HttpError(400, "无法生成唯一的项目 id");
}

/**
 * 新建仓库的项目 id：优先用名称推导的 slug；纯中文等推不出时用随机 id。
 * slug 已存在时视为冲突，避免悄悄接管已有项目。
 */
function newRepoProjectId(name: string, config: AppConfig, extras: ProjectConfig[]): string {
  const taken = (id: string) =>
    id === CHAT_PROJECT_ID
    || config.projects.some((project) => project.id === id)
    || extras.some((project) => project.id === id);
  const slug = projectIdFromName(name);
  if (slug) {
    if (taken(slug)) throw new HttpError(409, `项目 id 已存在：${slug}，请换一个仓库名称`);
    return slug;
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const id = `repo-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    if (!taken(id)) return id;
  }
  throw new HttpError(400, "无法生成唯一的项目 id，请换一个包含字母或数字的仓库名称");
}

async function projectView(
  project: ProjectConfig,
  saved: Record<string, PermissionLevel>,
  removable: boolean,
  swarmLimits: Record<string, number> = {},
): Promise<ProjectInfo> {
  const info = await describeProject(project);
  return {
    ...info,
    permission: resolvePermission(project.id, project.permission, saved),
    removable,
    swarmMaxUnits: resolveSwarmMaxUnits(project.id, swarmLimits),
  };
}

/**
 * 可以从设置页删除的项目：存在于额外项目文件、且没有在 config.yaml 里定义。
 * 同时出现在两处时删除只会让 config.yaml 的条目重新出现，因此视为不可删。
 */
function removableProjectIds(config: AppConfig): Set<string> {
  const file = config.projectsFile ?? path.join(config.configDir, "projects.yaml");
  const extras = readProjectsFile(file, config.configDir);
  const base = new Set((config.projectsBase ?? []).map((project) => project.id));
  return new Set(
    extras.projects
      .map((project) => project.id)
      .filter((id) => !base.has(id)),
  );
}

function findProject(config: AppConfig, id: string): ProjectConfig {
  const project = config.projects.find((item) => item.id === id);
  if (!project) throw new HttpError(404, "找不到项目");
  return project;
}

function requireSecondary(config: AppConfig): void {
  if (config.role !== "secondary" || !config.secondary) throw new HttpError(404, "没有这个接口");
}

function requirePush(ctx: { push?: PushService }): PushService {
  if (!ctx.push) throw new HttpError(503, "推送未配置");
  return ctx.push;
}

interface PromptInput {
  text: string;
  images: IncomingImage[];
  /** 聊天输入区显式选择的工作流；缺省时由正文末尾的 token 推导。 */
  workflow?: WorkflowSkill;
  /** 插话：立即交给正在跑的 agent，而不是排队等这一轮结束。 */
  interject?: boolean;
}

function readPrompt(body: unknown): PromptInput {
  const record = asRecord(body);
  const text = typeof record.prompt === "string" ? record.prompt.trim() : "";
  let images: IncomingImage[];
  try {
    images = parseIncomingImages(record.images);
  } catch (error) {
    if (error instanceof ImageInputError) throw new HttpError(400, error.message);
    throw error;
  }
  const rawWorkflow = readWorkflow(record.workflow);
  if (!text && images.length === 0) throw new HttpError(400, "请填写要做的事或添加图片");
  // 文本附件合计上限 150k，再给用户自己的输入留一点余量。
  if (text.length > 160_000) throw new HttpError(400, "内容过长");
  return {
    text,
    images,
    ...(rawWorkflow !== undefined ? { workflow: rawWorkflow } : {}),
    ...(record.interject === true ? { interject: true } : {}),
  };
}

/**
 * 读取并校验执行模型：缺省返回 undefined，显式 null 表示关闭。
 * 执行模型必须使用能调用工具的接口，模型必须在该配置的模型列表里。
 */
function readExecutor(
  value: unknown,
  settings: StoredSettings,
  requireApiKey = false,
): Executor | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "执行模型配置必须是对象或 null");
  }
  const record = value as Record<string, unknown>;
  const providerId = typeof record.providerId === "string" ? record.providerId.trim() : "";
  const provider = findProvider(settings, providerId);
  if (!provider) throw new HttpError(400, "执行接口配置不存在");
  // agy / cursor / 通用 CLI 走本机 CLI 登录，API key 可选。
  if (
    requireApiKey
    && !isLocalCliProviderKind(providerKind(provider))
    && !isLocalProviderKind(providerKind(provider))
    && !provider.apiKey.trim()
  ) {
    throw new HttpError(400, "执行接口还没有 API key");
  }
  const model = typeof record.model === "string" ? record.model.trim() : "";
  if (!model || !provider.models.includes(model)) {
    throw new HttpError(400, "执行模型不在这套配置里");
  }
  return { providerId: provider.id, providerName: provider.name, model };
}

/** 请求体里的主模型评审级别；缺省表示不改。 */
function readReviewLevel(value: unknown): ReviewLevel | undefined {
  if (value === undefined) return undefined;
  if (!isReviewLevel(value)) throw new HttpError(400, "评审级别必须是 off、key 或 all");
  return value;
}

/** 请求体里的显式工作流；只接受已知的几种。 */
function readWorkflow(value: unknown): WorkflowSkill | undefined {
  if (value === undefined) return undefined;
  if (
    value !== "prl"
    && value !== "ser"
    && value !== "plan"
    && value !== "discuss"
    && value !== "dis-prl"
    && value !== "prl-role"
    && value !== "swarm"
  ) {
    throw new HttpError(400, "workflow 必须是 prl、ser、plan、discuss、dis-prl、prl-role、swarm 或省略");
  }
  return value;
}

/**
 * 校验讨论参与模型：接口配置必须存在，模型必须在配置里，effort 合法。
 * 名称可留空（退回模型名），允许重复选同一个模型。
 */
function readDiscussionParticipants(
  value: unknown,
  settings: StoredSettings,
): DiscussionParticipant[] {
  if (!Array.isArray(value)) throw new HttpError(400, "participants 必须是数组");
  if (value.length === 0) throw new HttpError(400, "请先添加参与讨论的模型");
  if (value.length > MAX_DISCUSSION_PARTICIPANTS) {
    throw new HttpError(400, `参与讨论的模型最多 ${MAX_DISCUSSION_PARTICIPANTS} 个`);
  }
  const participants: DiscussionParticipant[] = [];
  value.forEach((item, index) => {
    const order = index + 1;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new HttpError(400, `第 ${order} 个参与者的格式无效`);
    }
    const record = item as Record<string, unknown>;
    const providerId = typeof record.providerId === "string" ? record.providerId.trim() : "";
    const provider = findProvider(settings, providerId);
    if (!provider) throw new HttpError(400, `第 ${order} 个参与者的接口配置不存在`);
    // 通用 CLI agent 还没有接进多模型讨论协议，避免把它当成 SDK 接口误用。
    if (providerKind(provider) === "cli") {
      throw new HttpError(400, `第 ${order} 个参与者暂不支持通用 CLI agent 接口`);
    }
    const model = typeof record.model === "string" ? record.model.trim() : "";
    if (!provider.models.includes(model)) {
      throw new HttpError(400, `第 ${order} 个参与者的模型不在这套配置里`);
    }
    if (!isEffort(record.effort)) {
      throw new HttpError(400, "effort 必须是 low、medium、high、xhigh 或 max");
    }
    const rawName = typeof record.name === "string" ? record.name.trim() : "";
    if (rawName.length > 40) throw new HttpError(400, "参与者名称最多 40 个字符");
    participants.push({
      name: rawName || model,
      providerId: provider.id,
      providerName: provider.name,
      model,
      effort: record.effort,
    });
  });
  return participants;
}

/** 讨论轮数上限：省略时交给 runtime 用默认值；显式给了就必须在合法区间。 */
function readDiscussionRounds(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_DISCUSSION_ROUNDS) {
    throw new HttpError(400, `轮数上限必须是 1-${MAX_DISCUSSION_ROUNDS} 的整数`);
  }
  return value;
}

function toRuntimePrompt(input: PromptInput, uuid?: string, storedImages?: ImageRef[]): RuntimePrompt {
  return {
    text: input.text,
    images: input.images.map((image) => ({
      mediaType: image.mediaType,
      // 解析时已经拿到 base64，直接复用；只有手工构造的图片才需要再编码。
      data: image.base64 ?? image.data.toString("base64"),
    })),
    // 供 runtime 在 prompt 真正被 agent 取走时写进对话记录。
    ...(storedImages && storedImages.length > 0 ? { storedImages } : {}),
    ...(input.workflow ? { workflow: input.workflow } : {}),
    ...(uuid ? { uuid } : {}),
  };
}

function readApproval(body: unknown): Approval {
  const record = asRecord(body);
  if (record.behavior !== "allow" && record.behavior !== "deny") {
    throw new HttpError(400, "behavior 必须是 allow 或 deny");
  }
  let answers: Record<string, string> | undefined;
  if (record.answers !== undefined) {
    if (!record.answers || typeof record.answers !== "object" || Array.isArray(record.answers)) {
      throw new HttpError(400, "answers 必须是对象");
    }
    answers = {};
    for (const [key, value] of Object.entries(record.answers as Record<string, unknown>)) {
      if (typeof value !== "string") throw new HttpError(400, "答案必须是字符串");
      answers[key] = value;
    }
  }
  const remember = record.remember === true;
  const approvedFull = record.approvedFull === true;
  return {
    behavior: record.behavior,
    answers,
    ...(remember ? { remember: true } : {}),
    ...(approvedFull ? { approvedFull: true } : {}),
  };
}

function asRecord(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "请求不是 JSON 对象");
  return body as Record<string, unknown>;
}

/** taskId 可能含百分号编码；非法编码直接 400，不能把坏值带进 runtime。 */
function decodeTaskId(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, "任务 id 编码无效");
  }
}

/** 历史分页参数只接受非负整数；其余一律 400。 */
function parsePageIndex(value: string, name: string): number {
  if (!/^\d+$/.test(value)) throw new HttpError(400, `${name} 必须是非负整数`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new HttpError(400, `${name} 必须是非负整数`);
  return parsed;
}

/**
 * 是否接受 gzip。SSE 的重复 JSON（每帧都带完整 summary）压缩比很高；
 * 不支持时保持明文。`gzip;q=0` 视为明确拒绝。
 */
function acceptsGzip(value: string | string[] | undefined): boolean {
  const text = Array.isArray(value) ? value.join(",") : value ?? "";
  return text.split(",").some((part) => {
    const [coding = "", ...params] = part.trim().toLowerCase().split(";");
    if (coding !== "gzip" && coding !== "*") return false;
    return !params.some((param) => /^\s*q\s*=\s*0(?:\.0*)?\s*$/.test(param));
  });
}

/**
 * `sessionId` 为 null 时是全量订阅（BoardPage）：直接发 store 广播的 summary，
 * 不带 messages。removed 占位事件原样转发。
 *
 * 指定会话时（DetailPage）改为增量帧：连接建立先推一帧全量快照，之后每帧都带
 * 元数据，消息只在真正变化时带 `messagesFrom` + 尾部片段。客户端会丢掉本地从
 * `messagesFrom` 起的内容再追加。每个连接记住已发送的条数和最后一条 id，探测
 * 不变量被破坏（截断/重排）时退回全量。
 *
 * 慢连接（手机切后台、网络抖动）不会读走数据。这里按连接做合并 + 背压：
 * res.write 返回 false 后不再继续写，只记录“有新状态”，等 drain 再补发
 * 最新快照。否则流式输出时会把每一帧完整 detail 都叠进 Node 的写缓冲，
 * 一个长会话就能把堆撑爆（qubius 主实例 502 的 OOM 事故）。SseQueue 的构建器
 * 是惰性的，所以游标只在构建器真正执行时更新。
 *
 * 客户端支持 gzip 时整个事件流走 gzip：看板帧每秒重发高度重复的 JSON，
 * 实测可压 10~20 倍，常驻标签页的流量随之大幅下降。每帧写完后主动
 * Z_SYNC_FLUSH，避免 zlib 攒块导致页面更新“卡住”。
 */
function streamEvents(
  req: IncomingMessage,
  res: ServerResponse,
  store: Store,
  sessionId: string | null,
  enrich: (summary: SessionEvent) => SessionEvent,
  historyPage: number,
): void {
  // 调用方 await 之后客户端可能已经断开；此时写响应头会失败，订阅也会泄漏。
  if (req.destroyed || res.destroyed || res.writableEnded) return;
  const gzip = acceptsGzip(req.headers["accept-encoding"]) ? createGzip() : null;
  res.writeHead(200, {
    ...securityHeaders(),
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    ...(gzip ? { "Content-Encoding": "gzip", Vary: "Accept-Encoding" } : {}),
  });
  // 立刻把响应头发出去：Board 连接在首个事件之前没有正文，浏览器/代理需要先看到 200。
  res.flushHeaders();
  if (gzip) {
    // 客户端提前断开时 gzip 的管道可能报错；由 close/error 回调统一收尾。
    gzip.on("error", () => res.destroy());
    gzip.pipe(res);
  }
  // 直接写 res 或写 gzip 管道；返回值都表示写缓冲是否已满。
  const writeChunk = (text: string): boolean => {
    if (!gzip) return res.write(text);
    const writable = gzip.write(text);
    // SSE 每帧都要立刻可读，不能等 zlib 攒满一块。
    gzip.flush(zlibConstants.Z_SYNC_FLUSH);
    return writable;
  };
  // 写缓冲满时停止写、只保留最新状态，等 drain 再补发，避免慢连接把堆撑爆。
  const queue = new SseQueue((payload) => writeChunk(`event: session\ndata: ${JSON.stringify(payload)}\n\n`));
  // gzip 时背压发生在压缩流的可写侧；res 的 drain 由 pipe 自己消费。
  if (gzip) gzip.on("drain", () => queue.drain());
  else res.on("drain", () => queue.drain());
  const stopGzip = (): void => {
    gzip?.destroy();
  };

  // Board：store.emit 只广播 summary（不带 messages），直接转发，同一会话只留最新一条。
  if (sessionId === null) {
    const unsubscribe = store.subscribe((event) => queue.enqueue(event.id, () => enrich(event)));
    // 连接卡在背压上时不再往缓冲里塞心跳；恢复后下一次事件/drain 会继续。
    const ping = setInterval(() => {
      if (!queue.isBlocked) writeChunk(": ping\n\n");
    }, 20_000);
    // error/close 可能先后触发，stop 必须幂等，避免重复清理。
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearInterval(ping);
      unsubscribe();
      stopGzip();
    };
    res.on("error", stop);
    res.on("close", stop);
    req.on("close", stop);
    return;
  }

  // 详情连接游标：上次发送时整段 messages 的原始引用（不复制）。
  // store 对变化的消息总是替换对象（写时复制），引用相等即可判断内容未变。
  let sentItems: TranscriptItem[] = [];
  /**
   * 上次 reset 帧发送的页面起点，对应客户端本地的 historyStart。
   * 增量帧的 messagesFrom 必须 >= 它，否则客户端会丢弃整帧。
   */
  let sentStart = 0;

  const buildDetail = (initial: boolean): (SessionEvent & { reset?: boolean }) | null => {
    const session = store.get(sessionId);
    if (!session) return null; // 会话已不存在。
    const messages = session.messages;
    // 从 0 逐项比较引用，找到第一个变化的条目；这能覆盖非尾部变化（如思考片段继续增长）。
    const common = Math.min(messages.length, sentItems.length);
    let from = 0;
    while (from < common && messages[from] === sentItems[from]) from += 1;
    const include = initial || from < messages.length || sentItems.length !== messages.length;

    let frame: SessionEvent & { reset?: boolean };
    if (include) {
      // 初始帧、整段变短（limitTranscript 丢弃了旧消息），或变化点落在客户端
      // 已加载窗口之前（from < sentStart，包括丢下标 1 但长度不变的情况）：
      // 客户端无法安全拼接，改发最近一页并带 reset，由客户端整段替换。
      // 这样任何非 reset 帧都满足 messagesFrom >= 客户端 historyStart。
      const reset = initial
        || messages.length < sentItems.length
        || from < sentStart;
      const start = reset ? Math.max(0, messages.length - historyPage) : from;
      // detailSlice 同时带回 summary，避免再单独调用 store.summary 复制一次元数据。
      const slice = store.detailSlice(sessionId, start);
      if (!slice) return null;
      frame = { ...enrich(slice.summary), messageCount: messages.length };
      if (reset) frame.reset = true;
      frame.messagesFrom = start;
      frame.messages = slice.messages;
      // 保存原始引用；后续用它与 store 里的对象做引用比较。
      sentItems = messages;
      // 只有 reset 帧会刷新客户端的历史起点；增量帧沿用上次的起点。
      if (reset) sentStart = start;
    } else {
      // 只发元数据时才需要单独构造 summary；详情帧的 roleRun 保留全文。
      frame = { ...enrich(store.detailSummary(sessionId)), messageCount: messages.length };
    }
    return frame;
  };

  // 初次连接立刻推一帧全量快照（同样走队列，保留背压语义）。
  queue.enqueue(sessionId, () => buildDetail(true));
  const unsubscribe = store.subscribe((event) => {
    // removed 事件同样带原 id，保持原样转发。
    if (event.id !== sessionId) return;
    if (event.removed) {
      queue.enqueue(event.id, () => enrich(event));
      return;
    }
    queue.enqueue(event.id, () => buildDetail(false));
  });
  const ping = setInterval(() => {
    if (!queue.isBlocked) writeChunk(": ping\n\n");
  }, 20_000);
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(ping);
    unsubscribe();
    stopGzip();
  };
  res.on("error", stop);
  res.on("close", stop);
  req.on("close", stop);
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new HttpError(413, "请求过大");
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "请求不是 JSON");
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...securityHeaders(),
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

async function statFile(file: string): Promise<fs.Stats | undefined> {
  try {
    return await fs.promises.stat(file);
  } catch {
    return undefined;
  }
}

/** 静态文件用 size+mtime 生成弱 ETag：内容没变就不必重传。 */
function weakEtag(stat: fs.Stats): string {
  return `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
}

function matchesEtag(header: string, etag: string): boolean {
  return header.split(",").some((part) => {
    const value = part.trim();
    return value === "*" || value === etag;
  });
}

async function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  webDist: string,
  pathname: string,
): Promise<void> {
  const root = path.resolve(webDist);
  const requested = pathname === "/" ? "/index.html" : pathname;
  const file = path.resolve(root, `.${requested}`);
  const relative = path.relative(root, file);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    res.writeHead(403, { ...securityHeaders(), "Content-Type": "text/plain; charset=utf-8" });
    res.end("forbidden");
    return;
  }
  const fileStat = await statFile(file);
  if (fileStat?.isFile()) {
    // Vite 的 /assets/* 是内容哈希文件，可以长期缓存；其余（尤其 index.html）不缓存。
    sendFile(req, res, file, requested.startsWith("/assets/") ? IMMUTABLE_CACHE : NO_CACHE, fileStat);
    return;
  }
  const index = path.join(root, "index.html");
  const indexStat = await statFile(index);
  if (!path.extname(requested) && indexStat?.isFile()) {
    sendFile(req, res, index, NO_CACHE, indexStat);
    return;
  }
  if (!indexStat) {
    res.writeHead(200, { ...securityHeaders(), "Content-Type": "text/plain; charset=utf-8" });
    res.end("qubius 服务已启动。开发时打开 Vite，或先构建 web/dist。");
    return;
  }
  res.writeHead(404, { ...securityHeaders(), "Content-Type": "text/plain; charset=utf-8" });
  res.end("not found");
}

function sendImage(res: ServerResponse, file: string, mediaType: ImageMediaType): void {
  const stat = fs.statSync(file);
  res.writeHead(200, {
    ...securityHeaders(),
    "Content-Type": mediaType,
    "Content-Length": stat.size,
    "Cache-Control": "private, max-age=31536000, immutable",
  });
  const stream = fs.createReadStream(file);
  // 文件在 stat 与打开之间消失时不能让未处理的 'error' 事件杀死进程。
  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
  stream.pipe(res);
}

function sendFile(
  req: IncomingMessage,
  res: ServerResponse,
  file: string,
  cacheControl: string,
  stat: fs.Stats,
): void {
  const ext = path.extname(file);
  const types: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".webmanifest": "application/manifest+json",
    ".json": "application/json; charset=utf-8",
    ".map": "application/json; charset=utf-8",
    ".woff2": "font/woff2",
  };
  const etag = weakEtag(stat);
  const headers: Record<string, string | number> = {
    ...securityHeaders(),
    "Content-Type": types[ext] || "application/octet-stream",
    "Cache-Control": cacheControl,
    "Content-Length": stat.size,
    ETag: etag,
  };
  if (matchesEtag(headerValue(req.headers["if-none-match"]), etag)) {
    // 304 只回校验信息，不带正文，也不需要 Content-Length。
    delete headers["Content-Length"];
    res.writeHead(304, headers);
    res.end();
    return;
  }
  res.writeHead(200, headers);
  const stream = fs.createReadStream(file);
  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
  stream.pipe(res);
}
