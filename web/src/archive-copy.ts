import type { Session } from "./api";

/** 归档动作的用户可见措辞：服务端没配置归档目录时实际是永久删除。 */
export interface ArchiveWording {
  /** 服务端是否配置了归档目录。状态未知时按未开启处理，避免把删除说成归档。 */
  enabled: boolean;
  /** 单个动作的动词：归档 / 删除。 */
  verb: "归档" | "删除";
  /** 进行时：归档中 / 删除中。 */
  busy: "归档中" | "删除中";
  /** 全部动作：全部归档 / 全部删除。 */
  all: "全部归档" | "全部删除";
  /** 完成提示：已归档 / 已删除。 */
  done: "已归档" | "已删除";
  /** 确认框标题：归档对话 / 永久删除对话。 */
  title: "归档对话" | "永久删除对话";
}

export function archiveWording(enabled: boolean | null | undefined): ArchiveWording {
  const on = enabled === true;
  return {
    enabled: on,
    verb: on ? "归档" : "删除",
    busy: on ? "归档中" : "删除中",
    all: on ? "全部归档" : "全部删除",
    done: on ? "已归档" : "已删除",
    title: on ? "归档对话" : "永久删除对话",
  };
}

/**
 * 删除确认里说明会从 SSD 删除什么。归档只保留对话记录、图片和 transcript：
 * worktree / 分支 / isolated 目录不会进归档，恢复时从当前 HEAD 重建。
 */
export function deleteDetail(
  session: Pick<Session, "git" | "isolated">,
  archiveEnabled: boolean,
): string {
  const kept = archiveEnabled ? "，归档里会保留对话记录、图片和 transcript" : "";
  if (session.isolated) {
    return `会话记录、图片和这次对话自己的目录会从 SSD 删除${kept}`;
  }
  if (session.git) {
    return `会话记录、图片、git worktree 和分支会从 SSD 删除${kept}`;
  }
  return `会话记录和图片会从 SSD 删除${kept}`;
}

/** 批量确认里的总述。 */
export function archiveBulkDetail(archiveEnabled: boolean): string {
  return archiveEnabled
    ? "每个对话的记录、图片，以及它自己的目录或 git worktree 和分支都会从 SSD 删除，归档里会保留对话记录、图片和 transcript。"
    : "每个对话的记录、图片，以及它自己的目录或 git worktree 和分支都会从 SSD 永久删除，无法恢复。";
}

/** 所有归档/删除确认框统一追加的恢复说明：开启归档与未开启两种情况都说清楚。 */
export function archiveRestoreNote(archiveEnabled: boolean): string {
  return archiveEnabled
    ? "服务端已开启归档，可从项目页的归档面板恢复对话上下文。"
    : "服务端未开启归档，删除后永久丢失、无法恢复。";
}
