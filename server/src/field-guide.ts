/**
 * 共享决策文件（field guide）。
 *
 * prl / swarm 工作流把本轮已经确定的接口、共享文件、踩坑和被否决的方案记在
 * 一份受长度预算的 Markdown 文档里，供后续工作单元、修复轮和集成评审复用，
 * 避免每个执行者从零重复探索或互相覆盖约定。
 *
 * 存储：
 * - 规范来源是会话状态 `WorkflowRun.prl.fieldGuide`（ser / plan 同构），随
 *   会话 JSON 持久化，是唯一需要保证一致性的副本；旧会话没有该字段时按空
 *   文档降级。
 * - 运行时可选地把同一份内容镜像到 `<dataDir>/field-guides/<sessionId>.md`，
 *   只是给人查看的便利副本，写失败不影响工作流。镜像不是规范来源，恢复会
 *   话时不要用它覆盖 `WorkflowRun.prl.fieldGuide`。
 *
 * 长度：整份文档最多 {@link FIELD_GUIDE_MAX_CHARS} 个字符；追加时单条先截到
 * 2000 字符，总长超限从最旧的小节开始丢弃，仍超限再从尾部硬裁，保证返回
 * 值不超过上限。{@link appendFieldGuide} 的规范返回值字段是 `next`，`text`
 * 是同一内容的兼容别名。
 *
 * 错误语义：读取、追加、注入、镜像读写都只做安全降级（返回空串/原值/false），
 * 不抛异常；只有 {@link fieldGuidePath} 因会话 id 会拼进文件路径，遇到路径
 * 穿越和控制字符时抛 Error，由调用方决定是否记录告警。
 */

import fs from "node:fs";
import path from "node:path";

/** 共享决策文档的最大字符数。 */
export const FIELD_GUIDE_MAX_CHARS = 8_000;

/** 单条决策渲染后的最大字符数，超出时保留开头。 */
const MAX_ENTRY_CHARS = 2_000;

/** 注入提示词时使用的标记；已含该标记的提示词不再重复注入。 */
const GUIDE_MARKER = "【共享决策记录】";

/** 因长度上限丢弃旧小节后，在开头留下的说明行。 */
export const FIELD_GUIDE_DROPPED_NOTICE = "（更早的决策已因长度上限移除）";

/** 结构化小节以三个井号加空白开头；四个井号不算小节标题。 */
const SECTION_HEADING = /^###\s/;

/** 路径参数里不允许出现的控制字符（含换行、制表符）。 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export interface FieldGuideEntry {
  /** 单元序号，从 1 开始；缺省时标题单独成节。 */
  unitIndex?: number;
  /** 小节标题，可省略。 */
  title?: string;
  /** 决策内容；空白字符串表示没有可追加的内容。 */
  decision: string;
  /** 受这次决策影响的共享文件。 */
  files?: string[];
  /** 尚未确定、需要后续单元留意的问题。 */
  openQuestions?: string;
}

export interface AppendFieldGuideOptions {
  /** 覆盖总长度上限；非法值回退到 {@link FIELD_GUIDE_MAX_CHARS}。 */
  maxChars?: number;
}

export interface AppendFieldGuideResult {
  /** 规范字段：追加（必要时截断/丢弃）后的完整文本。 */
  next: string;
  /** `next` 的兼容别名，内容完全一致。 */
  text: string;
  /** 本次调用是否发生条目截断、旧小节丢弃或尾部裁剪。 */
  truncated: boolean;
}

export interface FieldGuidePathOptions {
  dataDir: string;
  sessionId: string;
}

/**
 * 从会话状态或字符串里读出共享决策文档。
 *
 * - 不是字符串、对象缺 `fieldGuide`、或内容为空白时返回 ""；
 * - 超过 {@link FIELD_GUIDE_MAX_CHARS} 时按上限裁剪。
 */
export function readFieldGuide(
  value: string | { fieldGuide?: string } | undefined | null,
): string {
  let text: unknown = value;
  if (value !== null && typeof value === "object") {
    text = (value as { fieldGuide?: unknown }).fieldGuide;
  }
  if (typeof text !== "string" || text.trim() === "") return "";
  return text.length > FIELD_GUIDE_MAX_CHARS
    ? text.slice(0, FIELD_GUIDE_MAX_CHARS)
    : text;
}

/**
 * 把一条决策渲染成结构化 Markdown 并追加到文档末尾。
 *
 * 单条超过 {@link MAX_ENTRY_CHARS} 时保留开头并标记 truncated；总长超过
 * 上限时按小节从旧到新丢弃，并在开头留下丢弃说明；仍超限则从尾部硬裁，
 * 保证返回的 `next`（`text` 是其兼容别名）长度不超过上限。空决策文本原样
 * 返回当前内容。
 */
