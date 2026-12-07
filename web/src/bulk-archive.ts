import { deleteSession as apiDeleteSession, getSessions as apiGetSessions, type Session } from "./api";
import { forEachConcurrent } from "./concurrency";
import { isActivePhase } from "./project-activity";

/**
 * 「全部归档 / 批量删除」的后台任务。
 *
 * 以前批量删除是页面内的循环：离开页面组件就卸载，回来后按钮恢复可用，既看不到
 * 进度也无法终止，下一次点击还可能和仍在跑的循环重复删除。这里把任务状态放到
 * 模块级单例里，组件只订阅状态；离开页面再回来仍能看到 `processed / total`、
 * 正在处理的会话和终止按钮，任务本身也不受组件挂载影响。
 *
 * 每个目标删除前都按服务端最新会话列表复查 phase：任务可能在别的页面停留很久，
 * 期间会话完全可能在其它标签页重新运行，不能拿开始时的旧快照直接删。
 */

/** 同时处理的会话数：冷备复制与 worktree 删除大多在等磁盘/子进程，串行太慢。 */
export const BULK_ARCHIVE_CONCURRENCY = 3;
/** 复查用的会话列表缓存时长；批量删除期间至少每 2 秒重新读一次服务端状态。 */
const SESSION_SNAPSHOT_TTL_MS = 2_000;

export type BulkArchiveStatus = "running" | "cancelling" | "done" | "cancelled";

export interface BulkArchiveActive {
  id: string;
  title: string;
}

export interface BulkArchiveState {
  projectId: string;
  /** 任务开始时的归档开关；结果文案按它决定说「归档」还是「删除」。 */
  archiveEnabled: boolean;
  status: BulkArchiveStatus;
  total: number;
  /** 已经有结论的目标数（成功、失败、运行中跳过、已不存在）。 */
  processed: number;
  archived: number;
  failed: readonly string[];
  /** 删除前复查发现正在运行、主动跳过的会话标题。 */
  skippedRunning: readonly string[];
  missing: number;
  /** 正在删除的会话；终止时用来显示还要等几个在途请求。 */
  active: readonly BulkArchiveActive[];
  startedAt: number;
  finishedAt?: number;
}

export interface BulkArchiveResult {
  status: "done" | "cancelled";
  total: number;
  processed: number;
  archived: number;
  failed: string[];
  skippedRunning: string[];
  missing: number;
}

export interface BulkArchiveInput {
  projectId: string;
  archiveEnabled: boolean;
  targets: ReadonlyArray<Pick<Session, "id" | "title">>;
  /** 已经在单个删除等流程里处理中的会话，直接从目标里剔除。 */
  excludedIds?: ReadonlySet<string>;
}

export interface BulkArchiveDeps {
  listSessions(projectId: string): Promise<{ sessions: Session[] }>;
  deleteSession(id: string): Promise<unknown>;
  now(): number;
}

export interface BulkArchiveStore {
  /** 当前任务（含已完成但未关闭的结果），没有任务时为 null。 */
  getState(): BulkArchiveState | null;
  subscribe(listener: () => void): () => void;
  /** 启动任务；已有任务在跑时返回 null。 */
  start(input: BulkArchiveInput): Promise<BulkArchiveResult> | null;
  /** 是否还有任务在跑（含正在终止、等待在途请求结束）。 */
  busy(): boolean;
  /** 停止领取新目标；在途请求会先完成。 */
  cancel(): void;
  /** 关闭已结束任务的结果条；运行中调用无效。 */
  dismiss(): void;
}

