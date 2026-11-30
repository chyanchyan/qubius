import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { API_TOKEN_KEY, writeApiToken } from "./api";
import { DialogProvider } from "./ui";
import "./styles.css";
import "./ui/ui.css";

/* 令牌认证依赖服务端写入的 HttpOnly Cookie；页面刷新后浏览器会自动带上，
   不需要（也无法）在渲染前同步种 Cookie。 */

/**
 * 旧版本把令牌存在 localStorage。启动时若仍存在，先尝试用它换 HttpOnly Cookie，
 * 然后无条件删除本地残留；登录失败（例如 auth 已关闭）也删除，避免令牌长期留存。
 */
function migrateLegacyApiToken(): void {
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
  void writeApiToken(legacy).finally(cleanup);
}

migrateLegacyApiToken();

const root = document.getElementById("root");
if (!root) throw new Error("缺少根节点");
createRoot(root).render(
  <StrictMode>
    <DialogProvider>
      <App />
    </DialogProvider>
  </StrictMode>,
);
