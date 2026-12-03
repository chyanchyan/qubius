import assert from "node:assert/strict";
import test from "node:test";
import {
  PULL_REFRESH_MAX,
  PULL_REFRESH_THRESHOLD,
  pullAxis,
  pullDistance,
  shouldTriggerRefresh,
  supportsPullToRefresh,
} from "./pull-to-refresh";

test("位移换算：负值/非法值归零，按阻尼缩放并封顶", () => {
  assert.equal(pullDistance(-30), 0);
  assert.equal(pullDistance(Number.NaN), 0);
  assert.equal(pullDistance(0), 0);
  assert.equal(pullDistance(100), 70);
  assert.equal(pullDistance(10_000), PULL_REFRESH_MAX);
  assert.ok(pullDistance(120) < pullDistance(240));
});

test("松手判定：达到阈值才刷新", () => {
  assert.equal(shouldTriggerRefresh(PULL_REFRESH_THRESHOLD - 0.1), false);
  assert.equal(shouldTriggerRefresh(PULL_REFRESH_THRESHOLD), true);
});

test("方向判定：死区内继续观察，向下为主才接管", () => {
  assert.equal(pullAxis(3, 5), "pending");
  assert.equal(pullAxis(0, 20), "pull");
  assert.equal(pullAxis(12, 12), "pull");
  assert.equal(pullAxis(0, -20), "none", "向上是正常滚动");
  assert.equal(pullAxis(30, 10), "none", "横向留给翻页/列表手势");
});

test("只有主指针是触摸时才启用下拉刷新", () => {
  /* Node 里没有 window：视作桌面，保留顶栏按钮。 */
  assert.equal(supportsPullToRefresh(), false);

  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { matchMedia: (query: string) => ({ matches: query === "(pointer: coarse)" }) },
  });
  try {
    assert.equal(supportsPullToRefresh(), true);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "window", descriptor);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
