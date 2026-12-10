import { request } from "./api";

export interface GitStatus {
  branch: string;
  clean: boolean;
  dirty: string[];
}

export interface GitPushResult {
  branch: string;
  committed: boolean;
  pushed: boolean;
  output: string;
}

/** 项目主检出的分支状态，用于会话列表搜索栏右侧的命令行风格提示。 */
export interface ProjectHeadStatus {
  /** 当前分支短名；分离 HEAD 时为 "HEAD"。 */
  branch: string;
  /** 未提交改动条目数（含未跟踪文件和目录）。 */
  dirty: number;
  /** 未提交改动里的新增条目数；未跟踪文件和目录也算新增。旧服务端不返回。 */
  added?: number;
  /** 未提交改动里的修改条目数（含改名/复制和未合并冲突）。旧服务端不返回。 */
  modified?: number;
  /** 未提交改动里的删除条目数。旧服务端不返回。 */
  deleted?: number;
  /** 相对上游分支的领先/落后提交数；没有上游时为 null。 */
  ahead: number | null;
  behind: number | null;
  /** 上游分支短名（如 origin/main）；没有上游时为 null。 */
  upstream: string | null;
}

/** 项目里会话分支的状态，用于列表里的分支标签和批量归档过滤。 */
export interface MergeStatus {
  /** 基准分支短名（main / master / origin/main…）；项目不是 git 或找不到时为 null。 */
  base: string | null;
  /** 已经合入 base 的会话分支名。 */
  merged: string[];
  /** 创建后从未提交过代码的会话分支名：分支没有带来任何改动。 */
  untouched: string[];
  /** 有未提交改动（含未跟踪文件）的会话分支名；旧服务端不返回。 */
  dirty?: string[];
  /**
   * 会话分支 tip 的提交时间（ISO），按分支名索引；旧服务端不返回。
   * 和会话的本轮开始时间比较，判断这一轮有没有产出提交。
   */
  tipTimes?: Record<string, string>;
  /** 主检出当前分支的状态；只有请求时带 head=1 才返回，旧服务端或非 git 项目为 null。 */
  head?: ProjectHeadStatus | null;
}

/**
 * `withHead` 为真时让服务端额外读一次主检出的分支状态（多一次 git status）。
 * 只有会话列表顶栏需要，项目列表等低频调用保持默认关闭。
 */
export function getMergeStatus(
  projectId: string,
  signal?: AbortSignal,
  withHead = false,
): Promise<MergeStatus> {
  return request(
    `/api/projects/${projectId}/merge-status${withHead ? "?head=1" : ""}`,
    undefined,
    signal,
  );
}

/**
 * 会话分支的落地状态。字段为 null 表示无法判断（仓库、reflog、远端或构建
 * 信息缺失），界面据此隐藏对应胶囊，不要按 false 显示成「未完成」。
 */
export interface SessionLandingStatus {
  git: boolean;
  branch: string | null;
  /** 合入判断用的本地基准分支（main / master）。 */
  base: string | null;
  /** 推送判断用的远端基准分支（origin/main / origin/master）。 */
  originBase: string | null;
  dirty: boolean | null;
  untouched: boolean | null;
  merged: boolean | null;
  pushed: boolean | null;
  deployed: boolean | null;
  /** 主实例正在运行的构建提交；没有构建信息时省略。 */
  deployedHead?: string;
}

export function getSessionLanding(id: string, signal?: AbortSignal): Promise<SessionLandingStatus> {
  return request(`/api/sessions/${encodeURIComponent(id)}/landing`, undefined, signal);
}

export type GitAction = "commit" | "commit-push" | "push";

export interface GitActionBody {
  action: GitAction;
  message?: string;
}

// push 可能要等远端握手和传输，比普通请求宽松。
const GIT_ACTION_TIMEOUT_MS = 120_000;

export function getGitStatus(id: string, signal?: AbortSignal): Promise<GitStatus> {
  return request(`/api/sessions/${id}/git`, undefined, signal);
}

export function runGitAction(id: string, body: GitActionBody, signal?: AbortSignal): Promise<GitPushResult> {
  return request(
    `/api/sessions/${id}/git`,
    { method: "POST", body: JSON.stringify(body) },
    signal,
    GIT_ACTION_TIMEOUT_MS,
  );
}
