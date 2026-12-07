import {
  cancelArchiveBatch as apiCancelArchiveBatch,
  dismissArchiveBatch as apiDismissArchiveBatch,
  getArchiveBatch as apiGetArchiveBatch,
  startArchiveBatch as apiStartArchiveBatch,
  type ArchiveBatchState as BulkArchiveState,
} from "./api";

/**
 * 「全部归档 / 批量删除」任务的浏览器端控制器。
 *
 * 真正的删除在服务端执行（`POST /api/archive/batch`），状态也保存在服务端：
 * 页面整页刷新后，新页面用 `sync()` 读取同一个任务，仍能看到进度、终止或结果。
 * 这里只维护一份镜像状态，运行中定时轮询；组件通过 useSyncExternalStore 订阅。
 */

/** 运行中的轮询间隔；服务端进度按每个会话完成推进，1 秒足够及时。 */
export const BULK_ARCHIVE_POLL_MS = 800;

export type { ArchiveBatchState as BulkArchiveState } from "./api";

export interface BulkArchiveResult {
  status: "done" | "cancelled";
  total: number;
  processed: number;
  archived: number;
  failed: string[];
  skippedRunning: string[];
  missing: number;
}

export interface BulkArchiveStartInput {
  projectId: string;
  targets: ReadonlyArray<{ id: string; title: string }>;
  /** 已经在单个删除等流程里处理中的会话，直接从目标里剔除。 */
  excludedIds?: ReadonlySet<string>;
}

export interface BulkArchiveDeps {
  fetchState(): Promise<BulkArchiveState | null>;
  start(body: { projectId: string; ids: string[] }): Promise<BulkArchiveState>;
  cancel(): Promise<BulkArchiveState | null>;
  dismiss(): Promise<void>;
  pollIntervalMs: number;
}

export interface BulkArchiveStore {
  /** 当前任务（含已完成但未关闭的结果）；服务端没有任务时为 null。 */
  getState(): BulkArchiveState | null;
  subscribe(listener: () => void): () => void;
  /** 启动任务并等到它结束；已有任务在跑时返回 null。 */
  start(input: BulkArchiveStartInput): Promise<BulkArchiveResult | null>;
  /** 是否还有任务在跑（含正在终止、等待在途请求结束）。 */
  busy(): boolean;
  /** 停止领取新目标；在途请求会先完成。 */
  cancel(): Promise<void>;
  /** 关闭已结束任务的结果；运行中调用无效。 */
  dismiss(): Promise<void>;
  /** 读取服务端当前任务；页面挂载/重新可见时调用，刷新后据此恢复。 */
  sync(): Promise<void>;
}

function isBusy(status: BulkArchiveState["status"]): boolean {
  return status === "running" || status === "cancelling";
}

function toResult(state: BulkArchiveState): BulkArchiveResult {
  return {
    status: state.status === "cancelled" ? "cancelled" : "done",
    total: state.total,
    processed: state.processed,
    archived: state.archived,
    failed: [...state.failed],
    skippedRunning: [...state.skippedRunning],
    missing: state.missing,
  };
}

export function createBulkArchiveStore(
  overrides: Partial<BulkArchiveDeps> = {},
): BulkArchiveStore {
  const deps: BulkArchiveDeps = {
    fetchState: async () => (await apiGetArchiveBatch()).batch,
    start: async (body) => (await apiStartArchiveBatch(body)).batch,
    cancel: async () => (await apiCancelArchiveBatch()).batch,
    dismiss: async () => {
      await apiDismissArchiveBatch();
    },
    pollIntervalMs: BULK_ARCHIVE_POLL_MS,
    ...overrides,
  };
  let state: BulkArchiveState | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** 等待任务结束的调用方；jobId 用来避免被旧任务的结果误结算。 */
  let pending: { resolve: (result: BulkArchiveResult | null) => void; jobId?: string } | null = null;
  /** 防止较慢的旧请求覆盖 start/cancel/dismiss 之后的新状态。 */
  let revision = 0;
  const listeners = new Set<() => void>();

  function notify(): void {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        console.error("[bulk-archive] 订阅者处理状态失败:", error);
      }
    }
  }

  function stopPolling(): void {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  }

  function schedulePolling(): void {
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void poll();
    }, deps.pollIntervalMs);
  }

  function settlePending(result: BulkArchiveResult | null): void {
    const current = pending;
    pending = null;
    current?.resolve(result);
  }

  function adopt(input: BulkArchiveState | null): void {
    let next = input;
    // 服务重启等情况下任务已经从服务端消失：用最后一次已知进度落定，避免界面
    // 永远停在运行中、也避免等待中的调用方拿到 null 被误报成「已有任务」。
    if (!next && state && isBusy(state.status)) {
      next = { ...state, status: "cancelled", active: [], finishedAt: new Date().toISOString() };
    }
    state = next;
    notify();
    if (next && isBusy(next.status)) {
      schedulePolling();
      return;
    }
    stopPolling();
    // 旧任务（或还没有拿到新任务 id 时的旧读数）不能用来结算本次启动。
    if (pending?.jobId && next && next.id !== pending.jobId) return;
    settlePending(next ? toResult(next) : null);
  }

  /** 拉一次服务端状态；更晚的 start/cancel/dismiss 已经返回时丢弃这次结果。 */
  async function refresh(): Promise<void> {
    const mine = ++revision;
    let next: BulkArchiveState | null;
    try {
      next = await deps.fetchState();
    } catch {
      // 网络抖动/服务重启：保留当前状态，运行中下一拍继续轮询。
      if (state && isBusy(state.status)) schedulePolling();
      return;
    }
    if (mine !== revision) return;
    adopt(next);
  }

  async function poll(): Promise<void> {
    await refresh();
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    busy: () => state !== null && isBusy(state.status),
    async sync() {
      await refresh();
    },
    async cancel() {
      if (!state || state.status !== "running") return;
      const mine = ++revision;
      try {
        const next = await deps.cancel();
        if (mine === revision && next) adopt(next);
      } catch {
        // 取消失败时继续轮询；服务端仍会推进或按原状态结束。
        if (state && isBusy(state.status)) schedulePolling();
      }
    },
    async dismiss() {
      if (state && isBusy(state.status)) return;
      ++revision;
      try {
        await deps.dismiss();
      } finally {
        adopt(null);
      }
    },
    async start(input) {
      if (state && isBusy(state.status)) return null;
      const excluded = input.excludedIds;
      const ids = input.targets
        .filter((target) => !excluded?.has(target.id))
        .map((target) => target.id);
      if (ids.length === 0) return null;

      const result = new Promise<BulkArchiveResult | null>((resolve) => {
        pending = { resolve };
      });
      const mine = ++revision;
      try {
        const initial = await deps.start({ projectId: input.projectId, ids });
        // 先认领任务 id，再决定是否采用这次响应；这样旧任务的已完成状态不会
        // 被拿来结算本次启动。
        if (pending) pending.jobId = initial.id;
        if (mine === revision) adopt(initial);
        else schedulePolling();
      } catch (error) {
        pending = null;
        // 已有任务在跑（另一个标签页/设备）：拉一次状态接管进度，再返回 null。
        if ((error as { status?: unknown })?.status === 409) {
          void refresh();
          return null;
        }
        throw error;
      }
      return result;
    },
  };
}

/** 页面共享的单例：任务状态必须活过组件卸载和整页刷新。 */
export const bulkArchive = createBulkArchiveStore();
