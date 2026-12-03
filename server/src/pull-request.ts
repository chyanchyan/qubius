import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { childEnv } from "./child-env.js";
import type { FeatureContext, FeatureHandler, FeatureResult } from "./feature-routes.js";
import { GitActionBusyError, withGitAction } from "./git-lock.js";
import {
  PullRequestFollowUpStore,
  checkRoundKey,
  commentKey,
  parseFollowUpSettings,
  runFollowUp,
  type FollowUpView,
  type RunFollowUpResult,
} from "./pr-followup.js";
import { isSessionBusy } from "./session-lock.js";
import type { SessionCore } from "./types.js";
import { isSessionBranch, redactGitCredentials } from "./worktree.js";

const exec = promisify(execFile);

/**
 * 会话分支的 PR/MR 状态和创建。
 *
 * 路由契约（由 web 端一起使用）：
 * - GET  /api/sessions/<id>/pull-request
 * - POST /api/sessions/<id>/pull-request
 * - POST /api/sessions/<id>/pull-request/auto-merge
 * - GET  /api/sessions/<id>/pull-request/follow-up
 * - POST /api/sessions/<id>/pull-request/follow-up
 *
 * 通过本机已登录的 gh / glab CLI 操作，不在 qubius 里保存托管平台 token。
 * 托管平台命令走可注入的 CommandRunner，测试不需要真的装 gh/glab。
 */

const ROUTE_RE = /^\/api\/sessions\/([^/]+)\/pull-request(?:\/(auto-merge|follow-up))?$/;
const REMOTE_TIMEOUT_MS = 10_000;
const BRANCH_TIMEOUT_MS = 10_000;
const VIEW_TIMEOUT_MS = 20_000;
const AUTO_MERGE_TIMEOUT_MS = 60_000;
const PUSH_TIMEOUT_MS = 120_000;
const CREATE_TIMEOUT_MS = 120_000;
const MAX_TITLE = 200;
const MAX_BODY = 20_000;
const MAX_ERROR_TEXT = 600;

/** 只读 git 查询禁用 fsmonitor；push 等写操作不加，保持用户正常配置。 */
const READ_ONLY_GIT = ["-c", "core.fsmonitor=false"] as const;

const GH_VIEW_ARGS = [
  "pr",
  "view",
  "--json",
  "number,url,state,title,mergeable,statusCheckRollup,headRefName,baseRefName,"
    + "headRefOid,autoMergeRequest,comments,reviews",
];
const GLAB_VIEW_ARGS = ["mr", "view", "--output", "json"];
const GH_REPO_MERGE_ARGS = [
  "repo",
  "view",
  "--json",
  "mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed",
];

/** 一个检查项的归一化结果；status/conclusion 统一小写。 */
export interface PullRequestCheck {
  name: string;
  status: string;
  conclusion: string | null;
  url?: string;
}

/** 托管平台上的一条评论或 review 正文；只保留渲染和自动跟进需要的字段。 */
export interface PullRequestComment {
  id: string;
  author?: string;
  body: string;
  url?: string;
  createdAt?: string;
  kind: "comment" | "review";
}

export type AutoMergeMethod = "squash" | "merge" | "rebase";

/** 当前 PR/MR 的自动合并状态。 */
export interface AutoMergeState {
  supported: boolean;
  enabled: boolean;
  /** GitHub 为 squash/merge/rebase；GitLab 的流水线自动合并为 pipeline。 */
  method?: string;
  /** GitHub 仓库允许的方式，只在开启/关闭操作后返回。 */
  allowedMethods?: AutoMergeMethod[];
}

/** GET/POST 共用的响应体。 */
export interface PullRequestStatus {
  supported: boolean;
  /** 支持的平台标识（github/gitlab）；不支持的远端放域名。 */
  host: string | null;
  exists: boolean;
  url?: string;
  number?: number;
  state?: string;
  title?: string;
  mergeable?: string;
  /** 当前 head commit；自动跟进用它判断是不是新的检查轮次。 */
  headSha?: string;
  autoMerge?: AutoMergeState;
  /** 最多保留最近若干条；只有启用自动跟进时才读取评论。 */
  comments?: PullRequestComment[];
  /** 当前会话的自动跟进配置和上次结果。 */
  followUp?: FollowUpView;
  checks: PullRequestCheck[];
  error?: string;
  /** 只在 POST 成功创建后出现。 */
  created?: boolean;
}

export interface CommandRunnerOptions {
  cwd: string;
  timeoutMs?: number;
}

export interface CommandOutput {
  stdout: string;
  stderr: string;
}

/** 执行 git / gh / glab。测试注入假实现，避免依赖本机 CLI。 */
export interface CommandRunner {
  run(command: string, args: string[], options: CommandRunnerOptions): Promise<CommandOutput>;
}

/**
 * gh / glab 自己的认证变量：无交互部署常靠它们登录 CLI。它们不属于 qubius
 * 的服务凭据，被 childEnv 过滤后 CLI 会变成“未登录”，因此按命令重新注入。
 */
const CLI_AUTH_ENV: Record<string, readonly string[]> = {
  gh: ["GH_TOKEN", "GITHUB_TOKEN", "GH_HOST"],
  glab: ["GITLAB_TOKEN", "GITLAB_HOST", "GITLAB_API_HOST"],
};

export const defaultCommandRunner: CommandRunner = {
  async run(command, args, options) {
    const env: NodeJS.ProcessEnv = { ...childEnv(process.env), GIT_TERMINAL_PROMPT: "0" };
    for (const name of CLI_AUTH_ENV[command] ?? []) {
      const value = process.env[name];
      if (typeof value === "string" && value) env[name] = value;
    }
    const { stdout, stderr } = await exec(command, args, {
      cwd: options.cwd,
      timeout: options.timeoutMs ?? VIEW_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 4_000_000,
      // 交互式凭据提示会让命令一直挂着；需要用户先在本机登录 CLI。
      // 其余服务进程的令牌/密钥不透给 gh/glab/git。
      env,
    });
    return { stdout: String(stdout), stderr: String(stderr) };
  },
};

