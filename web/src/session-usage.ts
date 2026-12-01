import type { SessionUsage, UsageReport, UsageTotals } from "./api-usage";
import { formatCompactTokens, groupDigits, safeTokenCount } from "./format";

/**
 * 会话条目行尾的累计用量。
 *
 * 数据来自 `/api/usage` 的 bySession：服务端按会话汇总所有带 usage 的
 * assistant 条目，并按当前接口价格折算成本。这里只做展示，不重新计算。
 */

/** 累计 token 总量：普通输入 + 缓存读取 + 缓存写入 + 输出。 */
export function usageTokenTotal(totals: UsageTotals): number {
  return safeTokenCount(totals.input)
    + safeTokenCount(totals.output)
    + safeTokenCount(totals.cacheRead)
    + safeTokenCount(totals.cacheWrite);
}

/**
 * 行尾成本：不足 1 美元保留 4 位，避免小额成本被舍成 $0；1 美元以上保留 2 位。
 * 正值但小于最小可显示精度时标成「<$0.0001」，不假装是 0。没有成本返回空串。
 */
export function formatUsageCost(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "";
  if (value < 0.0001) return "<$0.0001";
  return value < 1 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`;
}

/** 行尾标签：`12.3k tokens · $0.0123`；没有成本（未配置价格）时只显示 token。 */
export function formatSessionUsage(usage: SessionUsage | undefined): string {
  if (!usage) return "";
  const tokens = usageTokenTotal(usage.totals);
  if (tokens <= 0) return "";
  const label = `${formatCompactTokens(tokens)} tokens`;
  const cost = formatUsageCost(usage.cost);
  return cost ? `${label} · ${cost}` : label;
}

/** 悬停明细：总量、四项拆分、调用次数和成本。 */
export function sessionUsageTitle(usage: SessionUsage): string {
  const totals = usage.totals;
  const breakdown = [
    `输入 ${groupDigits(safeTokenCount(totals.input))}`,
    `输出 ${groupDigits(safeTokenCount(totals.output))}`,
    `缓存读取 ${groupDigits(safeTokenCount(totals.cacheRead))}`,
    `缓存写入 ${groupDigits(safeTokenCount(totals.cacheWrite))}`,
  ].join("、");
  const calls = Number.isFinite(totals.calls) && totals.calls > 0
    ? ` · 调用 ${groupDigits(totals.calls)} 次`
    : "";
  const cost = formatUsageCost(usage.cost);
  return `累计 ${groupDigits(usageTokenTotal(totals))} tokens（${breakdown}）${calls}${cost ? ` · 成本 ${cost}` : ""}`;
}

/** 把报告按会话 id 建索引，供列表行直接查。 */
export function sessionUsageById(report: UsageReport): Map<string, SessionUsage> {
  return new Map(report.bySession.map((usage) => [usage.id, usage]));
}

/**
 * 比较两份会话用量索引：内容一致时返回 true，调用方可以复用旧 Map，
 * 避免定时刷新让整个列表无意义地重渲染。
 */
export function sameSessionUsage(
  left: ReadonlyMap<string, SessionUsage>,
  right: ReadonlyMap<string, SessionUsage>,
): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const [id, usage] of left) {
    const other = right.get(id);
    if (!other) return false;
    if (usage.cost !== other.cost) return false;
    const a = usage.totals;
    const b = other.totals;
    if (
      a.calls !== b.calls
      || a.input !== b.input
      || a.output !== b.output
      || a.cacheRead !== b.cacheRead
      || a.cacheWrite !== b.cacheWrite
    ) {
      return false;
    }
  }
  return true;
}
