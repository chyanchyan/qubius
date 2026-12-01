import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { AnalyticsStatusView } from "./api";
import {
  AnalyticsBadgeView,
  resolveAnalyticsBadge,
  startAnalyticsPolling,
} from "./header-icons";

/*
 * 顶栏分析图标的展示层：不跑副作用，直接静态渲染。
 * 锁定 data-state（决定颜色/动画）和 aria-label（悬停提示与读屏文案）。
 */

function status(over: Partial<AnalyticsStatusView>): AnalyticsStatusView {
  return {
    state: "disabled",
    configured: false,
    queued: 0,
    dropped: 0,
    written: 0,
    ...over,
  };
}

function render(over: Partial<AnalyticsStatusView>, failed = false): string {
  return renderToStaticMarkup(
    <AnalyticsBadgeView status={status(over)} failed={failed} onClick={() => {}} />,
  );
}

test("未配置时也常显灰色 disabled 状态和说明", () => {
  const html = render({ state: "disabled", configured: false });
  assert.match(html, /class="analytics-badge"/);
  assert.match(html, /data-state="disabled"/);
  assert.match(html, /data-configured="false"/);
  // 图标本身仍然渲染。
  assert.match(html, /<svg/);
  assert.match(html, /aria-label="[^"]*未启用/);
  assert.match(html, /未配置连接串/);
});

test("ok 状态渲染绿色态的 data-state 和正常标签", () => {
  const html = render({
    state: "ok",
    configured: true,
    target: "db.example:5432/qubius",
    written: 12,
  });
  assert.match(html, /data-state="ok"/);
  assert.match(html, /data-configured="true"/);
  assert.match(html, /aria-label="[^"]*正常/);
  assert.match(html, /目标 db\.example:5432\/qubius/);
  assert.match(html, /已写入 12/);
});

test("error 状态渲染红色态，并带上最后错误", () => {
  const html = render({
    state: "error",
    configured: true,
    dropped: 3,
    lastError: "连接被拒绝",
  });
  assert.match(html, /data-state="error"/);
  assert.match(html, /aria-label="[^"]*异常/);
  assert.match(html, /最后错误：连接被拒绝/);
  assert.match(html, /丢弃 3/);
});

test("degraded 状态渲染琥珀降级态", () => {
  const html = render({ state: "degraded", configured: true, dropped: 2 });
  assert.match(html, /data-state="degraded"/);
  assert.match(html, /aria-label="[^"]*降级/);
  assert.match(html, /丢弃 2/);
});

test("connecting 状态渲染琥珀连接中态", () => {
  const html = render({ state: "connecting", configured: true });
  assert.match(html, /data-state="connecting"/);
  assert.match(html, /aria-label="[^"]*连接中/);
});

test("状态读取失败时覆盖为 error，仍然渲染图标", () => {
  const html = render({ state: "ok", configured: true, written: 5 }, true);
  assert.match(html, /data-state="error"/);
  assert.match(html, /aria-label="[^"]*状态读取失败/);
  // 图标不会因为失败而消失。
  assert.match(html, /<svg/);
});

test("首个响应前显示灰色 disabled，而不是 connecting", () => {
  const initial = resolveAnalyticsBadge(false, null);
  assert.equal(initial.state, "disabled");
  assert.equal(initial.configured, false);
  // 读取失败但还没有任何响应时改为红色错误态。
  assert.equal(resolveAnalyticsBadge(true, null).state, "error");
  // 已经有响应时，失败只改状态，不清掉已有的目标/计数。
  const previous = status({ state: "ok", configured: true, target: "h:5432/db", written: 9 });
  const failed = resolveAnalyticsBadge(true, previous);
  assert.equal(failed.state, "error");
  assert.equal(failed.target, "h:5432/db");
  assert.equal(failed.written, 9);
});

/*
 * 轮询生命周期：隐藏页面跳过、可见/保存事件立即刷新、卸载中止请求并清理。
 * 依赖全部注入，不依赖真实 DOM 或计时器。
 */
test("轮询：页面隐藏时跳过，回到可见或保存事件立即刷新", async () => {
  let visible = false;
  let loads = 0;
  const seen: AnalyticsStatusView[] = [];
  const hooks: { subscribed?: () => void } = {};
  let unsubscribed = false;
  const dispose = startAnalyticsPolling({
    isVisible: () => visible,
    load: async () => {
      loads += 1;
      return status({ state: "ok", configured: true });
    },
    onStatus: (next) => seen.push(next),
    onError: () => assert.fail("不应走错误分支"),
    subscribe: (refresh) => {
      hooks.subscribed = refresh;
      return () => {
        unsubscribed = true;
      };
    },
    schedule: () => () => {},
  });

  assert.equal(loads, 0, "隐藏时不发请求");
  visible = true;
  assert.ok(hooks.subscribed);
  hooks.subscribed?.();
  // 等 load 的 Promise 落定。
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(loads, 1, "回到可见后立即刷新");
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.state, "ok");

  dispose();
  assert.equal(unsubscribed, true, "卸载时退订事件");
});

test("轮询：定时触发刷新，新一轮中止旧请求，卸载清理定时器", () => {
  const signals: AbortSignal[] = [];
  const hooks: { scheduled?: () => void } = {};
  let cancelSchedule = false;
  const dispose = startAnalyticsPolling({
    isVisible: () => true,
    load: (signal) => {
      signals.push(signal);
      // 永不落定，模拟请求在途。
      return new Promise<AnalyticsStatusView>(() => {});
    },
    onStatus: () => {},
    onError: () => {},
    subscribe: () => () => {},
    schedule: (refresh) => {
      hooks.scheduled = refresh;
      return () => {
        cancelSchedule = true;
      };
    },
  });

  assert.equal(signals.length, 1, "启动时立即拉一次");
  // schedule 注入的是同一个 refresh，这里直接调用它模拟 30 秒定时。
  assert.ok(hooks.scheduled);
  hooks.scheduled?.();
  assert.equal(signals.length, 2, "定时器触发第二次请求");
  assert.equal(signals[0]?.aborted, true, "新请求开始前中止旧请求");

  dispose();
  assert.equal(signals[1]?.aborted, true, "卸载时中止在途请求");
  assert.equal(cancelSchedule, true, "卸载时清理定时器");
});
