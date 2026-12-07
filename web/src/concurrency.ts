/**
 * 有界并发地执行一组异步任务。
 *
 * 批量删除/归档多个会话时，单个会话的冷备复制、worktree 删除大多在等磁盘和
 * 子进程；逐个串行会让总耗时线性叠加（Windows 上尤其明显）。这里允许同时
 * 跑几个，但限制上限，避免一次打开过多文件句柄或同时启动过多 git 进程。
 *
 * 任一任务抛错后不再领取新任务，等在途任务结束后抛出第一个错误；调用方若
 * 希望单项失败不影响其它项，应自己捕获并记录。
 */
export async function forEachConcurrent<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<void>,
): Promise<void> {
  const width = Math.max(1, Math.min(limit, items.length));
  let next = 0;
  let failure: unknown;
  await Promise.all(Array.from({ length: width }, async () => {
    while (failure === undefined && next < items.length) {
      const index = next;
      next += 1;
      try {
        await fn(items[index], index);
      } catch (error) {
        if (failure === undefined) failure = error;
      }
    }
  }));
  if (failure !== undefined) throw failure;
}
