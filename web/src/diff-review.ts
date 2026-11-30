import type { DiffComment, DiffCommentSection, DiffCommentSide } from "./api-diff-comments";

/**
 * 可评论 diff 的纯解析与 prompt 组装。
 *
 * 输入是服务端 `getDiff` 返回的 unified patch：`已暂存` / `未暂存` 分段标签、
 * `diff --git`、`@@ -a,b +c,d @@`、`+`/`-`/context 行以及
 * `\ No newline at end of file`。这里只做纯函数，便于 node:test 直接覆盖。
 */

export type ReviewSection = DiffCommentSection;

export type ReviewLineKind =
  | "add"
  | "del"
  | "context"
  | "hunk"
  | "meta"
  | "nonewline"
  /** 服务端 clipPatch 截断 patch 时加的提示，必须可见。 */
  | "truncated";

export interface ReviewLine {
  kind: ReviewLineKind;
  /** 原始行（含 +/-/空格前缀）。 */
  text: string;
  /** 去掉前缀后的代码内容；hunk/meta/nonewline 保留原文或提示文字。 */
  content: string;
  /** 旧文件行号；只有 hunk 内属于旧侧的行（删除/上下文）才有。 */
  oldLine?: number;
  /** 新文件行号；只有 hunk 内属于新侧的行（新增/上下文）才有。 */
  newLine?: number;
}

export interface ReviewFile {
  /** `diff --git a/x b/x` 的显示名；没有文件头时尽量从 ---/+++ 推导。 */
  name: string;
  /** 服务端插入的暂存分段；第一个分段之前为 undefined。 */
  section?: ReviewSection;
  added: number;
  removed: number;
  lines: ReviewLine[];
}

const SECTION_LABELS = new Set<string>(["已暂存", "未暂存", "未跟踪"]);
/* 同时取出两侧的行数（缺省为 1），用来在 hunk 内容耗尽时结束 inHunk。 */
const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
/** 服务端 worktree.ts 的 clipPatch 在截断处追加的标记。 */
const TRUNCATED_MARK = "… diff 已截断";
/* git 在 core.quotepath=true 时把带特殊字符的路径整体加引号。 */
const GIT_QUOTED_PATH_RE = /"((?:[^"\\]|\\.)*)"\s*$/;

const SIMPLE_ESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  f: 12,
  n: 10,
  r: 13,
  t: 9,
  v: 11,
  "\\": 92,
  '"': 34,
};

const utf8Encoder = new TextEncoder();

/**
 * 还原 git 的 C 风格转义路径，例如 `"b/\344\270\255.txt"` → `"b/中文.txt"`。
 *
 * 服务端修复 core.quotepath 后会直接输出原始路径；旧服务端和旧数据仍可能是
 * 八进制转义。前端兜底解码，保证显示名、评论匹配和 prompt 里的文件名一致。
 */
