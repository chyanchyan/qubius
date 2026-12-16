import type { Phase } from "../api";

/** 会话阶段对应的圆点色调，和 styles.css 里的 `.dot[data-tone]` 一一对应。 */
export function toneForPhase(phase: Phase): string {
  if (phase === "completed") return "ok";
  if (phase === "failed") return "bad";
  if (phase === "stopped") return "stop";
  if (phase === "running") return "run";
  if (phase === "needs_input" || phase === "setup") return "wait";
  return "queue";
}

/**
 * 会话行的阶段标记：本轮完成显示绿色对勾，其余是状态圆点。
 * 看板会话列表和总览共用，灯的颜色与动效保持一致。
 */
export function PhaseMark({ phase }: { phase: Phase }) {
  if (phase === "completed") {
    return (
      <svg className="phase-check" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
        <path d="M2.4 6.4 4.9 8.9 9.6 3.3" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  return <i className="dot" data-tone={toneForPhase(phase)} />;
}
