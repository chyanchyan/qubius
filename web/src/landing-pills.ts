import type { SessionLandingStatus } from "./api-git";

/**
 * Diff 栏的落地状态胶囊。四步是独立的：工作区可能又有未提交改动，同时之前
 * 的提交已经合入、推送、部署。null 表示无法判断，直接隐藏对应胶囊，不能
 * 当成 false 显示「未完成」。
 */
export type LandingPillState = "done" | "pending" | "attention" | "muted";

export interface LandingPill {
  key: "commit" | "merge" | "push" | "deploy";
  label: string;
  state: LandingPillState;
  title: string;
}

const shortSha = (sha?: string): string => (sha ? sha.slice(0, 7) : "");

export function landingPills(status: SessionLandingStatus | null | undefined): LandingPill[] {
  if (!status || !status.git || !status.branch) return [];
  const pills: LandingPill[] = [];

  if (status.dirty === true) {
    pills.push({
      key: "commit",
      label: "未提交",
      state: "attention",
      title: "工作区还有未提交的改动（含未跟踪文件）",
    });
  } else if (status.untouched === true) {
    pills.push({
      key: "commit",
      label: "无改动",
      state: "muted",
      title: "分支创建后没有提交过代码，当前工作区也没有改动",
    });
  } else if (status.dirty === false) {
    pills.push({
      key: "commit",
      label: "已提交",
      state: "done",
      title: "当前工作区的改动都已提交到会话分支",
    });
  }

  // 分支没有任何提交时，合入/推送/部署检查的都是创建点，没有信息量。
  if (status.untouched === true) return pills;

  const base = status.base || "main";
  if (status.merged !== null) {
    pills.push(status.merged
      ? { key: "merge", label: "已合入", state: "done", title: `已合入 ${base}` }
      : { key: "merge", label: "未合入", state: "pending", title: `还没有合入 ${base}` });
  }

  if (status.originBase) {
    pills.push(status.pushed
      ? { key: "push", label: "已推送", state: "done", title: `已推送到 ${status.originBase}` }
      : { key: "push", label: "未推送", state: "pending", title: `还没有推送到 ${status.originBase}` });
  }

  if (status.deployed !== null) {
    const head = shortSha(status.deployedHead);
    pills.push(status.deployed
      ? {
        key: "deploy",
        label: "已部署",
        state: "done",
        title: head ? `主实例正在运行的构建（${head}）已包含这条分支` : "主实例正在运行的构建已包含这条分支",
      }
      : {
        key: "deploy",
        label: "未部署",
        state: "pending",
        title: head ? `主实例正在运行的构建（${head}）不包含这条分支` : "主实例正在运行的构建不包含这条分支",
      });
  }

  return pills;
}
