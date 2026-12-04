import type {
  BatchMergeMode,
  BatchWatch,
  BatchWatchActions,
  BatchWatchPostReview,
  BatchWatchStatus,
} from "./api-batch-watch";
import type { Session } from "./api";

/** 与服务端 MAX_WATCH_SESSIONS 保持一致，表单侧提前拦住超限。 */
export const MAX_WATCH_SESSIONS = 20;

export const WATCH_STATUS_LABEL: Record<BatchWatchStatus, string> = {
  waiting: "脚本监听中",
  paused: "已暂停（待处理）",
  launching: "正在采集改动",
  reviewing: "审核整合中",
  post_reviewing: "集成评审中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

export const MERGE_MODE_LABEL: Record<BatchMergeMode, string> = {
  none: "不合入主分支",
  merge: "Merge 合并",
  rebase: "Rebase 变基合并",
};

/** 收尾动作摘要标签，便于在任务卡片里一眼看清配置。 */
export function summarizeActions(actions: BatchWatchActions): string {
  const parts: string[] = [];
  if (actions.commit) parts.push("提交");
  if (actions.mergeMode === "merge") parts.push(`合并→${actions.baseBranch || "main"}`);
  else if (actions.mergeMode === "rebase") parts.push(`Rebase→${actions.baseBranch || "main"}`);
  if (actions.push) parts.push("推送");
  if (actions.deploy) parts.push("部署");
  return parts.length > 0 ? parts.join(" · ") : "仅审核修订（不提交）";
}

/** 集成评审配置摘要；未启用时返回空串。 */
export function summarizePostReview(post: BatchWatchPostReview | undefined): string {
  if (!post?.enabled) return "";
  const model = post.model
    ? `${post.providerName ? `${post.providerName} · ` : ""}${post.model}`
    : "未选择模型";
  return `集成评审：${model}`;
}

/** 联动校验并修正复选框状态，保证勾选顺序合法。 */
export function toggleWatchAction(
  current: BatchWatchActions,
  patch: Partial<BatchWatchActions>,
): BatchWatchActions {
  const next: BatchWatchActions = { ...current, ...patch };
  // 合并/推送必须先提交。
  if ((patch.mergeMode && patch.mergeMode !== "none") || patch.push === true) {
    next.commit = true;
  }
  // 取消提交时，联动关闭合并、推送和部署。
  if (patch.commit === false) {
    next.mergeMode = "none";
    next.push = false;
    next.deploy = false;
  }
  // 勾选部署时，如果当前未合入，自动切到 rebase 并勾选提交。
  if (patch.deploy === true && next.mergeMode === "none") {
    next.commit = true;
    next.mergeMode = "rebase";
  }
  // 取消合入时，联动关闭部署。
  if (patch.mergeMode === "none") {
    next.deploy = false;
  }
  return next;
}

/** 仍在进行的监听任务状态；这些任务里的会话不再重复预选。 */
const ACTIVE_WATCH_STATUSES: ReadonlySet<BatchWatchStatus> = new Set([
  "waiting",
  "paused",
  "launching",
  "reviewing",
  "post_reviewing",
]);

/** 已经包含在活跃监听任务里的会话 id；新建监听时排除，避免重复监听。 */
export function watchTargetSessionIds(
  watches: readonly BatchWatch[] | null | undefined,
): Set<string> {
  const ids = new Set<string>();
  for (const watch of watches ?? []) {
    if (!ACTIVE_WATCH_STATUSES.has(watch.status)) continue;
    for (const target of watch.targetViews) ids.add(target.sessionId);
  }
  return ids;
}

/** 监听任务创建的整合审核会话标题前缀，与服务端 `server/src/batch-watch.ts` 保持一致。 */
export const WATCH_REVIEW_TITLE_PREFIX = "[监听合并]";

/**
 * 全部监听记录（含已完成/失败/取消）创建过的整合审核会话 id。
 * 新建监听时这些会话不应被自动预选：它们是上一轮的收尾产物，
 * 再被监听一次通常只会把已经合入的改动重复整合。
 */
export function watchReviewSessionIds(
  watches: readonly BatchWatch[] | null | undefined,
): Set<string> {
  const ids = new Set<string>();
  for (const watch of watches ?? []) {
    if (watch.reviewSessionId) ids.add(watch.reviewSessionId);
    if (watch.postReviewSessionId) ids.add(watch.postReviewSessionId);
  }
  return ids;
}

/**
 * 新建监听时不再自动选中的会话：活跃监听任务的目标 + 历史监听任务的整合审核会话。
 * 监听记录被删除后 reviewSessionId 会丢失，默认预选里再用标题前缀兜底识别。
 */
export function watchExcludedSessionIds(
  watches: readonly BatchWatch[] | null | undefined,
): Set<string> {
  const ids = watchTargetSessionIds(watches);
  for (const id of watchReviewSessionIds(watches)) ids.add(id);
  return ids;
}

/** 会话是否是监听任务创建的整合审核会话（仅按标题前缀识别，兜底删除记录后的场景）。 */
export function isWatchReviewSession(session: Pick<Session, "title">): boolean {
  return session.title.startsWith(WATCH_REVIEW_TITLE_PREFIX);
}

/**
 * 默认预选：
 * - 运行中 / 排队 / 等待确认的会话：还没结束，监听它们完成后再整合。
 * - 已完成但工作区还有未提交改动的会话（橙灯）：本轮不会再运行，
 *   但改动需要整合会话来提交 / 合入，否则归档或继续时会丢掉。
 *
 * 失败、停止、配置中的会话即使有未提交改动也不预选：它们会让监听任务
 * 直接暂停，需要用户先处理。已在活跃监听任务里的会话也跳过，避免重复监听；
 * 监听任务创建的整合审核会话（含删除记录后仅剩标题前缀的）同样不预选，
 * 避免把上一轮的收尾产物再次交给整合。
 * 活跃会话优先保留，结果按 MAX_WATCH_SESSIONS 截断，和服务端上限一致。
 */
export function defaultWatchSessionIds(
  sessions: readonly Session[],
  dirtyBranches: ReadonlySet<string> = new Set(),
  exclude: ReadonlySet<string> = new Set(),
): string[] {
  const active: string[] = [];
  const completed: string[] = [];
  for (const item of sessions) {
    if (exclude.has(item.id)) continue;
    if (isWatchReviewSession(item)) continue;
    if (item.phase === "running" || item.phase === "queued" || item.phase === "needs_input") {
      active.push(item.id);
    } else if (
      item.phase === "completed"
      && Boolean(item.branch && dirtyBranches.has(item.branch))
    ) {
      completed.push(item.id);
    }
  }
  return [...active, ...completed].slice(0, MAX_WATCH_SESSIONS);
}

/** 统计仍在活跃（监听/暂停/审核中）的任务数，用于入口按钮徽章。 */
export function activeWatchCount(watches: readonly BatchWatch[]): number {
  return watches.filter((item) =>
    item.status === "waiting"
    || item.status === "paused"
    || item.status === "launching"
    || item.status === "reviewing"
    || item.status === "post_reviewing",
  ).length;
}

/**
 * 是否把这条监听任务作为列表里的「会话条目」展示。
 * 脚本监听/暂停/启动阶段需要在列表里露出来；进入 reviewing 后也保留，
 * 状态胶囊持续显示「审核整合中」，不会在开始工作时消失——审核会话本身
 * 仍作为普通会话条目单独展示。
 * 启动整合失败（还没有 reviewSessionId）时同样要露出来，否则用户看不到失败原因；
 * 有审核会话的 failed 由审核会话本身代表。
 */
export function isWatchInBoard(watch: BatchWatch): boolean {
  return watch.status === "waiting"
    || watch.status === "paused"
    || watch.status === "launching"
    || watch.status === "reviewing"
    || watch.status === "post_reviewing"
    || (watch.status === "failed" && !watch.reviewSessionId);
}

/**
 * 只有还没开始审核整合的任务才能修改设置（监听会话、审核模型、收尾动作等）：
 * 脚本监听中、暂停，以及启动整合审核就失败（还没有审核会话）的任务。
 */
export function watchCanEditSettings(watch: BatchWatch): boolean {
  return watch.status === "waiting"
    || watch.status === "paused"
    || (watch.status === "failed" && !watch.reviewSessionId);
}

/** 列表行标题：优先用来源会话的当前标题，方便和普通会话条目放在一起识别。 */
export function watchTitle(watch: BatchWatch): string {
  const count = watch.targetViews.length;
  const first = watch.targetViews[0]?.currentTitle?.trim();
  if (count === 0) return "监听任务";
  if (count === 1) return first ? `监听 · ${first}` : "监听 · 1 个会话";
  return first ? `监听 · ${first} 等 ${count} 个会话` : `监听 · ${count} 个会话`;
}

/** 就绪会话数（被跳过或已完成），列表右侧进度和徽章共用。 */
export function watchReadyCount(watch: BatchWatch): number {
  return watch.targetViews.filter((target) => target.ready).length;
}

/** 历史监听每页条数：手机上保持一屏可读，翻页成本低。 */
export const WATCH_HISTORY_PAGE_SIZE = 5;

export interface WatchHistoryPage {
  /** 当前实际页码（1 起）；越界时已收敛到有效范围。 */
  page: number;
  pageCount: number;
  total: number;
  items: BatchWatch[];
}

/**
 * 把监听记录切成单页。删除最后一页的记录后页码会越界，这里收敛到有效范围，
 * 避免翻出空白页；记录为空时也保持 1/1，让界面有稳定的页码可显示。
 */
export function paginateWatches(
  watches: readonly BatchWatch[],
  page: number,
  pageSize: number = WATCH_HISTORY_PAGE_SIZE,
): WatchHistoryPage {
  const size = Math.max(1, Math.trunc(pageSize) || 1);
  const total = watches.length;
  const pageCount = Math.max(1, Math.ceil(total / size));
  const current = Math.min(Math.max(1, Math.trunc(page) || 1), pageCount);
  const start = (current - 1) * size;
  return { page: current, pageCount, total, items: watches.slice(start, start + size) };
}