/**
 * 从 git remote URL 取出主机名（小写）。支持 https/ssh（带端口）和
 * scp 风格的 `git@host:owner/repo.git`；忽略 userinfo、端口和 `.git`。
 */
export function parseRemoteHost(remoteUrl: string): string | null {
  const text = (remoteUrl || "").trim();
  if (!text) return null;
  let authority: string | null = null;
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(text);
  if (scheme) {
    authority = scheme[1] ?? null;
  } else {
    // scp 风格：git@github.com:owner/repo.git；排除 https:// 这类带双斜杠的地址。
    const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)/.exec(text);
    if (scp) authority = scp[1] ?? null;
  }
  if (!authority) return null;
  const at = authority.lastIndexOf("@");
  if (at >= 0) authority = authority.slice(at + 1);
  const colon = authority.indexOf(":");
  if (colon >= 0) authority = authority.slice(0, colon);
  const host = authority.toLowerCase();
  return host || null;
}

/**
 * 从远端 URL 取项目路径（`owner/repo` 或 GitLab 的 `group/sub/repo`），
 * 去掉首尾斜杠和 `.git`。GitLab API 需要它来定位 notes。
 */
export function parseRemoteProjectPath(remoteUrl: string): string | null {
  const text = (remoteUrl || "").trim();
  if (!text) return null;
  let rest: string | null = null;
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]+(\/[^?#]*)?/i.exec(text);
  if (scheme) {
    rest = scheme[1] ?? "";
  } else {
    // scp 风格：git@github.com:owner/repo.git；排除 https:// 之类带双斜杠的地址。
    const scp = /^(?:[^@/\s]+@)?[^:/\s]+:(?!\/\/)(.+)$/.exec(text);
    if (scp) rest = scp[1] ?? "";
  }
  if (rest === null) return null;
  const project = rest.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  return project || null;
}

/** github.* / gitlab（含自建域名）识别；其它托管平台不支持。 */
export function detectProvider(host: string | null): "github" | "gitlab" | null {
  if (!host) return null;
  const value = host.toLowerCase().replace(/\.$/, "");
  if (value === "github.com" || value.startsWith("github.")) return "github";
  // 按 `.` 和 `-` 拆域名标签，只认恰好为 gitlab 的标签：notgitlab 不误判，
  // my-gitlab.example.com / gitlab-ssh.example.com 仍能识别。
  const labels = value.split(/[.-]/);
  if (value === "gitlab.com" || labels.includes("gitlab")) return "gitlab";
  return null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * 托管平台返回的链接只接受 http/https。gh/glab 的输出来自远端，
 * `javascript:`、`data:`、`file:` 之类在浏览器里点开有执行风险，统一丢弃。
 */
export function safeWebUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** 先做协议白名单，再按既有规则去掉 URL 里的 userinfo 凭证。 */
function normalizedWebUrl(value: string | undefined): string | undefined {
  const safe = safeWebUrl(value);
  return safe ? redactGitCredentials(safe) : undefined;
}

/** 多个候选字段中取第一个能通过协议白名单的链接。 */
function firstWebUrl(...candidates: unknown[]): string | undefined {
  for (const candidate of candidates) {
    const url = normalizedWebUrl(asString(candidate));
    if (url) return url;
  }
  return undefined;
}

/**
 * GitHub statusCheckRollup 的条目可能是 CheckRun（name/status/conclusion/
 * detailsUrl），也可能是旧的 StatusContext（context/state/targetUrl）。
 * 两者都归一化成同样的结构。
 */
export function normalizeGithubChecks(raw: unknown): PullRequestCheck[] {
  if (!Array.isArray(raw)) return [];
  const checks: PullRequestCheck[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const name = asString(record.name) ?? asString(record.context);
    if (!name) continue;
    let status: string;
    let conclusion: string | null;
    const checkStatus = asString(record.status);
    if (checkStatus) {
      status = checkStatus.toLowerCase();
      const checkConclusion = asString(record.conclusion);
      conclusion = checkConclusion ? checkConclusion.toLowerCase() : null;
    } else {
      // StatusContext 只有 state（SUCCESS/FAILURE/ERROR/PENDING）。
      const state = asString(record.state)?.toLowerCase();
      if (state === "pending" || state === "expected") {
        status = "in_progress";
        conclusion = null;
      } else if (state) {
        status = "completed";
        conclusion = state;
      } else {
        status = "unknown";
        conclusion = null;
      }
    }
    // detailsUrl/targetUrl 由托管平台返回，理论上是公开链接，但仍可能带上
    // https://user:token@ 形式的凭证，统一和 git 输出一样脱敏。
    const url = firstWebUrl(record.detailsUrl, record.targetUrl);
    checks.push({
      name,
      status,
      conclusion,
      ...(url ? { url } : {}),
    });
  }
  return checks;
}

function authorName(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  return asString(record.login) ?? asString(record.username) ?? asString(record.name);
}

/** 评论 id 统一成字符串；兼容数字 databaseId 和字符串 node id。 */
function commentId(record: Record<string, unknown>): string {
  for (const value of [record.id, record.fullDatabaseId, record.databaseId]) {
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return "";
}

function commentTimestamp(record: Record<string, unknown>): string | undefined {
  const raw = asString(record.createdAt)
    ?? asString(record.created_at)
    ?? asString(record.submittedAt)
    ?? asString(record.updatedAt);
  return raw && !Number.isNaN(Date.parse(raw)) ? new Date(raw).toISOString() : undefined;
}

const MAX_COMMENTS = 30;

/**
 * 把 GitHub PR 的 comments（issue 评论）和 reviews（review 正文）归一化。
 * 空正文（纯 approval / request changes）不当作评论，避免自动跟进空消息。
 */
export function normalizeGithubComments(
  commentsRaw: unknown,
  reviewsRaw: unknown,
): PullRequestComment[] {
  const result: PullRequestComment[] = [];
  const push = (item: unknown, kind: "comment" | "review"): void => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return;
    const record = item as Record<string, unknown>;
    const body = asString(record.body);
    if (!body) return;
    // GitHub 评论 id 可能是数字（issue comment）或字符串（review node id）。
    const id = commentId(record);
    if (!id) return;
    const url = firstWebUrl(record.url, record.html_url);
    const createdAt = commentTimestamp(record);
    // gh pr view 用 author；gh api 的 review comment 用 user。
    const author = authorName(record.author) ?? authorName(record.user);
    result.push({
      id,
      ...(author ? { author } : {}),
      body: truncateCommentBody(body),
      ...(url ? { url } : {}),
      ...(createdAt ? { createdAt } : {}),
      kind,
    });
  };
  if (Array.isArray(commentsRaw)) for (const item of commentsRaw) push(item, "comment");
  if (Array.isArray(reviewsRaw)) for (const item of reviewsRaw) push(item, "review");
  return result.slice(-MAX_COMMENTS);
}

/** GitLab notes（如果 glab 返回了 notes 数组）归一化；system note 不算评论。 */
export function normalizeGitlabNotes(raw: unknown): PullRequestComment[] {
  if (!Array.isArray(raw)) return [];
  const result: PullRequestComment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (record.system === true) continue;
    const body = asString(record.body);
    if (!body) continue;
    const id = commentId(record);
    if (!id) continue;
    const url = firstWebUrl(record.web_url, record.url);
    const createdAt = commentTimestamp(record);
    const author = authorName(record.author);
    result.push({
      id,
      ...(author ? { author } : {}),
      body: truncateCommentBody(body),
      ...(url ? { url } : {}),
      ...(createdAt ? { createdAt } : {}),
      kind: "comment",
    });
  }
  return result.slice(-MAX_COMMENTS);
}

function truncateCommentBody(body: string): string {
  return body.length > 2_000 ? `${body.slice(0, 2_000)}…` : body;
}

/** GitHub autoMergeRequest：非空对象表示已开启，mergeMethod 是仓库允许的方式。 */
export function parseGithubAutoMerge(raw: unknown): AutoMergeState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { supported: true, enabled: false };
  }
  const record = raw as Record<string, unknown>;
  const method = asString(record.mergeMethod)?.toLowerCase();
  return { supported: true, enabled: true, ...(method ? { method } : {}) };
}

