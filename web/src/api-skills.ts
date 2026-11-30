import { request } from "./api";

export type SkillDomainKind = "user" | "project" | "plugin";

export interface SkillDomain {
  id: string;
  kind: SkillDomainKind;
  label: string;
  projectId?: string;
  /** SKILL.md 所在目录。 */
  path: string;
  /** 能否在本页新建/编辑；插件技能只读。 */
  writable: boolean;
  /** 目录是否已经存在；可写域即使不存在也能新建。 */
  available: boolean;
}

export interface SkillSummary {
  /** `<域 id>/<技能目录名>`，列表和请求都用它定位。 */
  id: string;
  domain: string;
  dir: string;
  name: string;
  description: string;
  /** SDK 过滤列表里的名字；插件技能是 `plugin:skill`。 */
  sdkName: string;
  path: string;
  enabled: boolean;
  writable: boolean;
  plugin?: string;
  bytes: number;
  updatedAt?: string;
}

export interface SkillList {
  domains: SkillDomain[];
  skills: SkillSummary[];
}

export interface SkillDetail {
  skill: SkillSummary;
  content: string;
}

function skillUrl(domain: string, dir: string): string {
  // 域 id 里可能有 `:`（project:xxx），必须编码成单个路径段。
  return `/api/skills/${encodeURIComponent(domain)}/${encodeURIComponent(dir)}`;
}

export function getSkills(signal?: AbortSignal): Promise<SkillList> {
  return request("/api/skills", undefined, signal);
}

export function getSkill(domain: string, dir: string, signal?: AbortSignal): Promise<SkillDetail> {
  return request(skillUrl(domain, dir), undefined, signal);
}

export interface SaveSkillOptions {
  /**
   * 打开/读取详情时看到的 updatedAt。带上它保存时，服务端发现文件已被其它
   * 会话修改会返回 409，避免静默覆盖；覆盖保存时省略该字段。
   */
  expectedUpdatedAt?: string;
  signal?: AbortSignal;
}

export function saveSkill(
  domain: string,
  dir: string,
  content: string,
  options: SaveSkillOptions = {},
): Promise<{ skill: SkillSummary }> {
  const body: { content: string; expectedUpdatedAt?: string } = { content };
  if (options.expectedUpdatedAt) body.expectedUpdatedAt = options.expectedUpdatedAt;
  return request(skillUrl(domain, dir), {
    method: "PUT",
    body: JSON.stringify(body),
  }, options.signal);
}

/** 保存技能时的版本冲突：服务端在 expectedUpdatedAt 不一致时返回 409。 */
export function isSkillConflict(reason: unknown): boolean {
  return typeof reason === "object"
    && reason !== null
    && (reason as { status?: unknown }).status === 409;
}

export interface SkillSaveRequest {
  /** false 表示当前状态下不允许普通保存（必须显式覆盖）。 */
  allowed: boolean;
  /** 普通保存携带的乐观锁基线；覆盖保存省略。 */
  expectedUpdatedAt?: string;
}

/**
 * 决定一次保存请求怎么带版本基线。
 *
 * - 已处于冲突提示中：普通保存一律拦截，避免刷新详情后误把基线当成最新版本
 *   从而绕过“覆盖保存”的显式确认；
 * - 用户点“覆盖保存”：省略 expectedUpdatedAt，无条件写入；
 * - 正常保存：始终使用编辑器实际加载/确认过的基线（详情里的 updatedAt），
 *   不用列表里可能过期的 skill.updatedAt。
 */
export function skillSaveRequest(
  baseUpdatedAt: string | undefined,
  options: { force?: boolean; conflict?: boolean } = {},
): SkillSaveRequest {
  if (options.force) return { allowed: true };
  if (options.conflict) return { allowed: false };
  return baseUpdatedAt
    ? { allowed: true, expectedUpdatedAt: baseUpdatedAt }
    : { allowed: true };
}

export function createSkill(
  domain: string,
  name: string,
  content: string,
  signal?: AbortSignal,
): Promise<{ skill: SkillSummary }> {
  return request("/api/skills", {
    method: "POST",
    body: JSON.stringify({ domain, name, content }),
  }, signal);
}

export function setSkillEnabled(
  domain: string,
  dir: string,
  enabled: boolean,
  signal?: AbortSignal,
): Promise<{ skill: SkillSummary }> {
  return request(skillUrl(domain, dir), {
    method: "PATCH",
    body: JSON.stringify({ enabled }),
  }, signal);
}
