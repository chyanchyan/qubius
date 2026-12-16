import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { removeSessionImages } from "./images.js";
import { ROOT_FORK_POINT } from "./session-rewind.js";
import {
  applySdkMessage,
  assistantOutputText,
  capMessageText,
  clip,
  countBackgroundTasks,
  detectWorkflowSkill,
  derivePhase,
  isActivePhase,
  isAgentActive,
  limitTranscript,
  mainAgentRunning,
  nextWorkflow,
  randomId,
  subagentCounts,
  type RawUsage,
  type SdkMessage,
} from "./status.js";
import { DEFAULT_DISCUSSION_ROUNDS, MAX_DISCUSSION_ROUNDS } from "./discussion.js";
import { FIELD_GUIDE_MAX_CHARS } from "./field-guide.js";
import { MAX_ROLE_ROUNDS } from "./prl-role.js";
import { SWARM_MAX_UNITS_MAX } from "./swarm-role.js";
import {
  isEffort,
  isReviewLevel,
  type Executor,
  type BackgroundTask,
  type DiscussionKind,
  type DiscussionParticipant,
  type DiscussionState,
  type DiscussionStrategy,
  type DiscussionSubtaskState,
  type Effort,
  type ImageRef,
  type PendingRequest,
  type PlannerStage,
  type PlannerState,
  type PrlWorkflowState,
  type ReviewLevel,
  type RoleKind,
  type RoleRunPhase,
  type RoleRunState,
  type RoleTeam,
  type RoleUnitPhase,
  type RoleUnitState,
  type RunOrigin,
  type SessionCore,
  type SessionSummary,
  type Subagent,
  type SwarmWorkflowState,
  type TokenUsage,
  type TranscriptItem,
  type WorkflowRun,
  type WorkflowSkill,
} from "./types.js";
import { TokenRateMeter } from "./token-rate.js";
import { clipText, sanitizeDetail, stripNul, toCount } from "./analytics/sanitize.js";
import type { AnalyticsEvent, AnalyticsRecorder } from "./analytics/types.js";
import {
  summarizeMessagesByProvider,
  usageReport as buildUsageReport,
  type ProviderUsageBucket,
  type UsageProviderInput,
  type UsageReport,
  type UsageSessionInput,
} from "./usage.js";

export interface CreateSessionInput {
  id: string;
  projectId: string;
  projectPath: string;
  title: string;
  /** 标题只是占位词，等首个成功轮次结束后自动总结；用户显式给标题时不传。 */
  titlePending?: boolean;
  providerId: string;
  providerName: string;
  model: string;
  effort: Effort;
  /** 可选的执行模型；不设置时由主模型自己执行。 */
  executor?: Executor;
  /** 主模型评审动作的级别；缺省关闭。 */
  reviewLevel?: ReviewLevel;
  /** 新建会话时选择的 agent 档案。 */
  agentId?: string;
  agentName?: string;
  cwd: string;
  branch?: string;
  git: boolean;
  prompt: string;
  images?: ImageRef[];
  /** 首条用户消息随 SDKUserMessage 发出的 uuid；用于回滚/分叉。 */
  sdkUuid?: string;
  /** 聊天输入区显式选择的工作流；缺省时由 prompt 末尾的 token 推导。 */
  workflow?: WorkflowSkill;
}

/** 分叉出新会话的输入；messages 是截断后的前缀，调用方已完成 uuid 重映射。 */
export interface CreateBranchInput {
  id: string;
  projectId: string;
  projectPath: string;
  title: string;
  /** 父会话的标题还没生成时，分叉会话继续等下一个成功轮次总结。 */
  titlePending?: boolean;
  providerId: string;
  providerName: string;
  model: string;
  effort: Effort;
  /** 分叉时继承父会话的执行模型配置。 */
  executor?: Executor;
  /** 分叉时继承父会话的主模型评审级别。 */
  reviewLevel?: ReviewLevel;
  /** 分叉时继承父会话的 agent 档案。 */
  agentId?: string;
  agentName?: string;
  cwd: string;
  branch?: string;
  git: boolean;
  messages: TranscriptItem[];
  /** forkSession 返回的新 SDK session id；agy / cursor / 通用 CLI 执行过的会话没有 SDK 上下文时省略。 */
  claudeSessionId?: string;
  lastSdkUuid?: string;
  summary: string;
}

/** 回滚后提交的精确状态；messages 由调用方完成 uuid 重映射。 */
export interface ApplyRewindInput {
  messages: TranscriptItem[];
  /**
   * 新 SDK session id；undefined 表示清空。
   * newSdkSession 为 true 时必须同时提供新的 claudeSessionId（且不能是旧会话 id），
   * 否则 applyRewind 抛错，避免被 SDK 当成已有会话续接。
   */
  claudeSessionId?: string;
  /** 全新 SDK 会话（回滚到最开始）。 */
  newSdkSession?: boolean;
  /** 追加到 forkedSdkIds（去重）。 */
  forkedSdkId?: string;
  lastSdkUuid?: string;
  summary?: string;
  /** 掉落消息的起始时间；据此过滤 subagents/backgroundTasks，缺失时全部丢弃。 */
  cutAt?: string;
}

export type SessionEvent = SessionSummary & {
  removed?: boolean;
  /**
   * 这个会话已经结束的轮次数。轮次以 result/失败/停止落定为界，后台子 agent
   * 收尾不算新的一轮；推送据此只在“本轮结束”时通知，而不是子 agent 跑完时。
   */
  turnEnd?: number;
  /** 最近一轮的结果，配合 turnEnd 判断完成还是失败。 */
  lastResult?: SessionCore["lastResult"];
};

/**
 * 详情 SSE 的一帧素材：元数据不带 messages，消息只给 from 起的尾部片段。
 * 调用方（HTTP 层）按连接记住上次发送的位置，避免每个流式增量都复制整段对话。
 */
export interface DetailSlice {
  summary: SessionSummary;
  /** 从 from 起的条目，已去掉服务端内部字段（streaming）。 */
  messages: TranscriptItem[];
  /** 当前完整 messages 的长度。 */
  messageCount: number;
}

type Listener = (session: SessionEvent) => void;

/** 防抖窗口：流式增量只改内存，安静后合并落盘。 */
const PERSIST_DEBOUNCE_MS = 1_000;
/** 流式输出期间防抖会被不断重置；最多等这么久必须强制落盘一次。 */
const PERSIST_MAX_WAIT_MS = 5_000;
/** 落盘失败后的首次重试延迟；连续失败按指数退避。 */
const PERSIST_RETRY_BASE_MS = 1_000;
/** 退避上限：ENOSPC/EIO 持续存在时也不要无限拉长，更不能热循环。 */
const PERSIST_RETRY_MAX_MS = 30_000;
/** 摘要/列表/Board 帧里每类最多保留多少条已结束条目（运行中的永远保留）。 */
const MAX_ENDED_IN_SUMMARY = 20;

/**
 * 搜索时需要的小写正文按消息对象缓存。消息对象不可变替换，替换后旧对象
 * 自动从 WeakMap 消失；标题/摘要每次现算，不受影响。
 */
const loweredText = new WeakMap<TranscriptItem, string>();

/** 消息正文的小写缓存；跨会话搜索（session-memory）也复用它，避免重复小写。 */
export function toLowerText(item: TranscriptItem): string {
  const cached = loweredText.get(item);
  if (cached !== undefined) return cached;
  const lower = item.text.toLowerCase();
  loweredText.set(item, lower);
  return lower;
}

export class Store {
  private sessions = new Map<string, SessionCore>();
  private listeners = new Set<Listener>();
  /**
   * 待落盘会话：id -> 首次/最近一次 commit 时间。截止时间取
   * min(last + debounce, first + maxWait)，保证流式期间也会定期落盘。
   */
  private pending = new Map<string, { first: number; last: number }>();
  /** 整个 Store 共用一个调度定时器，只 arm 到当前最早的截止时间。 */
  private scheduler: NodeJS.Timeout | undefined;
  /** 会话用量汇总缓存：key 用 updatedAt + 条数反映消息 usage 变化，按实际接口拆分保存。 */
  private usageCache = new Map<string, { key: string; byProvider: ProviderUsageBucket[] }>();
  /** 各会话的实时输出速度计；只在内存里，进程重启后从零开始。 */
  private tokenRates = new Map<string, TokenRateMeter>();
  /**
   * 子 agent 最近一次输出块的到达时间：会话 -> taskId -> 毫秒时间戳。
   * 子 agent 没有流式增量，整块内容到达时要按距上一块的时间均摊速度。
   */
  private subagentOutputAt = new Map<string, Map<string, number>>();
  /** 收到过子 agent 流式增量的会话：此时以增量为准，完整消息不再重复计数。 */
  private subagentStreams = new Set<string>();
  /** 最近一次落盘失败的会话，供 flush() 重试/上报。 */
  private failures = new Map<string, Error>();
  /** 连续落盘失败次数，用于计算退避重试的延迟；成功后清零。 */
  private retryAttempts = new Map<string, number>();
  /** 等待中的退避重试定时器；成功落盘或删除会话时取消。 */
  private retryTimers = new Map<string, NodeJS.Timeout>();
  private emitTimers = new Map<string, NodeJS.Timeout>();
  private lastEmitAt = new Map<string, number>();
  /**
   * 每个会话已结束的轮次数，随事件广播给推送服务。只存在内存里：进程重启
   * 后从头计，推送服务也随之重置，不会把恢复出来的旧状态当成新结束的一轮。
   */
  private turnEnds = new Map<string, number>();
  /** 每个会话在途的异步写入；同一会话同一时刻最多一个。 */
  private writes = new Map<string, Promise<void>>();
  /** 等待写入的最新快照（在途写完成后再落盘，自动合并中间状态）。 */
  private dirty = new Set<string>();
  /** seen 数组的 Set 缓存，避免每次事件都做 includes 线性查找。 */
  private seenSets = new Map<string, Set<string>>();
  /**
   * 已经由 agent 消费、但本轮 result 还没到的会话。SDK 的 streaming input 会
   * 在上一轮还没结束时就把下一条 prompt 拉走；这时不能立刻切换工作流，否则会
   * 覆盖当前轮，并在当前轮 result 到来时把新工作流误标成已结束。
   */
  private awaitingResult = new Set<string>();
  /** 已消费 prompt 的工作流选择，按 FIFO 等下一轮 result 后再生效。 */
  private deferredWorkflows = new Map<string, Array<WorkflowSkill | undefined>>();
  /** flush() 的等待者：没有在途/待写快照时统一唤醒。 */
  private flushWaiters = new Set<() => void>();
  /**
   * 当前 planning 状态的写入方（普通规划 / consult）。结束等待时只清掉与
   * 自己 owner 匹配的状态，避免并行流程互相清掉对方的「等待中」反馈。
   */
  private planningOwners = new Map<string, string>();
  private writeSeq = 0;
  /**
   * 会话分析埋点的运行时状态，全部只存在内存里，不写进 SessionCore：
   * 每轮的 turnId、按「会话:子 agent」记录的单次调用开始时间、以及本轮
   * 已记录的 model_call 次数（用于 result 兜底时避免重复累加）。
   */
  private analyticsTurnIds = new Map<string, string>();
  private analyticsCallStarts = new Map<string, { at: number; firstDeltaAt?: number }>();
  private analyticsTurnCalls = new Map<string, number>();
  /** 已经记录过 tool_call 的工具，避免同一 toolUseId 重复记录。 */
  private analyticsRecordedTools = new Set<string>();
  /** 本轮已记录的 cursor_usage 次数：同一轮多次调用时保证 eventId 唯一。 */
  private analyticsCursorCalls = new Map<string, number>();

  constructor(
    private dataDir: string,
    /** 会话分析记录器；未配置 PostgreSQL 时传 no-op 或省略。 */
    private readonly analytics?: AnalyticsRecorder,
  ) {
    this.load();
  }

  /** 运行时/服务端埋点读取；未注入时为 undefined。 */
  get analyticsRecorder(): AnalyticsRecorder | undefined {
    return this.analytics;
  }

  private dir(): string {
    return path.join(this.dataDir, "sessions");
  }

