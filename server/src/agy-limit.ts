/**
 * agy 调用的全局并发上限。
 *
 * agy CLI 每次调用都会带起语言服务等一整套子进程，并行会话、prl-role、
 * 讨论发言、标题总结同时跑时会叠出很多套。这里按「正在进行的 agy 轮次/调用」
 * 计数，超过上限就在队列里等，避免瞬间拉起过多运行时。
 *
 * 上限默认 4，可用环境变量 QUBIUS_AGY_MAX_CONCURRENT 覆盖（1..64）；只限制
 * 正在进行的调用，空闲的持久会话进程不占名额。
 */
export const DEFAULT_AGY_MAX_CONCURRENT = 4;
const MAX_AGY_MAX_CONCURRENT = 64;

export function agyMaxConcurrent(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.QUBIUS_AGY_MAX_CONCURRENT?.trim();
  if (!raw) return DEFAULT_AGY_MAX_CONCURRENT;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) return DEFAULT_AGY_MAX_CONCURRENT;
  return Math.min(parsed, MAX_AGY_MAX_CONCURRENT);
}

interface Waiter {
  signal: AbortSignal;
  resolve: (release: (() => void) | undefined) => void;
  onAbort: () => void;
}

let active = 0;
const queue: Waiter[] = [];

function releaseOnce(): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    active = Math.max(0, active - 1);
    wake();
  };
}

function wake(): void {
  const limit = agyMaxConcurrent();
  while (queue.length > 0 && active < limit) {
    const waiter = queue.shift()!;
    waiter.signal.removeEventListener("abort", waiter.onAbort);
    if (waiter.signal.aborted) {
      waiter.resolve(undefined);
      continue;
    }
    active += 1;
    waiter.resolve(releaseOnce());
  }
}

/**
 * 占用一个 agy 调用名额，返回释放函数；等待期间 signal 中止时返回 undefined。
 * 调用方必须在 finally 里释放。
 */
export async function acquireAgySlot(
  signal: AbortSignal,
): Promise<(() => void) | undefined> {
  if (signal.aborted) return undefined;
  const limit = agyMaxConcurrent();
  if (active < limit) {
    active += 1;
    return releaseOnce();
  }
  return new Promise((resolve) => {
    const waiter: Waiter = {
      signal,
      resolve,
      onAbort: () => {
        const index = queue.indexOf(waiter);
        if (index >= 0) queue.splice(index, 1);
        resolve(undefined);
      },
    };
    signal.addEventListener("abort", waiter.onAbort, { once: true });
    queue.push(waiter);
  });
}
