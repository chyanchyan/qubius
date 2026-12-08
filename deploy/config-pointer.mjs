// checkout 根 `.qubius-root` 指针的单一解析实现。
//
// deploy/cli.mjs、deploy/backup.mjs、deploy/quickstart-lib.mjs 共用这里，避免
// 各入口对 `~`、`$HOME`、注释和相对路径的处理不一致。规则与 deploy/lib.sh 和
// server/src/deploy.ts 对齐：
//   - 只读普通文件，符号链接不跟随（避免指针被替换成指向别处）；
//   - 只取第一条有效行；空行跳过；
//   - `#` 只有在行首或空白之后才是注释，路径里的 `#` 保留；
//   - 只展开 `~` 和 `~/`；`~user` 没有可靠来源，跳过该行；
//   - 相对路径按 checkout 根解析。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** 去掉行尾注释（仅识别行首或空白后的 #）并修剪首尾空白。 */
export function stripPointerComment(line) {
  const value = String(line ?? "");
  const match = /(?:^|\s)#/.exec(value);
  return (match ? value.slice(0, match.index) : value).trim();
}

/** `~user` 写法；没有可靠的用户目录来源，各入口统一跳过。 */
export function isTildeUserPath(value) {
  return value.startsWith("~") && value !== "~" && !value.startsWith("~/") && !value.startsWith("~\\");
}

/** 只展开 `~` / `~/` / `~\`，不做 `$HOME` / `%VAR%` 展开。 */
export function expandPointerHome(value, env = process.env, platform = process.platform) {
  const home = String(env.HOME ?? "").trim()
    || String(env.USERPROFILE ?? "").trim()
    || os.homedir();
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return pathApi.join(home, value.slice(2));
  }
  return value;
}

/**
 * 读取 checkout 根的 `.qubius-root` 指针；没有有效指针时返回空串。
 * repoRoot 应已规范化（绝对路径）。
 */
export function readConfigPointer(repoRoot, env = process.env, platform = process.platform) {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const pointer = pathApi.join(repoRoot, ".qubius-root");
  let raw;
  try {
    if (!fs.lstatSync(pointer).isFile()) return "";
    raw = fs.readFileSync(pointer, "utf8");
  } catch {
    return "";
  }
  for (const line of raw.split(/\r?\n/)) {
    const value = stripPointerComment(line);
    if (!value || isTildeUserPath(value)) continue;
    const expanded = expandPointerHome(value, env, platform);
    return pathApi.isAbsolute(expanded)
      ? pathApi.normalize(expanded)
      : pathApi.join(repoRoot, expanded);
  }
  return "";
}
