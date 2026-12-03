import type { IncomingMessage, ServerResponse } from "node:http";
import { handleAgentRoutes } from "./agents-http.js";
import type { AgentStore } from "./agents.js";
import { handleBatchWatchRoutes, type BatchWatchManager } from "./batch-watch.js";
import type { AppConfig } from "./config.js";
import { handleDiffCommentRoutes } from "./diff-comments.js";
import { handleInboxRoutes } from "./inbox-http.js";
import type { InboxStore } from "./inbox.js";
import { handleMultiModelGroupRoutes } from "./multi-model-groups.js";
import { handleProjectContextRoutes } from "./project-context-http.js";
import type { ProjectContextStore } from "./project-context.js";
import { handlePullRequestRoutes } from "./pull-request.js";
import type { Runtime } from "./runtime.js";
import type { ScheduleStore } from "./schedules.js";
import type { StoredSettings } from "./settings.js";
import type { Store } from "./store.js";

/** PR/MR 自动跟进按 mode=new 新建会话时交给 http.ts 的创建参数。 */
export interface FollowUpSessionInput {
  projectId: string;
  prompt: string;
  title: string;
  providerId: string;
  model: string;
  effort: string;
}

/**
 * 放在 http.ts 之外的独立功能路由。
 *
 * http.ts 已经很大，新增的 diff 评论、PR/MR、多模型对比分组和批量监听整合接口
 * 各自放在模块里；这里只做一次很薄的分发。模块返回 null 表示没匹配到自己的路径，
 * 交给后面的静态资源或 404 处理。模块直接返回状态码和 JSON，不依赖 http.ts 内部的
 * HttpError，避免循环引用。
 */
export interface FeatureContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  method: string;
  config: AppConfig;
  store: Store;
  runtime: Runtime;
  settings: { current: StoredSettings };
  batchWatches?: BatchWatchManager;
  /** 定时任务存储；收件箱用它聚合执行失败的任务。 */
  schedules?: ScheduleStore;
  /** 收件箱状态（已读/稍后/归档）；未注入时 /api/inbox 返回 503。 */
  inbox?: InboxStore;
  agents?: AgentStore;
  projectContexts?: ProjectContextStore;
  /**
   * 新建会话（PR/MR 自动跟进 mode=new 用）。由 http.ts 注入以免功能模块
   * 反向依赖 http.ts 造成循环引用；缺省时该模式返回友好错误。
   */
  createFollowUpSession?: (input: FollowUpSessionInput) => Promise<{ id: string }>;
  readJson: (req: IncomingMessage) => Promise<unknown>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
}

export interface FeatureResult {
  status: number;
  body: unknown;
}

export type FeatureHandler = (ctx: FeatureContext) => Promise<FeatureResult | null>;

const HANDLERS: FeatureHandler[] = [
  handleDiffCommentRoutes,
  handlePullRequestRoutes,
  handleMultiModelGroupRoutes,
  handleBatchWatchRoutes,
  handleAgentRoutes,
  handleProjectContextRoutes,
  handleInboxRoutes,
];

export async function handleFeatureRoutes(ctx: FeatureContext): Promise<FeatureResult | null> {
  for (const handler of HANDLERS) {
    const result = await handler(ctx);
    if (result) return result;
  }
  return null;
}
