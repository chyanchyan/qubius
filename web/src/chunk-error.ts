/**
 * 判断懒加载页面报错是不是「发布后旧 chunk 已不存在」。
 *
 * 路由错误边界原先对所有错误都提示「页面资源已更新」，但真正的渲染异常
 * 刷新也解决不了，需要给出不同的文案。各浏览器动态 import 失败的消息不同：
 * Chrome/Firefox 说 dynamically imported module，Safari 说 module script，
 * Vite 预加载 CSS 失败则是 Unable to preload。
 */
const STALE_CHUNK_PATTERN =
  /dynamically imported module|module script failed|unable to preload|importing a module script/i;

export function isStaleChunkError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return STALE_CHUNK_PATTERN.test(message);
}
