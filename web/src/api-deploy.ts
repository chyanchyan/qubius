/* 部署页用到的接口契约。服务端在 /api/deploy 下提供状态、提交和任务轮询。 */
import { request, type PermissionLevel } from "./api";

export type DeployPermission = PermissionLevel;

export interface DeployProject {
  id: string;
  name: string;
  path: string;
  permission: DeployPermission;
  /** 非 git 目录：每个对话使用独立子目录。 */
  isolated: boolean;
}

export interface DeployForm {
  startPrimary: boolean;
  startSecondary: boolean;
  clonePeer: boolean;
  /** 构建前从各 checkout 的远端（默认 origin）快进拉取当前分支。 */
  pullLatest: boolean;
  primaryPort: number;
  secondaryPort: number;
  publicHost: string;
  publicHostSecondary: string;
  /** 额外允许的 Host（逗号分隔）。 */
  allowedHostsExtra: string;
  lanHost: string;
  configDir: string;
  primaryDir: string;
  secondaryDir: string;
  dataPrimary: string;
  dataSecondary: string;
  primaryRepoUrl: string;
  secondaryRepoUrl: string;
  primaryRef: string;
  terminal: boolean;
  maxConcurrent: number;
  approvalTimeoutMinutes: number;
  /** 会话/请求上限；范围见 docs/reference.md。 */
  limits: {
    transcriptBytes: number;
    transcriptMessages: number;
    messageText: number;
    requestBodyBytes: number;
    historyPage: number;
  };
  /** 局域网登录入口（lan-proxy 表单登录 + 长期 Cookie）。 */
  lanEnabled: boolean;
  /** 留空表示沿用已保存的密码；首次启用时自动生成。 */
  lanAuthPassword: string;
  /** 仅提交时用于校验两次输入一致；GET 不返回。 */
  lanAuthPasswordConfirm?: string;
  /** 服务端是否已有密码（GET 用）。 */
  lanAuthPasswordSet?: boolean;
  /** 已保存的密码明文（GET 用）；页面以密文回显，点眼睛看明文，提交时忽略。 */
  lanAuthPasswordCurrent?: string;
  archiveDir: string;
  archiveRetentionDays: number;
  nodeBin: string;
  projects: DeployProject[];
  /** 数据目录变化且旧目录有会话时的二次确认。 */
  confirmDataDirChange?: boolean;
  /** 数据目录变化时的处理方式：先迁移旧数据，或只切换并保留旧目录。 */
  dataDirAction?: "migrate" | "keep";
  /** 页面已确认部署可以先停止当前实例（Windows 部署任务据此跳过控制台提问）。 */
  confirmStopInstance?: boolean;
  /**
   * 本次部署强制重启：忽略“无变化”判定，并跳过进行中会话的忙碌保护。
   * 只作用于本次任务，不写入 env 文件。
   */
  forceRestart?: boolean;
}

export interface DeployInstanceInfo {
  role: "primary" | "secondary";
  repoDir: string;
  dataDir: string;
  port: number;
  running: boolean;
  head?: string;
  /** 实例报告的版本号；旧版服务端没有。 */
  version?: string;
}

export interface DeployJob {
  jobId: string;
  state: "running" | "success" | "failed";
  step: string;
  message: string;
  pid: number | null;
  startedAt: string;
  finishedAt: string | null;
  logTail?: string;
}

/** 配置文件清单里的一项；只含路径和元信息，不含文件内容。 */
export interface DeployConfigFile {
  key: string;
  label: string;
  kind: "config" | "settings" | "preference" | "secret" | "runtime" | "data";
  path: string;
  exists: boolean;
  sensitive: boolean;
  generated?: boolean;
  note?: string;
  size?: number;
  mtimeMs?: number;
}

/** 当前进程实际生效的配置摘要（部署页只读展示）。 */
export interface DeployCurrentConfig {
  dataDir: string;
  allowedHosts: string[];
  terminal: boolean;
  /** 局域网入口当前状态；不含密码。 */
  lan?: { enabled: boolean; passwordSet: boolean; file: string };
  archive?: { dir: string; retentionDays: number; instance: string };
  role: "primary" | "secondary";
}