export function createBulkArchiveStore(
  overrides: Partial<BulkArchiveDeps> = {},
): BulkArchiveStore {
  const deps: BulkArchiveDeps = {
    listSessions: apiGetSessions,
    deleteSession: apiDeleteSession,
    now: Date.now,
    ...overrides,
  };
  let state: BulkArchiveState | null = null;
  let running = false;
  let cancelRequested = false;
  const listeners = new Set<() => void>();

  function publish(next: BulkArchiveState | null): void {
    state = next;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        // 一个订阅者出错不能挡住其它订阅者更新界面。
        console.error("[bulk-archive] 订阅者处理状态失败:", error);
      }
    }
  }

  function patch(fields: Partial<BulkArchiveState>): void {
    if (!state) return;
    publish({ ...state, ...fields });
  }

  async function execute(
    input: BulkArchiveInput,
    targets: ReadonlyArray<Pick<Session, "id" | "title">>,
  ): Promise<BulkArchiveResult> {
    const failed: string[] = [];
    const skippedRunning: string[] = [];
    let archived = 0;
    let missing = 0;
    let processed = 0;
    let snapshot: Session[] | null = null;
    let snapshotAt = 0;

    /** 服务端最新列表；读取失败时沿用上一份，从未成功读到则返回 null（不跳过任何目标）。 */
    async function latestSessions(): Promise<Session[] | null> {
      if (snapshot && deps.now() - snapshotAt < SESSION_SNAPSHOT_TTL_MS) return snapshot;
      try {
        const result = await deps.listSessions(input.projectId);
        snapshot = result.sessions;
        snapshotAt = deps.now();
      } catch {
        // 服务暂时读不到列表：继续用上一份；彻底没有时交给 DELETE 自己报错。
      }
      return snapshot;
    }

    try {
      await forEachConcurrent(targets, BULK_ARCHIVE_CONCURRENCY, async (target) => {
        if (cancelRequested) return;
        const sessions = await latestSessions();
        if (cancelRequested) return;
        // 任务可能已经运行很久，删除前再按最新状态复查一次 phase / 是否还在。
        if (sessions) {
          const current = sessions.find((item) => item.id === target.id);
          if (!current) {
            missing += 1;
            processed += 1;
            patch({ missing, processed });
            return;
          }
          if (isActivePhase(current.phase)) {
            skippedRunning.push(current.title || target.title);
            processed += 1;
            patch({ skippedRunning: [...skippedRunning], processed });
            return;
          }
        }

        const title = target.title;
        patch({ active: [...(state?.active ?? []), { id: target.id, title }] });
        try {
          await deps.deleteSession(target.id);
          archived += 1;
        } catch {
          failed.push(title);
        } finally {
          processed += 1;
          patch({
            archived,
            failed: [...failed],
            active: (state?.active ?? []).filter((item) => item.id !== target.id),
            processed,
          });
        }
      });
    } catch (error) {
      // 单项错误已在任务内处理；这里只兜底意外错误，任务仍要落定成一个可关闭的结果。
      console.error("[bulk-archive] 批量处理意外失败:", error);
    }

    const status: BulkArchiveResult["status"] = cancelRequested ? "cancelled" : "done";
    patch({
      status,
      archived,
      failed: [...failed],
      skippedRunning: [...skippedRunning],
      missing,
      active: [],
      processed,
      finishedAt: deps.now(),
    });
    return {
      status,
      total: targets.length,
      processed,
      archived,
      failed,
      skippedRunning,
      missing,
    };
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    busy: () => running,
    dismiss() {
      if (running) return;
      if (state) publish(null);
    },
    cancel() {
      if (!running || !state || state.status !== "running") return;
      cancelRequested = true;
      patch({ status: "cancelling" });
    },
    start(input) {
      if (running) return null;
      const excluded = input.excludedIds;
      const targets = excluded
        ? input.targets.filter((target) => !excluded.has(target.id))
        : [...input.targets];
      running = true;
      cancelRequested = false;
      publish({
        projectId: input.projectId,
        archiveEnabled: input.archiveEnabled,
        status: "running",
        total: targets.length,
        processed: 0,
        archived: 0,
        failed: [],
        skippedRunning: [],
        missing: 0,
        active: [],
        startedAt: deps.now(),
      });
      return execute(input, targets).finally(() => {
        running = false;
      });
    },
  };
}

/** 页面共享的单例：任务状态必须活过组件卸载，回到页面时才能接着显示。 */
export const bulkArchive = createBulkArchiveStore();