/** GitLab：merge_when_pipeline_succeeds / auto_merge_enabled 任一为 true 即已开启。 */
export function parseGitlabAutoMerge(record: Record<string, unknown>): AutoMergeState {
  const enabled = record.merge_when_pipeline_succeeds === true || record.auto_merge_enabled === true;
  return enabled
    ? { supported: true, enabled: true, method: "pipeline" }
    : { supported: true, enabled: false };
}

/** gh repo view 的三个布尔字段 → 允许的合并方式。 */
export function parseGithubMergeMethods(raw: unknown): AutoMergeMethod[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const record = raw as Record<string, unknown>;
  const methods: AutoMergeMethod[] = [];
  if (record.squashMergeAllowed === true) methods.push("squash");
  if (record.mergeCommitAllowed === true) methods.push("merge");
  if (record.rebaseMergeAllowed === true) methods.push("rebase");
  return methods;
}

/** 自动合并命令；值统一用独立参数，编号只接受十进制数字。 */
export function autoMergeCommandArgs(
  provider: "github" | "gitlab",
  input: { enabled: boolean; method?: string; number: number },
): string[] {
  const number = String(input.number);
  if (provider === "github") {
    if (!input.enabled) return ["pr", "merge", number, "--disable-auto"];
    const method = input.method === "merge" || input.method === "rebase" || input.method === "squash"
      ? input.method
      : "squash";
    return ["pr", "merge", number, "--auto", `--${method}`];
  }
  if (input.enabled) return ["mr", "merge", number, "--auto-merge", "--yes"];
  return [
    "api",
    "--method",
    "POST",
    `projects/:full_path/merge_requests/${number}/cancel_merge_when_pipeline_succeeds`,
  ];
}

/** GitLab MR notes 接口；项目路径按 GitLab API 要求做 URL 编码。 */
export function gitlabNotesArgs(projectPath: string, number: number): string[] {
  const encoded = encodeURIComponent(projectPath);
  return [
    "api",
    `projects/${encoded}/merge_requests/${number}/notes?per_page=20&order_by=created_at&sort=desc`,
  ];
}

/** GitHub PR 行级 review comment；gh pr view 的 reviews 只有正文，没有行内评论。 */
export function githubReviewCommentsArgs(projectPath: string, number: number): string[] {
  // 每个路径段单独编码，保留分隔的 /：repos/owner/repo/pulls/1/comments。
  const encoded = projectPath.split("/").map((part) => encodeURIComponent(part)).join("/");
  return [
    "api",
    `repos/${encoded}/pulls/${number}/comments?per_page=20&sort=created&direction=desc`,
  ];
}

/** GitLab pipeline 的终态映射；其余 completed 语义外的状态按原值小写保留。 */
const GITLAB_PIPELINE_CONCLUSIONS: Record<string, string> = {
  success: "success",
  failed: "failure",
  canceled: "cancelled",
  cancelled: "cancelled",
  skipped: "skipped",
  manual: "manual",
};

const GITLAB_PIPELINE_IN_PROGRESS = new Set([
  "running",
  "pending",
  "created",
  "preparing",
  "waiting_for_resource",
  "scheduled",
]);

/** glab mr view 的 head_pipeline / pipeline 可能是对象或数组（取第一个）。 */
function gitlabPipelineStatus(record: Record<string, unknown>): string | undefined {
  const direct = asString(record.status);
  if (direct) return direct;
  const detailed = record.detailed_status;
  if (typeof detailed === "string") return asString(detailed);
  if (detailed && typeof detailed === "object") {
    const nested = detailed as Record<string, unknown>;
    return asString(nested.group) ?? asString(nested.text);
  }
  return undefined;
}

/**
 * 把 GitLab pipeline 归一化成一条检查。glab 的 JSON 不提供逐 job 结果，
 * 这里只暴露 pipeline 整体状态，前端按同一套 PullRequestCheck 渲染。
 */