export function appendFieldGuide(
  current: string | undefined | null,
  entry: FieldGuideEntry | string,
  options: AppendFieldGuideOptions = {},
): AppendFieldGuideResult {
  const base = typeof current === "string" ? current : "";
  const maxChars = normalizeMaxChars(options.maxChars);

  const rendered = renderEntry(entry);
  if (!rendered) return { next: base, text: base, truncated: false };

  const trimmedBase = base.trim();
  const combined = trimmedBase
    ? `${trimmedBase}\n\n${rendered.markdown}`
    : rendered.markdown;

  let truncated = rendered.truncated;
  if (combined.length <= maxChars) {
    return { next: combined, text: combined, truncated };
  }
  truncated = true;

  // 超限：优先从最旧的 ### 小节开始丢弃，保留开头的非小节说明。
  const { preamble, sections } = splitSections(combined);
  let result = combined;
  if (sections.length > 0) {
    // 至少保留最后一个小节（刚追加的最新决策），否则这次追加会被丢掉。
    for (let drop = 1; drop < sections.length; drop += 1) {
      const candidate = assemble(preamble, sections.slice(drop));
      result = candidate;
      if (candidate.length <= maxChars) break;
    }
    if (result.length > maxChars) {
      // 只留最新小节也放不下：裁剪前导说明，而不是丢掉刚追加的内容。
      const newest = sections[sections.length - 1] ?? "";
      const budget = Math.max(
        0,
        maxChars - newest.length - FIELD_GUIDE_DROPPED_NOTICE.length - 4,
      );
      result = assemble(preamble.slice(0, budget), [newest]);
      if (result.length > maxChars) {
        // 最新小节自身就超限（正常单条已截到 2000 字符）：保留尾部。
        result = result.slice(result.length - maxChars);
      }
    }
  } else {
    // 没有小节标题的旧文档：从尾部保留最新内容。
    result = combined.slice(Math.max(0, combined.length - maxChars));
  }
  return { next: result, text: result, truncated };
}

/**
 * 把共享决策文档注入提示词末尾。
 *
 * guide 为空或空白时原样返回；prompt 已含 {@link GUIDE_MARKER} 时也原样
 * 返回，保证重复调用不会叠加。注入的内容同样按上限裁剪。
 */
export function injectFieldGuide(
  prompt: string,
  guide?: string | null,
): string {
  if (typeof prompt !== "string") return "";
  if (prompt.includes(GUIDE_MARKER)) return prompt;
  const text = readFieldGuide(guide);
  if (!text) return prompt;
  return `${prompt}\n\n${GUIDE_MARKER}\n${text}`;
}

/**
 * 共享决策镜像文件的绝对路径：`<dataDir>/field-guides/<sessionId>.md`。
 *
 * sessionId 会被拼进路径，因此按路径段校验：拒绝空串、`.`、`..`、空段、
 * 路径分隔符、绝对路径、盘符和控制字符；`a..b` 这类普通 id 不受影响。
 * 非法时抛 Error（不是 TypeError），方便调用方统一处理。
 */
export function fieldGuidePath(options: FieldGuidePathOptions): string {
  if (options === null || typeof options !== "object") {
    throw new Error("fieldGuidePath 需要 { dataDir, sessionId }");
  }
  const { dataDir, sessionId } = options;
  if (typeof dataDir !== "string" || dataDir.trim() === "") {
    throw new Error("dataDir 必须是非空字符串");
  }
  if (typeof sessionId !== "string") {
    throw new Error("非法的会话 id：必须是字符串");
  }
  if (sessionId.trim() === "") {
    throw new Error("非法的会话 id：不能为空");
  }
  if (CONTROL_CHARS.test(sessionId)) {
    throw new Error("非法的会话 id：不能包含控制字符");
  }
  // 路径分隔符先拒绝；下面对整段做 . / .. / 空段检查，避免误伤 a..b 这类 id。
  if (
    sessionId.includes("/") ||
    sessionId.includes("\\") ||
    sessionId.includes(path.sep)
  ) {
    throw new Error("非法的会话 id：不能包含路径分隔符");
  }
  if (
    path.isAbsolute(sessionId) ||
    path.win32.isAbsolute(sessionId) ||
    /^[A-Za-z]:/.test(sessionId)
  ) {
    throw new Error("非法的会话 id：不能是绝对路径或带盘符");
  }
  for (const segment of sessionId.split(/[\\/]/)) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error("非法的会话 id：不能包含空段、. 或 ..");
    }
  }
  return path.join(dataDir, "field-guides", `${sessionId}.md`);
}

