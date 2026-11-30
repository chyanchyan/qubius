import os from "node:os";
import path from "node:path";

/**
 * 是否是 `~user` 写法（以 ~ 开头，但不是 `~`、`~/`、`~\`）。
 * `~user` 没有可靠的用户目录来源，各入口统一拒绝；这里只做纯字符串判定，
 * 不依赖 HTTP 或配置模块。
 */
export function isTildeUserPath(value: string): boolean {
  return value.startsWith("~") && value !== "~" && !value.startsWith("~/") && !value.startsWith("~\\");
}

/**
 * 展开项目/部署路径里的用户主目录写法（~、~/）。
 * 与 deploy.ts 的 env 解析一致：只展开 `~` 和 `~/`，`~user` 没有可靠的
 * 用户目录来源，保持原样，由调用方用 isTildeUserPath 决定拒绝还是按字面量处理。
 */
export function expandHomePath(value: string, env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(home, value.slice(2));
  return value;
}
