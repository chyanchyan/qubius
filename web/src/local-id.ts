/**
 * 本地临时 id。
 *
 * 局域网 http 入口是非安全上下文，浏览器不提供 `crypto.randomUUID`；
 * 设置页的新配置、乐观消息和会话占位行都需要本地唯一 id，这里统一兜底，
 * 避免在事件处理里抛错（React 会把状态更新器里的异常当渲染错误，整页被
 * 路由错误边界吃掉）。
 */
export function localId(prefix = "local"): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return `${prefix}-${uuid}`;
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
