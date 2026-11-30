import assert from "node:assert/strict";
import test from "node:test";
import { createOfflineTimer, nextStreamStatus } from "./useEventStream";

test("连接打开后进入 live", () => {
  assert.equal(nextStreamStatus("connecting", "open"), "live");
  assert.equal(nextStreamStatus("reconnecting", "open"), "live");
});

test("连接出错进入重连中，离线后重复错误保持离线", () => {
  assert.equal(nextStreamStatus("connecting", "error"), "reconnecting");
  assert.equal(nextStreamStatus("live", "error"), "reconnecting");
  assert.equal(nextStreamStatus("reconnecting", "error"), "reconnecting");
  assert.equal(nextStreamStatus("offline", "error"), "offline");
});

test("错误累计到离线计时器后进入 offline；手动重连回到 connecting", () => {
  /* 浏览器放弃重连（CLOSED）也会启动同一个离线计时器：502 持续时
     详情页最终仍显示已断开，而不是永远「正在重连」。 */
  assert.equal(nextStreamStatus("reconnecting", "fatal"), "offline");
  assert.equal(nextStreamStatus("connecting", "fatal"), "offline");
  assert.equal(nextStreamStatus("live", "fatal"), "offline");
  assert.equal(nextStreamStatus("offline", "retry"), "connecting");
  assert.equal(nextStreamStatus("live", "start"), "connecting");
});

/* ---------------- 离线计时器（hook 的断线提示 glue） ---------------- */

interface FakeTimer {
  id: number;
  ms: number;
  cleared: boolean;
  fired: boolean;
  fn: () => void;
}

function fakeTimers() {
  const timers: FakeTimer[] = [];
  let nextId = 1;
  return {
    timers,
    setTimer(callback: () => void, ms: number): number {
      const timer: FakeTimer = {
        id: nextId,
        ms,
        cleared: false,
        fired: false,
        fn: () => {
          timer.fired = true;
          callback();
        },
      };
      nextId += 1;
      timers.push(timer);
      return timer.id;
    },
    clearTimer(id: number) {
      const timer = timers.find((item) => item.id === id);
      if (timer) timer.cleared = true;
    },
    active(): FakeTimer[] {
      return timers.filter((timer) => !timer.cleared && !timer.fired);
    },
  };
}

test("离线计时器重复 arm 只启动一次，到期触发一次", () => {
  const clocks = fakeTimers();
  let expired = 0;
  const timer = createOfflineTimer({
    afterMs: 10_000,
    onExpire: () => {
      expired += 1;
    },
    setTimer: clocks.setTimer,
    clearTimer: clocks.clearTimer,
  });

  timer.arm();
  timer.arm();
  assert.equal(clocks.active().length, 1, "重复 arm 不应叠加计时器");
  assert.equal(clocks.active()[0].ms, 10_000, "应使用配置的离线时长");

  clocks.active()[0].fn();
  assert.equal(expired, 1);

  /* 到期后可以开始新一轮（例如重连再次失败）。 */
  timer.arm();
  assert.equal(clocks.active().length, 1);
});

test("离线计时器 clear 后取消计时，随后可重新 arm", () => {
  const clocks = fakeTimers();
  let expired = 0;
  const timer = createOfflineTimer({
    afterMs: 5_000,
    onExpire: () => {
      expired += 1;
    },
    setTimer: clocks.setTimer,
    clearTimer: clocks.clearTimer,
  });

  timer.arm();
  const first = clocks.active()[0];
  timer.clear();
  assert.equal(first.cleared, true);
  assert.equal(clocks.active().length, 0);
  assert.equal(expired, 0);

  timer.arm();
  assert.equal(clocks.active().length, 1);
  clocks.active()[0].fn();
  assert.equal(expired, 1);
});
