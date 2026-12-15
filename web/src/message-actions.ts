import type { BackgroundTask, ImageRef, Session, Transcript, WorkflowSkill } from "./api";

/**
 * 用户消息操作（回滚 / 编辑重发 / 分叉）的纯逻辑；组件与单测共用。
 */

/**
 * 会话仍在跑（含排队、等待确认）的 phase。
 *
 * 这些状态下消息操作仍然可以点开（用户想第一时间改刚发出去的消息），
 * 但服务端回滚/分叉要求会话完全落定，执行前要先停止当前轮；
 * 见 messageActionPreparation。
 */
const ACTIVE_PHASES: ReadonlySet<Session["phase"]> = new Set<Session["phase"]>([
  "queued",
  "running",
  "needs_input",
]);

/** 执行回滚/编辑重发/分叉前的准备动作。 */
export type MessageActionPreparation = "proceed" | "stop";

/** 影响消息操作准备动作的会话字段。 */
export type MessageActionSession = Pick<
  Session,
  "phase" | "pending" | "queue" | "subagents"
> & Partial<Pick<Session, "backgroundTasks">>;

/**
 * 消息操作前要做什么：
 *
 * - `stop`：当前轮还在跑、在等待确认、有子 agent 或后台任务在跑，或还有
 *   排队消息；先停止会话（会一并停止运行中的任务并丢弃排队消息），等它
 *   落定后再回滚/分叉。停止后运行时会把 SDK 回显过的消息补上回滚截断点。
 * - `proceed`：会话已经落定，直接执行。
 */
export function messageActionPreparation(
  session: MessageActionSession,
): MessageActionPreparation {
  if ((session.queue?.length ?? 0) > 0) return "stop";
  if (ACTIVE_PHASES.has(session.phase) || session.pending) return "stop";
  if (session.subagents.some((item) => item.status === "running")) return "stop";
  if (hasRunningBackgroundTasks(session.backgroundTasks)) return "stop";
  return "proceed";
}

/**
 * 有正在运行的后台 shell 任务时，phase 仍是 completed，但服务端会拒绝
 * 回滚/分叉；执行前必须先停止会话把后台任务收敛掉。
 */
export function hasRunningBackgroundTasks(
  tasks: ReadonlyArray<Pick<BackgroundTask, "status">> | undefined,
): boolean {
  return tasks?.some((task) => task.status === "running") === true;
}

/**
 * 确认操作前给用户的提示：会先停止当前轮/后台任务，排队消息会一并丢弃。
 * 会话已经落定时返回 undefined。
 */
export function messageActionStopHint(session: MessageActionSession): string | undefined {
  if (messageActionPreparation(session) !== "stop") return undefined;
  const parts: string[] = [];
  const queued = session.queue?.length ?? 0;
  if (queued > 0) parts.push(`还有 ${queued} 条排队消息，确认后会一并丢弃。`);
  if (hasRunningBackgroundTasks(session.backgroundTasks)) {
    parts.push("后台任务仍在运行，确认后会先停止它。");
  }
  if (
    ACTIVE_PHASES.has(session.phase)
    || session.pending
    || session.subagents.some((item) => item.status === "running")
  ) {
    parts.push("当前轮还在运行，确认后会先停止它。");
  }
  return parts.length > 0 ? parts.join("") : undefined;
}

export interface MessageActionState {
  /** Composer 发送、另一个消息操作或「继续上次」在途。 */
  busy?: boolean;
}

/**
 * 这条消息是否显示「⋯」操作菜单，以及是否允许点气泡进入编辑。
 *
 * 需要同时满足：没有操作在途、是用户消息、不是本地乐观发送中的条目、
 * 服务端标记了 rewindable。旧服务端不带 rewindable，一律不显示。
 * 会话仍在运行、有后台任务或排队消息时不再隐藏菜单：执行回滚/重发前
 * 会先停止会话（必要时丢弃排队消息），面板里会给出提示。
 */
export function canOfferMessageActions(
  item: Transcript,
  state: MessageActionState = {},
): boolean {
  if (state.busy) return false;
  if (item.role !== "user") return false;
  if (item.status === "sending") return false;
  return item.rewindable === true;
}

/** 回滚确认框里「同时回滚代码改动」勾选项的可用状态和说明文案。 */
export function rewindCheckboxState(
  canRewindFiles: boolean | undefined,
  willStop = false,
): { disabled: boolean; description: string } {
  /* 先停止会话会关闭 SDK query，文件检查点随之失效，只能回滚对话。 */
  if (willStop) {
    return {
      disabled: true,
      description: "还有任务或排队消息在处理：会先停止它们再回滚，停止后无法同时回滚代码改动。",
    };
  }
  if (canRewindFiles === true) {
    return {
      disabled: false,
      description: "把 agent 改过的文件恢复到这条消息之前。",
    };
  }
  return {
    disabled: true,
    description: "当前无法回滚代码：对话进程已结束或这条消息没有文件检查点。",
  };
}

export interface RewindRequestBody {
  messageId: string;
  files?: boolean;
  prompt?: string;
  keepImages?: ImageRef[];
  workflow?: WorkflowSkill;
}

/**
 * 构造 POST /rewind 的请求体：只带真正有意义的可选字段。
 * 空 keepImages 不上送，避免服务端把“没有图片”误当成一次图片复用请求；
 * prompt 允许是空串（纯图片消息的编辑重发）。
 */
export function buildRewindBody(
  messageId: string,
  files?: boolean,
  options?: {
    prompt?: string;
    keepImages?: ImageRef[];
    workflow?: WorkflowSkill;
  },
): RewindRequestBody {
  const body: RewindRequestBody = { messageId };
  if (files !== undefined) body.files = files;
  if (options?.prompt !== undefined) body.prompt = options.prompt;
  if (options?.keepImages && options.keepImages.length > 0) body.keepImages = options.keepImages;
  if (options?.workflow) body.workflow = options.workflow;
  return body;
}

/**
 * 纯回滚成功后是否回填输入框：只有当前草稿为空时才用服务端返回的文本，
 * 不覆盖用户已经输入的内容。返回 null 表示保持原草稿。
 */
export function rewindComposerRefill(current: string, promptText: string): string | null {
  return current.trim() ? null : promptText;
}

/**
 * 编辑重发是否允许提交：纯文本消息不能为空；带原消息图片的消息允许只有图片
 * （服务端按 keepImages 复用图片）。
 */
export function canSubmitMessageEdit(text: string, imageCount: number): boolean {
  return text.trim().length > 0 || imageCount > 0;
}