export function normalizeGitlabPipeline(raw: unknown): PullRequestCheck[] {
  const source = Array.isArray(raw) ? raw[0] : raw;
  if (!source || typeof source !== "object") return [];
  const record = source as Record<string, unknown>;
  const rawStatus = gitlabPipelineStatus(record);
  if (!rawStatus) return [];
  const value = rawStatus.toLowerCase();
  let status: string;
  let conclusion: string | null;
  if (Object.prototype.hasOwnProperty.call(GITLAB_PIPELINE_CONCLUSIONS, value)) {
    status = "completed";
    conclusion = GITLAB_PIPELINE_CONCLUSIONS[value] ?? null;
  } else if (GITLAB_PIPELINE_IN_PROGRESS.has(value)) {
    status = "in_progress";
    conclusion = null;
  } else {
    status = value;
    conclusion = null;
  }
  const url = normalizedWebUrl(asString(record.web_url));
  return [{ name: "pipeline", status, conclusion, ...(url ? { url } : {}) }];
}

function mapGitlabMergeable(record: Record<string, unknown>): string | undefined {
  if (record.has_conflicts === true) return "conflicting";
  const raw = asString(record.detailed_merge_status) ?? asString(record.merge_status);
  if (!raw) return undefined;
  const value = raw.toLowerCase();
  if (["can_be_merged", "mergeable", "can_be_merged_recheck"].includes(value)) return "mergeable";
  if (["cannot_be_merged", "cannot_be_merged_recheck", "conflict", "conflicts"].includes(value)) {
    return "conflicting";
  }
  return value;
}

interface ParsedView {
  url?: string;
  number?: number;
  state?: string;
  title?: string;
  mergeable?: string;
  headSha?: string;
  autoMerge?: AutoMergeState;
  comments?: PullRequestComment[];
  checks: PullRequestCheck[];
}

function parseGithubView(stdout: string): ParsedView | null {
  const text = stdout.trim();
  if (!text) return null;
  const data = JSON.parse(text) as unknown;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  const parsed: ParsedView = { checks: normalizeGithubChecks(record.statusCheckRollup) };
  const url = normalizedWebUrl(asString(record.url));
  if (url) parsed.url = url;
  if (typeof record.number === "number") parsed.number = record.number;
  const state = asString(record.state);
  if (state) parsed.state = state.toLowerCase();
  const title = asString(record.title);
  if (title) parsed.title = title;
  const mergeable = asString(record.mergeable);
  if (mergeable) parsed.mergeable = mergeable.toLowerCase();
  const headSha = asString(record.headRefOid);
  if (headSha) parsed.headSha = headSha;
  parsed.autoMerge = parseGithubAutoMerge(record.autoMergeRequest);
  const comments = normalizeGithubComments(record.comments, record.reviews);
  if (comments.length > 0) parsed.comments = comments;
  return parsed;
}

function parseGitlabView(stdout: string): ParsedView | null {
  const text = stdout.trim();
  if (!text) return null;
  const data = JSON.parse(text) as unknown;
  // 不同 glab 版本可能返回对象；数组时取第一个。
  const record = Array.isArray(data) ? data[0] : data;
  if (!record || typeof record !== "object") return null;
  const item = record as Record<string, unknown>;
  const parsed: ParsedView = {
    checks: normalizeGitlabPipeline(item.head_pipeline ?? item.pipeline),
  };
  const url = firstWebUrl(item.web_url, item.url);
  if (url) parsed.url = url;
  if (typeof item.iid === "number") parsed.number = item.iid;
  const state = asString(item.state);
  if (state) parsed.state = state.toLowerCase();
  const title = asString(item.title);
  if (title) parsed.title = title;
  const mergeable = mapGitlabMergeable(item);
  if (mergeable) parsed.mergeable = mergeable;
  const headSha = asString(item.sha) ?? asString(item.head_sha);
  if (headSha) parsed.headSha = headSha;
  parsed.autoMerge = parseGitlabAutoMerge(item);
  const notes = normalizeGitlabNotes(item.notes ?? item.user_notes);
  if (notes.length > 0) parsed.comments = notes;
  return parsed;
}

interface RunnerFailure {
  code: string;
  text: string;
}

function readFailure(error: unknown): RunnerFailure {
  // git/gh/glab 的 stderr 可能带 https://user:token@host，先脱敏再交给上层。
  if (error && typeof error === "object") {
    const record = error as { code?: unknown; stderr?: unknown; stdout?: unknown; message?: unknown };
    const code = typeof record.code === "string" ? record.code : "";
    const stderr = typeof record.stderr === "string" ? record.stderr.trim() : "";
    const stdout = typeof record.stdout === "string" ? record.stdout.trim() : "";
    const message = typeof record.message === "string" ? record.message : "";
    return { code, text: redactGitCredentials(stderr || stdout || message) };
  }
  return {
    code: "",
    text: redactGitCredentials(error instanceof Error ? error.message : String(error)),
  };
}

function truncate(text: string): string {
  // readFailure 已脱敏；远端 URL 等直接传入的文本在这里再兜一次。
  const single = redactGitCredentials(text).replace(/\s+/g, " ").trim();
  return single.length > MAX_ERROR_TEXT ? `${single.slice(0, MAX_ERROR_TEXT)}…` : single;
}

const AUTH_RE = /not logged in|not logged into|not authenticated|authentication required|auth login|bad credentials|invalid token|http 401|401 unauthorized|login required|please authenticate|no oauth token|GH_TOKEN|GITLAB_TOKEN/i;
const NO_PR_RE = /no (?:open )?pull requests? found|no merge requests? found|no open merge requests?|could not find (?:a )?(?:pull request|merge request)|no (?:pull|merge) request for branch/i;
const ALREADY_EXISTS_RE = /already exists|already been created/i;

function isMissingCli(failure: RunnerFailure): boolean {
  return failure.code === "ENOENT" || /\bENOENT\b/.test(failure.text);
}

function cliName(provider: "github" | "gitlab"): string {
  return provider === "github" ? "gh" : "glab";
}

function providerLabel(provider: "github" | "gitlab"): string {
  return provider === "github" ? "PR" : "MR";
}

function missingCliMessage(provider: "github" | "gitlab"): string {
  return provider === "github"
    ? "未找到 gh CLI，请先安装并登录（gh auth login）"
    : "未找到 glab CLI，请先安装并登录（glab auth login）";
}