  private load(): void {
    const dir = this.dir();
    if (!fs.existsSync(dir)) return;
    // 旧版本可能留下 0755 的目录；尽力收紧（失败不阻塞加载）。
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // 忽略。
    }
    for (const name of fs.readdirSync(dir)) {
      // 进程崩溃可能留下未 rename 的临时文件，启动时清掉。
      if (name.endsWith(".tmp")) {
        try {
          fs.rmSync(path.join(dir, name), { force: true });
        } catch {
          // 清理失败不影响加载。
        }
        continue;
      }
      if (!name.endsWith(".json")) continue;
      const file = path.join(dir, name);
      // 会话里可能含敏感上下文；旧版本留下的文件也顺手收紧权限（尽力而为）。
      try {
        fs.chmodSync(file, 0o600);
      } catch {
        // 权限修复失败不阻塞加载，但要让运维知道文件可能仍然全局可读。
        console.warn(`[store] 无法收紧会话文件权限 ${name}`);
      }
      try {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as SessionCore;
        // 文件名就是会话 id；内容缺失或对不上（例如空对象 {}）时按损坏跳过。
        // 否则会以 undefined 为键载入，后续修复落盘还会多出 undefined.json。
        const expectedId = name.slice(0, -".json".length);
        if (!parsed || typeof parsed.id !== "string" || !parsed.id || parsed.id !== expectedId) {
          console.warn(`[store] 跳过 id 与文件名不一致的会话文件 ${name}`);
          continue;
        }
        const recovered = recover(parsed);
        this.sessions.set(parsed.id, recovered);
        this.seenSets.set(parsed.id, new Set(recovered.seen));
        if (
          recovered.phase !== parsed.phase
          || recovered.lastResult !== parsed.lastResult
          || recovered.lastError !== parsed.lastError
          || recovered.summary !== parsed.summary
          || recovered.messages.length !== (parsed.messages?.length ?? 0)
          || recovered.pinned !== parsed.pinned
          || recovered.runEndedAt !== parsed.runEndedAt
          || Boolean(parsed.planning)
          || Boolean(parsed.plannings?.length)
          || recovered.lastSdkUuid !== parsed.lastSdkUuid
          || recovered.newSdkSession !== parsed.newSdkSession
          || forkedSdkIdsNeedPersist(parsed.forkedSdkIds, recovered.forkedSdkIds)
          || backgroundTasksNeedPersist(parsed.backgroundTasks, recovered.backgroundTasks)
        ) {
          // 启动读取保持同步；修复后的快照走异步持久化，不阻塞启动。
          this.persistSoon(recovered);
        }
      } catch {
        // 坏掉的会话文件留在磁盘上，不影响其他会话。只提示文件名，不打印内容。
        console.warn(`[store] 跳过损坏的会话文件 ${name}`);
      }
    }
  }

  /**
   * 按当前项目配置重新对齐会话里记录的绝对路径。
   *
   * 会话的 projectPath 是创建时的快照；项目改名/搬移后（典型的是 qoder →
   * qubius、或换了一台机器），旧会话还指着已经不存在的目录，下一轮 Claude
   * Code 启动时会因为 `--project-config-root` 不可用直接退出。这里按 projectId
   * 把 projectPath 换成配置里的当前路径；非 git 会话的 cwd 由项目目录派生，
   * 一并平移到新路径。配置里已移除的项目不动（会话仍可查看，目录恢复后继续可用）。
   *
   * @returns 修正的会话数
   */
  reconcileProjects(projects: ReadonlyArray<{ id: string; path: string }>): number {
    const paths = new Map(projects.map((project) => [project.id, project.path]));
    let changed = 0;
    for (const session of [...this.sessions.values()]) {
      const nextPath = paths.get(session.projectId);
      if (!nextPath || nextPath === session.projectPath) continue;
      this.commit({
        ...session,
        projectPath: nextPath,
        cwd: remapProjectCwd(session, nextPath),
      });
      changed += 1;
    }
    return changed;
  }

  list(projectId?: string): SessionSummary[] {
    return this.sortedForList()
      .filter((session) => !projectId || session.projectId === projectId)
      .map((session) => this.summaryOf(session, false, true));
  }

  /** 所有项目的会话：置顶优先，其余按最近一条用户消息时间倒序。 */
  listAll(): SessionEvent[] {
    return this.sortedForList().map((session) => this.summaryOf(session, false, true));
  }

  /** 进行中（排队/运行/等确认）的会话数；重启服务会中断它们。 */
  activeCount(): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (isActivePhase(session.phase)) count += 1;
    }
    return count;
  }

  /**
   * 按接口统计进行中的会话数；主模型和执行模型都算，同一会话同一个接口只算一次。
   * 直接遍历内存 map，避免 listAll() 的排序和摘要开销。
   */
  activeCountsByProvider(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const session of this.sessions.values()) {
      if (!isActivePhase(session.phase)) continue;
      const ids = new Set<string>([session.providerId]);
      if (session.executor?.providerId) ids.add(session.executor.providerId);
      for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  }

  /**
   * 跨项目搜索会话：大小写不敏感的子串匹配标题、摘要和对话正文。
   * 空 query（或纯空白）等价 listAll。
   */
  search(query: string): SessionEvent[] {
    const needle = query.trim().toLowerCase();
    if (!needle) return this.listAll();
    return this.sortedForList()
      .filter((session) =>
        (session.title ?? "").toLowerCase().includes(needle)
        || (session.summary ?? "").toLowerCase().includes(needle)
        || session.messages.some((item) =>
          (item.role === "user" || item.role === "assistant" || item.role === "tool")
          && typeof item.text === "string"
          && toLowerText(item).includes(needle)))
      .map((session) => this.summaryOf(session, false, true));
  }

  /**
   * 置顶在前，其余按最近一条用户消息时间倒序（相同时间保持插入顺序）。
   *
   * 用最近用户消息而不是 createdAt：给旧会话发一条消息后，它应立刻浮到
   * 列表顶部，而不是继续被新建的会话压在下面。时间先算好再排序，避免
   * 比较器里反复扫描 transcript。
   */
  private sortedForList(): SessionCore[] {
    const userMessageAt = new Map<string, string>();
    for (const session of this.sessions.values()) {
      userMessageAt.set(session.id, lastUserMessageAtOf(session));
    }
    return [...this.sessions.values()].sort((a, b) => {
      const pinnedA = a.pinned === true ? 1 : 0;
      const pinnedB = b.pinned === true ? 1 : 0;
      if (pinnedA !== pinnedB) return pinnedB - pinnedA;
      const atA = userMessageAt.get(a.id) ?? a.createdAt;
      const atB = userMessageAt.get(b.id) ?? b.createdAt;
      if (atA === atB) return 0;
      return atA < atB ? 1 : -1;
    });
  }

  get(id: string): SessionCore | undefined {
    return this.sessions.get(id);
  }

  /** 内存中会话数量（健康日志用）。 */
  count(): number {
    return this.sessions.size;
  }

  /**
   * 从磁盘重新载入一个会话（归档恢复后使用）。
   * 已存在时直接返回内存中的版本；文件不存在或损坏时返回 undefined / 抛错。
   */
  loadFromDisk(id: string): SessionCore | undefined {
    const existing = this.sessions.get(id);
    if (existing) return existing;
    const file = path.join(this.dir(), `${id}.json`);
    if (!fs.existsSync(file)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as SessionCore;
    if (!parsed || parsed.id !== id) throw new Error("会话文件内容与 id 不一致");
    const recovered = recover(parsed);
    // 归档恢复的会话可能复用了已删除会话的 id，清掉可能残留的用量缓存。
    this.usageCache.delete(recovered.id);
    this.sessions.set(recovered.id, recovered);
    this.seenSets.set(recovered.id, new Set(recovered.seen));
    this.emit(recovered);
    return recovered;
  }

  require(id: string): SessionCore {
    const session = this.sessions.get(id);
    if (!session) throw new Error("找不到对话");
    return session;
  }

  summary(id: string, detail = false): SessionSummary {
    return this.summaryOf(this.require(id), detail);
  }

  /**
   * 详情连接用的元数据摘要：消息体由调用方另行分页，roleRun 的 issues/自述
   * 和后台任务保留全文（但单元大字段仍剥离），避免客户端用裁剪后的帧整体
   * 覆盖已有进度/任务列表。
   */
  detailSummary(id: string): SessionSummary {
    return this.detailSummaryOf(this.require(id));
  }

  /**
   * 详情帧的摘要：在普通摘要上恢复完整 roleRun 和 backgroundTasks。
   * 看板帧用计数代替任务数组，这里必须换回数组（TaskRail 需要逐条展示）。
   */
  private detailSummaryOf(session: SessionCore): SessionSummary {
    const summary = this.summaryOf(session, false);
    // 详情帧恢复完整 issues/executorSummary，但仍不下发单元的大字段。
    if (session.roleRun) summary.roleRun = detailRoleRun(session.roleRun);
    summary.backgroundTasks = session.backgroundTasks ?? [];
    delete summary.backgroundTaskCounts;
    return summary;
  }

  /**
   * 会话摘要；额外带上内存中的实时输出速度。速度只用于顶栏显示，
   * 不落盘、不参与归档与恢复，取整后省略 0 值。
   */
  private summaryOf(session: SessionCore, detail: boolean, compact = false): SessionSummary {
    const summary = toSummary(session, detail);
    if (compact) {
      // 只有列表/Board 广播帧做裁剪：长会话积累的历史子任务会无限撑大每次
      // 广播。后台任务数组本身不进列表帧（只带 backgroundTaskCounts），详情
      // 读取（summary(id, true)/detailSummary/detailSlice）必须保留完整历史，
      // 否则前端“显示更早/全部”和 workflow-progress 统计会永久丢数据；
      // 落盘和归档同样保留完整数组。
      summary.subagents = capEndedInSummary(summary.subagents);
    }
    const tokensPerSecond = Math.round(this.tokenRates.get(session.id)?.rate() ?? 0);
    if (tokensPerSecond > 0) summary.tokensPerSecond = tokensPerSecond;
    return summary;
  }

  /**
   * 详情 SSE 的增量素材：只复制 from 之后的尾部，不再为每个增量重建整段 transcript。
   * from 会被夹到 [0, messageCount]；可选 end（排他上界）用于历史分页，
   * 只复制 [start, end) 这一段，不复制整个尾部。
   * 会话不存在时返回 undefined。
   */
  detailSlice(id: string, from: number, end?: number): DetailSlice | undefined {
    const session = this.sessions.get(id);
    if (!session) return undefined;
    const size = session.messages.length;
    const start = Math.max(0, Math.min(Number.isFinite(from) ? Math.trunc(from) : 0, size));
    const stop = end === undefined
      ? size
      : Math.max(start, Math.min(Number.isFinite(end) ? Math.trunc(end) : size, size));
    const summary = this.detailSummaryOf(session);
    return {
      summary,
      messages: session.messages.slice(start, stop).map(strip),
      messageCount: size,
    };
  }

  /**
   * 汇总全部会话的 token 用量与成本。
   * 每个会话的 token 汇总按（updatedAt + 消息条数）缓存：供应商价格每次现算，
   * 所以改价格/增删接口后成本仍然正确；消息被流式增量替换时 updatedAt 会变，
   * 缓存自然失效。缓存里的对象只作为只读来源，报告里返回的是独立副本。
   */
  usageReport(providers: UsageProviderInput[]): UsageReport {
    const inputs: UsageSessionInput[] = [];
    const live = new Set<string>();
    for (const session of this.sessions.values()) {
      live.add(session.id);
      const key = `${session.updatedAt}|${session.messages.length}|${session.providerId}|${session.providerName}`;
      const cached = this.usageCache.get(session.id);
      let byProvider: ProviderUsageBucket[];
      if (cached && cached.key === key) {
        byProvider = cached.byProvider;
      } else {
        byProvider = summarizeMessagesByProvider(
          session.messages,
          session.providerId,
          session.providerName,
        );
        this.usageCache.set(session.id, { key, byProvider });
      }
      inputs.push({
        id: session.id,
        title: session.title,
        projectId: session.projectId,
        providerId: session.providerId,
        providerName: session.providerName,
        byProvider,
      });
    }
    const report = buildUsageReport(inputs, providers);
    // 会话删除后清掉对应缓存；这里也兜底清理已经不在内存里的旧 id。
    for (const id of this.usageCache.keys()) {
      if (!live.has(id)) this.usageCache.delete(id);
    }
    return report;
  }

  /** 改标题/置顶；空标题或非布尔 pinned 直接报错，不改动会话。 */
  updateMeta(id: string, patch: { title?: string; pinned?: boolean }): SessionCore {
    const current = this.require(id);
    const next: SessionCore = { ...current, updatedAt: new Date().toISOString() };
    if (patch.title !== undefined) {
      if (typeof patch.title !== "string") throw new Error("标题不能为空");
      const title = patch.title.trim();
      if (!title) throw new Error("标题不能为空");
      next.title = title;
      // 用户显式改名后，后台总结不能再把标题覆盖回去。
      delete next.titlePending;
    }
    if (patch.pinned !== undefined) {
      if (typeof patch.pinned !== "boolean") throw new Error("pinned 必须是布尔值");
      next.pinned = patch.pinned;
    }
    return this.commit(next);
  }

  /**
   * 写入 agent 总结出的标题。只在会话仍处于「标题待生成」时生效：
   * 用户已经手动改名、标题已生成过或会话已删除时返回 undefined，
   * 后台总结不会覆盖用户的选择。
   */
  setGeneratedTitle(id: string, title: string): SessionCore | undefined {
    const current = this.sessions.get(id);
    if (!current || current.titlePending !== true) return undefined;
    const nextTitle = title.trim();
    if (!nextTitle) return undefined;
    const next: SessionCore = { ...current, title: nextTitle, updatedAt: new Date().toISOString() };
    delete next.titlePending;
    return this.commit(next);
  }

  /**
   * 改运行配置（服务商/模型/effort）。运行中的会话也允许改：runtime 会在
   * 当前这一轮结束后关闭旧 query，下一轮用新配置和 resume 上下文重新开始。
   */
  updateRunConfig(
    id: string,
    patch: { providerId: string; providerName: string; model: string; effort: Effort },
  ): SessionCore {
    const current = this.require(id);
    const providerId = requireNonEmpty(patch.providerId, "服务商 ID 不能为空");
    const providerName = requireNonEmpty(patch.providerName, "服务商名称不能为空");
    const model = requireNonEmpty(patch.model, "模型不能为空");
    if (!isEffort(patch.effort)) throw new Error("无效的 effort");
    return this.commit({
      ...current,
      providerId,
      providerName,
      model,
      effort: patch.effort,
      updatedAt: new Date().toISOString(),
    });
  }

  /**
   * 设置或清除普通对话的执行模型。和模型配置一样，改完后当前这一轮继续用旧
   * query，下一轮由 runtime 重启 query 时生效。传 null 表示关闭执行模型。
   */
  updateExecutor(id: string, executor: Executor | null): SessionCore {
    const current = this.require(id);
    const next: SessionCore = { ...current, updatedAt: new Date().toISOString() };
    if (executor) {
      const providerId = requireNonEmpty(executor.providerId, "执行接口不能为空");
      const providerName = requireNonEmpty(executor.providerName, "执行接口名称不能为空");
      const model = requireNonEmpty(executor.model, "执行模型不能为空");
      next.executor = { providerId, providerName, model };
    } else {
      delete next.executor;
    }
    return this.commit(next);
  }

  /**
   * 设置主模型评审动作的级别。评审 hook 每收到一个动作都读当前会话配置，
   * 所以改完立即对之后的动作生效，不需要重启 query。
   */
  updateReviewLevel(id: string, level: ReviewLevel): SessionCore {
    const current = this.require(id);
    if (!isReviewLevel(level)) throw new Error("评审级别必须是 off、key 或 all");
    return this.commit({
      ...current,
      reviewLevel: level,
      updatedAt: new Date().toISOString(),
    });
  }

  /**
   * 追加一条主模型评审：主模型在动作执行后给出的建议，前端按
   * review.phase/toolName 标注阶段和工具。历史记录的 phase 可能为 before。
   */
  appendReviewMessage(
    id: string,
    input: {
      text: string;
      phase: "before" | "after";
      toolName?: string;
      failed?: boolean;
      /** prl 主模型协作的单元评审：单元序号和标题。 */
      unit?: { index: number; title: string };
      /** prl 主模型协作的集成评审。 */
      integration?: boolean;
      /** prl 主模型协作的审核轮次，从 1 开始。 */
      round?: number;
      /** prl 主模型协作的审核结论；缺省表示普通动作评审。 */
      verdict?: "pass" | "changes" | "unknown";
      providerId: string;
      providerName: string;
      model: string;
      /** 这次评审调用实际使用的思考强度；本机 CLI 接口不使用 effort 时省略。 */
      effort?: Effort;
      /** 这次评审调用的真实用量；纯文本 CLI 不返回时为 undefined。 */
      usage?: TokenUsage;
    },
  ): SessionCore {
    const current = this.require(id);
    const now = new Date().toISOString();
    const item: TranscriptItem = {
      id: randomId(),
      role: "assistant",
      kind: "review",
      text: capMessageText(input.text),
      at: now,
      speaker: "主模型",
      model: input.model,
      providerId: input.providerId,
      providerName: input.providerName,
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.usage ? { usage: input.usage } : {}),
      review: {
        phase: input.phase,
        ...(input.toolName ? { toolName: input.toolName } : {}),
        ...(input.failed ? { failed: true } : {}),
        ...(input.unit ? { unit: input.unit } : {}),
        ...(input.integration ? { integration: true } : {}),
        ...(input.round !== undefined ? { round: input.round } : {}),
        ...(input.verdict ? { verdict: input.verdict } : {}),
      },
    };
    return this.commit({
      ...current,
      messages: limitTranscript([...current.messages, item]),
      updatedAt: now,
    });
  }

  create(input: CreateSessionInput): SessionCore {
    const now = new Date().toISOString();
    const first: TranscriptItem = {
      id: randomId(),
      role: "user",
      text: capMessageText(input.prompt),
      at: now,
    };
    if (input.images && input.images.length > 0) first.images = input.images;
    if (input.sdkUuid) first.sdkUuid = input.sdkUuid;
    const workflow = nextWorkflow(input.workflow, input.prompt, now);
    const session: SessionCore = {
      id: input.id,
      projectId: input.projectId,
      projectPath: input.projectPath,
      title: input.title,
      ...(input.titlePending ? { titlePending: true } : {}),
      providerId: input.providerId,
      providerName: input.providerName,
      model: input.model,
      effort: input.effort,
      ...(input.executor ? { executor: input.executor } : {}),
      ...(input.reviewLevel ? { reviewLevel: input.reviewLevel } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
      ...(input.agentId && input.agentName ? { agentName: input.agentName } : {}),
      cwd: input.cwd,
      branch: input.branch,
      git: input.git,
      summary: summarizeInput(input.prompt, input.images),
      phase: "queued",
      turnActive: false,
      queued: true,
      subagents: [],
      ...(workflow ? { workflow } : {}),
      messages: [first],
      pending: null,
      seen: [],
      createdAt: now,
      updatedAt: now,
    };
    // 同 id 若曾存在（异常重建），旧用量缓存不能带进新会话。
    this.usageCache.delete(session.id);
    this.sessions.set(session.id, session);
    this.seenSets.set(session.id, new Set());
    // 新会话是关键状态：立即落盘，避免崩溃后留下无文件的 worktree/图片。
    this.markDirty(session.id);
    this.emit(session);
    this.recordPrompt(session, first, input.prompt, input.images?.length ?? 0, false);
    return session;
  }

  addUserMessage(
    id: string,
    text: string,
    images: ImageRef[] = [],
    sdkUuid?: string,
    options: { queued?: boolean; forkPoint?: string; local?: boolean } = {},
  ): SessionCore {
    const current = this.require(id);
    const now = new Date().toISOString();
    const message: TranscriptItem = {
      id: randomId(),
      role: "user",
      text: capMessageText(text),
      at: now,
    };
    if (images.length > 0) message.images = images;
    if (sdkUuid) message.sdkUuid = sdkUuid;
    if (options.forkPoint !== undefined) message.forkPoint = options.forkPoint;
    if (options.local) message.local = true;
    // 排队消息固定排在记录末尾；会立即执行的消息（插话）插到它们前面，
    // 不能接到队列后面，否则先发的那条排队消息反而排到了它后面。
    let messages: TranscriptItem[];
    if (options.queued) {
      message.queued = true;
      messages = [...current.messages, message];
    } else {
      let index = current.messages.length;
      while (index > 0 && isQueuedUser(current.messages[index - 1])) index -= 1;
      messages = index === current.messages.length
        ? [...current.messages, message]
        : [...current.messages.slice(0, index), message, ...current.messages.slice(index)];
    }
    // 工作流不在这里切换：消息可能还在排队。由 runtime 在 prompt 真正被 agent
    // 消费时调用 setWorkflow；同一条 query run 里则等上一轮 result 后再生效。
    const session = this.commit({
      ...current,
      messages: limitTranscript(messages),
      summary: summarizeInput(text, images),
      updatedAt: now,
    });
    this.recordPrompt(session, message, text, images.length, options.local === true);
    return session;
  }

  /**
   * 写一条不经过 SDK 队列的用户消息（讨论 / 角色团队的触发消息）。
   *
   * 这类消息不会有 user 回显，`forkPoint` 永远等不到，气泡因而不能回滚或
   * 编辑重发。这里直接按当前 chain 末尾补上截断点，让它们和普通消息一样。
   */
  addLocalUserMessage(
    id: string,
    text: string,
    images: ImageRef[] = [],
    sdkUuid: string = randomUUID(),
  ): SessionCore {
    const current = this.require(id);
    return this.addUserMessage(id, text, images, sdkUuid, {
      forkPoint: current.lastSdkUuid ?? ROOT_FORK_POINT,
      local: true,
    });
  }

  /**
   * 给刚以本地模式写进记录、还没拿到回显的用户消息补回滚截断点。
   *
   * 新建会话时首条消息由 create() 写入，调用方紧接着进入讨论/角色团队配置；
   * 这条消息同样不会经过 SDK 回显，在这里补上和 addLocalUserMessage 一样的
   * 截断点。只看最后一条用户消息，已经补过就什么都不做。
   */
  private backfillLocalForkPoint(current: SessionCore): TranscriptItem[] | undefined {
    for (let index = current.messages.length - 1; index >= 0; index -= 1) {
      const item = current.messages[index];
      if (!item || item.role !== "user") continue;
      if (!item.sdkUuid || item.forkPoint !== undefined) return undefined;
      const messages = current.messages.slice();
      messages[index] = {
        ...item,
        forkPoint: current.lastSdkUuid ?? ROOT_FORK_POINT,
        local: true,
      };
      return messages;
    }
    return undefined;
  }

  /**
   * agent 取走一条排队消息：清掉“排队中”标记，之后这一轮的新输出才会排到它
   * 后面。找不到（例如旧消息或已经清过）时什么都不做。
   */
  clearQueuedMessage(id: string, messageId: string): void {
    const current = this.sessions.get(id);
    if (!current) return;
    const index = current.messages.findIndex(
      (item) => item.id === messageId && item.queued === true,
    );
    if (index < 0) return;
    const messages = current.messages.slice();
    messages[index] = { ...messages[index]!, queued: undefined };
    this.commit({ ...current, messages });
  }

  /**
   * 停止会话后队列里的消息不会再执行：清掉所有“排队中”标记，避免后续输出
   * 一直插在它们前面。消息本身留在记录里（用户确实发过）。
   */
  clearQueuedMessages(id: string): void {
    const current = this.sessions.get(id);
    if (!current || !current.messages.some((item) => item.queued === true)) return;
    const messages = current.messages.map((item) =>
      item.queued === true ? { ...item, queued: undefined } : item);
    this.commit({ ...current, messages });
  }

  /**
   * 改写一条还没被 agent 取走的用户消息（排队消息编辑）。
   * 用 sdkUuid 定位；图片、时间等其它字段保持不变。找不到时静默忽略。
   */
  editUserMessage(id: string, sdkUuid: string, text: string): SessionCore {
    const current = this.require(id);
    const index = current.messages.findIndex((item) => item.role === "user" && item.sdkUuid === sdkUuid);
    if (index < 0) return current;
    const capped = capMessageText(text);
    const target = current.messages[index]!;
    if (target.text === capped) return current;
    const messages = current.messages.slice();
    messages[index] = { ...target, text: capped };
    // 列表摘要取自最后一条用户消息；改到最后一条时同步刷新，避免列表预览
    // 和详情页正文不一致。
    const isLastUser = !current.messages.slice(index + 1).some((item) => item.role === "user");
    return this.commit({
      ...current,
      messages,
      ...(isLastUser ? { summary: summarizeInput(capped, target.images) } : {}),
      updatedAt: new Date().toISOString(),
    });
  }

  /**
   * 删除一条还没被 agent 取走的用户消息（排队消息删除）。用 sdkUuid 定位，
   * 找不到时静默忽略。删的是最后一条用户消息时从剩余记录重算摘要，避免
   * 列表继续展示已经删掉的文案。
   */
  removeUserMessage(id: string, sdkUuid: string): SessionCore {
    const current = this.require(id);
    const index = current.messages.findIndex((item) => item.role === "user" && item.sdkUuid === sdkUuid);
    if (index < 0) return current;
    const messages = current.messages.filter((_, itemIndex) => itemIndex !== index);
    const removedLastUser = !current.messages.slice(index + 1).some((item) => item.role === "user");
    const lastUser = messages.filter((item) => item.role === "user").pop();
    return this.commit({
      ...current,
      messages,
      ...(removedLastUser
        ? { summary: lastUser ? summarizeInput(lastUser.text, lastUser.images) : "" }
        : {}),
      updatedAt: new Date().toISOString(),
    });
  }

  /**
   * 提交回滚后的精确状态（调用方已完成 transcript 截断与 uuid 重映射）。
   *
   * 这条路径不走普通的轮次落定：排队/确认/运行中/工作流状态全部收敛，
   * 子 agent 和后台任务只保留回滚点之前开始的（cutAt 缺失时一个不留），
   * seen 去重历史保留，避免回滚后的重放被判重。phase 由 commit() 推导。
   */
  applyRewind(id: string, options: ApplyRewindInput): SessionCore {
    const current = this.require(id);
    // 回滚到最开始必须给出新的 SDK 会话 id：拿 session.id 顶替通常正好是旧
    // transcript 的 id，SDK 会把它当成已有会话续接，回滚等于没做。
    if (options.newSdkSession && !options.claudeSessionId) {
      throw new Error("回滚到最开始必须提供新的 SDK 会话 id");
    }
    const now = new Date().toISOString();
    const keepStarted = (startedAt: string | undefined): boolean =>
      startedBeforeCut(startedAt, options.cutAt);
    const subagents = current.subagents.filter((item) => keepStarted(item.startedAt));
    const backgroundTasks = (current.backgroundTasks ?? []).filter((item) => keepStarted(item.startedAt));
    const next: SessionCore = {
      ...current,
      pending: null,
      queued: false,
      turnActive: false,
      agentState: undefined,
      workflow: undefined,
      lastResult: "success",
      lastError: undefined,
      summary: options.summary ?? "已回滚，可以继续",
      // 回滚不是一次真实运行：旧起点/终点都作废，列表不再据此计算用时。
      runStartedAt: undefined,
      runEndedAt: undefined,
      updatedAt: now,
      messages: options.messages,
      subagents,
      backgroundTasks,
    };
    if (options.claudeSessionId) next.claudeSessionId = options.claudeSessionId;
    else delete next.claudeSessionId;
    if (options.newSdkSession) next.newSdkSession = true;
    else delete next.newSdkSession;
    const forked = [...(current.forkedSdkIds ?? [])];
    const appendForked = (sdkId: string | undefined): void => {
      if (sdkId && !forked.includes(sdkId)) forked.push(sdkId);
    };
    appendForked(options.forkedSdkId);
    // 旧 SDK 会话回滚后不再被引用。记进 forkedSdkIds 后，即使 HTTP 层立即删除
    // 旧 transcript 失败，后续 DELETE/归档/retention 仍能通过 sessionSdkIds 兜底清理。
    if (current.claudeSessionId && current.claudeSessionId !== options.claudeSessionId) {
      appendForked(current.claudeSessionId);
    }
    if (forked.length > 0) next.forkedSdkIds = forked;
    else if (current.forkedSdkIds) next.forkedSdkIds = current.forkedSdkIds;
    if (options.lastSdkUuid) next.lastSdkUuid = options.lastSdkUuid;
    else delete next.lastSdkUuid;
    // 回滚后没有配置入口的 setup 角色团队不该留着；已完成的保留展示。
    if (next.roleRun?.phase === "setup") delete next.roleRun;
    // 回滚后旧的延迟工作流选择不会再开始，直接丢弃。
    this.awaitingResult.delete(id);
    this.deferredWorkflows.delete(id);
    // 不让 commit 的运行时补丁把刚清掉的 runStartedAt/runEndedAt 又填回去。
    return this.commit(next, { skipRunTimeFixup: true });
  }

  /**
   * 只补齐用户消息缺失的 forkPoint，别的字段一律不动。
   *
   * 回显晚到或没到（停止/抢占）时，消息会一直没有回滚截断点；运行结束和打开
   * 会话时按 SDK transcript 补回来。按当前会话状态逐条重查，已补过或刚被别的
   * 路径写上指针的条目跳过，重复调用不会覆盖。updatedAt 保持不变：补指针不是
   * 用户操作，不应把会话在列表里顶到最前。
   */
  setForkPoints(id: string, points: ReadonlyArray<{ id: string; forkPoint: string }>): boolean {
    if (points.length === 0) return false;
    const current = this.get(id);
    if (!current) return false;
    const byId = new Map(points.map((point) => [point.id, point.forkPoint]));
    let changed = false;
    const messages = current.messages.map((item) => {
      const forkPoint = byId.get(item.id);
      if (!forkPoint || item.role !== "user" || !item.sdkUuid || item.forkPoint !== undefined) {
        return item;
      }
      changed = true;
      return { ...item, forkPoint };
    });
    if (!changed) return false;
    // 补指针不是一次运行状态变化，跳过 commit 的时长补丁。
    this.commit({ ...current, messages }, { skipRunTimeFixup: true });
    return true;
  }

  /**
   * 新建一个由分叉产生的会话：保留到目标消息为止的前缀，父会话不变。
   *
   * 新会话不排队、本轮视为已完成，等用户继续发送；消息/指针由调用方从 SDK
   * fork 结果重映射后传入。像 create() 一样立即落盘并广播，清掉可能残留的
   * 用量缓存。
   */
  createBranch(input: CreateBranchInput): SessionCore {
    const now = new Date().toISOString();
    const session: SessionCore = {
      id: input.id,
      projectId: input.projectId,
      projectPath: input.projectPath,
      title: input.title,
      ...(input.titlePending ? { titlePending: true } : {}),
      providerId: input.providerId,
      providerName: input.providerName,
      model: input.model,
      effort: input.effort,
      ...(input.executor ? { executor: input.executor } : {}),
      ...(input.reviewLevel ? { reviewLevel: input.reviewLevel } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
      ...(input.agentId && input.agentName ? { agentName: input.agentName } : {}),
      cwd: input.cwd,
      branch: input.branch,
      git: input.git,
      summary: input.summary,
      ...(input.claudeSessionId ? { claudeSessionId: input.claudeSessionId } : {}),
      phase: "completed",
      turnActive: false,
      queued: false,
      lastResult: "success",
      subagents: [],
      backgroundTasks: [],
      messages: input.messages,
      pending: null,
      seen: [],
      createdAt: now,
      updatedAt: now,
    };
    if (input.lastSdkUuid) session.lastSdkUuid = input.lastSdkUuid;
    this.usageCache.delete(session.id);
    this.sessions.set(session.id, session);
    this.seenSets.set(session.id, new Set());
    this.markDirty(session.id);
    this.emit(session);
    return session;
  }

  /**
   * 让 discuss 会话进入「等待配置参与模型」状态。
   *
   * 新建会话或用户在讨论模式下又发了一条消息时调用；不会启动模型调用。
   * 参与模型列表保留上一次的配置，用户可以直接再次开始讨论。
   */
  prepareDiscussion(
    id: string,
    participants?: DiscussionParticipant[],
    skill: WorkflowSkill = "discuss",
  ): SessionCore {
    const current = this.require(id);
    const now = new Date().toISOString();
    const list = participants ?? current.discussion?.participants ?? [];
    const backfilled = this.backfillLocalForkPoint(current);
    // 主题取「进入讨论模式后的第一条消息」：已经停在配置阶段时保持原主题；
    // 新一轮（已完成/停止/失败或还没有讨论）记当前最后一条用户消息。
    const entering = current.discussion?.phase !== "setup";
    const topicMessageId = entering
      ? lastUserMessageId(current.messages) ?? current.discussion?.topicMessageId
      : current.discussion?.topicMessageId;
    const next: SessionCore = {
      ...current,
      ...(backfilled ? { messages: backfilled } : {}),
      turnActive: false,
      queued: false,
      pending: null,
      runStartedAt: undefined,
      runEndedAt: undefined,
      workflow: { skill, startedAt: now },
      discussion: {
        phase: "setup",
        participants: list,
        round: 0,
        strategy: discussionStrategy(skill),
        ...(topicMessageId ? { topicMessageId } : {}),
        // 保留上一场的轮数设置，面板重新打开时沿用。
        ...(current.discussion?.maxRounds !== undefined
          ? { maxRounds: current.discussion.maxRounds }
          : {}),
        startedAt: now,
      },
      updatedAt: now,
    };
    // 切换到讨论模式时清掉角色团队状态，避免两个配置面板同时出现。
    delete next.roleRun;
    return this.commit(next);
  }

  /** 真正开始一场讨论：占用一轮运行状态，记录参与者、轮数上限并清空上一场的结论。 */
  beginDiscussion(
    id: string,
    participants: DiscussionParticipant[],
    skill: WorkflowSkill = "discuss",
    maxRounds: number = DEFAULT_DISCUSSION_ROUNDS,
  ): SessionCore {
    const current = this.require(id);
    const now = new Date().toISOString();
    return this.commit({
      ...current,
      turnActive: true,
      queued: false,
      pending: null,
      lastResult: undefined,
      lastError: undefined,
      runStartedAt: now,
      runEndedAt: undefined,
      workflow: { skill, startedAt: now },
      discussion: {
        phase: "running",
        participants,
        round: 0,
        strategy: discussionStrategy(skill),
        maxRounds,
        ...(current.discussion?.topicMessageId ? { topicMessageId: current.discussion.topicMessageId } : {}),
        startedAt: now,
      },
      updatedAt: now,
    });
  }

  /** 拆分完成后登记子任务；之后每次发言只更新对应子任务的进度。 */
  setDiscussionSubtasks(id: string, titles: string[]): void {
    const current = this.sessions.get(id);
    if (!current?.discussion || current.discussion.phase !== "running") return;
    const subtasks: DiscussionSubtaskState[] = titles.map((title, index) => ({
      index: index + 1,
      title,
      phase: "running",
      round: 1,
    }));
    this.commit({
      ...current,
      discussion: { ...current.discussion, strategy: "parallel", subtasks },
      updatedAt: new Date().toISOString(),
    });
  }

  /** 落定一个子任务；讨论整体已经结束时忽略。 */
  settleDiscussionSubtask(
    id: string,
    index: number,
    patch: { phase: DiscussionSubtaskState["phase"]; agreed?: boolean; error?: string },
  ): void {
    const current = this.sessions.get(id);
    if (!current?.discussion || current.discussion.phase !== "running") return;
    if (!current.discussion.subtasks) return;
    const subtasks = current.discussion.subtasks.map((item) => {
      if (item.index !== index) return item;
      const next: DiscussionSubtaskState = { ...item, phase: patch.phase };
      delete next.activeIndex;
      delete next.activeKind;
      if (patch.agreed !== undefined) next.agreed = patch.agreed;
      if (patch.error) next.error = patch.error;
      return next;
    });
    this.commit({
      ...current,
      discussion: { ...current.discussion, subtasks },
      updatedAt: new Date().toISOString(),
    });
  }

  /**
   * 更新「第几轮 / 谁正在发言」；讨论已经落定时忽略。
   * 传入 subtask 时只更新那个子任务的进度，并行时不会互相覆盖。
   */
  setDiscussionProgress(
    id: string,
    patch: {
      round: number;
      activeIndex?: number;
      activeKind?: DiscussionKind;
      subtask?: number;
      integrating?: boolean;
    },
  ): void {
    const current = this.sessions.get(id);
    if (!current?.discussion || current.discussion.phase !== "running") return;
    const discussion: DiscussionState = { ...current.discussion };
    if (patch.integrating === true) discussion.integrating = true;
    else if (patch.integrating === false) delete discussion.integrating;
    if (patch.subtask !== undefined) {
      if (!discussion.subtasks) return;
      const position = discussion.subtasks.findIndex((item) => item.index === patch.subtask);
      if (position < 0) return;
      const subtask: DiscussionSubtaskState = { ...discussion.subtasks[position]!, round: patch.round };
      if (patch.activeIndex === undefined) delete subtask.activeIndex;
      else subtask.activeIndex = patch.activeIndex;
      if (patch.activeKind === undefined) delete subtask.activeKind;
      else subtask.activeKind = patch.activeKind;
      const subtasks = discussion.subtasks.slice();
      subtasks[position] = subtask;
      discussion.subtasks = subtasks;
    } else {
      discussion.round = patch.round;
      if (patch.activeIndex === undefined) delete discussion.activeIndex;
      else discussion.activeIndex = patch.activeIndex;
      if (patch.activeKind === undefined) delete discussion.activeKind;
      else discussion.activeKind = patch.activeKind;
    }
    this.commit({ ...current, discussion, updatedAt: new Date().toISOString() });
  }

  /** 追加一条讨论发言；role 固定为 assistant，前端靠 speaker/discussion/model 标注身份。 */
  appendDiscussionMessage(
    id: string,
    input: {
      speaker: string;
      text: string;
      round: number;
      kind: DiscussionKind;
      subtask?: { index: number; title: string };
      integration?: boolean;
      providerId?: string;
      providerName?: string;
      model?: string;
      effort?: Effort;
      usage?: TokenUsage;
    },
  ): SessionCore {
    const current = this.require(id);
    const now = new Date().toISOString();
    const item: TranscriptItem = {
      id: randomId(),
      role: "assistant",
      text: capMessageText(input.text),
      at: now,
      speaker: input.speaker,
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.providerId ? { providerId: input.providerId } : {}),
      ...(input.providerName ? { providerName: input.providerName } : {}),
      ...(input.usage ? { usage: input.usage } : {}),
      discussion: {
        round: input.round,
        kind: input.kind,
        ...(input.subtask ? { subtask: input.subtask } : {}),
        ...(input.integration ? { integration: true } : {}),
      },
    };
    return this.commit({
      ...current,
      messages: limitTranscript([...current.messages, item]),
      updatedAt: now,
    });
  }

  /**
   * 追加一条主模型计划：执行模型开始动手前，把主模型的规划写进对话记录，
   * 前端按 model 标出它由主模型生成。
   */
  appendPlanMessage(
    id: string,
    input: {
      text: string;
      providerId: string;
      providerName: string;
      model: string;
      /** 这次规划调用实际使用的思考强度；本机 CLI 接口不使用 effort 时省略。 */
      effort?: Effort;
      /** 这次规划调用的真实用量；纯文本 CLI 不返回时为 undefined。 */
      usage?: TokenUsage;
    },
  ): SessionCore {
    const current = this.require(id);
    const now = new Date().toISOString();
    const item: TranscriptItem = {
      id: randomId(),
      role: "assistant",
      kind: "plan",
      text: capMessageText(input.text),
      at: now,
      speaker: "主模型",
      model: input.model,
      providerId: input.providerId,
      providerName: input.providerName,
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.usage ? { usage: input.usage } : {}),
    };
    return this.commit({
      ...current,
      messages: limitTranscript([...current.messages, item]),
      updatedAt: now,
    });
  }

  /**
   * 主模型开始规划：写入一个运行时状态，前端据此显示「规划中 · 已等待」。
   * 规划通常是一次非流式调用，期间没有 transcript 变化，没有这个状态界面
   * 会像卡住一样完全没有反馈。
   *
   * prl 的 consult_primary 会带 stage（以及单元/轮次）和 startedAt：多个
   * consult 并行时，运行时用栈保留每个调用的已等待时长，恢复时传入原始
   * startedAt，避免界面把等待时长重置。
   */
  beginPlanning(
    id: string,
    planner: { providerId: string; providerName: string; model: string },
    stage?: {
      stage: PlannerStage;
      unitIndex?: number;
      unitTitle?: string;
      round?: number;
    },
    startedAt?: string,
    owner?: string,
  ): SessionCore {
    const current = this.require(id);
    const now = new Date().toISOString();
    if (owner !== undefined) this.planningOwners.set(id, owner);
    else this.planningOwners.delete(id);
    // 只取约定的阶段字段，避免调用方传进来的其它字段（例如 startedAt）
    // 意外覆盖上面的时间。
    const stageState = stage
      ? {
          stage: stage.stage,
          ...(stage.unitIndex !== undefined ? { unitIndex: stage.unitIndex } : {}),
          ...(stage.unitTitle !== undefined ? { unitTitle: stage.unitTitle } : {}),
          ...(stage.round !== undefined ? { round: stage.round } : {}),
        }
      : {};
    return this.commit({
      ...current,
      // 只取规划状态约定的字段：调用方传入的记录来源类型的对象可能还带 effort
      // 等记录用字段，不能混进 PlannerState。
      planning: {
        startedAt: startedAt ?? now,
        providerId: planner.providerId,
        providerName: planner.providerName,
        model: planner.model,
        ...stageState,
      },
      updatedAt: now,
    });
  }

  /**
   * 规划结束（成功、失败或停止）：清除运行时状态。
   * 传 owner 时只清自己写入的状态；别的流程（例如仍在执行的 consult）写的
   * 等待状态保持不动。不传 owner 保持旧行为，无条件清除。
   */
  endPlanning(id: string, owner?: string): void {
    if (owner !== undefined && this.planningOwners.get(id) !== owner) return;
    const current = this.get(id);
    if (!current?.planning) {
      this.planningOwners.delete(id);
      return;
    }
    this.planningOwners.delete(id);
    const next = { ...current };
    delete next.planning;
    this.commit(next);
  }

  /**
   * 一次性写入全部活跃等待（并行 consult 用栈保存多个调用）。列表非空时
   * plannings 就是整个列表，planning 取最后一项（最近开始的等待）；列表为空
   * 时删掉 plannings，并按 owner 决定是否清掉 planning。
   *
   * 传 owner 时只清自己写入的 planning：并行 consult 之间 owner 相同可以互相
   * 覆盖；动作评审等其它 owner 的 planning 不会被误清（例如动作评审仍在进行），
   * plannings 本身仍会删掉，因为它只属于 consult。
   */
  setPlannings(id: string, plannings: PlannerState[], owner?: string): void {
    const current = this.get(id);
    if (!current) return;
    const now = new Date().toISOString();
    if (plannings.length > 0) {
      // 和 beginPlanning 一致：非空写入会接管 planning。未传 owner 表示
      // 写入方不参与 owner 隔离，清掉旧 owner，避免留下已经过期的写入方。
      if (owner !== undefined) this.planningOwners.set(id, owner);
      else this.planningOwners.delete(id);
      this.commit({
        ...current,
        plannings,
        planning: plannings[plannings.length - 1]!,
        updatedAt: now,
      });
      return;
    }
    // 空列表：plannings 总是删掉。owner 未提供或与当前写入方一致时，
    // planning 和 owner 一起清掉；否则保留别的流程仍在使用的 planning。
    if (owner !== undefined && this.planningOwners.get(id) !== owner) {
      const next = { ...current };
      delete next.plannings;
      this.commit({ ...next, updatedAt: now });
      return;
    }
    this.planningOwners.delete(id);
    const next = { ...current };
    delete next.plannings;
    delete next.planning;
    this.commit({ ...next, updatedAt: now });
  }

  /**
   * 主模型的规划是整块返回的，没有流式增量：按规划起止时间把输出 token
   * 均摊进速度计，顶栏得到的是这段规划的平均速度，而不是到达瞬间的尖峰。
   */
  notePlanOutput(id: string, text: string, startedAt: number, endedAt = Date.now()): void {
    if (!text) return;
    this.meter(id).noteSpan(text, startedAt, endedAt);
  }

  /**
   * 结束一场讨论：写回成功/失败/停止、是否一致以及结论时间。
   * 幂等：讨论已经不在 running 时直接返回，不会覆盖用户停止时写入的状态。
   */
  settleDiscussion(
    id: string,
    input: { result: "success" | "error" | "stopped"; error?: string; agreed?: boolean },
  ): SessionCore | undefined {
    const current = this.sessions.get(id);
    if (!current?.discussion || current.discussion.phase !== "running") return current;
    const now = new Date().toISOString();
    const phase: DiscussionState["phase"] = input.result === "success"
      ? "completed"
      : input.result === "stopped" ? "stopped" : "failed";
    const discussion: DiscussionState = { ...current.discussion, phase, endedAt: now };
    delete discussion.activeIndex;
    delete discussion.activeKind;
    delete discussion.integrating;
    if (discussion.subtasks) {
      // 停止或失败时，还没结束的子任务也要一起落定，前端不会一直显示讨论中。
      discussion.subtasks = discussion.subtasks.map((item) => {
        if (item.phase !== "running") return item;
        const next: DiscussionSubtaskState = {
          ...item,
          phase: input.result === "success" ? "completed" : "stopped",
        };
        delete next.activeIndex;
        delete next.activeKind;
        if (input.result !== "success" && input.error) next.error = input.error;
        return next;
      });
    }
    if (input.agreed !== undefined) discussion.agreed = input.agreed;
    if (input.error) discussion.error = input.error;
    const workflow = current.workflow && !current.workflow.endedAt
      ? { ...current.workflow, endedAt: now }
      : current.workflow;
    return this.commit({
      ...current,
      turnActive: false,
      queued: false,
      pending: null,
      ...(workflow ? { workflow } : {}),
      discussion,
      lastResult: input.result,
      ...(input.result === "success"
        ? { lastError: undefined }
        : { lastError: input.error ?? (input.result === "stopped" ? "讨论已停止" : "讨论失败") }),
      updatedAt: now,
    });
  }

  /**
   * 让 prl-role 会话进入「等待配置四角色团队」状态。
   *
   * 新建会话或用户在角色模式下又发了一条消息时调用；不会启动模型调用。
   * 团队配置保留上一次的选择（或者调用方显式传入的），用户可以直接开始。
   */
  prepareRoleRun(id: string, team?: RoleTeam): SessionCore {
    const current = this.require(id);
    const now = new Date().toISOString();
    const resolved = team ?? current.roleRun?.team;
    const backfilled = this.backfillLocalForkPoint(current);
    const next: SessionCore = {
      ...current,
      ...(backfilled ? { messages: backfilled } : {}),
      turnActive: false,
      queued: false,
      pending: null,
      runStartedAt: undefined,
      runEndedAt: undefined,
      lastResult: undefined,
      lastError: undefined,
      workflow: { skill: "prl-role", startedAt: now },
      roleRun: {
        phase: "setup",
        ...(resolved ? { team: resolved } : {}),
        units: [],
        round: 0,
        maxRounds: MAX_ROLE_ROUNDS,
        startedAt: now,
      },
      updatedAt: now,
    };
    // 切换到角色团队模式时清掉讨论状态，避免两个配置面板同时出现。
    delete next.discussion;
    return this.commit(next);
  }

  /**
   * 真正开始角色团队：占用一轮运行状态，记录团队配置并清空上一场的结果。
   * baseCommit 是运行起点的 HEAD（调用方在启动前读取），评审 diff 以它为基线，
   * 避免执行者在流程中途 git commit 后审核看不到改动。
   */
  beginRoleRun(
    id: string,
    team: RoleTeam,
    maxRounds: number,
    baseCommit?: string,
  ): SessionCore {
    const current = this.require(id);
    const now = new Date().toISOString();
    return this.commit({
      ...current,
      turnActive: true,
      queued: false,
      pending: null,
      lastResult: undefined,
      lastError: undefined,
      runStartedAt: now,
      runEndedAt: undefined,
      workflow: {
        skill: "prl-role",
        startedAt: now,
        ...(baseCommit ? { baseCommit } : {}),
      },
      roleRun: {
        phase: "running",
        team,
        units: [],
        round: 1,
        maxRounds,
        startedAt: now,
      },
      updatedAt: now,
    });
  }

  /**
   * 编排完成后登记工作单元；运行已经结束时忽略。
   * 兼容旧的字符串数组，也接受带 files/contract/acceptance/avoid 的结构化单元。
   */
  setRoleUnits(
    id: string,
    units: Array<string | {
      title: string;
      files?: string[];
      contract?: string;
      acceptance?: string;
      avoid?: string;
    }>,
  ): void {
    const current = this.sessions.get(id);
    if (!current?.roleRun || current.roleRun.phase !== "running") return;
    const normalized: RoleUnitState[] = [];
    for (const unit of units) {
      const spec = typeof unit === "string" ? { title: unit } : unit;
      const title = spec.title.trim();
      if (!title) continue;
      const files = spec.files?.filter((file) => file.trim().length > 0);
      normalized.push({
        index: normalized.length + 1,
        title,
        phase: "pending",
        round: 0,
        ...(files && files.length > 0 ? { files: [...files] } : {}),
        ...(spec.contract ? { contract: spec.contract } : {}),
        ...(spec.acceptance ? { acceptance: spec.acceptance } : {}),
        ...(spec.avoid ? { avoid: spec.avoid } : {}),
      });
    }
    this.commit({
      ...current,
      roleRun: { ...current.roleRun, units: normalized },
      updatedAt: new Date().toISOString(),
    });
  }

  /**
   * 更新「第几轮 / 谁在调用 / 正在处理哪个单元」；运行已经落定时忽略。
   * clearActive 用于阶段之间清空正在调用的角色和工具。
   */
  setRoleRunProgress(
    id: string,
    patch: {
      round?: number;
      activeRole?: RoleKind;
      activeUnit?: number;
      activeTool?: string;
      activeMessage?: string;
      exploring?: boolean;
      integrating?: boolean;
      clearActive?: boolean;
    },
  ): void {
    const current = this.sessions.get(id);
    if (!current?.roleRun || current.roleRun.phase !== "running") return;
    const roleRun: RoleRunState = { ...current.roleRun };
    if (patch.clearActive) {
      delete roleRun.activeRole;
      delete roleRun.activeUnit;
      delete roleRun.activeTool;
      delete roleRun.activeMessage;
    }
    if (patch.round !== undefined) roleRun.round = patch.round;
    if (patch.activeRole !== undefined) roleRun.activeRole = patch.activeRole;
    if (patch.activeUnit !== undefined) roleRun.activeUnit = patch.activeUnit;
    if (patch.activeTool !== undefined) roleRun.activeTool = patch.activeTool;
    if (patch.activeMessage !== undefined) roleRun.activeMessage = patch.activeMessage;
    if (patch.exploring === true) roleRun.exploring = true;
    else if (patch.exploring === false) delete roleRun.exploring;
    if (patch.integrating === true) roleRun.integrating = true;
    else if (patch.integrating === false) delete roleRun.integrating;
    this.commit({ ...current, roleRun, updatedAt: new Date().toISOString() });
  }

  /** 落定一个工作单元；运行已经结束时忽略。 */
  settleRoleUnit(
    id: string,
    index: number,
    patch: {
      phase: RoleUnitPhase;
      round?: number;
      verdict?: RoleUnitState["verdict"];
      issues?: string;
      executorSummary?: string;
    },
  ): void {
    const current = this.sessions.get(id);
    if (!current?.roleRun || current.roleRun.phase !== "running") return;
    const units = current.roleRun.units.map((item) => {
      if (item.index !== index) return item;
      const next: RoleUnitState = { ...item, phase: patch.phase };
      if (patch.round !== undefined) next.round = patch.round;
      if (patch.verdict !== undefined) next.verdict = patch.verdict;
      if (patch.issues !== undefined) next.issues = patch.issues;
      if (patch.executorSummary !== undefined) next.executorSummary = patch.executorSummary;
      return next;
    });
    this.commit({
      ...current,
      roleRun: { ...current.roleRun, units },
      updatedAt: new Date().toISOString(),
    });
  }

  /** 追加一条角色发言；role 固定为 assistant，前端靠 speaker/roleRun 标注身份。 */
  appendRoleMessage(
    id: string,
    input: {
      speaker: string;
      text: string;
      role: RoleKind;
      round: number;
      unit?: { index: number; title: string };
      exploring?: boolean;
      integrating?: boolean;
      usage?: TokenUsage;
      providerId?: string;
      providerName?: string;
      model?: string;
      effort?: Effort;
    },
  ): SessionCore {
    const current = this.require(id);
    const now = new Date().toISOString();
    const item: TranscriptItem = {
      id: randomId(),
      role: "assistant",
      text: capMessageText(input.text),
      at: now,
      speaker: input.speaker,
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.providerId ? { providerId: input.providerId } : {}),
      ...(input.providerName ? { providerName: input.providerName } : {}),
      ...(input.usage ? { usage: input.usage } : {}),
      roleRun: {
        kind: input.role,
        round: input.round,
        ...(input.unit ? { unit: input.unit } : {}),
        ...(input.exploring ? { exploring: true } : {}),
        ...(input.integrating ? { integrating: true } : {}),
        ...(input.providerId ? { providerId: input.providerId } : {}),
        ...(input.providerName ? { providerName: input.providerName } : {}),
        ...(input.model ? { model: input.model } : {}),
      },
    };
    return this.commit({
      ...current,
      messages: limitTranscript([...current.messages, item]),
      updatedAt: now,
    });
  }

  /**
   * 结束角色团队运行：写回成功/失败/停止、集成审核结论以及结束时间。
   * 幂等：已经不在 running 时直接返回，不会覆盖用户停止时写入的状态。
   */
  settleRoleRun(
    id: string,
    input: { result: "success" | "error" | "stopped"; error?: string; agreed?: boolean },
  ): SessionCore | undefined {
    const current = this.sessions.get(id);
    if (!current?.roleRun || current.roleRun.phase !== "running") return current;
    const now = new Date().toISOString();
    const phase: RoleRunPhase = input.result === "success"
      ? "completed"
      : input.result === "stopped" ? "stopped" : "failed";
    const roleRun: RoleRunState = { ...current.roleRun, phase, endedAt: now };
    delete roleRun.activeRole;
    delete roleRun.activeUnit;
    delete roleRun.activeTool;
    delete roleRun.activeMessage;
    delete roleRun.exploring;
    delete roleRun.integrating;
    // 停止或失败时，还没结束的单元也要一起落定，前端不会一直显示运行中。
    roleRun.units = roleRun.units.map((item) => (
      item.phase === "running" ? { ...item, phase: "stopped" as const } : item
    ));
    if (input.agreed !== undefined) roleRun.agreed = input.agreed;
    if (input.error) roleRun.error = input.error;
    const workflow = current.workflow && !current.workflow.endedAt
      ? { ...current.workflow, endedAt: now }
      : current.workflow;
    const lastReply = [...current.messages].reverse()
      .find((item) => item.role === "assistant" && item.kind !== "plan" && item.kind !== "review" && item.text.trim());
    const failureSummary = input.error ?? (input.result === "stopped" ? "角色团队已停止" : "角色团队运行失败");
    const summary = input.result === "success"
      ? (lastReply ? clip(lastReply.text, 160) : (input.agreed === false ? "运行完成 · 集成审核未通过" : "角色团队运行完成"))
      : failureSummary;
    return this.commit({
      ...current,
      turnActive: false,
      queued: false,
      pending: null,
      ...(workflow ? { workflow } : {}),
      roleRun,
      summary,
      lastResult: input.result,
      ...(input.result === "success"
        ? { lastError: undefined }
        : { lastError: failureSummary }),
      updatedAt: now,
    });
  }

  /**
   * 空闲会话里让本次发送的工作流立即对 UI 生效（POST 响应和 SSE 都会带上），
   * 不必等 agent 消费 prompt。忙时保持当前轮不变，交给 runtime 的 deferred 逻辑。
   */
  previewWorkflow(id: string, skill?: WorkflowSkill, text = ""): void {
    const current = this.sessions.get(id);
    if (!current) return;
    const idle = !current.turnActive
      && !isAgentActive(current.agentState)
      && !current.queued
      && !current.pending
      && !current.subagents.some((item) => item.status === "running");
    if (!idle) return;
    const resolved = skill ?? detectWorkflowSkill(text) ?? undefined;
    // 角色团队/讨论停在 setup 时 workflow 没有 endedAt，但用户改发普通消息要能
    // 清掉它，否则会一直被当成「还在跑」而提前返回。
    const abandonedRoleSetup = current.roleRun?.phase === "setup";
    const abandonedDiscussionSetup = current.discussion?.phase === "setup";
    // 没有新工作流时，只清掉已经落定的旧工作流；还在跑就保留。
    if (
      !resolved
      && !abandonedRoleSetup
      && !abandonedDiscussionSetup
      && current.workflow
      && !current.workflow.endedAt
    ) return;

    const now = new Date().toISOString();
    const next: SessionCore = {
      ...current,
      // 只是给 UI 的提前反馈：消息还没被 agent 消费，先显示为排队，
      // 等 runtime 真正开始这一轮时再走 beginTurn/setWorkflow。
      queued: true,
      updatedAt: now,
    };
    if (resolved) next.workflow = { skill: resolved, startedAt: now };
    else delete next.workflow;
    // 角色团队还停在配置阶段时用户改发别的工作流：清掉永不开始的 roleRun，
    // 否则 derivePhase 会一直显示 setup。已完成的 roleRun 保留展示。
    if (resolved !== "prl-role" && next.roleRun?.phase === "setup") delete next.roleRun;
    // 讨论同理：配置阶段改发普通消息时丢弃这套配置，否则重新打开会话又会被
    // 拉回讨论模式。已经跑过的讨论保留展示。
    if (resolved !== "discuss" && resolved !== "dis-prl" && next.discussion?.phase === "setup") {
      delete next.discussion;
      if (
        !resolved
        && (next.workflow?.skill === "discuss" || next.workflow?.skill === "dis-prl")
        && !next.workflow.endedAt
      ) {
        delete next.workflow;
      }
    }
    next.phase = derivePhase(next);
    this.commit(next);
  }

  /**
   * 一条 prompt 真正被 agent 消费时切换当前轮的工作流。
   *
   * SDK 的 streaming input 可能在上一轮还没 result 时就把下一条 prompt 拉走；
   * 这时只把选择排队，等 apply() 处理完 result 后再切换，避免覆盖当前轮、
   * 也避免把新工作流误标成已结束。
   */
  setWorkflow(id: string, skill?: WorkflowSkill): void {
    if (!this.sessions.has(id)) return;
    if (this.awaitingResult.has(id)) {
      const list = this.deferredWorkflows.get(id) ?? [];
      list.push(skill);
      this.deferredWorkflows.set(id, list);
      return;
    }
    this.applyWorkflow(id, skill);
  }

  /**
   * 合并当前工作流的派生状态（例如 prl/ser/plan 的单元文件清单和评审轮次）。
   *
   * skill / startedAt 由工作流生命周期决定，调用方不能通过 patch 改写；
   * 没有工作流时不做任何事，避免给普通对话凭空写一个 workflow。仍走
   * commit()，因此持久化、updatedAt 和 deferred 的 setWorkflow 语义都不变。
   */
  patchWorkflow(
    id: string,
    patch: Partial<Omit<WorkflowRun, "skill" | "startedAt">>,
  ): SessionCore | undefined {
    const current = this.sessions.get(id);
    if (!current?.workflow) return current;
    const workflow: WorkflowRun = {
      ...current.workflow,
      ...patch,
      skill: current.workflow.skill,
      startedAt: current.workflow.startedAt,
    };
    return this.commit({
      ...current,
      workflow,
      updatedAt: new Date().toISOString(),
    });
  }

  /**
   * 真正开始新一轮：复位 turn 状态并写入工作流（缺省表示普通对话）。
   * reopen 为 false 时只切换工作流选择，不动本轮状态（见 settleWorkflow）。
   */
  private applyWorkflow(id: string, skill?: WorkflowSkill, reopen = true): void {
    const current = this.sessions.get(id);
    if (!current) return;
    const now = new Date().toISOString();
    const next: SessionCore = reopen
      ? {
        ...current,
        turnActive: true,
        queued: false,
        lastResult: undefined,
        lastError: undefined,
        updatedAt: now,
      }
      : { ...current, updatedAt: now };
    // 还没落定的工作流不能被一条新 prompt 清掉或重启：子任务带着这一轮的
    // workflow.startedAt，清掉会让进度条消失、还在跑的子任务从视图里掉出去，
    // 换 startedAt 也会让已经跑出的进度归零。用户中途插话（不选工作流，
    // 或者沿用下拉里仍选着的 prl/ser/plan）时都会走到这里。
    // 只有显式换成别的工作流，或者当前工作流已经落定，才开新的一段。
    const running = current.workflow && !current.workflow.endedAt ? current.workflow : undefined;
    if (skill) {
      next.workflow = running?.skill === skill ? running : { skill, startedAt: now };
    } else if (running) {
      next.workflow = running;
    } else {
      delete next.workflow;
    }
    // 同 previewWorkflow：用户改走别的工作流时，丢弃停在 setup 的角色团队。
    // 这种 prl-role workflow 也从没真正开始过（没有 endedAt），一并清掉，
    // 否则前端发送区会一直停在 prl-role；已完成的 workflow 保留原有处理。
    if (skill !== "prl-role" && next.roleRun?.phase === "setup") {
      delete next.roleRun;
      if (skill === undefined && next.workflow?.skill === "prl-role" && !next.workflow.endedAt) {
        delete next.workflow;
      }
    }
    // 讨论停在配置阶段时改发普通消息：丢弃这套配置，否则工作流会一直保留。
    if (skill !== "discuss" && skill !== "dis-prl" && next.discussion?.phase === "setup") {
      delete next.discussion;
      if (
        skill === undefined
        && (next.workflow?.skill === "discuss" || next.workflow?.skill === "dis-prl")
        && !next.workflow.endedAt
      ) {
        delete next.workflow;
      }
    }
    if (reopen) this.awaitingResult.add(id);
    this.commit(next);
  }

  /**
   * 本轮 result 已落定：把下一条已消费 prompt 的工作流补上。
   *
   * 这条 prompt 只是被 streaming input 提前拉走，并不一定会再开一轮：用户
   * 趁 agent 干活时补的一句话会被折进刚结束的这一轮，之后没有新的 result。
   * 所以这里只切工作流，不能复位 turnActive/lastResult，否则这一轮明明已经
   * 落定，会话却会一直停在运行中。
   */
  private settleWorkflow(id: string): void {
    // result 已由 recordTurn 落定埋点；这里再兜底清理一次，避免异常路径残留。
    this.clearAnalyticsState(id);
    this.awaitingResult.delete(id);
    const list = this.deferredWorkflows.get(id);
    if (!list || list.length === 0) return;
    const skill = list.shift();
    if (list.length === 0) this.deferredWorkflows.delete(id);
    if (!this.sessions.has(id)) return;
    this.applyWorkflow(id, skill, false);
  }

  /**
   * 真正新起一次 run 时清理上一轮残留的延迟工作流选择。
   * 注意不要放进 beginTurn：submit 在轮次进行中也会调用 beginTurn，
   * 那时 awaitingResult/deferred 正是“提前拉走”的保护状态，不能清。
   */
  resetDeferredWorkflows(id: string): void {
    this.awaitingResult.delete(id);
    this.deferredWorkflows.delete(id);
  }

  beginTurn(id: string): void {
    const current = this.require(id);
    const now = new Date().toISOString();
    // 运行中追加消息也会调用 beginTurn：本轮起点保持第一次的时间，不能每次追加都重置。
    const continuing = current.turnActive && current.runStartedAt !== undefined;
    if (!continuing) {
      // 上一轮没有正常 result（例如进程重启）可能留下未清理的轮次/计时/去重状态。
      this.clearAnalyticsState(id);
      this.analyticsTurnIds.set(id, randomUUID());
      this.analyticsTurnCalls.set(id, 0);
    }
    this.commit({
      ...current,
      turnActive: true,
      queued: false,
      pending: null,
      lastError: undefined,
      runStartedAt: continuing ? current.runStartedAt : now,
      runEndedAt: continuing ? current.runEndedAt : undefined,
      updatedAt: now,
    });
  }

  markQueued(id: string): void {
    const current = this.require(id);
    if (current.turnActive) return;
    this.commit({
      ...current,
      queued: true,
      updatedAt: new Date().toISOString(),
    });
  }

  /** 排队消息被全部撤回后清掉排队状态；正在跑的轮次不处理。 */
  cancelQueued(id: string): void {
    const current = this.sessions.get(id);
    if (!current || current.turnActive) return;
    const next: SessionCore = {
      ...current,
      queued: false,
      updatedAt: new Date().toISOString(),
    };
    // 还没跑过任何一轮的会话被撤回后应显示“已停止”，而不是继续排队。
    if (next.lastResult === undefined) {
      next.lastResult = "stopped";
      next.lastError = "已停止";
    }
    // 撤回的是还没执行的排队消息：它挂上的工作流不会再开始，补结束时间。
    if (next.workflow && !next.workflow.endedAt) {
      next.workflow = { ...next.workflow, endedAt: next.updatedAt };
    }
    next.phase = derivePhase(next);
    this.commit(next);
  }

  /**
   * 应用一条 SDK 消息；返回是否真的生效（uuid 去重命中时返回 false）。
   * 调用方（runtime）据此判断 result 是不是重复投递的，避免重复放行排队消息。
   * runModel 是这一轮启动时绑定的模型，写进本轮 assistant 回答，供前端按轮展示；
   * 中途切换模型只影响下一轮，不能在这里读当前会话配置。
   */
  apply(
    id: string,
    message: SdkMessage,
    runModel?: string,
    runOrigin?: RunOrigin,
  ): boolean {
    const current = this.require(id);
    const next = applySdkMessage(current, message, this.seenSet(id), runModel, runOrigin);
    // 去重命中（next === current）时这条消息没有生效，不能再计一次速度。
    if (next !== current) this.noteOutputTokens(id, message);
    this.commit(next);
    // 埋点只针对真正生效的消息：uuid 去重命中时不重复记录。
    if (next !== current) this.recordAnalytics(id, next, message, runModel, runOrigin);
    // result 落定旧工作流的 endedAt 之后，再切到排队中的下一轮工作流。
    // 只有消息确实被应用（uuid 去重未命中）才推进 deferred，避免重放 result
    // 凭空切走一个选择。
    if (next !== current && message.type === "result") this.settleWorkflow(id);
    return next !== current;
  }

  /**
   * 顶栏的实时速度：主 agent 的流式增量（正文、思考、工具输入）按字符估算后
   * 记入当前会话的速度计。
   *
   * 子 agent 的输出不经过流式增量：SDK 只把它的正文/思考/工具输入作为完整
   * 消息下发（开启 forwardSubagentText 后连正文和思考一起转发）。等整块到达
   * 再按它生成的时间区间均摊，否则速度会在到达瞬间冲出几十倍。子 agent 的
   * 完整消息不进本地 transcript，但同样消耗输出 token，所以这里不看
   * parent_tool_use_id。若将来 CLI 也开始下发子 agent 增量，则以增量为准，
   * 不再重复统计完整消息。
   */
  private noteOutputTokens(id: string, message: SdkMessage): void {
    if (message.type === "stream_event") {
      const event = message.event;
      if (!event || event.type !== "content_block_delta" || !event.delta) return;
      const delta = event.delta;
      const text = delta.type === "text_delta"
        ? delta.text
        : delta.type === "thinking_delta"
          ? delta.thinking
          : delta.type === "input_json_delta"
            ? delta.partial_json
            : undefined;
      if (!text) return;
      this.meter(id).note(text);
      if (message.parent_tool_use_id || message.agent_id) this.subagentStreams.add(id);
      return;
    }
    if (message.type !== "assistant") return;
    // 主线程的完整消息与流式增量内容重复，只统计子 agent 的。
    const taskId = message.agent_id || message.parent_tool_use_id;
    if (!taskId || this.subagentStreams.has(id)) return;
    const text = assistantOutputText(message);
    if (!text) return;
    const now = Date.now();
    const runStartedAt = Date.parse(
      this.sessions.get(id)?.subagents.find((item) => item.taskId === taskId)?.runStartedAt ?? "",
    );
    let from = Number.isFinite(runStartedAt) ? runStartedAt : now;
    const last = this.subagentOutputAt.get(id)?.get(taskId);
    // 续跑时 runStartedAt 会重置，取两者中较晚的起点，避免把新一块摊到上一轮。
    if (typeof last === "number" && last > from) from = last;
    if (!(from <= now)) from = now;
    this.meter(id).noteSpan(text, from, now);
    let outputAt = this.subagentOutputAt.get(id);
    if (!outputAt) {
      outputAt = new Map();
      this.subagentOutputAt.set(id, outputAt);
    }
    outputAt.set(taskId, now);
  }

  private meter(id: string): TokenRateMeter {
    let meter = this.tokenRates.get(id);
    if (!meter) {
      meter = new TokenRateMeter();
      this.tokenRates.set(id, meter);
    }
    return meter;
  }

  private seenSet(id: string): Set<string> {
    let set = this.seenSets.get(id);
    if (!set) {
      set = new Set(this.sessions.get(id)?.seen ?? []);
      this.seenSets.set(id, set);
    }
    return set;
  }

  setPending(id: string, pending: PendingRequest): void {
    const current = this.require(id);
    this.commit({ ...current, pending, updatedAt: new Date().toISOString() });
  }

  clearPending(id: string): void {
    const current = this.sessions.get(id);
    if (!current?.pending) return;
    this.commit({ ...current, pending: null, updatedAt: new Date().toISOString() });
  }

  /**
   * query 进程结束时收敛后台 shell 任务：进程已经没了，仍在 running 的任务不可能继续。
   * 幂等：没有 running 任务时不 commit、不改 updatedAt；已有 endedAt/summary 保留。
   */
  stopBackgroundTasks(id: string, summary: string): void {
    const current = this.sessions.get(id);
    if (!current?.backgroundTasks?.length) return;
    const now = new Date().toISOString();
    let changed = false;
    const backgroundTasks = current.backgroundTasks.map((item) => {
      if (item.status !== "running") return item;
      changed = true;
      return {
        ...item,
        status: "stopped" as const,
        endedAt: item.endedAt ?? now,
        summary: item.summary || summary,
      };
    });
    if (!changed) return;
    this.commit({ ...current, backgroundTasks, updatedAt: now });
  }

  fail(id: string, reason: string): void {
    this.settle(id, reason, "error");
  }

  stop(id: string, reason: string): void {
    this.settle(id, reason, "stopped");
  }

  /**
   * 结束当前轮：真实错误写 error，用户主动停止写 stopped。
   * 两者都清空排队/确认状态、落定流式片段，并把仍在跑的子 agent 标成 stopped。
   */
  private settle(id: string, reason: string, result: "error" | "stopped"): void {
    const current = this.sessions.get(id);
    if (!current) return;
    // 只有当前轮已落定且没有待清理的排队/确认状态时才幂等返回；
    // 否则会吞掉停止后又被重新排队的会话，让它永久停在 queued。
    if (
      current.lastResult === result
      && current.lastError === reason
      && !current.turnActive
      && !current.queued
      && !current.pending
      && !isAgentActive(current.agentState)
      && !(current.workflow && !current.workflow.endedAt)
    ) return;
    const now = new Date().toISOString();
    // 本轮落定：工作流还在跑就补上结束时间。
    const workflow = current.workflow && !current.workflow.endedAt
      ? { ...current.workflow, endedAt: now }
      : current.workflow;
    // 讨论被停止/失败时，讨论状态也要一起落定，否则前端会一直显示讨论中。
    let discussion = current.discussion;
    if (discussion?.phase === "running") {
      discussion = {
        ...discussion,
        phase: result === "stopped" ? "stopped" : "failed",
        endedAt: now,
        error: reason,
      };
      delete discussion.activeIndex;
      delete discussion.activeKind;
      delete discussion.integrating;
      if (discussion.subtasks) {
        discussion.subtasks = discussion.subtasks.map((item) => {
          if (item.phase !== "running") return item;
          const next: DiscussionSubtaskState = { ...item, phase: "stopped" };
          delete next.activeIndex;
          delete next.activeKind;
          if (reason) next.error = reason;
          return next;
        });
      }
    }
    // 角色团队被停止/失败中断时，同样收成停止/失败，避免前端一直显示运行中。
    let roleRun = current.roleRun;
    if (roleRun?.phase === "running") {
      roleRun = {
        ...roleRun,
        phase: result === "stopped" ? "stopped" : "failed",
        endedAt: now,
        error: reason,
      };
      delete roleRun.activeRole;
      delete roleRun.activeUnit;
      delete roleRun.activeTool;
      delete roleRun.activeMessage;
      delete roleRun.exploring;
      delete roleRun.integrating;
      roleRun.units = roleRun.units.map((item) => (
        item.phase === "running" ? { ...item, phase: "stopped" as const } : item
      ));
    }
    // 被停止/失败中断的已消费 prompt 不会再开始，丢弃它们的工作流选择。
    this.awaitingResult.delete(id);
    this.deferredWorkflows.delete(id);
    const subagents = current.subagents.map((item) =>
      item.status === "running" ? { ...item, status: "stopped" as const, summary: item.summary } : item,
    );
    // 本轮被停止/失败：还在跑的后台 shell 任务也不会再有收尾帧，一并收敛成已停止，
    // 已有的摘要保留（失败原因等），并补结束时间避免前端用时继续累加。
    const backgroundTasks = current.backgroundTasks?.map((item) =>
      item.status === "running"
        ? { ...item, status: "stopped" as const, endedAt: item.endedAt ?? now, summary: item.summary }
        : item,
    );
    // 失败/停止时落定未完成的流式片段，避免下一轮把它们当成自己的片段继续累积。
    const messages = current.messages.some((item) => item.partial || item.streaming)
      ? current.messages.map((item) =>
        item.partial || item.streaming
          ? { ...item, partial: undefined, streaming: undefined }
          : item)
      : current.messages;
    this.commit({
      ...current,
      turnActive: false,
      // SDK 状态是进程级的，这一轮已经人工落定，不能再让它把 phase 撑成运行中。
      agentState: undefined,
      queued: false,
      pending: null,
      subagents,
      ...(backgroundTasks ? { backgroundTasks } : {}),
      messages,
      ...(workflow ? { workflow } : {}),
      ...(discussion ? { discussion } : {}),
      ...(roleRun ? { roleRun } : {}),
      lastResult: result,
      lastError: reason,
      summary: reason,
      updatedAt: now,
    });
  }

  remove(id: string): SessionCore | undefined {
    const session = this.sessions.get(id);
    if (!session) return undefined;
    this.sessions.delete(id);
    this.pending.delete(id);
    this.usageCache.delete(id);
    this.tokenRates.delete(id);
    this.subagentOutputAt.delete(id);
    this.subagentStreams.delete(id);
    this.clearRetry(id);
    const emitTimer = this.emitTimers.get(id);
    if (emitTimer) clearTimeout(emitTimer);
    this.emitTimers.delete(id);
    this.lastEmitAt.delete(id);
    this.turnEnds.delete(id);
    this.dirty.delete(id);
    this.seenSets.delete(id);
    this.awaitingResult.delete(id);
    this.deferredWorkflows.delete(id);
    this.planningOwners.delete(id);
    this.clearAnalyticsState(id);
    const file = path.join(this.dir(), `${id}.json`);
    // 删除后 sessions 里已没有该 id，在途写会在 rename 后自检并清掉文件。
    if (fs.existsSync(file)) fs.rmSync(file);
    removeSessionImages(this.dataDir, id);
    this.emitRemoved(id);
    return session;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * 立即清空防抖计时器并等待所有在途/待写快照落盘。
   * 供 runtime 优雅退出时调用；返回后磁盘上已是当前内存中的最新状态
   *（调用之后新产生的变更不在本次契约内）。
   */
  async flush(): Promise<void> {
    for (const id of this.pending.keys()) this.dirty.add(id);
    this.pending.clear();
    if (this.scheduler) {
      clearTimeout(this.scheduler);
      this.scheduler = undefined;
    }
    // 退避重试由本次 flush 统一强制触发，先取消等待中的定时器，避免重复写。
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    for (const id of [...this.dirty]) this.drain(id);
    await this.waitForWrites();
    // 落盘失败的会话做一次有界重试；仍失败则让调用方看到。
    if (this.failures.size > 0) {
      for (const id of this.failures.keys()) this.dirty.add(id);
      this.failures.clear();
      for (const id of [...this.dirty]) this.drain(id);
      await this.waitForWrites();
    }
    const first = this.failures.values().next().value as Error | undefined;
    if (first) throw first;
  }

  private async waitForWrites(): Promise<void> {
    if (this.writes.size === 0 && this.dirty.size === 0) return;
    await new Promise<void>((resolve) => this.flushWaiters.add(resolve));
  }

  private commit(
    session: SessionCore,
    options?: { skipRunTimeFixup?: boolean },
  ): SessionCore {
    const phase = derivePhase(session);
    let next: SessionCore = { ...session, phase };
    // 写时复制保证“消息集合变化”必然更换 messages 数组引用（纯标量变化可共享），
    // 因此用数组引用就能可靠地让用量缓存失效，不依赖毫秒级的 updatedAt。
    const previous = this.sessions.get(next.id);
    if (
      !previous
      || previous.messages !== next.messages
      || previous.providerId !== next.providerId
      || previous.providerName !== next.providerName
    ) {
      this.usageCache.delete(next.id);
    }
    // 本轮结束以 turnActive 落定为界；此后子 agent 收尾只改 phase，不会再加计数。
    if (previous?.turnActive && !next.turnActive) {
      this.turnEnds.set(next.id, (this.turnEnds.get(next.id) ?? 0) + 1);
    }
    // 运行时长按 phase 离开活跃集合来计算：主轮结束但子 agent 还在收尾时仍算运行中，
    // 等子 agent 全部落定才记录结束时间。回滚路径显式跳过：它不是一次真实运行。
    if (
      !options?.skipRunTimeFixup
      && previous
      && isActivePhase(previous.phase)
      && !isActivePhase(next.phase)
      && !next.runEndedAt
    ) {
      next = { ...next, runEndedAt: next.updatedAt };
    }
    // 已经落定的会话重新跑起来（后台子 agent 的通知唤醒主 agent、或用户续跑）：
    // 旧的结束时间作废，否则列表会一直显示“结束”。
    if (
      !options?.skipRunTimeFixup
      && previous
      && !isActivePhase(previous.phase)
      && isActivePhase(next.phase)
    ) {
      next = { ...next, runEndedAt: undefined, runStartedAt: next.runStartedAt ?? next.updatedAt };
    }
    this.sessions.set(next.id, next);
    this.persistSoon(next);
    this.emitSoon(next.id);
    return next;
  }

  private emitSoon(id: string): void {
    const now = Date.now();
    const last = this.lastEmitAt.get(id) ?? 0;
    const wait = 50 - (now - last);
    if (wait <= 0) {
      this.lastEmitAt.set(id, now);
      const latest = this.sessions.get(id);
      if (latest) this.emit(latest);
      return;
    }
    if (this.emitTimers.has(id)) return;
    this.emitTimers.set(id, setTimeout(() => {
      this.emitTimers.delete(id);
      this.lastEmitAt.set(id, Date.now());
      const latest = this.sessions.get(id);
      if (latest) this.emit(latest);
    }, wait));
  }

  /**
   * 记录会话有新状态待落盘。每个会话只更新自己的截止时间，不再新建/重置
   * 各自的定时器；整个 Store 只保留一个 arm 到最早截止时间的调度器。
   */
  private persistSoon(session: SessionCore): void {
    const id = session.id;
    const now = Date.now();
    const entry = this.pending.get(id);
    if (entry) entry.last = now;
    else this.pending.set(id, { first: now, last: now });
    // 已有调度器时，它的目标不会晚于本次新截止时间（各会话的截止时间只增不减），
    // 所以无需重新 arm。
    if (!this.scheduler) this.armScheduler();
  }

  /** 某个待落盘会话的截止时间：防抖与 maxWait 取更早者。 */
  private deadline(entry: { first: number; last: number }): number {
    return Math.min(entry.last + PERSIST_DEBOUNCE_MS, entry.first + PERSIST_MAX_WAIT_MS);
  }

  /** 只 arm 一个 setTimeout 到当前最早的截止时间。 */
  private armScheduler(): void {
    if (this.scheduler) return;
    let next = Number.POSITIVE_INFINITY;
    for (const entry of this.pending.values()) {
      const at = this.deadline(entry);
      if (at < next) next = at;
    }
    if (!Number.isFinite(next)) return;
    const wait = Math.max(0, next - Date.now());
    this.scheduler = setTimeout(() => {
      this.scheduler = undefined;
      const now = Date.now();
      for (const [id, entry] of [...this.pending]) {
        if (this.deadline(entry) > now) continue;
        this.pending.delete(id);
        this.markDirty(id);
      }
      // 处理掉这一批后，为剩下的会话重新 arm。
      this.armScheduler();
    }, wait);
    // 落盘调度不应阻止进程退出；flush() 会显式清理并等待写入。
    this.scheduler.unref?.();
  }

  /** 标记为待写并尝试立刻排空；已有在途写时留给它结束后继续。 */
  private markDirty(id: string): void {
    this.dirty.add(id);
    this.drain(id);
  }

  private drain(id: string): void {
    if (!this.dirty.has(id)) return;
    // 同一会话只允许一个在途写；期间的新快照合并到写完后的下一轮。
    if (this.writes.has(id)) return;
    this.dirty.delete(id);
    const session = this.sessions.get(id);
    if (!session) {
      this.settleFlush();
      return;
    }
    // 开始写入这一份快照后，清掉它对应的待落盘记录，避免重复写同一快照。
    this.pending.delete(id);
    const task = this.persistAsync(session)
      .then(() => {
        this.clearRetry(id);
      })
      .catch((error) => {
        // 会话已被删除：在途写自行清理，不再记录失败或安排重试。
        if (!this.sessions.has(id)) return;
        // 记住失败，flush() 会重试并上报；内存中的会话不受影响。
        this.failures.set(id, error instanceof Error ? error : new Error(String(error)));
        console.error(`[store] 保存对话失败 ${id}:`, error);
        // 短暂磁盘错误（ENOSPC/EIO）过一会往往能恢复；不自动重排的话，
        // 最新状态会一直只在内存里，直到下一次变更或退出。
        this.scheduleRetry(id);
      })
      .finally(() => {
        this.writes.delete(id);
        if (this.dirty.has(id)) this.drain(id);
        else this.settleFlush();
      });
    this.writes.set(id, task);
  }

  /** 落盘成功：清掉失败记录，并取消还在等待的退避重试。 */
  private clearRetry(id: string): void {
    this.failures.delete(id);
    this.retryAttempts.delete(id);
    const timer = this.retryTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.retryTimers.delete(id);
    }
  }

  /**
   * 落盘失败后延迟重排，按连续失败次数指数退避（1s、2s、4s…，封顶 30s）。
   *
   * 已有新的待写快照（pending/dirty）时不再额外排：那次写会带上最新状态，
   * 如果它也失败会重新排；这样不会在 ENOSPC 时把同一快照写成热循环。
   */
  private scheduleRetry(id: string): void {
    if (!this.sessions.has(id) || this.pending.has(id) || this.dirty.has(id)) return;
    const previous = this.retryTimers.get(id);
    if (previous) clearTimeout(previous);
    const attempts = (this.retryAttempts.get(id) ?? 0) + 1;
    this.retryAttempts.set(id, attempts);
    const wait = Math.min(PERSIST_RETRY_MAX_MS, PERSIST_RETRY_BASE_MS * 2 ** (attempts - 1));
    const timer = setTimeout(() => {
      this.retryTimers.delete(id);
      // 期间可能已由其它路径写成功，或会话已被删除；在途写也以最新快照为准。
      if (!this.failures.has(id) || !this.sessions.has(id) || this.writes.has(id)) return;
      this.markDirty(id);
    }, wait);
    // 重试不应阻止进程退出；flush() 会强制再试并上报。
    timer.unref?.();
    this.retryTimers.set(id, timer);
  }

  private async persistAsync(session: SessionCore): Promise<void> {
    // streaming 是运行时内部标记，不写进会话文件；旧版本读取路径也不需要它。
    const snapshot = session.messages.some((item) => item.streaming)
      ? {
        ...session,
        messages: session.messages.map((item) =>
          item.streaming ? { ...item, streaming: undefined } : item),
      }
      : session;
    // 先让出一次事件循环，避免大 transcript 的同步 JSON.stringify 卡住
    // 正在处理的流式事件。快照对象在上面已经确定（消息对象不可变替换），
    // 后续内存变更不会被串进这次写入。
    await new Promise<void>((resolve) => setImmediate(resolve));
    const data = JSON.stringify(snapshot);
    const dir = this.dir();
    const file = path.join(dir, `${session.id}.json`);
    const tmp = `${file}.${process.pid}.${++this.writeSeq}.tmp`;
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      // 先写 tmp 并 fsync，再 rename：rename 本身是原子的，但如果页缓存没落盘，
      // 断电后可能留下一个空文件把上一份完好的会话覆盖掉（load 会当损坏跳过）。
      const handle = await fs.promises.open(tmp, "w", 0o600);
      try {
        await handle.writeFile(data, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      // 写期间会话可能已被删除：不要用 rename 把它“复活”。
      if (!this.sessions.has(session.id)) {
        await fs.promises.rm(tmp, { force: true });
        return;
      }
      await fs.promises.rename(tmp, file);
      await syncDir(dir);
      // remove() 可能恰好发生在 rename 进行时，补一次清理。
      if (!this.sessions.has(session.id)) {
        await fs.promises.rm(file, { force: true });
      }
    } catch (error) {
      await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private settleFlush(): void {
    if (this.writes.size > 0 || this.dirty.size > 0) return;
    if (this.flushWaiters.size === 0) return;
    for (const resolve of this.flushWaiters) resolve();
    this.flushWaiters.clear();
  }

  private emit(session: SessionCore): void {
    // 事件只带 summary：大对话的 messages 全量复制很贵，订阅方需要时再 summary(id, true)。
    const summary: SessionEvent = {
      ...this.summaryOf(session, false, true),
      turnEnd: this.turnEnds.get(session.id) ?? 0,
      lastResult: session.lastResult,
    };
    for (const listener of this.listeners) this.notifyListener(listener, summary);
  }

  private emitRemoved(id: string): void {
    const tombstone: SessionEvent = {
      id,
      projectId: "",
      title: "",
      providerId: "",
      providerName: "",
      model: "",
      effort: "high",
      phase: "failed",
      summary: "",
      git: false,
      cwd: "",
      isolated: false,
      subagentDone: 0,
      subagentTotal: 0,
      subagents: [],
      backgroundTaskCounts: { running: 0, completed: 0, failed: 0, stopped: 0, total: 0 },
      mainAgentRunning: false,
      pending: null,
      createdAt: "",
      updatedAt: "",
      lastUserMessageAt: "",
      removed: true,
    };
    for (const listener of this.listeners) this.notifyListener(listener, tombstone);
  }

  /**
   * 单个监听器抛错不能沿 commit/删除路径冒泡：那会把正在运行的轮次 fail 掉，
   * 也会让排在其后的订阅者收不到这次事件。只记录日志，继续通知其他人。
   */
  private notifyListener(listener: Listener, event: SessionEvent): void {
    try {
      listener(event);
    } catch (error) {
      console.error(`[store] 会话事件监听器失败 ${event.id}:`, error);
    }
  }

  // ---- 会话分析埋点（只读会话状态，失败绝不影响会话推进） ----

  /** 用户消息落库后记录 prompt 事件。 */
  private recordPrompt(
    session: SessionCore,
    message: TranscriptItem,
    text: string,
    images: number,
    local: boolean,
  ): void {
    try {
      const prompt = clipText(text, 32_768);
      this.emitAnalytics({
        eventId: `prompt:${session.id}:${message.id}`,
        createdAt: message.at ?? session.createdAt,
        eventType: "prompt",
        sessionId: session.id,
        projectId: session.projectId,
        // 顶层 workflow 与 model_call/turn/tool_call 对齐，保证按 workflow 聚合不漏 prompt。
        ...(session.workflow ? { workflow: session.workflow.skill } : {}),
        promptChars: stripNul(text).length,
        detail: {
          prompt,
          images,
          local,
          ...(session.workflow ? { workflow: session.workflow.skill } : {}),
        },
      });
    } catch {
      // 埋点失败不影响消息落库。
    }
  }

  /** 按消息类型分派埋点；整体包一层 try/catch，埋点异常不能中断会话。 */
  private recordAnalytics(
    id: string,
    session: SessionCore,
    message: SdkMessage,
    runModel?: string,
    runOrigin?: RunOrigin,
  ): void {
    try {
      if (message.type === "assistant") {
        this.recordAssistantCall(id, session, message, runModel, runOrigin);
      } else if (message.type === "stream_event") {
        this.recordStreamTiming(id, message);
      } else if (message.type === "system" && message.subtype === "cursor_usage") {
        this.recordCursorCall(id, session, message, runModel, runOrigin);
      } else if (message.type === "user") {
        this.recordToolCalls(id, session, message);
      } else if (message.type === "result") {
        this.recordTurn(id, session, message, runModel, runOrigin);
      }
    } catch {
      // 埋点失败不影响会话推进。
    }
  }

  /**
   * 每次模型调用记录一条 model_call。只要有任意 token 字段就记录，即使这条
   * assistant 消息只有 tool_use / thinking、没有正文。
   */
  private recordAssistantCall(
    id: string,
    session: SessionCore,
    message: SdkMessage,
    runModel?: string,
    runOrigin?: RunOrigin,
  ): void {
    const usage = analyticsUsage(message.message?.usage);
    if (!usage) return;
    const agentId = message.agent_id || message.parent_tool_use_id || undefined;
    const role = agentId
      ? "subagent"
      : this.isExecutorModel(session, runModel, runOrigin) ? "executor" : "primary";
    const key = this.analyticsCallKey(id, agentId);
    const timing = this.requestTiming(key, session, message);
    // 一次 message_start 对应一条完整 assistant 消息，消费后清掉，避免下一条复用。
    this.analyticsCallStarts.delete(key);
    const stats = assistantUsageStats(message);
    // 子 agent 的真实模型由消息自身携带；缺失时回退到本轮绑定模型/会话模型。
    const model = message.message?.model ?? runModel ?? session.model;
    this.emitAnalytics({
      eventId: `model:${id}:${message.uuid ?? randomId()}`,
      createdAt: analyticsTimestamp(message.timestamp),
      eventType: "model_call",
      sessionId: id,
      projectId: session.projectId,
      ...(this.analyticsTurnIds.has(id) ? { turnId: this.analyticsTurnIds.get(id) } : {}),
      ...(agentId ? { subagentId: agentId } : {}),
      ...(session.workflow ? { workflow: session.workflow.skill } : {}),
      ...analyticsOrigin(runOrigin),
      model,
      effort: runOrigin ? runOrigin.effort : session.effort,
      role,
      inputTokens: usage.input,
      outputTokens: usage.output,
      cacheReadTokens: usage.cacheRead,
      cacheWriteTokens: usage.cacheWrite,
      ...(timing.durationMs !== undefined ? { durationMs: timing.durationMs } : {}),
      ...(timing.ttftMs !== undefined ? { ttftMs: timing.ttftMs } : {}),
      detail: {
        messageId: message.uuid,
        textChars: stats.textChars,
        toolUseCount: stats.toolUseCount,
        thinkingChars: stats.thinkingChars,
        durationSource: timing.durationSource,
      },
    });
    this.bumpTurnCalls(id);
  }

  /** 流式事件：message_start 记调用起点，首个增量记 TTFT。 */
  private recordStreamTiming(id: string, message: SdkMessage): void {
    const event = message.event;
    if (!event) return;
    const agentId = message.agent_id || message.parent_tool_use_id || undefined;
    const key = this.analyticsCallKey(id, agentId);
    if (event.type === "message_start") {
      const parsed = typeof message.timestamp === "string" ? Date.parse(message.timestamp) : NaN;
      // 已有未结束的 start 直接覆盖，以最新一次调用为准。
      this.analyticsCallStarts.set(key, { at: Number.isFinite(parsed) ? parsed : Date.now() });
      return;
    }
    if (event.type === "content_block_delta") {
      const start = this.analyticsCallStarts.get(key);
      if (start && start.firstDeltaAt === undefined) start.firstDeltaAt = Date.now();
    }
  }

  /** cursor 执行模型以工具调用收尾、没有正文可挂用量时，单独补一条 model_call。 */
  private recordCursorCall(
    id: string,
    session: SessionCore,
    message: SdkMessage,
    runModel?: string,
    runOrigin?: RunOrigin,
  ): void {
    const usage = analyticsUsage(message.usage);
    if (!usage) return;
    const role = this.isExecutorModel(session, runModel, runOrigin) ? "executor" : "primary";
    const key = this.analyticsCallKey(id, undefined);
    const timing = this.requestTiming(key, session, message);
    this.analyticsCallStarts.delete(key);
    const turnId = this.analyticsTurnIds.get(id);
    // runtime 的 cursor_usage 没有 uuid/timestamp：用本轮 turnId 兜底，并追加轮内
    // 序号，避免同一轮两次 cursor 调用得到相同 eventId 被 ON CONFLICT 吞掉。
    const seq = (this.analyticsCursorCalls.get(id) ?? 0) + 1;
    this.analyticsCursorCalls.set(id, seq);
    const identity = message.uuid ?? message.timestamp ?? turnId ?? randomId();
    this.emitAnalytics({
      eventId: `model:${id}:cursor:${identity}:${seq}`,
      createdAt: analyticsTimestamp(message.timestamp),
      eventType: "model_call",
      sessionId: id,
      projectId: session.projectId,
      ...(this.analyticsTurnIds.has(id) ? { turnId: this.analyticsTurnIds.get(id) } : {}),
      ...(session.workflow ? { workflow: session.workflow.skill } : {}),
      ...analyticsOrigin(runOrigin),
      model: runModel ?? session.model,
      effort: runOrigin ? runOrigin.effort : session.effort,
      role,
      inputTokens: usage.input,
      outputTokens: usage.output,
      cacheReadTokens: usage.cacheRead,
      cacheWriteTokens: usage.cacheWrite,
      ...(timing.durationMs !== undefined ? { durationMs: timing.durationMs } : {}),
      ...(timing.ttftMs !== undefined ? { ttftMs: timing.ttftMs } : {}),
      detail: { cursor: true, durationSource: timing.durationSource },
    });
    this.bumpTurnCalls(id);
  }

  /** tool_result 落定后，用工具条目上已有的状态/耗时/结果记录 tool_call。 */
  private recordToolCalls(id: string, session: SessionCore, message: SdkMessage): void {
    const content = message.message?.content;
    if (!Array.isArray(content)) return;
    const createdAt = analyticsTimestamp(message.timestamp);
    for (const raw of content) {
      if (!raw || typeof raw !== "object") continue;
      const block = raw as { type?: unknown; tool_use_id?: unknown };
      if (block.type !== "tool_result") continue;
      const toolUseId = block.tool_use_id;
      if (typeof toolUseId !== "string" || !toolUseId) continue;
      const dedupKey = `${id}:${toolUseId}`;
      if (this.analyticsRecordedTools.has(dedupKey)) continue;
      let item: TranscriptItem | undefined;
      for (let index = session.messages.length - 1; index >= 0; index -= 1) {
        const candidate = session.messages[index];
        if (candidate.role === "tool" && candidate.toolUseId === toolUseId) {
          item = candidate;
          break;
        }
      }
      if (!item) continue;
      this.analyticsRecordedTools.add(dedupKey);
      this.emitAnalytics({
        eventId: `tool:${id}:${toolUseId}`,
        createdAt,
        eventType: "tool_call",
        sessionId: id,
        projectId: session.projectId,
        ...(this.analyticsTurnIds.has(id) ? { turnId: this.analyticsTurnIds.get(id) } : {}),
        ...(session.workflow ? { workflow: session.workflow.skill } : {}),
        ...(item.toolName ? { toolName: item.toolName } : {}),
        status: item.toolStatus === "error" ? "error" : "ok",
        ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
        model: item.model ?? session.model,
        detail: {
          input: clipText(item.text, 4_096),
          result: clipText(item.result ?? "", 4_096),
          toolUseId,
        },
      });
    }
  }

  /**
   * 每轮结束记录 turn 事件；若本轮到 result 为止没有任何 model_call 而 result
   * 带有用量，补一条 primary 调用兜底（已有 assistant 记录时不重复累加）。
   */
  private recordTurn(
    id: string,
    session: SessionCore,
    message: SdkMessage,
    runModel?: string,
    runOrigin?: RunOrigin,
  ): void {
    const turnId = this.analyticsTurnIds.get(id);
    const failed = message.subtype !== "success" || message.is_error === true;
    const parsedEnd = typeof message.timestamp === "string" ? Date.parse(message.timestamp) : NaN;
    const end = Number.isFinite(parsedEnd) ? parsedEnd : Date.now();
    const parsedStart = typeof session.runStartedAt === "string" ? Date.parse(session.runStartedAt) : NaN;
    const durationMs = Number.isFinite(parsedStart)
      ? Math.max(0, Math.round(end - parsedStart))
      : undefined;
    this.emitAnalytics({
      eventId: `turn:${id}:${turnId ?? message.uuid ?? randomId()}`,
      createdAt: analyticsTimestamp(message.timestamp),
      eventType: "turn",
      sessionId: id,
      projectId: session.projectId,
      ...(turnId ? { turnId } : {}),
      ...(session.workflow ? { workflow: session.workflow.skill } : {}),
      ...analyticsOrigin(runOrigin),
      model: runModel ?? session.model,
      effort: runOrigin ? runOrigin.effort : session.effort,
      status: failed ? "error" : "ok",
      ...(durationMs !== undefined ? { durationMs } : {}),
      detail: {
        resultUsage: message.usage,
        duration_ms: toCount(message.duration_ms),
        duration_api_ms: toCount(message.duration_api_ms),
        num_turns: toCount(message.num_turns),
        total_cost_usd: message.total_cost_usd,
      },
    });
    const calls = this.analyticsTurnCalls.get(id) ?? 0;
    const usage = analyticsUsage(message.usage);
    if (calls === 0 && usage) {
      this.emitAnalytics({
        eventId: `model:${id}:result:${message.uuid ?? turnId ?? randomId()}`,
        createdAt: analyticsTimestamp(message.timestamp),
        eventType: "model_call",
        sessionId: id,
        projectId: session.projectId,
        ...(turnId ? { turnId } : {}),
        ...(session.workflow ? { workflow: session.workflow.skill } : {}),
        ...analyticsOrigin(runOrigin),
        model: runModel ?? session.model,
        effort: runOrigin ? runOrigin.effort : session.effort,
        // 本轮由执行模型运行时兜底也标 executor（同时比对接口）。
        role: this.isExecutorModel(session, runModel, runOrigin) ? "executor" : "primary",
        inputTokens: usage.input,
        outputTokens: usage.output,
        cacheReadTokens: usage.cacheRead,
        cacheWriteTokens: usage.cacheWrite,
        detail: { fallback: true },
      });
    }
    this.finalizeAnalyticsTurn(id);
  }

  /**
   * 本轮模型是否就是配置的执行模型。除模型名外还要比对接口：主模型和执行
   * 模型恰好同名但走不同接口时，不能把主模型误标成 executor。
   */
  private isExecutorModel(
    session: SessionCore,
    runModel?: string,
    runOrigin?: RunOrigin,
  ): boolean {
    if (!runModel || !session.executor || runModel !== session.executor.model) return false;
    if (runOrigin?.providerId) return runOrigin.providerId === session.executor.providerId;
    return true;
  }

  private analyticsCallKey(id: string, agentId: string | undefined): string {
    return `${id}:${agentId ?? ""}`;
  }

  /** 单次调用耗时与 TTFT；没有 message_start 时回退到本轮起点。 */
  private requestTiming(
    key: string,
    session: SessionCore,
    message: SdkMessage,
  ): { durationMs?: number; ttftMs?: number; durationSource: "stream" | "turn" | "unknown" } {
    const start = this.analyticsCallStarts.get(key);
    const parsedEnd = typeof message.timestamp === "string" ? Date.parse(message.timestamp) : NaN;
    const end = Number.isFinite(parsedEnd) ? parsedEnd : Date.now();
    if (start) {
      const durationMs = Math.max(0, Math.round(end - start.at));
      const ttftMs = start.firstDeltaAt !== undefined
        ? Math.max(0, Math.round(start.firstDeltaAt - start.at))
        : undefined;
      return { durationMs, ttftMs, durationSource: "stream" };
    }
    const parsedStart = typeof session.runStartedAt === "string"
      ? Date.parse(session.runStartedAt)
      : NaN;
    if (Number.isFinite(parsedStart)) {
      // 与 turn 事件用同一个终点时间源（解析后的 message.timestamp，非法时 now）。
      return { durationMs: Math.max(0, Math.round(end - parsedStart)), durationSource: "turn" };
    }
    return { durationSource: "unknown" };
  }

  private bumpTurnCalls(id: string): void {
    this.analyticsTurnCalls.set(id, (this.analyticsTurnCalls.get(id) ?? 0) + 1);
  }

  private clearAnalyticsCallStarts(id: string): void {
    const prefix = `${id}:`;
    for (const key of this.analyticsCallStarts.keys()) {
      if (key.startsWith(prefix)) this.analyticsCallStarts.delete(key);
    }
  }

  /** 一轮结束后清掉该会话的轮次/计时/去重状态。 */
  private finalizeAnalyticsTurn(id: string): void {
    this.clearAnalyticsState(id);
  }

  /** 清掉会话的所有埋点运行时状态：轮次 id、计数、调用起点与工具去重集合。 */
  private clearAnalyticsState(id: string): void {
    this.analyticsTurnIds.delete(id);
    this.analyticsTurnCalls.delete(id);
    this.analyticsCursorCalls.delete(id);
    this.clearAnalyticsCallStarts(id);
    const prefix = `${id}:`;
    for (const key of this.analyticsRecordedTools) {
      if (key.startsWith(prefix)) this.analyticsRecordedTools.delete(key);
    }
  }

  /** 统一清洗并投递事件；未注入记录器或抛错时静默忽略。 */
  private emitAnalytics(event: AnalyticsEvent): void {
    const recorder = this.analytics;
    if (!recorder) return;
    try {
      const cleaned: Record<string, unknown> = { ...event };
      for (const field of ANALYTICS_STRING_FIELDS) {
        const value = cleaned[field];
        if (typeof value === "string") cleaned[field] = stripNul(value);
      }
      if (event.detail !== undefined) {
        // 与 prompt 正文的上限保持一致，避免把已按 32768 截断的正文再截一次。
        cleaned.detail = sanitizeDetail(event.detail, 32_768) as Record<string, unknown>;
      }
      recorder.record(cleaned as unknown as AnalyticsEvent);
    } catch {
      // 埋点失败不影响会话。
    }
  }
}

/** AnalyticsEvent 上会被写入数据库的字符串列；入库前统一去 NUL。 */
const ANALYTICS_STRING_FIELDS = [
  "eventId",
  "createdAt",
  "instance",
  "sessionId",
  "projectId",
  "turnId",
  "subagentId",
  "workflow",
  "providerId",
  "providerName",
  "model",
  "effort",
  "role",
  "status",
  "toolName",
] as const;

/** SDK 时间戳归一化为 ISO；缺失或非法时用当前时间。 */
function analyticsTimestamp(value: string | undefined): string {
  if (typeof value === "string" && value) {
    const time = Date.parse(value);
    if (Number.isFinite(time)) return new Date(time).toISOString();
  }
  return new Date().toISOString();
}

/** 非负 token 取整；缺失/非法/负数一律按 0。 */
function positiveToken(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/** 从 SDK snake_case 用量读出 token；四项全为 0 时视为没有用量。 */
function analyticsUsage(raw: RawUsage | undefined): {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
} | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const input = positiveToken(raw.input_tokens);
  const output = positiveToken(raw.output_tokens);
  const cacheRead = positiveToken(raw.cache_read_input_tokens);
  const cacheWrite = positiveToken(raw.cache_creation_input_tokens);
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return undefined;
  return { input, output, cacheRead, cacheWrite };
}

/** assistant 消息里各类内容块的字符数/数量，供 model_call 明细使用。 */
function assistantUsageStats(message: SdkMessage): {
  textChars: number;
  toolUseCount: number;
  thinkingChars: number;
} {
  let textChars = 0;
  let thinkingChars = 0;
  let toolUseCount = 0;
  const content = message.message?.content;
  if (Array.isArray(content)) {
    for (const raw of content) {
      if (!raw || typeof raw !== "object") continue;
      const block = raw as { type?: unknown; text?: unknown; thinking?: unknown };
      if (block.type === "text" && typeof block.text === "string") {
        textChars += block.text.length;
      } else if (block.type === "thinking" && typeof block.thinking === "string") {
        thinkingChars += block.thinking.length;
      } else if (block.type === "tool_use") {
        toolUseCount += 1;
      }
    }
  }
  return { textChars, toolUseCount, thinkingChars };
}

/** 产生内容的接口字段；旧版本/假运行没有 runOrigin 时省略。 */
function analyticsOrigin(
  runOrigin?: RunOrigin,
): { providerId?: string; providerName?: string } {
  return runOrigin
    ? { providerId: runOrigin.providerId, providerName: runOrigin.providerName }
    : {};
}

/** 尽力 fsync 目录，让 rename 本身也落盘；部分平台/文件系统不支持，失败忽略。 */
async function syncDir(dir: string): Promise<void> {
  try {
    const handle = await fs.promises.open(dir, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // 目录 fsync 只是耐久性增强，不影响本次落盘结果。
  }
}

/**
 * 真正中断当前轮的停止会在同一毫秒把 runEndedAt 和 updatedAt 一起落定；
 * updatedAt 比 runEndedAt 晚这么久，说明停止时这一轮早已结束（停的是空闲进程）。
 */
const COMPLETED_STOP_GAP_MS = 1_000;

/**
 * 项目目录改名/搬移后，把由它派生的 cwd 一起挪到新位置。
 * git 会话的 cwd 是 dataDir 下的 worktree，不随项目路径变化；非 git 会话
 * 只有「cwd == 项目目录」和「cwd == <项目目录>/<会话 id>」两种派生方式，
 * 其余 cwd（用户自选目录或损坏数据）保持原样，避免改错。
 */
function remapProjectCwd(session: SessionCore, nextProjectPath: string): string {
  const { cwd } = session;
  if (session.git) return cwd;
  if (cwd === session.projectPath) return nextProjectPath;
  const relative = path.relative(session.projectPath, cwd);
  if (relative !== session.id) return cwd;
  return path.join(nextProjectPath, relative);
}

/** 从磁盘恢复执行模型；缺少接口 id 或模型时整段丢弃。 */
function validExecutor(value: unknown): Executor | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const providerId = typeof record.providerId === "string" ? record.providerId.trim() : "";
  const providerName = typeof record.providerName === "string" ? record.providerName.trim() : "";
  const model = typeof record.model === "string" ? record.model.trim() : "";
  if (!providerId || !model) return undefined;
  return { providerId, providerName: providerName || providerId, model };
}

function recover(session: SessionCore): SessionCore {
  const normalized: SessionCore = {
    ...session,
    projectPath: session.projectPath || session.cwd,
    providerId: session.providerId || "",
    providerName: session.providerName || "",
    // 加载时也套用截断/条数上限，防止旧文件或异常数据无限占用内存。
    // 损坏的会话文件可能缺字段；单条防御而不是整份丢弃。
    messages: limitTranscript(
      (Array.isArray(session.messages) ? session.messages : [])
        .filter((item) => Boolean(item) && typeof item === "object")
        .map((item) => {
          const next: TranscriptItem = {
            ...item,
            partial: undefined,
            streaming: undefined,
            // 排队标记只属于上一个进程的运行时队列；重启后这些消息不会再被执行，
            // 留着会让后续输出一直插到它们前面。
            queued: undefined,
            text: typeof item.text === "string" ? item.text : "",
          };
          // 旧文件或手改数据可能把 effort / model 写成非字符串；留着会让前端
          // 渲染标签时调用 .trim() 崩溃，这里直接丢弃无效值。
          if (!isEffort(next.effort)) delete next.effort;
          if (typeof next.model !== "string") delete next.model;
          if (typeof next.providerId !== "string") delete next.providerId;
          if (typeof next.providerName !== "string") delete next.providerName;
          return next;
        }),
    ),
    subagents: Array.isArray(session.subagents)
      ? session.subagents
        .filter((item) => Boolean(item) && typeof item === "object")
        .map((item) => {
          const next: Subagent = { ...item };
          if (!isEffort(next.effort)) delete next.effort;
          if (typeof next.model !== "string") delete next.model;
          if (next.toolUseId !== undefined && typeof next.toolUseId !== "string") {
            delete next.toolUseId;
          }
          return next;
        })
      : [],
    // 旧数据没有 backgroundTasks；running 的任务在重启后不可能还在跑，启动时收成 stopped。
    backgroundTasks: recoverBackgroundTasks(session.backgroundTasks, session.updatedAt || session.createdAt),
    seen: (Array.isArray(session.seen) ? session.seen : []).slice(-2_000),
    // 旧数据可能缺 pinned 或存了非布尔值；统一收敛成布尔，toSummary 再兜底。
    pinned: session.pinned === true,
  };
  // 执行模型来自旧版本或手改数据：不合法就整段丢弃。旧版的 advisor / agyAdvisor
  // 属于已移除的参谋模式，直接忽略。
  const executor = validExecutor(session.executor);
  if (executor) normalized.executor = executor;
  else delete normalized.executor;
  // 规划状态只属于上一个进程的那次调用：重启后调用已经不存在，必须清掉，
  // 否则界面会一直显示「规划中」。
  delete normalized.planning;
  delete normalized.plannings;
  // 评审级别来自磁盘，可能是旧版本或损坏数据；不合法就退回关闭。
  if (isReviewLevel(session.reviewLevel)) normalized.reviewLevel = session.reviewLevel;
  else delete normalized.reviewLevel;
  // agent 字段来自磁盘：类型不对就丢弃，避免坏数据进入提示注入和列表标签。
  if (typeof session.agentId !== "string" || !session.agentId) {
    delete normalized.agentId;
    delete normalized.agentName;
  } else if (typeof session.agentName !== "string" || !session.agentName) {
    delete normalized.agentName;
  }
  delete (normalized as { advisor?: unknown }).advisor;
  delete (normalized as { agyAdvisor?: unknown }).agyAdvisor;
  // 回滚/分叉字段可能来自旧版本或手改损坏数据：逐项归一化，避免 sessionSdkIds
  // 迭代到非数组/非字符串，让 DELETE/归档/retention 直接 500。
  const forkedSdkIds = normalizeForkedSdkIds(session.forkedSdkIds);
  if (forkedSdkIds.length > 0) normalized.forkedSdkIds = forkedSdkIds;
  else delete normalized.forkedSdkIds;
  if (typeof session.lastSdkUuid === "string" && session.lastSdkUuid) {
    normalized.lastSdkUuid = session.lastSdkUuid;
  } else {
    delete normalized.lastSdkUuid;
  }
  if (session.newSdkSession === true) normalized.newSdkSession = true;
  else delete normalized.newSdkSession;
  // workflow 来自磁盘，可能是旧版本或损坏数据；字段不合法就整段丢弃。
  const workflow = validWorkflow(session.workflow);
  if (workflow) normalized.workflow = workflow;
  else delete normalized.workflow;
  // 讨论状态来自磁盘：字段不合法就整段丢弃；上次进程里没跑完的讨论收成已停止。
  const discussion = recoverDiscussion(session.discussion, normalized.updatedAt || normalized.createdAt);
  if (discussion) normalized.discussion = discussion;
  else delete normalized.discussion;
  // prl-role 状态同理：字段不合法就整段丢弃；上次进程里没跑完的运行收成已停止。
  const roleRun = recoverRoleRun(session.roleRun, normalized.updatedAt || normalized.createdAt);
  if (roleRun) normalized.roleRun = roleRun;
  else delete normalized.roleRun;
  // 旧版本写进记录的讨论/角色团队触发消息没有 sdkUuid/forkPoint，气泡点不开；
  // 加载时补上，部署后老会话也能继续回滚重发。
  if (normalized.discussion || normalized.roleRun) {
    const backfilled = backfillLastLocalMessage(normalized);
    if (backfilled) normalized.messages = backfilled;
  }
  // SDK 状态只属于上一个进程；重启后不能拿旧值继续把会话撑成运行中。
  delete normalized.agentState;
  const active = isActivePhase(normalized.phase)
    || normalized.turnActive
    || normalized.queued
    || normalized.pending
    || normalized.subagents.some((item) => item.status === "running");
  // 磁盘上的工作流可能停在推进中，但这一轮其实已经结束（旧版本没有 endedAt）。
  if (normalized.workflow && !normalized.workflow.endedAt && !active) {
    normalized.workflow = { ...normalized.workflow, endedAt: normalized.updatedAt };
  }
  if (!active) {
    const settled: SessionCore = { ...normalized, pending: null, turnActive: false, queued: false };
    // 旧版本在服务重启/关闭空闲 query 时，会把已经“本轮完成”的会话改写成“已停止”。
    // runEndedAt 明显早于 updatedAt 说明停止发生时这一轮早已结束，恢复成完成，
    // 否则会一直显示“已停止”并提示继续。
    if (
      settled.lastResult === "stopped"
      && settled.runEndedAt
      && Date.parse(settled.updatedAt) - Date.parse(settled.runEndedAt) > COMPLETED_STOP_GAP_MS
    ) {
      const lastReply = [...settled.messages].reverse()
        .find((item) => item.role === "assistant" && item.kind !== "plan" && item.kind !== "review" && item.text.trim());
      const lastAt = [...settled.messages].reverse()
        .find((item) => typeof item.at === "string" && Number.isFinite(Date.parse(item.at)))?.at;
      settled.lastResult = "success";
      settled.lastError = undefined;
      settled.summary = lastReply ? clip(lastReply.text, 160) : "本轮完成";
      // 结束时间和工作流结束时间也被那次停止提前写死了，用最后一条消息的时间补回。
      if (lastAt) {
        if (settled.workflow && (!settled.workflow.endedAt || Date.parse(settled.workflow.endedAt) < Date.parse(lastAt))) {
          settled.workflow = { ...settled.workflow, endedAt: lastAt };
        }
        if (!settled.runEndedAt || Date.parse(settled.runEndedAt) < Date.parse(lastAt)) {
          settled.runEndedAt = lastAt;
        }
      }
    }
    settled.phase = derivePhase(settled);
    return withRunEnded(settled);
  }
  const subagents = normalized.subagents.map((item) => item.status === "running"
    ? { ...item, status: "stopped" as const, summary: item.summary || "服务已重启" }
    : item);
  const next: SessionCore = {
    ...normalized,
    subagents,
    pending: null,
    turnActive: false,
    queued: false,
    lastResult: "error",
    lastError: "服务已重启，发送下一条消息可继续",
  };
  next.phase = derivePhase(next);
  if (next.workflow && !next.workflow.endedAt) {
    next.workflow = { ...next.workflow, endedAt: new Date().toISOString() };
  }
  return withRunEnded(next);
}

/**
 * 给旧版本写进记录的讨论/角色团队触发消息补上回滚指针。
 *
 * 这类消息不经过 SDK 队列，旧代码没写 sdkUuid/forkPoint，气泡因此点不开。
 * 只处理最后一条用户消息，并且要求它之后的消息全是讨论/角色团队的本地
 * 输出：这时 lastSdkUuid 仍然等于它发送前的 SDK 链末尾，补上的截断点才准确。
 * 后面出现普通 SDK 输出时无法还原发送前的链末尾，保持原样。
 */
function backfillLastLocalMessage(session: SessionCore): TranscriptItem[] | undefined {
  let index = session.messages.length - 1;
  while (index >= 0 && session.messages[index]?.role !== "user") index -= 1;
  if (index < 0) return undefined;
  const target = session.messages[index];
  if (!target || target.sdkUuid || target.forkPoint !== undefined) return undefined;
  for (let cursor = index + 1; cursor < session.messages.length; cursor += 1) {
    const item = session.messages[cursor];
    if (item && !item.discussion && !item.roleRun) return undefined;
  }
  const messages = session.messages.slice();
  messages[index] = {
    ...target,
    sdkUuid: randomUUID(),
    forkPoint: session.lastSdkUuid ?? ROOT_FORK_POINT,
    local: true,
  };
  return messages;
}

/**
 * 归一化磁盘上的 forkedSdkIds：只接受非空字符串并去重。
 * 非数组（损坏/手改数据）整体置空，避免消费方直接迭代时抛错。
 */
function normalizeForkedSdkIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item) continue;
    if (!ids.includes(item)) ids.push(item);
  }
  return ids;
}

