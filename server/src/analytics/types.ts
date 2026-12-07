/**
 * 会话分析事件模型。
 *
 * 写入 PostgreSQL 时，这里的顶层字段对应单列（便于按时间/模型/接口聚合），
 * `detail` 整体写进 jsonb，存放 prompt 正文、工具输入输出、子 agent 明细等
 * 不适合单独建列的细节。新增字段时优先放 detail，只有确定要频繁过滤/聚合
 * 才提升为列并同步更新表结构。
 */
export type AnalyticsEventType = "prompt" | "model_call" | "tool_call" | "turn" | "session";

/** 顶栏连接状态：disabled 未配置，connecting 建立连接，ok 正常，degraded 有积压/丢弃，error 失败。 */
export type AnalyticsState = "disabled" | "connecting" | "ok" | "degraded" | "error";

export interface AnalyticsEvent {
  /** 确定性事件 id；同一原始消息/工具 id 只应写入一次，用于 ON CONFLICT 幂等。 */
  eventId: string;
  /** 事件发生时间（ISO 8601，UTC）。不等同于入库时间。 */
  createdAt: string;
  /** primary / secondary；由 AnalyticsService 统一填充，埋点方可以省略。 */
  instance?: string;
  /** 机器标识（config.yaml machineId / QUBIUS_MACHINE_ID / os.hostname()）；由 AnalyticsService 统一填充。 */
  machine?: string;
  eventType: AnalyticsEventType;
  sessionId: string;
  projectId?: string;
  turnId?: string;
  /** 子 agent 的 taskId / agentId；主线程没有。 */
  subagentId?: string;
  /** 本轮工作流：normal / prl / ser / plan / swarm / discuss / prl-role。 */
  workflow?: string;
  providerId?: string;
  providerName?: string;
  model?: string;
  effort?: string;
  /** primary / executor / subagent / planner / reviewer / consultant / discussant / role / title。 */
  role?: string;
  status?: "ok" | "error" | "stopped";
  toolName?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** 单次调用耗时；无法可靠测量时省略，不要写 0。 */
  durationMs?: number;
  /** 首个输出增量相对调用开始的耗时；非流式调用省略。 */
  ttftMs?: number;
  /** prompt 完整长度（字符）；正文截断后放 detail。 */
  promptChars?: number;
  /** 其余细节，写入 jsonb；服务端会递归清除 NUL 字符并截断超长文本。 */
  detail?: Record<string, unknown>;
}

/** 埋点只依赖这个最小接口，测试和未配置场景可以用 no-op 实现。 */
export interface AnalyticsRecorder {
  record(event: AnalyticsEvent): void;
}

export interface AnalyticsStatus {
  state: AnalyticsState;
  configured: boolean;
  /** 脱敏后的目标：host:port/database，不含用户名密码。 */
  target?: string;
  queued: number;
  dropped: number;
  written: number;
  lastWriteAt?: string;
  lastProbeAt?: string;
  /** 已脱敏并截断的错误摘要。 */
  lastError?: string;
}

/** 后端写入接口；当前只有 PostgreSQL，保留抽象方便以后加 ClickHouse。 */
export interface AnalyticsSink {
  /** 批量写入；失败时由 service 决定重试或丢弃。 */
  write(events: AnalyticsEvent[]): Promise<void>;
  /** 轻量探活：连接 + 表存在性。不能因为探活成功就清掉写入错误。 */
  probe(): Promise<void>;
  close(): Promise<void>;
}

export interface PostgresTestResult {
  ok: boolean;
  detail: string;
  target?: string;
  serverVersion?: string;
  tableExists?: boolean;
  canCreate?: boolean;
}

/** HTTP 和 index.ts 使用的完整服务接口。 */
export interface AnalyticsServiceLike extends AnalyticsRecorder {
  readonly status: AnalyticsStatus;
  /** 设置页保存后热切换；undefined/null 表示停止记录并回到 no-op。 */
  reconfigure(url: string | undefined): Promise<void>;
  flush(timeoutMs?: number): Promise<void>;
  close(timeoutMs?: number): Promise<void>;
  /**
   * 测试候选 DSN；不传时测试当前已保存的配置。
   * `restoreFrom` 是解析密码占位符 `***` 时使用的旧 DSN，默认当前活动连接。
   */
  testConnection(url?: string, restoreFrom?: string): Promise<PostgresTestResult>;
}
