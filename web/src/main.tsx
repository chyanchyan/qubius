import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { API_TOKEN_KEY, writeApiToken, type AuthCookieFailure } from "./api";
import { DialogProvider } from "./ui";
import "./styles.css";
import "./ui/ui.css";

/* 令牌认证依赖服务端写入的 HttpOnly Cookie；页面刷新后浏览器会自动带上，
   不需要（也无法）在渲染前同步种 Cookie。 */

/**
 * 旧版本把令牌存在 localStorage。启动时若仍存在，先用它换 HttpOnly Cookie，
 * 等 Cookie 种好再挂载 App（否则首屏 SSE 可能 401）。
 * 写入成功、或服务端明确拒绝（401/403/429 等）时删除本地残留；只有网络错误/
 * 超时这类不确定失败才保留，下次启动重试，避免把仍有有效的令牌丢掉。
 */
async function migrateLegacyApiToken(): Promise<void> {
  let legacy = "";
  try {
    if (typeof localStorage === "undefined") return;
    legacy = localStorage.getItem(API_TOKEN_KEY)?.trim() ?? "";
  } catch {
    // 隐私模式等场景无法访问 localStorage，没有可迁移的内容。
    return;
  }
  const cleanup = (): void => {
    try {
      localStorage.removeItem(API_TOKEN_KEY);
    } catch {
      // 删除失败不影响页面。
    }
  };
  if (!legacy) {
    cleanup();
    return;
  }
  let failure: AuthCookieFailure | null = null;
  const saved = await writeApiToken(legacy, (kind) => {
    failure = kind;
  });
  if (saved || failure === "rejected") cleanup();
}

async function bootstrap(): Promise<void> {
  // writeApiToken 自带超时，不会永久阻塞挂载。
  await migrateLegacyApiToken();
  const root = document.getElementById("root");
  if (!root) throw new Error("缺少根节点");
  createRoot(root).render(
    <StrictMode>
      <DialogProvider>
        <App />
      </DialogProvider>
    </StrictMode>,
  );
}

void bootstrap();
