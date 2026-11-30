/**
 * 主模型评审的展示文案：普通动作评审、prl 的单元评审和集成评审共用一份
 * 摘要 / 结论逻辑，对话记录、折叠分组和导出一致使用。
 */

import type { Transcript } from "./api";
import { isPrimaryConsultTool } from "./tool-summary";

type ReviewMeta = NonNullable<Transcript["review"]>;

/** 轮次缺失或小于 1 时一律按第 1 轮，避免出现「第 0 轮」。 */
function normalizedRound(meta: ReviewMeta): number {
  return meta.round !== undefined && meta.round >= 1 ? meta.round : 1;
}

/**
 * 节点评审（有单元或集成）：prl 主模型协作，不是执行前后的动作评审。
 *
 * 向前兼容：服务端给失败的集成评审补 `integration` 之前，历史记录可能只有
 * `toolName: consult_primary` + `round` + `failed`。这种情况（且没有单元）
 * 也按集成评审呈现，避免退化成「执行后 · consult_primary」。
 */
export function isConsultReview(meta: ReviewMeta): boolean {
  if (meta.unit || meta.integration) return true;
  return meta.failed === true
    && meta.round !== undefined
    && isPrimaryConsultTool(meta.toolName ?? "");
}

/** 折叠摘要：节点评审给出单元/集成和轮次，普通动作评审保留执行前/后的语义。 */
export function reviewSummary(meta: ReviewMeta): string {
  let summary: string;
  if (meta.unit) {
    // 单元优先：即便同时带了 integration，也按单元评审展示。
    // 历史/异常数据可能缺 title，按空串处理，避免整行渲染中断。
    const title = (meta.unit.title ?? "").trim();
    summary = `单元 ${meta.unit.index}${title ? ` · ${title}` : ""} · 第 ${normalizedRound(meta)} 轮`;
  } else if (isConsultReview(meta)) {
    summary = `集成评审 · 第 ${normalizedRound(meta)} 轮`;
  } else {
    const phase = meta.phase === "after" ? "执行后" : "执行前";
    summary = meta.toolName ? `${phase} · ${meta.toolName}` : phase;
  }
  // 失败不只用红色标记，摘要文本里也写出来，导出文件同样可读。
  return meta.failed ? `${summary} · 失败` : summary;
}

/** 评审结论的中文标签；没有结论（普通动作评审）时返回 undefined。 */
export function reviewVerdictLabel(meta: ReviewMeta): string | undefined {
  switch (meta.verdict) {
    case "pass":
      return "通过";
    case "changes":
      return "需修改";
    case "unknown":
      return "未识别";
    default:
      return undefined;
  }
}

/** 结论徽标的色调；没有结论时返回 undefined。 */
export function reviewVerdictTone(
  meta: ReviewMeta,
): "pass" | "changes" | "unknown" | undefined {
  return meta.verdict;
}
