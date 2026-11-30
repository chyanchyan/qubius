import { request, type ProviderKind } from "./api";

export const SCHEDULE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ScheduleEffort = (typeof SCHEDULE_EFFORTS)[number];

/** 一次运行记录：成功、失败，或因上一次会话仍在运行而跳过。 */
export interface ScheduleRun {
  at: string;
  ok: boolean;
  skipped?: boolean;
  sessionId?: string;
  error?: string;
}

/** 一次到点运行会用固定 prompt 新建一个对话，所以每条日程都有独立目录。 */
export interface Schedule {
  id: string;
  projectId: string;
  prompt: string;
  providerId: string;
  model: string;
  effort: ScheduleEffort;
  /** 固定间隔模式；cron 存在时不生效。 */
  intervalMinutes?: number;
  /** 5 段 cron 表达式，优先于 intervalMinutes。 */
  cron?: string;
  /** IANA 时区或 local。 */
  cronTimezone?: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  nextRunAt: string;
  lastRunAt?: string;
  lastError?: string;
  lastSessionId?: string;
  history?: ScheduleRun[];
  skipIfRunning?: boolean;
  consecutiveFailures?: number;
  autoPauseAfter?: number;
  pausedReason?: string;
  /** 开启后可用 /api/hooks/schedules/<webhookToken> 触发一次运行。 */
  webhookEnabled?: boolean;
  /** 32 字节随机 hex；关闭 webhook 后保留。 */
  webhookToken?: string;
  /** 触发时是否把请求体附在 prompt 后面。 */
  webhookIncludePayload?: boolean;
}

export interface ScheduleProvider {
  id: string;
  name: string;
  kind: ProviderKind;
  models: string[];
}

export interface ScheduleSettings {
  providers: ScheduleProvider[];
  effort: ScheduleEffort;
}

export interface CreateScheduleInput {
  prompt: string;
  providerId: string;
  model: string;
  effort: ScheduleEffort;
  intervalMinutes?: number;
  cron?: string;
  cronTimezone?: string;
  skipIfRunning?: boolean;
  autoPauseAfter?: number;
}

export interface SchedulePatch {
  enabled?: boolean;
  intervalMinutes?: number;
  prompt?: string;
  /** null 表示清掉 cron、切回固定间隔。 */
  cron?: string | null;
  cronTimezone?: string;
  skipIfRunning?: boolean;
  autoPauseAfter?: number;
  webhookEnabled?: boolean;
  webhookIncludePayload?: boolean;
  /** 传 true 生成新的 webhook token，旧 URL 立即失效。 */
  rotateWebhookToken?: boolean;
}

const ACTION_TIMEOUT_MS = 180_000;

/** 列表响应里带服务器自身 IANA 时区；旧服务端没有该字段时前端按浏览器时区降级。 */
export interface ScheduleList {
  schedules: Schedule[];
  timeZone?: string;
}

export function getSchedules(projectId: string, signal?: AbortSignal): Promise<ScheduleList> {
  return request<ScheduleList>(`/api/projects/${projectId}/schedules`, undefined, signal);
}

export function createSchedule(
  projectId: string,
  body: CreateScheduleInput,
  signal?: AbortSignal,
): Promise<{ schedule: Schedule }> {
  return request<{ schedule: Schedule }>(
    `/api/projects/${projectId}/schedules`,
    { method: "POST", body: JSON.stringify(body) },
    signal,
  );
}

export function updateSchedule(
  projectId: string,
  scheduleId: string,
  patch: SchedulePatch,
  signal?: AbortSignal,
): Promise<{ schedule: Schedule }> {
  return request<{ schedule: Schedule }>(
    `/api/projects/${projectId}/schedules/${scheduleId}`,
    { method: "PATCH", body: JSON.stringify(patch) },
    signal,
  );
}

export function deleteSchedule(
  projectId: string,
  scheduleId: string,
  signal?: AbortSignal,
): Promise<{ ok: true }> {
  return request<{ ok: true }>(`/api/projects/${projectId}/schedules/${scheduleId}`, { method: "DELETE" }, signal);
}

export function runSchedule(
  projectId: string,
  scheduleId: string,
  signal?: AbortSignal,
): Promise<{ ok: true; sessionId?: string }> {
  return request<{ ok: true; sessionId?: string }>(
    `/api/projects/${projectId}/schedules/${scheduleId}/run`,
    { method: "POST", body: "{}" },
    signal,
    ACTION_TIMEOUT_MS,
  );
}

export function getScheduleSettings(signal?: AbortSignal): Promise<ScheduleSettings> {
  return request<ScheduleSettings>("/api/settings", undefined, signal);
}
