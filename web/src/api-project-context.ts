import { request } from "./api";

/** 与服务端 ProjectContextRecord 保持一致；没保存过时 updatedAt 是空串。 */
export interface ProjectContext {
  text: string;
  resources: string[];
  updatedAt: string;
}

export const PROJECT_CONTEXT_LIMITS = { text: 20000, resources: 20, resource: 500 } as const;

function contextUrl(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/context`;
}

/** 每行一条资料：trim、去空、去重，和服务端的规整规则保持一致。 */
export function parseResources(input: string): string[] {
  const seen: string[] = [];
  for (const line of input.split("\n")) {
    const value = line.trim();
    if (value && !seen.includes(value)) seen.push(value);
  }
  return seen;
}

/** 和服务端一样按字符计长（而不是 UTF-16 单元），否则带 emoji 的内容会被前端误拦。 */
function charLength(value: string): number {
  return Array.from(value).length;
}

/**
 * 超限时返回具体原因，没超返回空串。服务端同样会 400，这里只是提前给出可读的提示，
 * 并让保存动作自己校验负载，不只依赖按钮置灰。
 */
export function projectContextLimitError(payload: {
  text: string;
  resources: string[];
}): string {
  if (charLength(payload.text.trim()) > PROJECT_CONTEXT_LIMITS.text) {
    return `上下文超出 ${PROJECT_CONTEXT_LIMITS.text} 字，请先删减。`;
  }
  if (payload.resources.length > PROJECT_CONTEXT_LIMITS.resources) {
    return `资料最多 ${PROJECT_CONTEXT_LIMITS.resources} 条，当前 ${payload.resources.length} 条。`;
  }
  if (payload.resources.some((item) => charLength(item) > PROJECT_CONTEXT_LIMITS.resource)) {
    return `有资料超出 ${PROJECT_CONTEXT_LIMITS.resource} 字，请检查是不是整段文字写进了资料一栏。`;
  }
  return "";
}

/**
 * 能否执行保存/清空。PUT 是整体替换，所以必须先成功读到当前内容：
 * 加载失败后表单是空的，直接保存会把服务端已存的上下文和资料覆盖掉，没有备份可恢复。
 */
export function canReplaceProjectContext(state: {
  loaded: boolean;
  busy: boolean;
  overLimit?: boolean;
}): boolean {
  return state.loaded && !state.busy && !state.overLimit;
}

export function getProjectContext(
  projectId: string,
  signal?: AbortSignal,
): Promise<{ context: ProjectContext }> {
  return request(contextUrl(projectId), undefined, signal);
}

/** 整体替换；text 和 resources 都为空表示清除这个项目的上下文。 */
export function saveProjectContext(
  projectId: string,
  body: { text: string; resources: string[] },
  signal?: AbortSignal,
): Promise<{ context: ProjectContext }> {
  return request(contextUrl(projectId), { method: "PUT", body: JSON.stringify(body) }, signal);
}
