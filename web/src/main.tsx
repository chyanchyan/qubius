import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { DialogProvider } from "./ui";
import "./styles.css";
import "./ui/ui.css";

/* 访问入口由 lan-proxy 统一做表单登录；应用层不再保存或迁移访问令牌。 */
const root = document.getElementById("root");
if (!root) throw new Error("缺少根节点");
createRoot(root).render(
  <StrictMode>
    <DialogProvider>
      <App />
    </DialogProvider>
  </StrictMode>,
);
