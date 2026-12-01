import assert from "node:assert/strict";
import test from "node:test";
import {
  formatSessionUsage,
  formatUsageCost,
  sameSessionUsage,
  sessionUsageById,
  sessionUsageTitle,
  usageTokenTotal,
} from "./session-usage";
import type { SessionUsage, UsageReport, UsageTotals } from "./api-usage";

function totals(overrides: Partial<UsageTotals> = {}): UsageTotals {
  return { calls: 1, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...overrides };
}

function usage(overrides: Partial<SessionUsage> = {}): SessionUsage {
  return {
    id: "s1",
    title: "会话",
    projectId: "p1",
    totals: totals(),
    cost: 0,
    ...overrides,
  };
}

test("累计 token：普通输入、缓存读写和输出全部计入", () => {
  assert.equal(
    usageTokenTotal({ calls: 2, input: 100, output: 50, cacheRead: 1000, cacheWrite: 200 }),
    1350,
  );
  assert.equal(usageTokenTotal({ calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }), 0);
});

test("成本格式：零值不显示，小额保留 4 位，大额保留 2 位", () => {
  assert.equal(formatUsageCost(0), "");
  assert.equal(formatUsageCost(-1), "");
  assert.equal(formatUsageCost(Number.NaN), "");
  assert.equal(formatUsageCost(0.00004), "<$0.0001");
  assert.equal(formatUsageCost(0.0123), "$0.0123");
  assert.equal(formatUsageCost(0.9999), "$0.9999");
  assert.equal(formatUsageCost(1.2345), "$1.23");
});

test("行尾标签：token 总量 + 成本；没有成本时只显示 token", () => {
  assert.equal(formatSessionUsage(undefined), "");
  assert.equal(formatSessionUsage(usage()), "");
  assert.equal(
    formatSessionUsage(usage({ totals: totals({ input: 1200, output: 300 }), cost: 0.0123 })),
    "1.5k tokens · $0.0123",
  );
  assert.equal(
    formatSessionUsage(usage({ totals: totals({ input: 1200 }) })),
    "1.2k tokens",
  );
});

test("悬停明细带四项拆分、调用次数和成本", () => {
  const title = sessionUsageTitle(usage({
    totals: { calls: 3, input: 1000, output: 200, cacheRead: 300, cacheWrite: 40 },
    cost: 0.5,
  }));
  assert.match(title, /累计 1,540 tokens/);
  assert.match(title, /输入 1,000/);
  assert.match(title, /输出 200/);
  assert.match(title, /缓存读取 300/);
  assert.match(title, /缓存写入 40/);
  assert.match(title, /调用 3 次/);
  assert.match(title, /成本 \$0\.5000/);
});

test("按会话建索引后可以按 id 查询", () => {
  const report: UsageReport = {
    totals: totals(),
    cost: 0,
    byProvider: [],
    bySession: [usage({ id: "a" }), usage({ id: "b" })],
  };
  const index = sessionUsageById(report);
  assert.equal(index.get("a")?.id, "a");
  assert.equal(index.get("b")?.id, "b");
  assert.equal(index.get("missing"), undefined);
});

test("用量内容一致时判定相同，任意一个字段变化都判定不同", () => {
  const base = sessionUsageById({
    totals: totals(),
    cost: 0,
    byProvider: [],
    bySession: [usage({ id: "a", cost: 0.01 })],
  });
  const same = sessionUsageById({
    totals: totals(),
    cost: 0,
    byProvider: [],
    bySession: [usage({ id: "a", cost: 0.01 })],
  });
  assert.equal(sameSessionUsage(base, same), true);

  for (const changed of [
    usage({ id: "a", cost: 0.02 }),
    usage({ id: "a", totals: totals({ input: 1 }), cost: 0.01 }),
    usage({ id: "a", totals: totals({ output: 1 }), cost: 0.01 }),
    usage({ id: "a", totals: totals({ cacheRead: 1 }), cost: 0.01 }),
    usage({ id: "a", totals: totals({ cacheWrite: 1 }), cost: 0.01 }),
    usage({ id: "a", totals: totals({ calls: 2 }), cost: 0.01 }),
  ]) {
    const next = sessionUsageById({ totals: totals(), cost: 0, byProvider: [], bySession: [changed] });
    assert.equal(sameSessionUsage(base, next), false);
  }

  const missing = sessionUsageById({ totals: totals(), cost: 0, byProvider: [], bySession: [] });
  assert.equal(sameSessionUsage(base, missing), false);
});
