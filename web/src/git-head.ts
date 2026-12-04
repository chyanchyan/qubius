import type { ProjectHeadStatus } from "./api-git";

/**
 * 顶栏主分支状态的悬停说明。可见部分刻意只保留命令行提示符那样的
 * 「分支名 + 标记」，完整信息放在这里，避免顶栏被文字占满。
 */
export function gitHeadTitle(head: ProjectHeadStatus): string {
  const parts = [head.branch];
  parts.push(head.dirty > 0 ? `工作区有 ${head.dirty} 个未提交改动` : "工作区干净");
  const upstream = head.upstream ?? "上游分支";
  if (head.ahead) parts.push(`领先 ${upstream} ${head.ahead} 个提交`);
  if (head.behind) parts.push(`落后 ${upstream} ${head.behind} 个提交`);
  // branch.ab 只在有上游时出现；两个计数都缺失说明这个分支没有跟踪远端。
  if (head.ahead === null && head.behind === null) parts.push("没有上游分支");
  return parts.join(" · ");
}
