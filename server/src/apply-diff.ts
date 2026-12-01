import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { childEnv } from "./child-env.js";
import { redactGitCredentials } from "./worktree.js";

const exec = promisify(execFile);

const APPLY_TIMEOUT_MS = 120_000;
const APPLY_MAX_BUFFER = 4_000_000;
/** diff 文本上限：覆盖大重构，又不让临时文件、请求体和会话消息无界增长。 */
export const MAX_APPLY_DIFF_CHARS = 8_000_000;

export interface AppliedDiff {
  /** `git apply --stat` 的输出，可直接拼进会话消息里的「修改文件概要」。 */
  stat: string;
  /** 补丁涉及的仓库内相对路径，按补丁出现顺序排列。 */
  files: string[];
}

/**
 * 把用户粘贴的 unified diff / git diff 应用到工作区。
 *
 * 先 `--numstat` / `--stat` 解析补丁：格式错误在真正写入前就失败；
 * 再用 `--recount` 应用（容忍模型给出的 hunk 行数偏差），
 * 不加 `--index`，改动留在工作区等 agent 继续处理。
 * `git apply` 本身是原子的，失败时不会留下半套改动。
 */
export async function applyUnifiedDiff(cwd: string, diff: string): Promise<AppliedDiff> {
  const text = diff.trim();
  if (!text) throw new Error("diff 内容为空");
  if (text.length > MAX_APPLY_DIFF_CHARS) {
    throw new Error(`diff 过大：${text.length} 字符，上限 ${MAX_APPLY_DIFF_CHARS}`);
  }
  if (text.includes("\0")) throw new Error("diff 里包含 NUL 字节，无法按文本应用");
  const file = path.join(os.tmpdir(), `qubius-apply-${randomUUID()}.diff`);
  try {
    await fs.promises.writeFile(file, text.endsWith("\n") ? text : `${text}\n`, { mode: 0o600 });
    const numstat = await runGitApply(cwd, ["apply", "--numstat", "--", file]);
    const files = parseNumstat(numstat);
    let stat = "";
    try {
      stat = (await runGitApply(cwd, ["apply", "--stat", "--", file])).trim();
    } catch {
      // --stat 只是展示用；真正是否可应用由下面的 apply 决定。
      stat = "";
    }
    await runGitApply(cwd, ["apply", "--recount", "--whitespace=nowarn", "--", file]);
    return {
      stat: stat || (files.length > 0 ? files.map((item) => `- ${item}`).join("\n") : "已应用 diff"),
      files,
    };
  } finally {
    await fs.promises.rm(file, { force: true }).catch(() => undefined);
  }
}

function parseNumstat(output: string): string[] {
  const files: string[] = [];
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const file = parts.length >= 3 ? parts.slice(2).join("\t").trim() : "";
    if (file) files.push(file);
  }
  return files;
}

async function runGitApply(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await exec(
      "git",
      ["-C", cwd, "-c", "core.quotepath=false", ...args],
      {
        windowsHide: true,
        timeout: APPLY_TIMEOUT_MS,
        maxBuffer: APPLY_MAX_BUFFER,
        env: { ...childEnv(process.env), GIT_TERMINAL_PROMPT: "0" },
      },
    );
    return stdout;
  } catch (error) {
    const err = error as
      | (NodeJS.ErrnoException & { stderr?: string | Buffer; killed?: boolean; signal?: string | null })
      | undefined;
    if (err?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      throw new Error("git apply 输出超过上限");
    }
    if (err?.signal || err?.killed) throw new Error("git apply 被终止");
    const stderr = typeof err?.stderr === "string" ? err.stderr.trim() : "";
    const message = stderr || (error instanceof Error ? error.message : "");
    throw new Error(redactGitCredentials(message) || "git apply 失败");
  }
}
