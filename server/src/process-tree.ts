import { spawn } from "node:child_process";

/**
 * 结束一棵子进程树。
 *
 * POSIX 上子进程用 detached 启动时是新进程组的组长，对负 pid 发 SIGKILL 能
 * 连同它派生的语言服务、shell 等子进程一起结束；Windows 上 child.kill 只结束
 * 直接子进程，必须用 `taskkill /T /F` 才会连子进程树一起结束。taskkill 自己
 * 可能启动失败（例如不在 PATH），这时退回 fallback 只杀直接子进程。
 */
export function killProcessTree(pid: number | undefined, fallback?: () => void): void {
  if (pid === undefined) {
    fallback?.();
    return;
  }
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", () => fallback?.());
      killer.unref?.();
    } catch {
      fallback?.();
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    fallback?.();
  }
}