/** recover 是否把损坏的 forkedSdkIds 收敛掉了（需要回写磁盘）。 */
function forkedSdkIdsNeedPersist(original: unknown, recovered: string[] | undefined): boolean {
  if (original === undefined) return recovered !== undefined;
  if (!Array.isArray(original)) return true;
  const ids = recovered ?? [];
  return original.length !== ids.length || original.some((item, index) => item !== ids[index]);
}

/**
 * 归一化磁盘上的后台 shell 任务：
 * - 旧数据没有这个字段时归一化为 []；
 * - 进程重启后 running 的任务不可能还在跑，一律收成 stopped 并补“服务已重启”。
 */
function recoverBackgroundTasks(value: unknown, fallbackTime: string): BackgroundTask[] {
  if (!Array.isArray(value)) return [];
  const tasks: BackgroundTask[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const task = item as BackgroundTask;
    if (typeof task.taskId !== "string" || !task.taskId) continue;
    const next: BackgroundTask = {
      ...task,
      taskType: typeof task.taskType === "string" && task.taskType ? task.taskType : "local_bash",
      // 缺失说明存空字符串（UI 自行兜底），避免占位值挡住后续真实说明。
      description: typeof task.description === "string" ? task.description : "",
      isBackgrounded: task.isBackgrounded !== false,
      startedAt: typeof task.startedAt === "string" && task.startedAt ? task.startedAt : fallbackTime,
    };
    if (next.status === "running") {
      next.status = "stopped";
      // 进程已经不在，结束时间取磁盘上的会话更新时间（已结束任务保留原值）。
      next.endedAt = next.endedAt ?? fallbackTime;
      next.summary = next.summary || "服务已重启";
    }
    tasks.push(next);
  }
  return tasks;
}

