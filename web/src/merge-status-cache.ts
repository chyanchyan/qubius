import type { MergeStatus, ProjectHeadStatus } from "./api-git";

/**
 * 分支灯 / 主检出状态的客户端缓存：进入项目或项目列表时先用上一次结果
 * 立即渲染，再在后台重新拉取（stale-while-revalidate）。数据只读，更新时
 * 整体替换对象，不修改缓存里的旧值。
 */
const mergeStatusCache = new Map<string, MergeStatus>();
const headStatusCache = new Map<string, ProjectHeadStatus | null>();

function remember<T>(cache: Map<string, T>, key: string, value: T): void {
  cache.set(key, value);
  if (cache.size > 100) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

export function getCachedMergeStatus(projectId: string): MergeStatus | null {
  return mergeStatusCache.get(projectId) ?? null;
}

export function setCachedMergeStatus(projectId: string, status: MergeStatus): void {
  remember(mergeStatusCache, projectId, status);
}

export function getCachedHeadStatus(projectId: string): ProjectHeadStatus | null | undefined {
  return headStatusCache.get(projectId);
}

export function setCachedHeadStatus(projectId: string, status: ProjectHeadStatus | null): void {
  remember(headStatusCache, projectId, status);
}

/** 测试用：清空缓存。 */
export function clearMergeStatusCache(): void {
  mergeStatusCache.clear();
  headStatusCache.clear();
}