function authMessage(provider: "github" | "gitlab"): string {
  return provider === "github"
    ? "gh 未登录，请先在终端运行 gh auth login"
    : "glab 未登录，请先在终端运行 glab auth login";
}

interface Target {
  supported: boolean;
  host: string | null;
  provider: "github" | "gitlab" | null;
  /** origin 的项目路径；GitLab notes 接口需要。 */
  remotePath?: string | null;
  error?: string;
}

function unsupportedStatus(target: Target): PullRequestStatus {
  const status: PullRequestStatus = {
    supported: false,
    host: target.host,
    exists: false,
    checks: [],
  };
  if (target.error) status.error = target.error;
  return status;
}

/** 从会话 cwd 的 origin 远端判断托管平台。 */
async function resolveTarget(run: CommandRunner, session: SessionCore): Promise<Target> {
  if (!session.git) {
    return { supported: false, host: null, provider: null, error: "这个对话不是 git 仓库" };
  }
  let remoteUrl: string;
  try {
    const { stdout } = await run.run("git", [...READ_ONLY_GIT, "remote", "get-url", "origin"], {
      cwd: session.cwd,
      timeoutMs: REMOTE_TIMEOUT_MS,
    });
    remoteUrl = stdout.trim();
  } catch (error) {
    const failure = readFailure(error);
    return {
      supported: false,
      host: null,
      provider: null,
      error: failure.text ? `读取远端失败：${truncate(failure.text)}` : "这个仓库没有 origin 远端",
    };
  }
  if (!remoteUrl) {
    return { supported: false, host: null, provider: null, error: "这个仓库没有 origin 远端" };
  }
  const host = parseRemoteHost(remoteUrl);
  if (!host) {
    return { supported: false, host: null, provider: null, error: `无法识别远端地址：${truncate(remoteUrl)}` };
  }
  const provider = detectProvider(host);
  if (!provider) {
    return { supported: false, host, provider: null, error: `不支持的托管平台：${host}` };
  }
  return { supported: true, host, provider, remotePath: parseRemoteProjectPath(remoteUrl) };
}

interface ReadStatusOptions {
  /** 启用评论自动跟进时才额外读取 GitLab notes（GitHub 本来就在 view 里）。 */
  includeComments?: boolean;
  remotePath?: string | null;
}

/** glab mr view 之外补一次 notes；失败不影响主状态。 */
async function readGitlabComments(
  run: CommandRunner,
  cwd: string,
  remotePath: string | null | undefined,
  number: number,
): Promise<PullRequestComment[]> {
  if (!remotePath) return [];
  try {
    const { stdout } = await run.run("glab", gitlabNotesArgs(remotePath, number), {
      cwd,
      timeoutMs: VIEW_TIMEOUT_MS,
    });
    return normalizeGitlabNotes(JSON.parse(stdout));
  } catch {
    return [];
  }
}

/** gh pr view 之外补一次行级 review comment；失败不影响主状态。 */
async function readGithubComments(
  run: CommandRunner,
  cwd: string,
  remotePath: string | null | undefined,
  number: number,
): Promise<PullRequestComment[]> {
  if (!remotePath) return [];
  try {
    const { stdout } = await run.run("gh", githubReviewCommentsArgs(remotePath, number), {
      cwd,
      timeoutMs: VIEW_TIMEOUT_MS,
    });
    return normalizeGithubComments(JSON.parse(stdout), undefined);
  } catch {
    return [];
  }
}

/** 合并两批评论并按 id 去重，保留最近 MAX_COMMENTS 条。 */
function mergeComments(
  current: PullRequestComment[],
  extra: PullRequestComment[],
): PullRequestComment[] {
  const byId = new Map<string, PullRequestComment>();
  for (const comment of [...current, ...extra]) {
    if (comment.id) byId.set(comment.id, comment);
  }
  return [...byId.values()].slice(-MAX_COMMENTS);
}

async function readStatus(
  run: CommandRunner,
  provider: "github" | "gitlab",
  cwd: string,
  options: ReadStatusOptions = {},
): Promise<PullRequestStatus> {
  const command = cliName(provider);
  const args = provider === "github" ? GH_VIEW_ARGS : GLAB_VIEW_ARGS;
  try {
    const { stdout } = await run.run(command, args, { cwd, timeoutMs: VIEW_TIMEOUT_MS });
    let parsed: ParsedView | null;
    try {
      parsed = provider === "github" ? parseGithubView(stdout) : parseGitlabView(stdout);
    } catch {
      throw new Error("CLI 返回了无法解析的输出");
    }
    if (!parsed) {
      return { supported: true, host: provider, exists: false, checks: [] };
    }
    if (options.includeComments && typeof parsed.number === "number") {
      const extra = provider === "gitlab"
        ? await readGitlabComments(run, cwd, options.remotePath, parsed.number)
        : await readGithubComments(run, cwd, options.remotePath, parsed.number);
      if (extra.length > 0) parsed.comments = mergeComments(parsed.comments ?? [], extra);
    }
    return { supported: true, host: provider, exists: true, ...parsed };
  } catch (error) {
    const failure = readFailure(error);
    const empty: PullRequestStatus = { supported: true, host: provider, exists: false, checks: [] };
    if (isMissingCli(failure)) return { ...empty, error: missingCliMessage(provider) };
    if (AUTH_RE.test(failure.text)) return { ...empty, error: authMessage(provider) };
    if (NO_PR_RE.test(failure.text)) return empty;
    const detail = truncate(failure.text) || "命令执行失败";
    return { ...empty, error: `读取 ${providerLabel(provider)} 状态失败：${detail}` };
  }
}

interface CreateInput {
  title: string;
  body: string;
  base?: string;
}