/**
 * 恢复后的后台任务是否需要回写磁盘：数组缺失/长度变化、running 被收成 stopped，
 * 以及非 running 旧条目缺字段时补上的归一化结果，都要落盘一次。
 */
function backgroundTasksNeedPersist(original: unknown, recovered: BackgroundTask[] | undefined): boolean {
  if (!Array.isArray(original) || original.length !== (recovered?.length ?? 0)) return true;
  const tasks = recovered ?? [];
  return original.some((item, index) => {
    if (!item || typeof item !== "object") return true;
    const task = item as BackgroundTask;
    const next = tasks[index];
    if (!next) return true;
    return task.status === "running"
      || task.taskType !== next.taskType
      || task.description !== next.description
      || task.isBackgrounded !== next.isBackgrounded
      || task.startedAt !== next.startedAt;
  });
}

/**
 * 落定的会话如果没有记录结束时间（旧数据，或本次启动时把运行中的会话收成了失败），
 * 用最后一次更新时间补一个近似值；运行中的会话不补。
 */
function withRunEnded(session: SessionCore): SessionCore {
  if (session.runEndedAt || isActivePhase(session.phase) || !session.updatedAt) return session;
  return { ...session, runEndedAt: session.updatedAt };
}

/**
 * 归一化磁盘上的多模型讨论状态：逐项校验参与者和字段；上一次进程里还在跑的
 * 讨论不可能继续，收成「已停止」。
 */
