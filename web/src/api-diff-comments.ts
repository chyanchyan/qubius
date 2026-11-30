import { request } from "./api";

/** 评论锚定在 diff 的哪一侧：旧文件（删除行）或新文件（新增/上下文行）。 */
export type DiffCommentSide = "old" | "new";

/** 评论所在的 diff 分段。同一文件可能同时出现在已暂存和未暂存两段里。 */
export type DiffCommentSection = "已暂存" | "未暂存" | "未跟踪";

const SECTIONS: ReadonlySet<DiffCommentSection> = new Set(["已暂存", "未暂存", "未跟踪"]);

/** 一条 diff 行级评论；与服务端 `diff-comments.ts` 的存储结构一致。 */
export interface DiffComment {
  id: string;
  /** 文件名，和 `diff --git a/x b/x` 里的显示名一致。 */
  file: string;
  /**
   * 评论所属分段。服务端目前会丢弃未知字段，所以前端在浏览器本地按评论 id
   * 记录分段（见 rememberDiffCommentSection），旧评论没有这个字段时降级匹配。
   */
  section?: DiffCommentSection;
  side: DiffCommentSide;
  /** 文件内行号（side 对应的 old/new 行号）。 */
  line: number;
  text: string;
  resolved: boolean;
  createdAt: string;
  updatedAt: string;
}

/** 新建评论的请求体；section 随请求发给服务端，旧服务端会忽略。 */
export interface DiffCommentInput {
  file: string;
  section?: DiffCommentSection;
  side: DiffCommentSide;
  line: number;
  text: string;
}

/** 更新评论：只改文字或解决状态。 */
export interface DiffCommentPatch {
  text?: string;
  resolved?: boolean;
}

function commentsPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/diff-comments`;
}

/*
 * 分段只影响客户端把评论挂到哪一段，服务端评论存储不认识这个字段。用浏览器
 * 本地按会话+评论 id 记住它：刷新后同一浏览器仍能正确匹配；换浏览器或旧评论
 * 没有记录时由 diff-review 的匹配函数降级为“第一处匹配”。
 */
const SECTION_STORAGE_PREFIX = "qubius.diff-comment-sections:";

function sectionStorageKey(sessionId: string): string {
  return `${SECTION_STORAGE_PREFIX}${sessionId}`;
}

/** localStorage 在隐私模式或被禁用时访问会抛错，统一当作不可用。 */
function sectionStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function readSectionMap(sessionId: string): Record<string, DiffCommentSection> {
  const store = sectionStorage();
  if (!store) return {};
  try {
    const raw = store.getItem(sectionStorageKey(sessionId));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const map: Record<string, DiffCommentSection> = {};
    for (const [id, section] of Object.entries(parsed)) {
      if (typeof section === "string" && SECTIONS.has(section as DiffCommentSection)) {
        map[id] = section as DiffCommentSection;
      }
    }
    return map;
  } catch {
    return {};
  }
}

function writeSectionMap(sessionId: string, map: Record<string, DiffCommentSection>): void {
  const store = sectionStorage();
  if (!store) return;
  try {
    store.setItem(sectionStorageKey(sessionId), JSON.stringify(map));
  } catch {
    // 存储配额满或被禁用时只是失去分段记忆，不影响评论本身。
  }
}

/** 记住某条评论属于哪一段；新建评论成功后调用。 */
export function rememberDiffCommentSection(
  sessionId: string,
  commentId: string,
  section: DiffCommentSection,
): void {
  const map = readSectionMap(sessionId);
  map[commentId] = section;
  writeSectionMap(sessionId, map);
}

/** 删除评论或清空会话时同步清掉本地分段记录。 */
export function forgetDiffCommentSection(sessionId: string, commentId?: string): void {
  const store = sectionStorage();
  if (!store) return;
  if (commentId === undefined) {
    try {
      store.removeItem(sectionStorageKey(sessionId));
    } catch {
      // 忽略存储异常。
    }
    return;
  }
  const map = readSectionMap(sessionId);
  if (!(commentId in map)) return;
  delete map[commentId];
  writeSectionMap(sessionId, map);
}

function attachSections(sessionId: string, comments: DiffComment[]): DiffComment[] {
  const map = readSectionMap(sessionId);
  return comments.map((comment) => (
    comment.section || !map[comment.id] ? comment : { ...comment, section: map[comment.id] }
  ));
}

/** 读取会话的全部行级评论（包括已解决的）。 */
export async function getDiffComments(
  sessionId: string,
  signal?: AbortSignal,
): Promise<{ comments: DiffComment[] }> {
  const data = await request<{ comments: DiffComment[] }>(
    commentsPath(sessionId),
    undefined,
    signal,
  );
  return { comments: attachSections(sessionId, data.comments ?? []) };
}

/** 在指定文件/侧/行上新建一条评论。 */
export async function createDiffComment(
  sessionId: string,
  body: DiffCommentInput,
  signal?: AbortSignal,
): Promise<{ comment: DiffComment }> {
  const data = await request<{ comment: DiffComment }>(
    commentsPath(sessionId),
    { method: "POST", body: JSON.stringify(body) },
    signal,
  );
  if (!body.section) return data;
  rememberDiffCommentSection(sessionId, data.comment.id, body.section);
  // 服务端响应不带 section（未知字段会被丢弃），这里补回方便当前会话直接渲染。
  return { comment: { ...data.comment, section: body.section } };
}

/** 修改评论文字或标记为已解决/重新打开。 */
export async function updateDiffComment(
  sessionId: string,
  commentId: string,
  body: DiffCommentPatch,
  signal?: AbortSignal,
): Promise<{ comment: DiffComment }> {
  const data = await request<{ comment: DiffComment }>(
    `${commentsPath(sessionId)}/${encodeURIComponent(commentId)}`,
    { method: "PATCH", body: JSON.stringify(body) },
    signal,
  );
  const section = readSectionMap(sessionId)[commentId];
  return { comment: section ? { ...data.comment, section } : data.comment };
}

/** 删除一条评论。 */
export async function deleteDiffComment(
  sessionId: string,
  commentId: string,
  signal?: AbortSignal,
): Promise<{ ok: true }> {
  const data = await request<{ ok: true }>(
    `${commentsPath(sessionId)}/${encodeURIComponent(commentId)}`,
    { method: "DELETE" },
    signal,
  );
  forgetDiffCommentSection(sessionId, commentId);
  return data;
}

/** 清空会话的全部评论。 */
export async function clearDiffComments(
  sessionId: string,
  signal?: AbortSignal,
): Promise<{ ok: true }> {
  const data = await request<{ ok: true }>(commentsPath(sessionId), { method: "DELETE" }, signal);
  forgetDiffCommentSection(sessionId);
  return data;
}