export interface DeployState {
  setupRequired: boolean;
  repoDir: string;
  /** 首次部署时从当前 checkout 检测到的 origin（仅 http(s)），用于预填仓库地址。 */
  detectedRepoUrl?: string;
  configDir: string;
  configFile: string;
  envFile: string;
  /** envFile 的解析来源，与 deploy/lib.sh 的优先级一致。 */
  envSource: "QUBIUS_ENV" | "config-dir" | "repo" | "default";
  /** 显式配置的 GitHub 镜像（owner/repo，空串表示自动识别）；旧服务端没有这个字段。 */
  githubRepo?: string;
  role: "primary" | "secondary";
  /** 当前进程的配置摘要；旧服务端没有。 */
  current?: DeployCurrentConfig;
  /** 当前服务进程实际监听的端口，用来判断部署后本页面是否还能连上。 */
  port: number;
  /** 服务端运行的平台（如 win32、linux）；据此展示部署差异提示。 */
  platform: string;
  nodeVersion: string;
  form: DeployForm;
  instances: DeployInstanceInfo[];
  job: DeployJob | null;
  /** QUBIUS_PROJECTS_FILE 读取/解析失败时的说明；此时 form.projects 不可信。 */
  projectsError?: string;
  /** 检测到的旧版默认配置目录。 */
  legacyConfigs?: LegacyConfigCandidate[];
  /** 用户已忽略的旧配置目录（绝对路径）。 */
  legacyConfigsIgnored?: string[];
  /** 配置文件清单；旧服务端没有这个字段。 */
  configFiles?: DeployConfigFile[];
}

/** 旧版默认配置目录里可迁移的一个文件。 */
export interface LegacyConfigFileInfo {
  name: string;
  size: number;
}

export interface LegacyConfigCandidate {
  path: string;
  origin: string;
  files: LegacyConfigFileInfo[];
  hasConfig: boolean;
  /** 当前配置目录已有同名但内容不同的文件；确认覆盖后可以迁移。 */
  conflicts: string[];
}

export interface LegacyMigrationResult {
  path: string;
  copied: string[];
  unchanged: string[];
  /** 内容不同、按确认覆盖掉的文件。 */
  overwritten: string[];
  /** 覆盖时生成的备份文件名（相对当前配置目录）。 */
  backups: string[];
  deleted: string[];
  leftovers: string[];
  removedDir: boolean;
}

export function getDeployState(signal?: AbortSignal): Promise<DeployState> {
  return request("/api/deploy", undefined, signal);
}

/** 把旧配置目录的文件迁移到当前配置目录；服务端会校验后删除旧文件。 */
export function migrateLegacyConfig(
  path: string,
  options: { overwrite?: boolean } = {},
  signal?: AbortSignal,
): Promise<{ ok: true; result: LegacyMigrationResult }> {
  return request(
    "/api/deploy/legacy-migrate",
    {
      method: "POST",
      body: JSON.stringify({
        path,
        confirm: true,
        ...(options.overwrite ? { overwrite: true } : {}),
      }),
    },
    signal,
  );
}

/** 忽略/恢复旧配置目录的迁移提示。 */
export function setLegacyConfigIgnored(
  path: string,
  ignored: boolean,
  signal?: AbortSignal,
): Promise<{ ok: true; path: string; ignored: boolean }> {
  return request(
    "/api/deploy/legacy-ignore",
    { method: "POST", body: JSON.stringify({ path, ignored }) },
    signal,
  );
}

/** GitHub 公开镜像 main 分支的版本与当前运行版本的对照。 */
export interface GithubVersionState {
  repo?: string;
  version?: string;
  current?: string;
  status: "same" | "behind" | "ahead" | "unknown";
  checkedAt: string;
  error?: string;
}

export function getGithubVersion(signal?: AbortSignal): Promise<GithubVersionState> {
  return request("/api/deploy/github-version", undefined, signal);
}

/**
 * 保存 GitHub 镜像地址（owner/repo 或 GitHub URL；空串表示自动识别）。
 * 只改 env 里的这一个键，立即生效，不触发重新部署。
 */
export function saveGithubRepo(
  repo: string,
  signal?: AbortSignal,
): Promise<{ ok: true; repo: string }> {
  return request(
    "/api/deploy/github-repo",
    { method: "POST", body: JSON.stringify({ repo }) },
    signal,
  );
}

/**
 * 把 GitHub 镜像地址统一成完整 HTTPS 地址，供部署页输入框常驻显示。
 * 服务端保存的是归一化后的 owner/repo，这里也接受完整的 GitHub URL 和 ssh 形式；
 * 识别不了的其它地址原样返回。
 */