function recoverDiscussion(value: unknown, fallbackTime: string): DiscussionState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const phase = record.phase;
  if (
    phase !== "setup"
    && phase !== "running"
    && phase !== "completed"
    && phase !== "failed"
    && phase !== "stopped"
  ) return undefined;
  const participants: DiscussionParticipant[] = [];
  if (Array.isArray(record.participants)) {
    for (const item of record.participants) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const participant = item as Record<string, unknown>;
      if (typeof participant.providerId !== "string" || !participant.providerId) continue;
      if (typeof participant.model !== "string" || !participant.model) continue;
      if (!isEffort(participant.effort)) continue;
      const name = typeof participant.name === "string" && participant.name.trim()
        ? participant.name.trim().slice(0, 40)
        : participant.model;
      participants.push({
        name,
        providerId: participant.providerId,
        providerName: typeof participant.providerName === "string" ? participant.providerName : "",
        model: participant.model,
        effort: participant.effort,
      });
    }
  }
  const round = typeof record.round === "number" && Number.isInteger(record.round) && record.round >= 0
    ? record.round
    : 0;
  const discussion: DiscussionState = { phase, participants, round };
  if (record.strategy === "flat" || record.strategy === "parallel") {
    discussion.strategy = record.strategy;
  }
  if (typeof record.topicMessageId === "string" && record.topicMessageId) {
    discussion.topicMessageId = record.topicMessageId;
  }
  if (
    typeof record.maxRounds === "number"
    && Number.isInteger(record.maxRounds)
    && record.maxRounds >= 1
    && record.maxRounds <= MAX_DISCUSSION_ROUNDS
  ) {
    discussion.maxRounds = record.maxRounds;
  }
  if (record.integrating === true) discussion.integrating = true;
  if (Array.isArray(record.subtasks)) {
    const subtasks: DiscussionSubtaskState[] = [];
    for (const item of record.subtasks) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const raw = item as Record<string, unknown>;
      if (typeof raw.index !== "number" || !Number.isInteger(raw.index) || raw.index < 1) continue;
      if (typeof raw.title !== "string" || !raw.title.trim()) continue;
      if (
        raw.phase !== "running"
        && raw.phase !== "completed"
        && raw.phase !== "failed"
        && raw.phase !== "stopped"
      ) continue;
      const subtaskRound = typeof raw.round === "number" && Number.isInteger(raw.round) && raw.round >= 0
        ? raw.round
        : 0;
      const subtask: DiscussionSubtaskState = {
        index: raw.index,
        title: raw.title.trim(),
        phase: raw.phase,
        round: subtaskRound,
      };
      if (typeof raw.activeIndex === "number" && Number.isInteger(raw.activeIndex)) {
        subtask.activeIndex = raw.activeIndex;
      }
      if (typeof raw.activeKind === "string" && isDiscussionKind(raw.activeKind)) {
        subtask.activeKind = raw.activeKind;
      }
      if (raw.agreed === true || raw.agreed === false) subtask.agreed = raw.agreed;
      if (typeof raw.error === "string" && raw.error) subtask.error = raw.error;
      subtasks.push(subtask);
    }
    if (subtasks.length > 0) discussion.subtasks = subtasks;
  }
  if (typeof record.startedAt === "string" && record.startedAt) discussion.startedAt = record.startedAt;
  if (typeof record.endedAt === "string" && record.endedAt) discussion.endedAt = record.endedAt;
  if (record.agreed === true || record.agreed === false) discussion.agreed = record.agreed;
  if (typeof record.error === "string" && record.error) discussion.error = record.error;
  if (phase === "running") {
    discussion.phase = "stopped";
    discussion.endedAt = discussion.endedAt ?? fallbackTime;
    discussion.error = discussion.error ?? "服务已重启，讨论已中断";
    delete discussion.integrating;
    if (discussion.subtasks) {
      discussion.subtasks = discussion.subtasks.map((item) => {
        if (item.phase !== "running") return item;
        const next: DiscussionSubtaskState = { ...item, phase: "stopped" };
        delete next.activeIndex;
        delete next.activeKind;
        return next;
      });
    }
  }
  return discussion;
}