function parseCreateInput(value: unknown): { input?: CreateInput; error?: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { error: "请求体必须是 JSON 对象" };
  }
  const record = value as Record<string, unknown>;
  if (typeof record.title !== "string") return { error: "请填写标题" };
  const title = record.title.trim();
  if (title.length === 0) return { error: "请填写标题" };
  if (title.length > MAX_TITLE) return { error: `标题不能超过 ${MAX_TITLE} 字` };
  if (record.body !== undefined && typeof record.body !== "string") {
    return { error: "正文必须是字符串" };
  }
  const body = typeof record.body === "string" ? record.body : "";
  if (body.length > MAX_BODY) return { error: `正文不能超过 ${MAX_BODY} 字` };
  if (record.base !== undefined && typeof record.base !== "string") {
    return { error: "base 必须是字符串" };
  }
  const base = typeof record.base === "string" ? record.base.trim() : "";
  return { input: { title, body, ...(base ? { base } : {}) } };
}

export function createCommandArgs(provider: "github" | "gitlab", input: CreateInput): string[] {
  // 值统一用 --flag=value：标题/正文以 “-” 开头时也不会被当成选项。
  if (provider === "github") {
    const args = ["pr", "create", `--title=${input.title}`, `--body=${input.body}`];
    if (input.base) args.push(`--base=${input.base}`);
    return args;
  }
  const args = ["mr", "create", `--title=${input.title}`, `--description=${input.body}`, "--yes"];
  if (input.base) args.push(`--target-branch=${input.base}`);
  return args;
}

function extractUrl(text: string): string | undefined {
  // 创建命令可能打印含凭证的 URL；先脱敏再作为响应字段返回。
  const match = /https?:\/\/[^\s"'<>)]+/.exec(redactGitCredentials(text));
  return safeWebUrl(match?.[0]);
}

/** rev-parse 失败或空输出时返回 null。 */
async function readCurrentBranch(run: CommandRunner, cwd: string): Promise<string | null> {
  try {
    const { stdout } = await run.run("git", [...READ_ONLY_GIT, "rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      timeoutMs: BRANCH_TIMEOUT_MS,
    });
    const branch = stdout.trim();
    return branch || null;
  } catch {
    return null;
  }
}

const SESSION_BRANCH_ERROR = "只允许为会话分支（qubius/、qoder/ 或 remote-coder/）创建 PR/MR";

type CreateOutcome =
  | { ok: true; status: PullRequestStatus }
  | { ok: false; status: number; error: string };

async function createPullRequest(
  run: CommandRunner,
  provider: "github" | "gitlab",
  session: SessionCore,
  input: CreateInput,
): Promise<PullRequestStatus> {
  const empty: PullRequestStatus = { supported: true, host: provider, exists: false, checks: [] };
  // 普通 push，不 force：远端拒绝时把原因交给用户。
  try {
    await run.run("git", ["push", "-u", "origin", "HEAD"], {
      cwd: session.cwd,
      timeoutMs: PUSH_TIMEOUT_MS,
    });
  } catch (error) {
    const failure = readFailure(error);
    return { ...empty, error: `推送分支失败：${truncate(failure.text) || "git push 执行失败"}` };
  }

  try {
    const result = await run.run(cliName(provider), createCommandArgs(provider, input), {
      cwd: session.cwd,
      timeoutMs: CREATE_TIMEOUT_MS,
    });
    const createdUrl = extractUrl(result.stdout) ?? extractUrl(result.stderr);
    const status = await readStatus(run, provider, session.cwd);
    const merged: PullRequestStatus = {
      ...status,
      supported: true,
      host: provider,
      created: true,
    };
    if (!merged.exists && createdUrl && !merged.url) merged.url = createdUrl;
    return merged;
  } catch (error) {
    const failure = readFailure(error);
    if (isMissingCli(failure)) return { ...empty, error: missingCliMessage(provider) };
    if (AUTH_RE.test(failure.text)) return { ...empty, error: authMessage(provider) };
    if (ALREADY_EXISTS_RE.test(failure.text)) {
      return { ...empty, error: `这个分支已经有 ${providerLabel(provider)}` };
    }
    const detail = truncate(failure.text) || "命令执行失败";
    return { ...empty, error: `创建 ${providerLabel(provider)} 失败：${detail}` };
  }
}

export interface AutoMergeInput {
  enabled: boolean;
  method?: AutoMergeMethod;
}

/** 校验 auto-merge 请求；方法只接受 GitLab/GitHub 共有的三种。 */
export function parseAutoMergeInput(value: unknown): { input?: AutoMergeInput; error?: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { error: "请求体必须是 JSON 对象" };
  }
  const record = value as Record<string, unknown>;
  if (typeof record.enabled !== "boolean") return { error: "enabled 必须是布尔值" };
  let method: AutoMergeMethod | undefined;
  if (record.method !== undefined) {
    if (record.method !== "squash" && record.method !== "merge" && record.method !== "rebase") {
      return { error: "method 必须是 squash、merge 或 rebase" };
    }
    method = record.method;
  }
  return { input: { enabled: record.enabled, ...(method ? { method } : {}) } };
}

function autoMergeActionLabel(enabled: boolean): string {
  return enabled ? "开启自动合并" : "关闭自动合并";
}

/** CLI 失败统一映射：缺 CLI / 未登录给安装登录提示，其余带原始 stderr 摘要。 */
function cliActionError(
  provider: "github" | "gitlab",
  failure: RunnerFailure,
  action: string,
): string {
  if (isMissingCli(failure)) return missingCliMessage(provider);
  if (AUTH_RE.test(failure.text)) return authMessage(provider);
  const detail = truncate(failure.text) || "命令执行失败";
  return `${action}失败：${detail}`;
}

export interface PullRequestHandlerOptions {
  /** 测试注入的命令执行器；缺省走本机真实 CLI。 */
  run?: CommandRunner;
  /** 测试注入的自动跟进记录；缺省按 ctx.config.dataDir 创建并复用。 */
  followUpStore?: PullRequestFollowUpStore;
  /** 测试注入时钟，影响去重 TTL 和限流。 */
  now?: () => Date;
}

/**
 * 生成路由处理器。默认导出的 handlePullRequestRoutes 使用真实 CLI；
 * 测试用 createPullRequestHandler({ run }) 注入假 runner。
 */
