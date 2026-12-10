import type { ProjectHeadStatus } from "./api-git";

/** 顶栏主分支状态的改动计数；旧服务端没有这三个字段。 */
export type GitChangeCounts = Pick<ProjectHeadStatus, "added" | "modified" | "deleted">;

export interface GitChangeSegment {
  key: "added" | "modified" | "deleted";
  text: string;
}

/**
 * 仿 posh-git 的改动摘要：`+新增 ~修改 -删除`，三项固定顺序，零也保留，
 * 和 posh-git 的 `+0 ~1 -0` 一致。未跟踪文件由服务端算进「新增」。
 *
 * 旧服务端没有分类计数时返回 null，调用方退回原来的 `*` 标记。
 */
export function gitChangeSegments(head: GitChangeCounts): GitChangeSegment[] | null {
  if (head.added === undefined || head.modified === undefined || head.deleted === undefined) {
    return null;
  }
  return [
    { key: "added", text: `+${head.added}` },
    { key: "modified", text: `~${head.modified}` },
    { key: "deleted", text: `-${head.deleted}` },
  ];
}

/**
 * 顶栏主分支状态的悬停说明。可见部分刻意只保留命令行提示符那样的
 * 「分支名 + 标记」，完整信息放在这里，避免顶栏被文字占满。
 */
export function gitHeadTitle(head: ProjectHeadStatus): string {
  const parts = [head.branch];
  if (head.dirty > 0) {
    const segments = gitChangeSegments(head);
    const counts = segments?.length ? `（${segments.map((item) => item.text).join(" ")}）` : "";
    parts.push(`工作区有 ${head.dirty} 个未提交改动${counts}`);
  } else {
    parts.push("工作区干净");
  }
  const upstream = head.upstream ?? "上游分支";
  if (head.ahead) parts.push(`领先 ${upstream} ${head.ahead} 个提交`);
  if (head.behind) parts.push(`落后 ${upstream} ${head.behind} 个提交`);
  // branch.ab 只在有上游时出现；两个计数都缺失说明这个分支没有跟踪远端。
  if (head.ahead === null && head.behind === null) parts.push("没有上游分支");
  return parts.join(" · ");
}