/** 工作流到讨论策略：只有 dis-prl 走拆分、并行子讨论再集成的分层流程。 */
function discussionStrategy(skill: WorkflowSkill): DiscussionStrategy {
  return skill === "dis-prl" ? "parallel" : "flat";
}

/** 磁盘上的角色团队绑定：逐字段校验，任何一项不合法都返回 undefined。 */
function recoverRoleTeam(value: unknown): RoleTeam | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const readBinding = (raw: unknown) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const binding = raw as Record<string, unknown>;
    if (typeof binding.providerId !== "string" || !binding.providerId) return undefined;
    if (typeof binding.model !== "string" || !binding.model) return undefined;
    if (!isEffort(binding.effort)) return undefined;
    return {
      providerId: binding.providerId,
      providerName: typeof binding.providerName === "string" ? binding.providerName : "",
      model: binding.model,
      effort: binding.effort,
    };
  };
  const orchestrator = readBinding(record.orchestrator);
  const executor = readBinding(record.executor);
  const subReviewer = readBinding(record.subReviewer);
  const integrationReviewer = readBinding(record.integrationReviewer);
  if (!orchestrator || !executor || !subReviewer || !integrationReviewer) return undefined;
  return { orchestrator, executor, subReviewer, integrationReviewer };
}

function isRoleKind(value: unknown): value is RoleKind {
  return value === "orchestrator"
    || value === "executor"
    || value === "sub-reviewer"
    || value === "integration-reviewer";
}