/**
 * 尽力把共享决策写入镜像文件。
 *
 * 自动创建父目录；内容为空（或不是字符串）时删除镜像文件，文件本来就不
 * 存在也算成功。任何文件系统错误都返回 false，绝不抛出。
 */
export function writeFieldGuideMirror(file: string, text: string): boolean {
  if (typeof file !== "string" || file.trim() === "") return false;
  try {
    if (typeof text !== "string" || text.trim() === "") {
      fs.rmSync(file, { force: true });
      return true;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { encoding: "utf8", mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** 读取镜像文件；读不到、内容为空或不是字符串时返回 ""，绝不抛出。 */
export function readFieldGuideMirror(file: string): string {
  if (typeof file !== "string" || file.trim() === "") return "";
  try {
    return readFieldGuide(fs.readFileSync(file, "utf8"));
  } catch {
    return "";
  }
}

function normalizeMaxChars(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  return FIELD_GUIDE_MAX_CHARS;
}

function capEntry(markdown: string): { markdown: string; truncated: boolean } {
  if (markdown.length <= MAX_ENTRY_CHARS) {
    return { markdown, truncated: false };
  }
  return { markdown: markdown.slice(0, MAX_ENTRY_CHARS), truncated: true };
}

/**
 * 渲染单条决策。字符串视为调用方已拼好的 Markdown，直接使用；对象按约定
 * 的字段顺序生成。没有有效决策内容时返回 undefined。
 */
function renderEntry(
  entry: FieldGuideEntry | string,
): { markdown: string; truncated: boolean } | undefined {
  if (typeof entry === "string") {
    const text = entry.trim();
    return text ? capEntry(text) : undefined;
  }
  if (!entry || typeof entry !== "object") return undefined;

  const decision = typeof entry.decision === "string" ? entry.decision.trim() : "";
  if (!decision) return undefined;

  const headingParts: string[] = [];
  if (typeof entry.unitIndex === "number" && Number.isFinite(entry.unitIndex)) {
    headingParts.push(`单元 ${entry.unitIndex}`);
  }
  const title = typeof entry.title === "string" ? entry.title.trim() : "";
  if (title) headingParts.push(title);

  const lines = [`### ${headingParts.length > 0 ? headingParts.join(" · ") : "决策"}`];
  lines.push(`- 决策：${decision}`);

  const files = Array.isArray(entry.files)
    ? entry.files
        .filter((item): item is string => typeof item === "string" && item.trim() !== "")
        .map((item) => item.trim())
    : [];
  if (files.length > 0) lines.push(`- 影响文件：${files.join("、")}`);

  const openQuestions =
    typeof entry.openQuestions === "string" ? entry.openQuestions.trim() : "";
  if (openQuestions) lines.push(`- 未决问题：${openQuestions}`);

  return capEntry(lines.join("\n"));
}

/**
 * 按 `### ` 标题把文档切成前导说明和若干小节；小节顺序保持原样（旧→新）。
 */
function splitSections(text: string): { preamble: string; sections: string[] } {
  const lines = text.split("\n");
  const first = lines.findIndex((line) => SECTION_HEADING.test(line));
  if (first < 0) return { preamble: text, sections: [] };

  const preamble = lines.slice(0, first).join("\n");
  const sections: string[] = [];
  let current: string[] | undefined;
  for (let i = first; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (SECTION_HEADING.test(line)) {
      if (current) sections.push(current.join("\n").trim());
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  if (current) sections.push(current.join("\n").trim());
  return { preamble, sections };
}

/**
 * 用保留的小节重建文档。丢弃过小节时在说明之后补一行丢弃提示；之前遗留的
 * 提示先去重，避免反复追加后越堆越多。
 */
function assemble(preamble: string, kept: string[]): string {
  const parts: string[] = [FIELD_GUIDE_DROPPED_NOTICE];
  const cleanPreamble = stripDroppedNotice(preamble).trim();
  if (cleanPreamble) parts.push(cleanPreamble);
  for (const section of kept) {
    const trimmed = section.trim();
    if (trimmed) parts.push(trimmed);
  }
  return parts.join("\n\n");
}

function stripDroppedNotice(preamble: string): string {
  const withoutLeading = preamble.replace(/^\s+/, "");
  if (!withoutLeading.startsWith(FIELD_GUIDE_DROPPED_NOTICE)) return preamble;
  return withoutLeading
    .slice(FIELD_GUIDE_DROPPED_NOTICE.length)
    .replace(/^\s+/, "");
}
