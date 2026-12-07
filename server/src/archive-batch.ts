import { randomUUID } from "node:crypto";
import { isActivePhase } from "./status.js";
import type { SessionCore } from "./types.js";

/**
 * 服务端的批量归档任务。
 *
 * 以前「全部归档」是浏览器里逐个发 DELETE：页面一刷新，任务和进度就丢了。
 * 现在把执行和状态放到服务端，浏览器只负责启动、轮询和终止；整页刷新后仍能
 * 通过 GET /api/archive/batch 恢复当前进度。
 *
 * 同一实例同时只跑一个批量任务（前端的批量按钮也全局互斥）。任务状态只存在
 * 内存里：服务重启后任务自然中断，浏览器下一次轮询会把它显示为已终止。
 */

/** 同时处理几个会话：冷备复制与 worktree 删除大多在等磁盘/子进程。 */
export const ARCHIVE_BATCH_CONCURRENCY = 3;
/** 一次最多接收多少个目标，避免异常请求占满内存和长时间锁住归档。 */
export const MAX_ARCHIVE_BATCH_IDS = 1_000;

export type ArchiveBatchStatus = "running" | "cancelling" | "done" | "cancelled";

export interface ArchiveBatchActive {
  id: string;
  title: string;
}

export interface ArchiveBatchState {
  id: string;
  projectId: string;
  /** 任务开始时的归档开关；结果文案据此决定说「归档」还是「删除」。 */
  archiveEnabled: boolean;
  status: ArchiveBatchStatus;
  total: number;
  /** 已经有结论的目标数（成功、失败、运行中跳过、已不存在）。 */
  processed: number;
  archived: number;
  failed: string[];
  /** 删除前复查发现正在运行、主动跳过的会话标题。 */
  skippedRunning: string[];
  missing: number;
  /** 正在删除的会话；终止时用来显示还要等几个在途请求。 */
  active: ArchiveBatchActive[];
  startedAt: string;
  finishedAt?: string;
}

interface ArchiveBatchJob {
  state: ArchiveBatchState;
  targets: string[];
  cancelRequested: boolean;
}

export interface ArchiveBatchDeps {
  getSession(id: string): SessionCore | undefined;
  /** 复用单会话删除：归档冷备、worktree/目录清理、store 移除。 */
  deleteSession(id: string): Promise<void>;
  now?: () => Date;
}

export class ArchiveBatchBusyError extends Error {}

function isBusy(status: ArchiveBatchStatus): boolean {
  return status === "running" || status === "cancelling";
}

function snapshot(state: ArchiveBatchState): ArchiveBatchState {
  return {
    ...state,
    failed: [...state.failed],
    skippedRunning: [...state.skippedRunning],
    active: state.active.map((item) => ({ ...item })),
  };
}

export class ArchiveBatchRunner {
  private job: ArchiveBatchJob | null = null;

  constructor(private deps: ArchiveBatchDeps) {}

  /** 当前（或最近一次完成、尚未关闭的）任务。 */
  get(): ArchiveBatchState | null {
    return this.job ? snapshot(this.job.state) : null;
  }

  start(input: {
    projectId: string;
    archiveEnabled: boolean;
    ids: readonly string[];
  }): ArchiveBatchState {
    if (this.job && isBusy(this.job.state.status)) {
      throw new ArchiveBatchBusyError("已有归档任务在进行");
    }
    const now = this.deps.now?.() ?? new Date();
    const state: ArchiveBatchState = {
      id: randomUUID(),
      projectId: input.projectId,
      archiveEnabled: input.archiveEnabled,
      status: "running",
      total: input.ids.length,
      processed: 0,
      archived: 0,
      failed: [],
      skippedRunning: [],
      missing: 0,
      active: [],
      startedAt: now.toISOString(),
    };
    const job: ArchiveBatchJob = { state, targets: [...input.ids], cancelRequested: false };
    this.job = job;
    void this.run(job);
    return snapshot(state);
  }

  /** 停止领取新目标；在途删除会先跑完再落定为 cancelled。 */
  cancel(): ArchiveBatchState | null {
    if (!this.job) return null;
    if (this.job.state.status === "running") {
      this.job.cancelRequested = true;
      this.job.state.status = "cancelling";
    }
    return snapshot(this.job.state);
  }

  /** 关闭已结束任务的结果；运行中不允许关闭。 */
  dismiss(): boolean {
    if (!this.job) return true;
    if (isBusy(this.job.state.status)) return false;
    this.job = null;
    return true;
  }

  private async run(job: ArchiveBatchJob): Promise<void> {
    const { state } = job;
    let next = 0;
    const worker = async (): Promise<void> => {
      while (!job.cancelRequested && next < job.targets.length) {
        const id = job.targets[next];
        next += 1;
        if (job.cancelRequested) return;
        // 任务可能跑很久，删除前以服务端当前状态复查：会话可能已被别的端归档，
        // 或者已经重新开始运行，不能按启动时的快照直接删。
        const session = this.deps.getSession(id);
        if (!session) {
          state.missing += 1;
          state.processed += 1;
          continue;
        }
        if (isActivePhase(session.phase)) {
          state.skippedRunning.push(session.title || id);
          state.processed += 1;
          continue;
        }
        const title = session.title || id;
        state.active.push({ id, title });
        try {
          await this.deps.deleteSession(id);
          state.archived += 1;
        } catch (error) {
          // 检查与删除之间被别的流程删掉：按已不存在处理，不打扰用户。
          if ((error as { status?: unknown })?.status === 404) state.missing += 1;
          else state.failed.push(title);
        } finally {
          state.processed += 1;
          state.active = state.active.filter((item) => item.id !== id);
        }
      }
    };
    const width = Math.min(
      ARCHIVE_BATCH_CONCURRENCY,
      Math.max(1, job.targets.length),
    );
    try {
      await Promise.all(Array.from({ length: width }, worker));
    } catch (error) {
      // 单项错误已在 worker 内处理；这里只防止意外异常把任务永远留在 running。
      console.error("[archive-batch] 批量归档意外失败:", error);
    } finally {
      state.active = [];
      state.status = job.cancelRequested ? "cancelled" : "done";
      state.finishedAt = (this.deps.now?.() ?? new Date()).toISOString();
    }
  }
}