export function githubRepoAddress(repo: string): string {
  const value = repo.trim();
  if (!value) return "";
  const match = /^(?:https?:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(value);
  return match ? `https://github.com/${match[1]}/${match[2]}` : value;
}

/** 局域网入口一次性信息：只在部署响应里出现，后续 GET 不含密码。 */
export interface DeployLanInfo {
  password: string;
  urls: string[];
}

export interface DeployOneTimeInfo {
  lan?: DeployLanInfo;
}

/** 数据目录迁移的统计；旧版服务端不返回这个字段。 */
export interface DataDirMigrationResult {
  from: string;
  to: string;
  files: number;
  bytes: number;
  skipped: number;
  updated: number;
  excluded: number;
  worktrees: number;
  ignored: number;
}

/**
 * 提交部署表单；成功时服务端返回 202、后台任务 id，以及一次性凭据。
 * dataDirAction=migrate 时服务端会先复制旧数据，复制较大的目录可能需要更久，
 * 调用方可以传 timeoutMs 放宽请求超时。
 */
export function applyDeploy(
  form: DeployForm,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<{
  ok: true;
  jobId: string;
  oneTime?: DeployOneTimeInfo;
  dataDirMigration?: DataDirMigrationResult;
}> {
  return timeoutMs === undefined
    ? request("/api/deploy/apply", { method: "POST", body: JSON.stringify(form) }, signal)
    : request("/api/deploy/apply", { method: "POST", body: JSON.stringify(form) }, signal, timeoutMs);
}

export function getDeployStatus(signal?: AbortSignal): Promise<{ job: DeployJob | null }> {
  return request("/api/deploy/status", undefined, signal);
}

/**
 * 一键更新部署：服务端按当前已保存的配置重新部署，并在构建前从 GitHub
 * 远端快进拉取（没有 GitHub 远端时回落到 origin）。不需要提交表单。
 */
export function updateDeploy(
  signal?: AbortSignal,
  options: { confirmStopInstance?: boolean; forceRestart?: boolean } = {},
): Promise<{ ok: true; jobId: string; oneTime?: DeployOneTimeInfo }> {
  return request(
    "/api/deploy/update",
    {
      method: "POST",
      body: JSON.stringify({
        confirmStopInstance: options.confirmStopInstance === true,
        forceRestart: options.forceRestart === true,
      }),
    },
    signal,
  );
}

export interface SetLanPasswordResult {
  ok: true;
  lan: {
    urls: string[];
    note: string;
  };
}

/** 设置局域网登录密码：两次必须一致，成功后 lan-proxy 使用新密码。 */
export function setLanPassword(
  password: string,
  confirm: string,
  signal?: AbortSignal,
): Promise<SetLanPasswordResult> {
  return request(
    "/api/deploy/lan-credentials",
    { method: "POST", body: JSON.stringify({ password, confirm }) },
    signal,
  );
}

/** 409「数据目录变化且旧目录有会话」：前端弹二次确认后带 confirm 重试。 */
export function isDataDirChangeError(reason: unknown): reason is Error & {
  currentDataDir: string;
  targetDataDir: string;
  sessions: number;
} {
  return reason instanceof Error && (reason as { code?: unknown }).code === "data-dir-change";
}

/** 409「已有部署任务在运行」：前端应改为轮询现有任务，而不是留在 idle。 */
export function isDeployBusyError(reason: unknown): boolean {
  if (!(reason instanceof Error)) return false;
  // 新服务端在错误体里带 code；优先按结构判断，兼容更精确。
  if ((reason as { code?: unknown }).code === "busy") return true;
  // 旧服务端只有中文文案，保留 fallback。
  return reason.message.includes("已有部署任务");
}

/**
 * 409 busy 的 kind：deploy（或缺失）表示部署任务，其它值（apply/restore/reclaim 等）
 * 说明占用锁的是公网入口任务，不能误去轮询部署状态。
 */
export function deployBusyKind(reason: unknown): string | undefined {
  if (!isDeployBusyError(reason)) return undefined;
  const kind = (reason as { kind?: unknown }).kind;
  return typeof kind === "string" && kind ? kind : undefined;
}

/** 409 residual：部署锁空闲，但仍有残留进程占用入口，需要先去公网入口面板回收。 */
export function isDeployResidualError(reason: unknown): boolean {
  return reason instanceof Error && (reason as { code?: unknown }).code === "residual";
}

/** residual 错误里服务端给出的残留进程列表。 */
export function deployResidualPids(reason: unknown): number[] {
  if (!isDeployResidualError(reason)) return [];
  const pids = (reason as { remainingPids?: unknown }).remainingPids;
  if (!Array.isArray(pids)) return [];
  return pids.filter((pid): pid is number => typeof pid === "number" && Number.isInteger(pid));
}
