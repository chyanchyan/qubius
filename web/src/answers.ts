import type { Pending, PendingQuestion } from "./api";

/**
 * 把预设选项和自定义输入合成最终答案。
 * 每个问题以自定义输入为准（用户手写的内容覆盖已选项），没有再退回选项。
 */
export function mergeAnswers(
  questions: PendingQuestion[] | undefined,
  selected: Record<string, string>,
  custom: Record<string, string>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const question of questions ?? []) {
    const key = question.question;
    const typed = (custom[key] ?? "").trim();
    if (typed) result[key] = typed;
    else if (selected[key]) result[key] = selected[key];
  }
  return result;
}

/**
 * 自定义答复输入框按回车时的动作：不是最后一题就跳到下一题，
 * 已经是最后一题（或只有一题）则提交整份回答。
 */
export function enterAction(index: number, total: number): "next" | "submit" {
  return index < total - 1 ? "next" : "submit";
}

/**
 * 输入法正在选词时的回车只用来上屏，不能当作确认。
 * 部分浏览器（如 Safari）的 compositionend 早于 keydown，此时 isComposing 已经
 * 是 false，只能用 keyCode 229 兜底。
 */
export function isImeEnter(isComposing: boolean, keyCode: number): boolean {
  return isComposing || keyCode === 229;
}

/** POST /api/sessions/:id/answer 的请求体。 */
export interface AnswerBody {
  requestId: string;
  behavior: "allow" | "deny";
  answers?: Record<string, string>;
  remember?: boolean;
  /** 用户已展开完整输入后再允许；只有需要展开的确认才携带。 */
  approvedFull?: boolean;
}

/**
 * 按确认类型筛请求字段：问题只带 answers，工具授权只带 remember；
 * 拒绝时不携带答案，避免把界面上残留的选项发给服务端。
 */
export function answerBody(
  pending: Pick<Pending, "requestId" | "kind"> & { requiresExpand?: boolean },
  behavior: "allow" | "deny",
  answers?: Record<string, string>,
  remember?: boolean,
  approvedFull?: boolean,
): AnswerBody {
  return {
    requestId: pending.requestId,
    behavior,
    ...(behavior === "allow" && pending.kind === "question" && answers ? { answers } : {}),
    ...(behavior === "allow" && pending.kind === "permission" && remember ? { remember: true } : {}),
    ...(behavior === "allow" && pending.kind === "permission"
      && pending.requiresExpand === true && approvedFull === true ? { approvedFull: true } : {}),
  };
}
