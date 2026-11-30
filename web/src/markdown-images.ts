/** 图片源的加载策略：直接显示 / 用户点击后加载 / 拒绝。 */
export type ImageSrcKind = "inline" | "external" | "blocked";

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
/* 浏览器解析 URL 时会吞掉制表符/换行，含控制字符的源一律不认。 */
const CONTROL = /[\u0000-\u001f\u007f]/;
/*
 * 自动加载的同源图片只放行这个路由（服务端唯一提供图片的接口，见
 * server/src/http.ts 的 /api/sessions/:id/images/:image）。其它同源路径
 * 可能是不会结束的 SSE（例如注入的 ![](/api/events)），几张就能占满
 * HTTP/1.1 的 6 条连接，因此一律改成点击加载。
 */
const SAFE_SAME_ORIGIN_IMAGE = /^\/api\/sessions\/[^/?#]+\/images\/[^/?#]+(?:[?#].*)?$/;

/**
 * 把 Markdown 里的图片源分类：
 * - inline：内联图片，或命中会话图片路由的同源地址，打开即可安全显示。
 * - external：外部 http(s)，以及其它同源相对路径；需要用户点击后才发起请求，
 *   避免提示词注入借图片 URL 自动外传数据或占满连接。
 * - blocked：其它协议（javascript:、非图片 data: 等），根本不渲染。
 *
 * 纯函数，不依赖 DOM。
 */
export function classifyImageSrc(src: string): ImageSrcKind {
  if (typeof src !== "string") return "blocked";
  const value = src.trim();
  if (!value || CONTROL.test(value)) return "blocked";
  /* 浏览器对 http(s) 等特殊 scheme 会把 \ 当作 /，因此 /\host、\\host 等
     写法实际是外部地址。允许的相对形式都不含反斜杠，一律拒绝。 */
  if (value.includes("\\")) return "blocked";
  /* 协议相对地址先于「/x 相对路径」判断：//host 是外部资源。 */
  if (value.startsWith("//")) return "external";
  if (/^https?:\/\//i.test(value)) return "external";
  if (/^data:image\//i.test(value)) return "inline";
  if (/^blob:/i.test(value)) return "inline";
  /* 其它任何带 scheme 的写法（javascript:、data:text/html、ftp: ...）都拒绝。 */
  if (SCHEME.test(value)) return "blocked";
  /* 剩下的按相对路径处理：只有已知安全的会话图片路由直接加载，其余点击加载。 */
  return SAFE_SAME_ORIGIN_IMAGE.test(value) ? "inline" : "external";
}