export function decodeGitQuotedPath(quoted: string): string {
  let body = quoted.trim();
  if (body.length >= 2 && body.startsWith('"') && body.endsWith('"')) {
    body = body.slice(1, -1);
  }
  const bytes: number[] = [];
  let index = 0;
  while (index < body.length) {
    const codePoint = body.codePointAt(index);
    if (codePoint === undefined) break;
    const char = String.fromCodePoint(codePoint);
    if (char !== "\\") {
      bytes.push(...utf8Encoder.encode(char));
      index += char.length;
      continue;
    }
    const next = body[index + 1];
    if (next === undefined) {
      bytes.push(92);
      break;
    }
    const simple = SIMPLE_ESCAPES[next];
    if (simple !== undefined) {
      bytes.push(simple);
      index += 2;
      continue;
    }
    if (next >= "0" && next <= "7") {
      let digits = next;
      let cursor = index + 2;
      while (digits.length < 3 && cursor < body.length) {
        const digit = body[cursor]!;
        if (digit < "0" || digit > "7") break;
        digits += digit;
        cursor += 1;
      }
      bytes.push(Number.parseInt(digits, 8) & 0xff);
      index = cursor;
      continue;
    }
    // 未知转义保留反斜杠本身，避免吞掉用户路径里的字符。
    bytes.push(92);
    index += 1;
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** `diff --git a/x b/x` 的显示名；兼容带引号/空格的路径（重命名取目标名）。 */
function fileNameFromGitLine(line: string): string {
  const rest = line.slice("diff --git ".length).trim();
  const quoted = GIT_QUOTED_PATH_RE.exec(rest);
  if (quoted) {
    const decoded = decodeGitQuotedPath(quoted[1] ?? "");
    return decoded.startsWith("b/") ? decoded.slice(2) : decoded;
  }
  const marker = rest.lastIndexOf(" b/");
  return marker >= 0 ? rest.slice(marker + 3) : rest;
}

/** `+++ b/x` / `--- a/x` 推导文件名（去掉时间戳、重命名前缀）。 */
function fileNameFromHeader(line: string, prefix: "a/" | "b/"): string {
  let path = line.slice(4).trim();
  const tab = path.indexOf("\t");
  if (tab >= 0) path = path.slice(0, tab);
  if (path === "/dev/null") return "";
  if (path.startsWith('"')) path = decodeGitQuotedPath(path);
  return path.startsWith(prefix) ? path.slice(2) : path;
}

/**
 * 把 unified diff 解析成按文件分组、带 old/new 行号的行。
 *
 * 行号只在 hunk 内推进：`+` 属于 new，`-` 属于 old，context 两侧都推进。
 * hunk 外的 `---`/`+++`/`index` 等文件头只作为 meta 行保留，不参与计数，
 * 避免内容行以 `+++`/`---` 开头时被误当成文件头。
 */
export function parseReviewDiff(text: string): ReviewFile[] {
  const files: ReviewFile[] = [];
  let current: ReviewFile | null = null;
  let section: ReviewSection | undefined;
  let inHunk = false;
  let oldNo = 0;
  let newNo = 0;
  /* 当前 hunk 还剩多少 old/new 行没读；两侧都归零即 hunk 结束。 */
  let oldRemaining = 0;
  let newRemaining = 0;

  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;

    if (SECTION_LABELS.has(line)) {
      section = line as ReviewSection;
      current = null;
      inHunk = false;
      continue;
    }

    if (line.startsWith("diff --git ")) {
      current = {
        name: fileNameFromGitLine(line),
        section,
        added: 0,
        removed: 0,
        lines: [],
      };
      files.push(current);
      current.lines.push({ kind: "meta", text: line, content: line });
      inHunk = false;
      oldNo = 0;
      newNo = 0;
      oldRemaining = 0;
      newRemaining = 0;
      continue;
    }

    /* 空行不是 hunk 内容时就丢弃：服务端用 "\n\n" 拼接已暂存/未暂存两段，
       分段之间会多出一个空行；它不能变成可评论的幻影 context 行。
       只有 hunk 还有两侧行数配额时才把（丢了前导空格的）空行当上下文。 */
    if (line === "") {
      if (current && inHunk && oldRemaining > 0 && newRemaining > 0) {
        current.lines.push({
          kind: "context",
          text: "",
          content: "",
          oldLine: oldNo++,
          newLine: newNo++,
        });
        oldRemaining -= 1;
        newRemaining -= 1;
        if (oldRemaining <= 0 && newRemaining <= 0) inHunk = false;
      }
      continue;
    }

    if (!current) {
      current = { name: "", section, added: 0, removed: 0, lines: [] };
      files.push(current);
    }

    /* 截断标记可能落在 hunk 中间；它既不是内容行也不是文件头，必须单独保留
       并渲染出来，否则用户不知道后面的改动和文件已经被裁掉。必须是行首原样
       标记：hunk 内以空格开头的 context 行内容恰好相同时不能误判。 */
    if (line === TRUNCATED_MARK) {
      current.lines.push({
        kind: "truncated",
        text: line,
        content: "diff 内容过长，后面的改动已截断；被截掉的文件无法在这里添加评论。",
      });
      inHunk = false;
      continue;
    }

    if (line.startsWith("@@")) {
      const match = HUNK_RE.exec(line);
      if (match) {
        oldNo = Number(match[1]);
        newNo = Number(match[3]);
        oldRemaining = match[2] === undefined ? 1 : Number(match[2]);
        newRemaining = match[4] === undefined ? 1 : Number(match[4]);
        inHunk = true;
      }
      current.lines.push({ kind: "hunk", text: line, content: line });
      continue;
    }

    if (line.startsWith("\\ No newline at end of file")) {
      /* 无换行提示不影响任何一侧的行号。 */
      current.lines.push({ kind: "nonewline", text: line, content: "文件末尾没有换行" });
      continue;
    }

    if (inHunk) {
      if (line.startsWith("+")) {
        current.added += 1;
        current.lines.push({
          kind: "add",
          text: line,
          content: line.slice(1),
          newLine: newNo++,
        });
        newRemaining = Math.max(0, newRemaining - 1);
      } else if (line.startsWith("-")) {
        current.removed += 1;
        current.lines.push({
          kind: "del",
          text: line,
          content: line.slice(1),
          oldLine: oldNo++,
        });
        oldRemaining = Math.max(0, oldRemaining - 1);
      } else if (line.startsWith(" ")) {
        current.lines.push({
          kind: "context",
          text: line,
          content: line.slice(1),
          oldLine: oldNo++,
          newLine: newNo++,
        });
        oldRemaining = Math.max(0, oldRemaining - 1);
        newRemaining = Math.max(0, newRemaining - 1);
      } else {
        /* 未知 hunk 行：不推进任何一侧的行号，也不消耗 hunk 配额。 */
        current.lines.push({ kind: "meta", text: line, content: line });
      }
      /* hunk 声明的 old/new 行都读完就结束，后面紧跟的分段空行不再算 context。 */
      if (oldRemaining <= 0 && newRemaining <= 0) inHunk = false;
      continue;
    }

    /* hunk 外的 ---/+++ 头：没有 diff --git 时用来补文件名。 */
    if (!current.name && line.startsWith("+++ ")) {
      current.name = fileNameFromHeader(line, "b/");
    }
    if (!current.name && line.startsWith("--- ")) {
      current.name = fileNameFromHeader(line, "a/");
    }
    current.lines.push({ kind: "meta", text: line, content: line });
  }

  return files;
}

/** 这一行可以挂在哪些侧上：新增=仅 new，删除=仅 old，上下文=两侧。 */
export function lineSides(line: ReviewLine): DiffCommentSide[] {
  const sides: DiffCommentSide[] = [];
  if (line.oldLine !== undefined) sides.push("old");
  if (line.newLine !== undefined) sides.push("new");
  return sides;
}

/**
 * 这一行默认的评论锚点：有 new 行号就挂 new（新增/上下文），否则挂 old
 * （删除行）。UI 在上下文行上创建的评论因此落在新文件一侧。
 */
export function commentAnchor(
  line: ReviewLine,
): { side: DiffCommentSide; line: number } | null {
  if (line.newLine !== undefined) return { side: "new", line: line.newLine };
  if (line.oldLine !== undefined) return { side: "old", line: line.oldLine };
  return null;
}

/** 把代码片段裁到 max 个字以内（含省略号）。 */
function clip(content: string, max: number): string {
  const text = content.trimEnd();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** 评论锚点是否落在这一行上。 */
function matchesAnchor(line: ReviewLine, side: DiffCommentSide, lineNo: number): boolean {
  return side === "new" ? line.newLine === lineNo : line.oldLine === lineNo;
}

/**
 * 评论文件名可能的写法：先按原样精确匹配，匹配不到才把旧的八进制转义
 * 还原成 UTF-8 再试。不能无条件解码——真实文件名里可能就有字面反斜杠
 * （例如 `a\tb.txt`），无条件解码会把它错认成制表符。
 */
function commentFileCandidates(files: readonly ReviewFile[], name: string): ReviewFile[] {
  const exact = files.filter((file) => file.name === name);
  if (exact.length > 0) return exact;
  if (!name.includes("\\")) return [];
  const decoded = decodeGitQuotedPath(name);
  return decoded === name ? [] : files.filter((file) => file.name === decoded);
}

export interface ReviewCommentTarget {
  /** 精确命中的文件块；原分段不存在时为 null（评论按孤儿处理）。 */
  file: ReviewFile | null;
  line: ReviewLine | null;
  /** 无法确定或无法安全附上代码片段。 */
  ambiguous: boolean;
  /**
   * 评论记录了 section，但当前 diff 里没有该分段的同名文件块（被截断、
   * git add/restore 改变了暂存状态）。此时绝不降级到另一个分段，避免
   * UI 挂错段、prompt 把另一段代码发给 agent。
   */
  missingSection?: ReviewSection;
}

/**
 * 找到评论对应的文件块和行。
 *
 * 只有 section 精确命中时才返回可用的代码片段；记录的分段已消失时返回
 * missingSection 并置 ambiguous，由 UI 按孤儿评论展示。旧评论没有 section，
 * 沿用“第一处匹配”的降级策略，避免同一文件出现在多个分段时渲染两次。
 */
export function findCommentTarget(
  files: readonly ReviewFile[],
  comment: Pick<DiffComment, "file" | "side" | "line" | "section">,
): ReviewCommentTarget | undefined {
  const matches: Array<{ file: ReviewFile; line: ReviewLine }> = [];
  for (const file of commentFileCandidates(files, comment.file)) {
    const line = file.lines.find((item) => matchesAnchor(item, comment.side, comment.line));
    if (line) matches.push({ file, line });
  }
  if (matches.length === 0) return undefined;

  if (comment.section) {
    const scoped = matches.find((item) => item.file.section === comment.section);
    if (scoped) return { file: scoped.file, line: scoped.line, ambiguous: false };
    // 原分段块不存在或该位置已不在原分段：即使另一分段只有一个候选也
    // 不能降级，否则评论会挂到错误分段、代码片段也会张冠李戴。
    return {
      file: null,
      line: null,
      ambiguous: true,
      missingSection: comment.section,
    };
  }
  const first = matches[0]!;
  return { file: first.file, line: first.line, ambiguous: matches.length > 1 };
}

export interface ReviewPromptOptions {
  /** 代码片段上限，默认 200 字。 */
  maxSnippet?: number;
}

/**
 * 把未解决评论拼成一条发给 agent 的 prompt。
 *
 * 排序：先按评论对应文件在 diff 里出现的顺序（未出现在本次 diff 里的文件排
 * 后面并按文件名排序），同一文件按行号升序，同一行 old 在 new 之前，最后按
 * id 保证稳定。已解决的评论会被忽略。
 */
export function buildReviewPrompt(
  comments: DiffComment[],
  files: ReviewFile[],
  options?: ReviewPromptOptions,
): string {
  const unresolved = comments.filter((comment) => !comment.resolved);
  if (unresolved.length === 0) return "";
  const maxSnippet = options?.maxSnippet ?? 200;

  const fileOrder = new Map<string, number>();
  files.forEach((file, index) => {
    if (!fileOrder.has(file.name)) fileOrder.set(file.name, index);
  });
  const orderOf = (file: string): number => fileOrder.get(file) ?? Number.MAX_SAFE_INTEGER;

  const sorted = [...unresolved].sort((a, b) => {
    const byFile = orderOf(a.file) - orderOf(b.file);
    if (byFile !== 0) return byFile;
    if (a.file !== b.file) return a.file.localeCompare(b.file);
    if (a.line !== b.line) return a.line - b.line;
    if (a.side !== b.side) return a.side === "old" ? -1 : 1;
    return a.id.localeCompare(b.id);
  });

  const blocks = sorted.map((comment) => {
    const target = findCommentTarget(files, comment);
    // 精确命中时用解析后的文件名；旧转义名只有在匹配失败时才会走到这里。
    const displayFile = target?.file?.name || comment.file || "（未知文件）";
    const parts = [`文件：${displayFile}`];
    // 同一文件可能既已暂存又未暂存；带上分段，agent 才能区分两份代码。
    if (comment.section) parts.push(`分段：${comment.section}`);
    parts.push(`位置：${comment.side === "old" ? "旧行" : "新行"} ${comment.line}`);
    if (!target) {
      // 行号已不存在（diff 变了）：保留评论，但明确告诉 agent 没有对应代码。
      parts.push("代码：当前 diff 中找不到这段代码（行号或文件可能已变化）。");
    } else if (target.missingSection) {
      // 原分段已消失：不要把另一分段的代码发出去。
      parts.push(`代码：原分段（${target.missingSection}）在当前 diff 中已不存在，代码片段已省略，请按文件、分段和行号查找。`);
    } else if (target.ambiguous) {
      // 旧评论缺分段信息：宁可不给片段，也不要把另一段的代码发给 agent。
      parts.push("代码：旧评论缺少分段信息，同一行在已暂存/未暂存里都有，代码片段已省略，请按文件和行号查找。");
    } else if (target.file && target.line) {
      parts.push(`代码：${clip(target.line.content, maxSnippet)}`);
    }
    parts.push(`意见：${comment.text.trim()}`);
    return parts.join("\n");
  });

  return ["请根据以下 diff 行级评论修改代码：", ...blocks].join("\n\n");
}
