import type { Phase, Session } from "./api";
import { sessionRowTime } from "./overview-search";

/**
 * 总览页的分组方式与分组逻辑（纯函数）。
 * 状态分组沿用原来的四组；项目分组按项目列表顺序；时间分组按最近活动时间分桶。
 */

export type OverviewGroupBy = "status" | "project" | "time";

export interface OverviewGroupOption {
  value: OverviewGroupBy;
  label: string;
  hint: string;
}

export const OVERVIEW_GROUP_OPTIONS: readonly OverviewGroupOption[] = [
  { value: "status", label: "按状态", hint: "待配置/等待确认、进行中/排队、失败/已停止、最近完成" },
  { value: "project", label: "按项目", hint: "按对话所属项目分组" },
  { value: "time", label: "按时间", hint: "按最近活动时间：今天、近 7 天、近 30 天、更早" },
];

export interface OverviewGroup {
  /** 全局唯一且稳定的分组键，用于折叠状态；包含分组方式前缀。 */
  key: string;
  title: string;
  items: Session[];
}

const GROUP_BY_KEY = "qubius:overview-group-by";

/** 只认 project / time，其余（含缺失、损坏值）回到默认的状态分组。 */
export function parseOverviewGroupBy(raw: string | null): OverviewGroupBy {
  return raw === "project" || raw === "time" ? raw : "status";
}

/** localStorage 不可用（隐私模式等）时退回默认分组。 */
export function readOverviewGroupBy(): OverviewGroupBy {
  try {
    return parseOverviewGroupBy(window.localStorage.getItem(GROUP_BY_KEY));
  } catch {
    return "status";
  }
}

export function saveOverviewGroupBy(value: OverviewGroupBy): void {
  try {
    window.localStorage.setItem(GROUP_BY_KEY, value);
  } catch {
    // 忽略存储失败；本次会话内选择仍然生效。
  }
}

interface StatusGroupDef {
  key: string;
  title: string;
  phases: readonly Phase[];
}

const STATUS_GROUPS: readonly StatusGroupDef[] = [
  { key: "status:attention", title: "待配置 / 等待确认", phases: ["setup", "needs_input"] },
  { key: "status:active", title: "进行中 / 排队", phases: ["running", "queued"] },
  { key: "status:failed", title: "失败 / 已停止", phases: ["failed", "stopped"] },
  { key: "status:completed", title: "最近完成", phases: ["completed"] },
];

const DAY_MS = 24 * 60 * 60 * 1000;

interface TimeGroupDef {
  key: string;
  title: string;
}

const TIME_GROUPS: readonly TimeGroupDef[] = [
  { key: "time:today", title: "今天" },
  { key: "time:week", title: "近 7 天" },
  { key: "time:month", title: "近 30 天" },
  { key: "time:older", title: "更早" },
];

function startOfLocalDay(ms: number): number {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function timeBucket(session: Session, now: number, todayStart: number): number {
  const time = Date.parse(sessionRowTime(session));
  if (!Number.isFinite(time)) return TIME_GROUPS.length - 1;
  if (time >= todayStart) return 0;
  const age = now - time;
  if (age < 7 * DAY_MS) return 1;
  if (age < 30 * DAY_MS) return 2;
  return TIME_GROUPS.length - 1;
}

export interface OverviewGroupingContext {
  /** 项目 id → 展示名；缺失时退回项目 id。 */
  projectNames?: ReadonlyMap<string, string>;
  /** 项目列表顺序；未列出的项目排在后面按名称排序。 */
  projectOrder?: readonly string[];
  /** 当前时间（毫秒），用于时间分组；默认 Date.now()。 */
  now?: number;
}

export function buildOverviewGroups(
  sessions: readonly Session[],
  by: OverviewGroupBy,
  context: OverviewGroupingContext = {},
): OverviewGroup[] {
  if (sessions.length === 0) return [];

  if (by === "project") {
    const names = context.projectNames ?? new Map<string, string>();
    const order = new Map<string, number>();
    (context.projectOrder ?? []).forEach((id, index) => {
      if (!order.has(id)) order.set(id, index);
    });
    const buckets = new Map<string, Session[]>();
    for (const session of sessions) {
      const list = buckets.get(session.projectId);
      if (list) list.push(session);
      else buckets.set(session.projectId, [session]);
    }
    const entries = [...buckets.entries()].map(([id, items]) => ({
      id,
      title: names.get(id) ?? id,
      items,
    }));
    entries.sort((a, b) => {
      const orderA = order.get(a.id);
      const orderB = order.get(b.id);
      if (orderA !== undefined || orderB !== undefined) {
        if (orderA === undefined) return 1;
        if (orderB === undefined) return -1;
        if (orderA !== orderB) return orderA - orderB;
      }
      return a.title.localeCompare(b.title, "zh-Hans-CN") || a.id.localeCompare(b.id);
    });
    return entries.map((entry) => ({
      key: `project:${entry.id}`,
      title: entry.title,
      items: entry.items,
    }));
  }

  if (by === "time") {
    const now = context.now ?? Date.now();
    const todayStart = startOfLocalDay(now);
    const buckets: Session[][] = TIME_GROUPS.map(() => []);
    for (const session of sessions) {
      buckets[timeBucket(session, now, todayStart)]!.push(session);
    }
    return TIME_GROUPS
      .map((def, index) => ({ key: def.key, title: def.title, items: buckets[index]! }))
      .filter((group) => group.items.length > 0);
  }

  return STATUS_GROUPS
    .map((def) => ({
      key: def.key,
      title: def.title,
      items: sessions.filter((session) => def.phases.includes(session.phase)),
    }))
    .filter((group) => group.items.length > 0);
}
