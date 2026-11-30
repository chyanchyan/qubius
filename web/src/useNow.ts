import { useEffect, useState } from "react";

/** 定时更新的当前时间，用于相对时间和确认倒计时；页面隐藏时不更新。 */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === "visible") setNow(Date.now());
    };
    // 间隔变化（例如进入规划时切到每秒）要立刻对齐一次，否则会沿用切换前
    // 可能已经过时几十秒的值。
    tick();
    const timer = window.setInterval(tick, intervalMs);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [intervalMs]);

  return now;
}