function isRoleUnitPhase(value: unknown): value is RoleUnitPhase {
  return value === "pending"
    || value === "running"
    || value === "passed"
    || value === "needs_attention"
    || value === "stopped";
}

/**
 * 归一化磁盘上的 prl-role 状态：逐项校验团队、单元和字段；上一次进程里还在跑
 * 的运行不可能继续，收成「已停止」。
 */
function recoverRoleRun(value: unknown, fallbackTime: string): RoleRunState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const phase = record.phase;
  if (
    phase !== "setup"
    && phase !== "running"
    && phase !== "completed"
    && phase !== "failed"
    && phase !== "stopped"
  ) return undefined;
  const units: RoleUnitState[] = [];
  if (Array.isArray(record.units)) {
    for (const item of record.units) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const raw = item as Record<string, unknown>;
      if (typeof raw.index !== "number" || !Number.isInteger(raw.index) || raw.index < 1) continue;
      if (typeof raw.title !== "string" || !raw.title.trim()) continue;
      if (!isRoleUnitPhase(raw.phase)) continue;
      const round = typeof raw.round === "number" && Number.isInteger(raw.round) && raw.round >= 0
        ? raw.round
        : 0;
      const unit: RoleUnitState = {
        index: raw.index,
        title: raw.title.trim(),
        phase: raw.phase,
        round,
      };
      if (raw.verdict === "pass" || raw.verdict === "changes" || raw.verdict === "unknown") {
        unit.verdict = raw.verdict;
      }
      if (typeof raw.issues === "string" && raw.issues) unit.issues = raw.issues;
      if (typeof raw.executorSummary === "string" && raw.executorSummary) {
        unit.executorSummary = raw.executorSummary;
      }
      // 与 setRoleUnits 的口径一致：files 只保留非空字符串，其余字段只保留非空字符串。
      if (Array.isArray(raw.files)) {
        const files = raw.files.filter(
          (file): file is string => typeof file === "string" && file.trim().length > 0,
        );
        if (files.length > 0) unit.files = files;
      }
      if (typeof raw.contract === "string" && raw.contract) unit.contract = raw.contract;
      if (typeof raw.acceptance === "string" && raw.acceptance) unit.acceptance = raw.acceptance;
      if (typeof raw.avoid === "string" && raw.avoid) unit.avoid = raw.avoid;
      units.push(unit);
    }
  }
  const round = typeof record.round === "number" && Number.isInteger(record.round) && record.round >= 0
    ? record.round
    : 0;
  const maxRounds = typeof record.maxRounds === "number"
    && Number.isInteger(record.maxRounds)
    && record.maxRounds >= 1
    ? record.maxRounds
    : MAX_ROLE_ROUNDS;
  const roleRun: RoleRunState = { phase, units, round, maxRounds };
  const team = recoverRoleTeam(record.team);
  if (team) roleRun.team = team;
  if (isRoleKind(record.activeRole)) roleRun.activeRole = record.activeRole;
  if (typeof record.activeUnit === "number" && Number.isInteger(record.activeUnit) && record.activeUnit >= 1) {
    roleRun.activeUnit = record.activeUnit;
  }
  if (typeof record.activeTool === "string" && record.activeTool) roleRun.activeTool = record.activeTool;
  if (typeof record.activeMessage === "string" && record.activeMessage) {
    roleRun.activeMessage = record.activeMessage;
  }
  if (record.exploring === true) roleRun.exploring = true;
  if (record.integrating === true) roleRun.integrating = true;
  if (record.agreed === true || record.agreed === false) roleRun.agreed = record.agreed;
  if (typeof record.startedAt === "string" && record.startedAt) roleRun.startedAt = record.startedAt;
  if (typeof record.endedAt === "string" && record.endedAt) roleRun.endedAt = record.endedAt;
  if (typeof record.error === "string" && record.error) roleRun.error = record.error;
  if (phase === "running") {
    roleRun.phase = "stopped";
    roleRun.endedAt = roleRun.endedAt ?? fallbackTime;
    roleRun.error = roleRun.error ?? "服务已重启，角色团队运行已中断";
    delete roleRun.activeRole;
    delete roleRun.activeUnit;
    delete roleRun.activeTool;
    delete roleRun.activeMessage;
    delete roleRun.exploring;
    delete roleRun.integrating;
    roleRun.units = roleRun.units.map((item) => (
      item.phase === "running" ? { ...item, phase: "stopped" as const } : item
    ));
  }
  return roleRun;
}

function isDiscussionKind(value: string): value is DiscussionKind {
  return value === "decompose"
    || value === "answer"
    || value === "review"
    || value === "rebuttal"
    || value === "final";
}

/** baseCommit 只接受完整或缩写的十六进制 SHA；与 worktree.ts 的校验口径一致。 */
const BASE_COMMIT_RE = /^[0-9a-f]{7,64}$/i;
/**
 * 拆解单元数的合理上限。拆解提示词最多给 4 个单元，这里留足余量；损坏数据
 * 若把 unitCount 写成极大值，门禁会按 1..unitCount 逐个检查，阻塞事件循环。
 */
export const MAX_PRL_UNITS = 100;
/** 单个单元/集成评审最多能累计的追加预算；防止坏数据把上限撑得过大。 */
const MAX_PRL_ALLOWANCE = 100;
/** 持久化的同轮插话最多保留多少条，防止状态文件被无限追加撑大。 */
const MAX_PRL_REQUEST_EXTRA = 32;
/** consult 轮次键：unit / 集成评审，以及 plan 的首稿+修订次数。 */
const PRL_ROUND_KEY_RE = /^(?:plan|review_integration|review_unit:[1-9][0-9]*)$/;
const PRL_UNIT_KEY_RE = /^[1-9][0-9]*$/;
const PRL_VERDICTS = new Set(["pass", "changes", "unknown"]);

/** 触发消息快照：text + 同轮插话；prl / swarm 共用。损坏数据整段丢弃。 */
function recoverWorkflowRequest(
  value: unknown,
): { text: string; extra?: Array<{ id: string; text: string }> } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const stored = value as Record<string, unknown>;
  if (typeof stored.text !== "string") return undefined;
  const extra: Array<{ id: string; text: string }> = [];
  if (Array.isArray(stored.extra)) {
    for (const raw of stored.extra) {
      if (extra.length >= MAX_PRL_REQUEST_EXTRA) break;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const entry = raw as Record<string, unknown>;
      if (typeof entry.id !== "string" || typeof entry.text !== "string") continue;
      if (!entry.text.trim()) continue;
      extra.push({ id: entry.id, text: entry.text });
    }
  }
  return { text: stored.text, ...(extra.length > 0 ? { extra } : {}) };
}

/** 归一化磁盘上的 prl/ser/plan 协作状态；字段不合法就丢弃，坏数据不影响工作流本身。 */
function recoverPrlWorkflow(value: unknown): PrlWorkflowState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const units: Record<string, string[]> = {};
  if (record.units && typeof record.units === "object" && !Array.isArray(record.units)) {
    for (const [key, raw] of Object.entries(record.units as Record<string, unknown>)) {
      const index = Number(key);
      if (!Number.isInteger(index) || index < 1) continue;
      if (!Array.isArray(raw)) continue;
      const files = raw
        .filter((file): file is string => typeof file === "string")
        .map((file) => file.trim())
        .filter(Boolean);
      if (files.length > 0) units[String(index)] = files;
    }
  }
  const rounds: Record<string, number> = {};
  if (record.rounds && typeof record.rounds === "object" && !Array.isArray(record.rounds)) {
    for (const [key, raw] of Object.entries(record.rounds as Record<string, unknown>)) {
      if (!PRL_ROUND_KEY_RE.test(key)) continue;
      if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) continue;
      rounds[key] = raw;
    }
  }
  const verdicts: Record<string, "pass" | "changes" | "unknown"> = {};
  if (record.verdicts && typeof record.verdicts === "object" && !Array.isArray(record.verdicts)) {
    for (const [key, raw] of Object.entries(record.verdicts as Record<string, unknown>)) {
      if (!PRL_UNIT_KEY_RE.test(key)) continue;
      if (typeof raw !== "string" || !PRL_VERDICTS.has(raw)) continue;
      verdicts[key] = raw as "pass" | "changes" | "unknown";
    }
  }
  const stale: string[] = [];
  if (Array.isArray(record.stale)) {
    const seen = new Set<string>();
    for (const raw of record.stale) {
      if (typeof raw !== "string" || !PRL_UNIT_KEY_RE.test(raw) || seen.has(raw)) continue;
      seen.add(raw);
      stale.push(raw);
    }
  }
  const mergedUnits: string[] = [];
  if (Array.isArray(record.mergedUnits)) {
    const seen = new Set<string>();
    for (const raw of record.mergedUnits) {
      if (typeof raw !== "string" || !PRL_UNIT_KEY_RE.test(raw) || seen.has(raw)) continue;
      seen.add(raw);
      mergedUnits.push(raw);
    }
  }
  const unitCount =
    typeof record.unitCount === "number"
    && Number.isInteger(record.unitCount)
    && record.unitCount >= 1
    && record.unitCount <= MAX_PRL_UNITS
      ? record.unitCount
      : undefined;
  // 按 unitCount 交叉校验：越界的单元结论/待复审项/评审轮次在门禁里永远无法通过，
  // 必须丢弃，避免「要求复审 99 号单元」这类死锁。
  if (unitCount !== undefined) {
    for (const key of Object.keys(units)) {
      if (Number(key) > unitCount) delete units[key];
    }
    for (const key of Object.keys(verdicts)) {
      if (Number(key) > unitCount) delete verdicts[key];
    }
    for (const key of Object.keys(rounds)) {
      const match = /^review_unit:(\d+)$/.exec(key);
      if (match && Number(match[1]) > unitCount) delete rounds[key];
    }
    for (let index = stale.length - 1; index >= 0; index -= 1) {
      if (Number(stale[index]) > unitCount) stale.splice(index, 1);
    }
    for (let index = mergedUnits.length - 1; index >= 0; index -= 1) {
      if (Number(mergedUnits[index]) > unitCount) mergedUnits.splice(index, 1);
    }
  }
  const decomposed = typeof record.decomposed === "boolean" ? record.decomposed : undefined;
  // decompose / plan 的主模型调用次数：正整数值才认，和 rounds 一样不在这里
  // 裁到上限（超限状态要继续生效，避免重载后重新获得调用预算）。
  const planCalls =
    typeof record.planCalls === "number"
    && Number.isInteger(record.planCalls)
    && record.planCalls >= 1
      ? record.planCalls
      : undefined;
  const allowance: Record<string, number> = {};
  if (record.allowance && typeof record.allowance === "object" && !Array.isArray(record.allowance)) {
    for (const [key, raw] of Object.entries(record.allowance as Record<string, unknown>)) {
      if (!PRL_ROUND_KEY_RE.test(key)) continue;
      if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) continue;
      // 键数量有上限，避免损坏状态被大量 review_unit:<大数> 撑大。
      if (Object.keys(allowance).length >= MAX_PRL_UNITS + 1) break;
      allowance[key] = Math.min(raw, MAX_PRL_ALLOWANCE);
    }
  }
  // 与 verdicts/stale 同一口径：越界单元的预算永远用不上，丢弃。
  if (unitCount !== undefined) {
    for (const key of Object.keys(allowance)) {
      const match = /^review_unit:(\d+)$/.exec(key);
      if (match && Number(match[1]) > unitCount) delete allowance[key];
    }
  }
  // 单元依赖：键为 1..unitCount（无 unitCount 时 1..MAX_PRL_UNITS），值为
  // 去重排序后的前置单元编号；只保留前向依赖（item < index），丢弃自身、
  // 正向/互依赖和越界项，避免恢复出无法满足的等待环。
  const unitDeps: Record<string, number[]> = {};
  if (record.unitDeps && typeof record.unitDeps === "object" && !Array.isArray(record.unitDeps)) {
    for (const [key, raw] of Object.entries(record.unitDeps as Record<string, unknown>)) {
      const index = Number(key);
      if (!PRL_UNIT_KEY_RE.test(key) || index > MAX_PRL_UNITS) continue;
      if (unitCount !== undefined && index > unitCount) continue;
      if (!Array.isArray(raw)) continue;
      const deps = new Set<number>();
      for (const item of raw) {
        if (typeof item !== "number" || !Number.isInteger(item)) continue;
        if (item < 1 || item >= index) continue;
        if (item > MAX_PRL_UNITS) continue;
        if (unitCount !== undefined && item > unitCount) continue;
        deps.add(item);
      }
      if (deps.size > 0) unitDeps[key] = [...deps].sort((a, b) => a - b);
    }
  }
  // 单元模型建议：字符串键/值，值最多 120 字（与运行时写入口径一致）；最多 MAX_PRL_UNITS 项。
  const unitTiers: Record<string, string> = {};
  if (record.unitTiers && typeof record.unitTiers === "object" && !Array.isArray(record.unitTiers)) {
    for (const [key, raw] of Object.entries(record.unitTiers as Record<string, unknown>)) {
      if (Object.keys(unitTiers).length >= MAX_PRL_UNITS) break;
      const index = Number(key);
      if (!PRL_UNIT_KEY_RE.test(key) || index > MAX_PRL_UNITS) continue;
      if (unitCount !== undefined && index > unitCount) continue;
      if (typeof raw !== "string") continue;
      const value = raw.trim().slice(0, 120);
      if (value) unitTiers[key] = value;
    }
  }
  // 拆解声明的共享文件：最多 100 条，每条 400 字。
  const sharedFiles: string[] = [];
  if (Array.isArray(record.sharedFiles)) {
    const seen = new Set<string>();
    for (const raw of record.sharedFiles) {
      if (sharedFiles.length >= 100) break;
      if (typeof raw !== "string") continue;
      const value = raw.trim().slice(0, 400);
      if (!value || seen.has(value)) continue;
      seen.add(value);
      sharedFiles.push(value);
    }
  }
  // 共享决策文档：按 FIELD_GUIDE_MAX_CHARS 截断；空白视为没有。
  const rawGuide = typeof record.fieldGuide === "string" ? record.fieldGuide : "";
  const fieldGuide = rawGuide.trim()
    ? rawGuide.slice(0, FIELD_GUIDE_MAX_CHARS)
    : undefined;
  // 单元独立工作区：键 1..unitCount，值均为字符串，baseCommit 必须是十六进制 SHA。
  const unitWorkspaces: NonNullable<PrlWorkflowState["unitWorkspaces"]> = {};
  if (
    record.unitWorkspaces
    && typeof record.unitWorkspaces === "object"
    && !Array.isArray(record.unitWorkspaces)
  ) {
    for (const [key, raw] of Object.entries(record.unitWorkspaces as Record<string, unknown>)) {
      if (Object.keys(unitWorkspaces).length >= MAX_PRL_UNITS) break;
      const index = Number(key);
      if (!PRL_UNIT_KEY_RE.test(key) || index > MAX_PRL_UNITS) continue;
      if (unitCount !== undefined && index > unitCount) continue;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const entry = raw as Record<string, unknown>;
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      const cwd = typeof entry.cwd === "string" ? entry.cwd.trim() : "";
      const branch = typeof entry.branch === "string" ? entry.branch.trim() : "";
      const startedAt = typeof entry.startedAt === "string" ? entry.startedAt.trim() : "";
      const baseCommit = typeof entry.baseCommit === "string" ? entry.baseCommit.trim() : "";
      if (!id || !cwd || !branch || !startedAt || !BASE_COMMIT_RE.test(baseCommit)) continue;
      const dataDir = typeof entry.dataDir === "string" ? entry.dataDir.trim() : "";
      unitWorkspaces[key] = {
        id,
        cwd,
        branch,
        baseCommit,
        startedAt,
        ...(dataDir ? { dataDir } : {}),
      };
    }
  }
  // 触发消息快照：保存在本轮 workflow.prl / ser / plan 里，供同一工作流内的
  // 评审或计划修订读取；工作流结束后不会再用于新的轮次。
  const request = recoverWorkflowRequest(record.request);
  if (
    Object.keys(units).length === 0
    && Object.keys(rounds).length === 0
    && Object.keys(verdicts).length === 0
    && stale.length === 0
    && unitCount === undefined
    && decomposed === undefined
    && planCalls === undefined
    && Object.keys(allowance).length === 0
    && Object.keys(unitDeps).length === 0
    && Object.keys(unitTiers).length === 0
    && sharedFiles.length === 0
    && fieldGuide === undefined
    && Object.keys(unitWorkspaces).length === 0
    && mergedUnits.length === 0
    && request === undefined
  ) {
    return undefined;
  }
  const prl: PrlWorkflowState = {};
  if (Object.keys(units).length > 0) prl.units = units;
  if (Object.keys(rounds).length > 0) prl.rounds = rounds;
  if (Object.keys(verdicts).length > 0) prl.verdicts = verdicts;
  if (stale.length > 0) prl.stale = stale;
  if (unitCount !== undefined) prl.unitCount = unitCount;
  if (decomposed !== undefined) prl.decomposed = decomposed;
  if (planCalls !== undefined) prl.planCalls = planCalls;
  if (Object.keys(allowance).length > 0) prl.allowance = allowance;
  if (Object.keys(unitDeps).length > 0) prl.unitDeps = unitDeps;
  if (Object.keys(unitTiers).length > 0) prl.unitTiers = unitTiers;
  if (sharedFiles.length > 0) prl.sharedFiles = sharedFiles;
  if (fieldGuide !== undefined) prl.fieldGuide = fieldGuide;
  if (Object.keys(unitWorkspaces).length > 0) prl.unitWorkspaces = unitWorkspaces;
  if (mergedUnits.length > 0) prl.mergedUnits = mergedUnits;
  if (request !== undefined) prl.request = request;
  return prl;
}