export function createPullRequestHandler(options: PullRequestHandlerOptions = {}): FeatureHandler {
  const run = options.run ?? defaultCommandRunner;
  const now = options.now ?? (() => new Date());
  // 同一个 dataDir 只建一个 store，避免每个请求都重读文件。
  const followUpStores = new Map<string, PullRequestFollowUpStore>();
  // 同一会话只允许一个自动跟进在跑，轮询并发时共用结果。
  const followUpInFlight = new Map<string, Promise<RunFollowUpResult>>();

  function followUpStore(ctx: FeatureContext): PullRequestFollowUpStore {
    if (options.followUpStore) return options.followUpStore;
    const dataDir = ctx.config.dataDir;
    let store = followUpStores.get(dataDir);
    if (!store) {
      store = new PullRequestFollowUpStore(dataDir, now);
      followUpStores.set(dataDir, store);
    }
    return store;
  }

  function sendToSession(ctx: FeatureContext): (id: string, prompt: string) => Promise<{ ok: boolean; error?: string }> {
    return async (id, prompt) => {
      const check = ctx.runtime.canSubmit(id);
      if (!check.ok) return { ok: false, error: check.error };
      ctx.runtime.submit(id, { text: prompt, images: [] });
      return { ok: true };
    };
  }

  async function performFollowUp(
    ctx: FeatureContext,
    session: SessionCore,
    provider: "github" | "gitlab",
    status: PullRequestStatus,
    store: PullRequestFollowUpStore,
  ): Promise<RunFollowUpResult> {
    const existing = followUpInFlight.get(session.id);
    if (existing) return existing;
    const job = runFollowUp(
      store,
      {
        sessionId: session.id,
        projectId: session.projectId,
        provider,
        providerId: session.providerId,
        model: session.model,
        effort: session.effort,
        status,
        sendToSession: sendToSession(ctx),
        ...(ctx.createFollowUpSession ? { createSession: ctx.createFollowUpSession } : {}),
      },
      now(),
    ).finally(() => followUpInFlight.delete(session.id));
    followUpInFlight.set(session.id, job);
    return job;
  }

  /** 读取一次状态；启用评论跟进时顺带读取评论。 */
  async function readSessionStatus(
    ctx: FeatureContext,
    session: SessionCore,
    target: Target & { provider: "github" | "gitlab" },
    store: PullRequestFollowUpStore,
  ): Promise<PullRequestStatus> {
    const settings = store.settings(session.id);
    const status = await readStatus(run, target.provider, session.cwd, {
      includeComments: settings.enabled && settings.onComments,
      remotePath: target.remotePath,
    });
    status.followUp = store.view(session.id);
    return status;
  }

  /** GET 时顺带执行自动跟进；失败只记录到 followUp/error，不影响状态读取。 */
  async function applyFollowUp(
    ctx: FeatureContext,
    session: SessionCore,
    target: Target & { provider: "github" | "gitlab" },
    status: PullRequestStatus,
    store: PullRequestFollowUpStore,
  ): Promise<void> {
    if (!store.settings(session.id).enabled || !status.exists) return;
    const result = await performFollowUp(ctx, session, target.provider, status, store);
    status.followUp = store.view(session.id);
    if (result.error && !status.error) {
      status.error = result.error.startsWith("自动跟进")
        ? result.error
        : `自动跟进失败：${result.error}`;
    }
  }

  async function handleAutoMerge(
    ctx: FeatureContext,
    session: SessionCore,
    target: Target & { provider: "github" | "gitlab" },
    store: PullRequestFollowUpStore,
    raw: unknown,
  ): Promise<FeatureResult> {
    if (ctx.method !== "POST") {
      return { status: 405, body: { error: "不支持的请求方法" } };
    }
    const parsed = parseAutoMergeInput(raw);
    if (!parsed.input) return { status: 400, body: { error: parsed.error ?? "参数不正确" } };
    const provider = target.provider;
    const status = await readSessionStatus(ctx, session, target, store);
    if (!status.exists) {
      return {
        status: 400,
        body: { ...status, error: `当前分支还没有 ${providerLabel(provider)}，先创建再设置自动合并` },
      };
    }
    if (typeof status.number !== "number") {
      return { status: 400, body: { ...status, error: "无法读取 PR/MR 编号" } };
    }

    let method = parsed.input.method;
    let allowedMethods: AutoMergeMethod[] | undefined;
    if (parsed.input.enabled && provider === "github") {
      try {
        const { stdout } = await run.run("gh", GH_REPO_MERGE_ARGS, {
          cwd: session.cwd,
          timeoutMs: VIEW_TIMEOUT_MS,
        });
        allowedMethods = parseGithubMergeMethods(JSON.parse(stdout));
      } catch (error) {
        const failure = readFailure(error);
        const detail = isMissingCli(failure)
          ? missingCliMessage(provider)
          : AUTH_RE.test(failure.text)
            ? authMessage(provider)
            : `读取仓库合并设置失败：${truncate(failure.text) || "命令执行失败"}`;
        return { status: 200, body: { ...status, error: detail } };
      }
      if (allowedMethods.length === 0) {
        return { status: 200, body: { ...status, error: "仓库没有允许的合并方式，无法开启自动合并" } };
      }
      if (!method) method = allowedMethods[0];
      if (!allowedMethods.includes(method)) {
        return {
          status: 400,
          body: {
            ...status,
            error: `仓库不允许 ${method} 合并，可用方式：${allowedMethods.join("、")}`,
          },
        };
      }
    }

    const action = autoMergeActionLabel(parsed.input.enabled);
    const args = autoMergeCommandArgs(provider, {
      enabled: parsed.input.enabled,
      ...(method ? { method } : {}),
      number: status.number,
    });
    try {
      await run.run(cliName(provider), args, {
        cwd: session.cwd,
        timeoutMs: AUTO_MERGE_TIMEOUT_MS,
      });
    } catch (error) {
      const failure = readFailure(error);
      const next = await readSessionStatus(ctx, session, target, store);
      return { status: 200, body: { ...next, error: cliActionError(provider, failure, action) } };
    }

    const next = await readSessionStatus(ctx, session, target, store);
    if (next.autoMerge && allowedMethods) next.autoMerge.allowedMethods = allowedMethods;
    return { status: 200, body: next };
  }

  async function handleFollowUpConfig(
    ctx: FeatureContext,
    session: SessionCore,
    store: PullRequestFollowUpStore,
  ): Promise<FeatureResult> {
    if (ctx.method === "GET") {
      return { status: 200, body: { followUp: store.view(session.id) } };
    }
    if (ctx.method !== "POST") {
      return { status: 405, body: { error: "不支持的请求方法" } };
    }
    if (isSessionBusy(session.id)) {
      return { status: 409, body: { error: "对话正在归档或清理，请稍后再试" } };
    }
    let raw: unknown;
    try {
      raw = await ctx.readJson(ctx.req);
    } catch {
      return { status: 400, body: { error: "请求体不是合法的 JSON" } };
    }
    const previous = store.settings(session.id);
    const parsed = parseFollowUpSettings(raw, previous);
    if (!parsed.settings) {
      return { status: 400, body: { error: parsed.error ?? "参数不正确" } };
    }
    const next = parsed.settings;
    // 从关闭切到开启时，把当前失败检查和新评论记为已处理，避免立刻把历史
    // 事件再发给 agent。读取失败不阻止保存配置。
    const baseline: { checkKey?: string; commentIds?: string[] } = {};
    if (next.enabled && !previous.enabled) {
      const target = await resolveTarget(run, session);
      if (target.supported && target.provider) {
        const provider = target.provider;
        try {
          const status = await readStatus(run, provider, session.cwd, {
            includeComments: next.onComments,
            remotePath: target.remotePath,
          });
          if (status.exists) {
            if (next.onChecks) {
              const key = checkRoundKey(provider, status);
              if (key) baseline.checkKey = key;
            }
            if (next.onComments) {
              baseline.commentIds = (status.comments ?? []).map((comment) =>
                commentKey(provider, status, comment)
              );
            }
          }
        } catch {
          // 基线读取失败不影响开关本身。
        }
      }
    }
    const view = store.setSettings(session.id, next, baseline, now());
    return { status: 200, body: { followUp: view } };
  }

  return async (ctx: FeatureContext): Promise<FeatureResult | null> => {
    const match = ROUTE_RE.exec(ctx.url.pathname);
    if (!match) return null;
    const sessionId = match[1] ?? "";
    if (!sessionId) return null;
    const action = match[2] ?? "";
    if (ctx.method !== "GET" && ctx.method !== "POST") {
      return { status: 405, body: { error: "不支持的请求方法" } };
    }
    const session = ctx.store.get(sessionId);
    if (!session) return { status: 404, body: { error: "找不到对话" } };
    const store = followUpStore(ctx);

    if (action === "follow-up") {
      return handleFollowUpConfig(ctx, session, store);
    }

    if (action === "auto-merge") {
      const target = await resolveTarget(run, session);
      if (!target.supported || !target.provider) {
        return { status: 200, body: unsupportedStatus(target) };
      }
      let raw: unknown;
      if (ctx.method === "POST") {
        try {
          raw = await ctx.readJson(ctx.req);
        } catch {
          return { status: 400, body: { error: "请求体不是合法的 JSON" } };
        }
      }
      return handleAutoMerge(ctx, session, { ...target, provider: target.provider }, store, raw);
    }

    if (ctx.method === "GET") {
      const target = await resolveTarget(run, session);
      if (!target.supported || !target.provider) {
        const status = unsupportedStatus(target);
        status.followUp = store.view(session.id);
        return { status: 200, body: status };
      }
      const resolved = { ...target, provider: target.provider };
      const status = await readSessionStatus(ctx, session, resolved, store);
      await applyFollowUp(ctx, session, resolved, status, store);
      return { status: 200, body: status };
    }

    // POST：创建 PR/MR。运行/排队/等确认时先拒绝，避免推送和 agent 抢分支；
    // 归档/清理中的会话也不允许动 git。
    const busyPhase = session.phase === "queued"
      || session.phase === "running"
      || session.phase === "needs_input";
    if (session.turnActive || busyPhase) {
      return { status: 409, body: { error: "对话进行中，完成后再创建 PR/MR" } };
    }
    if (isSessionBusy(session.id)) {
      return { status: 409, body: { error: "对话正在归档或清理，请稍后再试" } };
    }
    let raw: unknown;
    try {
      raw = await ctx.readJson(ctx.req);
    } catch {
      return { status: 400, body: { error: "请求体不是合法的 JSON" } };
    }
    const parsed = parseCreateInput(raw);
    if (!parsed.input) {
      return { status: 400, body: { error: parsed.error ?? "参数不正确" } };
    }
    const target = await resolveTarget(run, session);
    if (!target.supported || !target.provider) {
      return { status: 200, body: unsupportedStatus(target) };
    }
    const provider = target.provider;
    const input = parsed.input;
    try {
      // 整个 push + create 流程和 GitPanel 共用同一把 git 锁。
      const outcome = await withGitAction(session.id, async (): Promise<CreateOutcome> => {
        // 先确认 HEAD 仍是要创建 PR 的会话分支：终端里切到 main 或历史数据
        // 的 cwd 就是项目目录时，不能把用户当前分支推走。
        const branch = await readCurrentBranch(run, session.cwd);
        if (!branch) {
          return { ok: false, status: 400, error: "无法读取当前分支，不能创建 PR/MR" };
        }
        if (!isSessionBranch(branch)) {
          return { ok: false, status: 400, error: SESSION_BRANCH_ERROR };
        }
        return { ok: true, status: await createPullRequest(run, provider, session, input) };
      });
      if (!outcome.ok) return { status: outcome.status, body: { error: outcome.error } };
      outcome.status.followUp = store.view(session.id);
      return { status: 200, body: outcome.status };
    } catch (error) {
      if (error instanceof GitActionBusyError) {
        return { status: 409, body: { error: "这个对话已有 git 操作在进行，请稍后再试" } };
      }
      // 预期错误都在 createPullRequest 内处理；这里兜底也不能把凭证带出去。
      const detail = truncate(error instanceof Error ? error.message : "");
      return {
        status: 500,
        body: { error: detail ? `创建 PR/MR 失败：${detail}` : "创建 PR/MR 失败" },
      };
    }
  };
}

export const handlePullRequestRoutes: FeatureHandler = createPullRequestHandler();