/** swarm 阶段枚举；未知值丢弃，避免前端按未知阶段渲染。 */
const SWARM_PHASES = new Set([
  "decompose",
  "develop",
  "review",
  "merge",
  "integrate",
  "done",
  "failed",
  "stopped",
]);

/** swarm 单元编号：1..unitCount（无 unitCount 时 1..SWARM_MAX_UNITS_MAX）。 */
function swarmUnitKey(key: string, unitCount: number | undefined): number | undefined {
  if (!PRL_UNIT_KEY_RE.test(key)) return undefined;
  const index = Number(key);
  if (index > SWARM_MAX_UNITS_MAX) return undefined;
  if (unitCount !== undefined && index > unitCount) return undefined;
  return index;
}

/** 依赖数组：1..unitCount 内、去重升序；自身编号由调用方剔除。 */
function recoverSwarmDeps(raw: unknown, unitCount: number | undefined): number[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const deps = new Set<number>();
  for (const item of raw) {
    if (typeof item !== "number" || !Number.isInteger(item)) continue;
    if (item < 1 || item > SWARM_MAX_UNITS_MAX) continue;
    if (unitCount !== undefined && item > unitCount) continue;
    deps.add(item);
  }
  return deps.size > 0 ? [...deps].sort((a, b) => a - b) : undefined;
}

/** 单元编号数组：只保留合法、未越界且去重的编号，按编号升序。 */
function recoverSwarmUnitList(
  raw: unknown,
  unitCount: number | undefined,
): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const key = item.trim();
    if (!key || swarmUnitKey(key, unitCount) === undefined) continue;
    seen.add(key);
  }
  if (seen.size === 0) return undefined;
  return [...seen].sort((a, b) => Number(a) - Number(b));
}

/** 单元编号数组：只保留合法、未越界且去重的编号；保留原始顺序。 */
function recoverSwarmOrderList(
  raw: unknown,
  unitCount: number | undefined,
): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const key = item.trim();
    if (!key || seen.has(key) || swarmUnitKey(key, unitCount) === undefined) continue;
    seen.add(key);
    result.push(key);
  }
  return result.length > 0 ? result : undefined;
}

/**
 * 归一化磁盘上的 swarm 状态。与 prl 的恢复口径一致：字段不合法就丢弃，
 * 单元键、依赖、结论和轮次按 unitCount 交叉校验，避免恢复出永远无法满足的
 * 门禁；field guide 按同一字符上限截断。
 */
function recoverSwarmWorkflow(value: unknown): SwarmWorkflowState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const unitCount =
    typeof record.unitCount === "number"
    && Number.isInteger(record.unitCount)
    && record.unitCount >= 1
    && record.unitCount <= SWARM_MAX_UNITS_MAX
      ? record.unitCount
      : undefined;
  const state: SwarmWorkflowState = {};
  if (typeof record.phase === "string" && SWARM_PHASES.has(record.phase)) {
    state.phase = record.phase as SwarmWorkflowState["phase"];
  }
  if (typeof record.decomposed === "boolean") state.decomposed = record.decomposed;
  if (unitCount !== undefined) state.unitCount = unitCount;

  const units: Record<string, string[]> = {};
  if (record.units && typeof record.units === "object" && !Array.isArray(record.units)) {
    for (const [key, raw] of Object.entries(record.units as Record<string, unknown>)) {
      if (swarmUnitKey(key, unitCount) === undefined || !Array.isArray(raw)) continue;
      const files = raw
        .filter((file): file is string => typeof file === "string")
        .map((file) => file.trim())
        .filter(Boolean);
      if (files.length > 0) units[key] = files;
    }
  }
  if (Object.keys(units).length > 0) state.units = units;

  const dependsOn: Record<string, number[]> = {};
  if (record.dependsOn && typeof record.dependsOn === "object" && !Array.isArray(record.dependsOn)) {
    for (const [key, raw] of Object.entries(record.dependsOn as Record<string, unknown>)) {
      const index = swarmUnitKey(key, unitCount);
      if (index === undefined) continue;
      const deps = recoverSwarmDeps(raw, unitCount)?.filter((item) => item !== index);
      if (deps && deps.length > 0) dependsOn[key] = deps;
    }
  }
  if (Object.keys(dependsOn).length > 0) state.dependsOn = dependsOn;

  const unitsMeta: NonNullable<SwarmWorkflowState["unitsMeta"]> = {};
  if (record.unitsMeta && typeof record.unitsMeta === "object" && !Array.isArray(record.unitsMeta)) {
    for (const [key, raw] of Object.entries(record.unitsMeta as Record<string, unknown>)) {
      const index = swarmUnitKey(key, unitCount);
      if (index === undefined || !raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const entry = raw as Record<string, unknown>;
      const meta: NonNullable<SwarmWorkflowState["unitsMeta"]>[string] = {};
      if (typeof entry.title === "string" && entry.title.trim()) {
        meta.title = entry.title.trim().slice(0, 200);
      }
      const deps = recoverSwarmDeps(entry.dependsOn, unitCount)?.filter((item) => item !== index);
      if (deps && deps.length > 0) meta.dependsOn = deps;
      if (typeof entry.shared === "string" && entry.shared.trim()) {
        meta.shared = entry.shared.trim().slice(0, 4_000);
      }
      if (typeof entry.tier === "string" && entry.tier.trim()) {
        meta.tier = entry.tier.trim().slice(0, 200);
      }
      if (typeof entry.contract === "string" && entry.contract.trim()) {
        meta.contract = entry.contract.trim().slice(0, 8_000);
      }
      if (typeof entry.acceptance === "string" && entry.acceptance.trim()) {
        meta.acceptance = entry.acceptance.trim().slice(0, 8_000);
      }
      if (typeof entry.avoid === "string" && entry.avoid.trim()) {
        meta.avoid = entry.avoid.trim().slice(0, 8_000);
      }
      if (Object.keys(meta).length > 0) unitsMeta[key] = meta;
    }
  }
  if (Object.keys(unitsMeta).length > 0) state.unitsMeta = unitsMeta;

  const verdicts: Record<string, "pass" | "changes" | "unknown"> = {};
  if (record.verdicts && typeof record.verdicts === "object" && !Array.isArray(record.verdicts)) {
    for (const [key, raw] of Object.entries(record.verdicts as Record<string, unknown>)) {
      if (swarmUnitKey(key, unitCount) === undefined) continue;
      if (typeof raw !== "string" || !PRL_VERDICTS.has(raw)) continue;
      verdicts[key] = raw as "pass" | "changes" | "unknown";
    }
  }
  if (Object.keys(verdicts).length > 0) state.verdicts = verdicts;

  const rounds: Record<string, number> = {};
  if (record.rounds && typeof record.rounds === "object" && !Array.isArray(record.rounds)) {
    for (const [key, raw] of Object.entries(record.rounds as Record<string, unknown>)) {
      if (!PRL_ROUND_KEY_RE.test(key)) continue;
      const match = /^review_unit:(\d+)$/.exec(key);
      if (match && swarmUnitKey(match[1]!, unitCount) === undefined) continue;
      if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) continue;
      rounds[key] = raw;
    }
  }
  if (Object.keys(rounds).length > 0) state.rounds = rounds;

  const merged = recoverSwarmUnitList(record.merged, unitCount);
  if (merged) state.merged = merged;
  // mergeOrder 是真实合并顺序，不能像集合那样排序。
  const mergeOrder = recoverSwarmOrderList(record.mergeOrder, unitCount);
  if (mergeOrder) state.mergeOrder = mergeOrder;
  const stale = recoverSwarmUnitList(record.stale, unitCount);
  if (stale) state.stale = stale;

  if (typeof record.mergeFailed === "string" && record.mergeFailed.trim()) {
    state.mergeFailed = record.mergeFailed.trim().slice(0, 2_000);
  }
  if (Array.isArray(record.mergeConflicts)) {
    const conflicts: string[] = [];
    const seen = new Set<string>();
    for (const raw of record.mergeConflicts) {
      if (conflicts.length >= 100) break;
      if (typeof raw !== "string") continue;
      const value = raw.trim().slice(0, 400);
      if (!value || seen.has(value)) continue;
      seen.add(value);
      conflicts.push(value);
    }
    if (conflicts.length > 0) state.mergeConflicts = conflicts;
  }
  if (typeof record.mergeComplete === "boolean") state.mergeComplete = record.mergeComplete;
  if (
    typeof record.integrationVerdict === "string"
    && PRL_VERDICTS.has(record.integrationVerdict)
  ) {
    state.integrationVerdict = record.integrationVerdict as "pass" | "changes" | "unknown";
  }

  const allowance: Record<string, number> = {};
  if (record.allowance && typeof record.allowance === "object" && !Array.isArray(record.allowance)) {
    for (const [key, raw] of Object.entries(record.allowance as Record<string, unknown>)) {
      if (!PRL_ROUND_KEY_RE.test(key)) continue;
      const match = /^review_unit:(\d+)$/.exec(key);
      if (match && swarmUnitKey(match[1]!, unitCount) === undefined) continue;
      if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) continue;
      if (Object.keys(allowance).length >= SWARM_MAX_UNITS_MAX + 1) break;
      allowance[key] = Math.min(raw, MAX_PRL_ALLOWANCE);
    }
  }
  if (Object.keys(allowance).length > 0) state.allowance = allowance;

  if (
    typeof record.planCalls === "number"
    && Number.isInteger(record.planCalls)
    && record.planCalls >= 1
  ) {
    state.planCalls = record.planCalls;
  }
  const request = recoverWorkflowRequest(record.request);
  if (request) state.request = request;
  if (typeof record.endedReason === "string" && record.endedReason.trim()) {
    state.endedReason = record.endedReason.trim().slice(0, 2_000);
  }
  const rawGuide = typeof record.fieldGuide === "string" ? record.fieldGuide : "";
  if (rawGuide.trim()) state.fieldGuide = rawGuide.slice(0, FIELD_GUIDE_MAX_CHARS);
  return Object.keys(state).length > 0 ? state : undefined;
}

/** 磁盘上的 workflow 可能是旧版本/损坏数据；字段不合法就整段丢弃。 */
function validWorkflow(value: unknown): WorkflowRun | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    record.skill !== "prl"
    && record.skill !== "ser"
    && record.skill !== "plan"
    && record.skill !== "discuss"
    && record.skill !== "dis-prl"
    && record.skill !== "prl-role"
    && record.skill !== "swarm"
  ) {
    return undefined;
  }
  if (typeof record.startedAt !== "string" || !record.startedAt) return undefined;
  if (record.endedAt !== undefined && (typeof record.endedAt !== "string" || !record.endedAt)) return undefined;
  const workflow: WorkflowRun = {
    skill: record.skill,
    startedAt: record.startedAt,
    ...(typeof record.endedAt === "string" ? { endedAt: record.endedAt } : {}),
  };
  const baseCommit = typeof record.baseCommit === "string" ? record.baseCommit.trim() : "";
  if (BASE_COMMIT_RE.test(baseCommit)) workflow.baseCommit = baseCommit;
  // 协作状态字段与 skill 严格同名：只恢复同名磁盘字段，prl/ser/plan 互不读取，
  // 其它工作流即使磁盘上有残留也丢弃。
  if (workflow.skill === "prl" || workflow.skill === "ser" || workflow.skill === "plan") {
    const state = recoverPrlWorkflow(record[workflow.skill]);
    if (state) workflow[workflow.skill] = state;
  }
  if (workflow.skill === "swarm") {
    const state = recoverSwarmWorkflow(record.swarm);
    if (state) workflow.swarm = state;
  }
  return workflow;
}

/**
 * 列表排序用的最近一条用户消息时间。
 *
 * 取全部用户消息里 at 的最大值，而不是「数组末尾第一条」：旧版本曾把插话
 * 写进排队消息之前（落盘顺序不是时间顺序），从末尾命中会取到更早的时间。
 * 排队中的消息也算发送。旧数据没有用户消息或 at 无法解析时回退到 createdAt，
 * 保证排序键始终存在。
 */
function lastUserMessageAtOf(session: SessionCore): string {
  let latest = "";
  let latestAt = Number.NEGATIVE_INFINITY;
  for (const item of session.messages) {
    if (item?.role !== "user") continue;
    if (typeof item.at !== "string" || !item.at) continue;
    const at = Date.parse(item.at);
    if (!Number.isFinite(at) || at <= latestAt) continue;
    latestAt = at;
    latest = item.at;
  }
  return latest || session.createdAt;
}

export function toSummary(session: SessionCore, detail: boolean): SessionSummary {
  const counts = subagentCounts(session.subagents);
  const summary: SessionSummary = {
    id: session.id,
    projectId: session.projectId,
    title: session.title,
    providerId: session.providerId,
    providerName: session.providerName,
    model: session.model,
    effort: session.effort,
    ...(session.executor ? { executor: session.executor } : {}),
    ...(session.planning ? { planning: session.planning } : {}),
    ...(session.plannings && session.plannings.length > 0 ? { plannings: session.plannings } : {}),
    ...(session.reviewLevel ? { reviewLevel: session.reviewLevel } : {}),
    ...(session.agentId ? { agentId: session.agentId } : {}),
    ...(session.agentId && session.agentName ? { agentName: session.agentName } : {}),
    phase: session.phase,
    summary: session.summary,
    lastError: session.lastError,
    branch: session.branch,
    git: session.git,
    cwd: session.cwd,
    // 非 git 会话的 cwd 落在项目目录之外，说明它用的是独立子目录。
    isolated: !session.git && session.cwd !== session.projectPath,
    subagentDone: counts.done,
    subagentTotal: counts.total,
    subagents: session.subagents,
    // 看板广播只带计数：长会话的后台任务可能累计几百条，完整数组仅在详情帧下发。
    ...(detail
      ? { backgroundTasks: session.backgroundTasks ?? [] }
      : { backgroundTaskCounts: countBackgroundTasks(session.backgroundTasks) }),
    mainAgentRunning: mainAgentRunning(session),
    pending: session.pending,
    pinned: session.pinned === true,
    runStartedAt: session.runStartedAt,
    runEndedAt: session.runEndedAt,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    lastUserMessageAt: lastUserMessageAtOf(session),
  };
  // workflow 只下发展示需要的生命周期字段；prl / ser / plan 的协作状态
  // （units/rounds/verdicts/stale）和 baseCommit 是服务端内部状态，体积大且
  // 前端不读，任何帧都不下发。
  if (session.workflow) {
    const { skill, startedAt, endedAt } = session.workflow;
    summary.workflow = {
      skill,
      startedAt,
      ...(endedAt !== undefined ? { endedAt } : {}),
    };
  }
  if (session.discussion) summary.discussion = session.discussion;
  if (session.roleRun) {
    // 列表/board 帧裁剪长文本，detail 帧保留全文；两者都不下发单元的大字段
    // files/contract/acceptance/avoid，避免每帧放大。
    summary.roleRun = detail ? detailRoleRun(session.roleRun) : compactRoleRun(session.roleRun);
  }
  if (detail) summary.messages = session.messages.map(strip);
  return summary;
}

/**
 * 列表/Board 帧裁剪：运行中的条目全部保留，已结束的按结束时间保留最近
 * MAX_ENDED_IN_SUMMARY 条；failed 条目无条件保留（失败通知和 TaskRail 的
 * running→终态切换不能因为裁剪丢失）。
 *
 * 不能按数组追加顺序取尾部：先启动、后结束的长任务在数组头部，终态那一帧
 * 会被误裁，前端观察不到它结束。endedAt 缺失时回退到数组位置（越靠后越新）。
 * 数组顺序保持不变；无需裁剪时直接复用原数组，避免每次广播都复制。
 */
function capEndedInSummary<T extends { status: string; endedAt?: string }>(items: T[]): T[] {
  let ended = 0;
  for (const item of items) if (item.status !== "running") ended += 1;
  if (ended <= MAX_ENDED_IN_SUMMARY) return items;
  const endedAtMs = (item: T): number | undefined => {
    const value = typeof item.endedAt === "string" ? Date.parse(item.endedAt) : Number.NaN;
    return Number.isFinite(value) ? value : undefined;
  };
  const recent = new Set<T>();
  items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.status !== "running")
    .sort((a, b) => {
      const aAt = endedAtMs(a.item);
      const bAt = endedAtMs(b.item);
      // 有结束时间的按时间倒序（相同时间按位置，后出现的更新），并且统一排在
      // 缺失结束时间的条目前面；缺失的之间按位置回退。这样比较关系可传递，
      // 不会把刚结束的条目误当成最旧。
      if (aAt !== undefined && bAt !== undefined) return bAt - aAt || b.index - a.index;
      if (aAt !== undefined) return -1;
      if (bAt !== undefined) return 1;
      return b.index - a.index;
    })
    .slice(0, MAX_ENDED_IN_SUMMARY)
    .forEach(({ item }) => recent.add(item));
  return items.filter((item) =>
    item.status === "running" || item.status === "failed" || recent.has(item));
}

/** 详情帧用的 roleRun：issues / 自述保留全文，但不下发单元的大字段。 */
function detailRoleRun(roleRun: RoleRunState): RoleRunState {
  return {
    ...roleRun,
    units: roleRun.units.map((item) => ({
      index: item.index,
      title: item.title,
      phase: item.phase,
      round: item.round,
      ...(item.verdict !== undefined ? { verdict: item.verdict } : {}),
      ...(item.issues !== undefined ? { issues: item.issues } : {}),
      ...(item.executorSummary !== undefined ? { executorSummary: item.executorSummary } : {}),
    })),
  };
}

/** 列表帧用的 roleRun：单元只保留展示字段，长文本裁到 200 字。 */
function compactRoleRun(roleRun: RoleRunState): RoleRunState {
  return {
    ...roleRun,
    units: roleRun.units.map((item) => ({
      index: item.index,
      title: item.title,
      phase: item.phase,
      round: item.round,
      ...(item.verdict !== undefined ? { verdict: item.verdict } : {}),
      ...(item.issues !== undefined ? { issues: clip(item.issues, 200) } : {}),
      ...(item.executorSummary !== undefined
        ? { executorSummary: clip(item.executorSummary, 200) }
        : {}),
    })),
  };
}

function strip(item: TranscriptItem): TranscriptItem {
  return {
    id: item.id,
    role: item.role,
    text: item.text,
    toolName: item.toolName,
    toolUseId: item.toolUseId,
    images: item.images,
    partial: item.partial,
    kind: item.kind,
    at: item.at,
    usage: item.usage,
    model: item.model,
    effort: item.effort,
    speaker: item.speaker,
    discussion: item.discussion,
    roleRun: item.roleRun,
    // 主模型评审的阶段/工具需要下发给前端；否则评审行只能显示默认阶段。
    review: item.review,
    // sdkUuid/forkPoint 是服务端内部指针，不下发；只告诉前端能否回滚/分叉。
    rewindable: Boolean(item.sdkUuid && item.forkPoint),
  };
}

/** 回滚过滤：只保留在切点之前就开始的子 agent/后台任务；没有切点时全部丢弃。 */
function startedBeforeCut(startedAt: string | undefined, cutAt: string | undefined): boolean {
  if (!cutAt || typeof startedAt !== "string" || !startedAt) return false;
  const started = Date.parse(startedAt);
  const cut = Date.parse(cutAt);
  if (!Number.isFinite(started) || !Number.isFinite(cut)) return startedAt < cutAt;
  return started < cut;
}

/** 还没被 agent 取走、固定在记录末尾的排队用户消息。 */
function isQueuedUser(item: TranscriptItem | undefined): boolean {
  return Boolean(item && item.role === "user" && item.queued === true);
}

/** 最后一条用户消息的 id；用来确定讨论主题。 */
function lastUserMessageId(messages: ReadonlyArray<TranscriptItem>): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const item = messages[index];
    if (item?.role === "user") return item.id;
  }
  return undefined;
}

function summarizeInput(text: string, images: ImageRef[] | undefined): string {
  const summary = clip(text, 160);
  if (summary) return summary;
  return images && images.length > 0 ? `[图片 ×${images.length}]` : "图片";
}

function requireNonEmpty(value: unknown, message: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(message);
  return value.trim();
}
