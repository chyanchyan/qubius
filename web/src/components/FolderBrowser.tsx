import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  browseProjectDirs,
  type ProjectBrowseListing,
} from "../api";
import { Dialog, Notice, Skeleton } from "../ui";
import "./FolderBrowser.css";

function errorText(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message ? reason.message : fallback;
}

function samePath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return a.replace(/[\\/]+$/, "") === b.replace(/[\\/]+$/, "");
}

/**
 * 添加项目 / 新建仓库时的目录选择弹窗：可以浏览整台机器上的目录，
 * 提供项目根目录、主目录和盘符等快捷入口，确认后把当前目录交给调用方。
 */
export function FolderBrowser({
  title,
  initialPath = "",
  confirmLabel = "选择此目录",
  onPick,
  onClose,
}: {
  title: string;
  /** 打开时定位到的路径；为空或不可访问时从主目录开始。 */
  initialPath?: string;
  confirmLabel?: string;
  onPick: (path: string) => void;
  onClose: () => void;
}) {
  const [listing, setListing] = useState<ProjectBrowseListing | null>(null);
  const [pathInput, setPathInput] = useState(initialPath);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  // 连续点目录时只采用最后一次请求的结果，避免慢请求把当前目录改回去。
  const requestId = useRef(0);

  const load = useCallback(async (target?: string) => {
    const id = ++requestId.current;
    setLoading(true);
    setError("");
    setNotice("");
    try {
      const next = await browseProjectDirs(target);
      if (id !== requestId.current) return;
      setListing(next);
      setPathInput(next.path ?? "");
    } catch (reason) {
      if (id !== requestId.current) return;
      const message = errorText(reason, "无法读取目录");
      // 输入框里的路径可能还不存在：退回主目录让用户继续点选，而不是只剩一行报错。
      if (target) {
        try {
          const fallback = await browseProjectDirs();
          if (id !== requestId.current) return;
          setListing(fallback);
          setPathInput(fallback.path ?? "");
          setNotice(`${message}；已回到起始目录`);
          return;
        } catch {
          // 起始目录也读不到时按原始错误显示。
        }
      }
      setError(message);
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(initialPath.trim() || undefined);
  }, [initialPath, load]);

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    void load(pathInput.trim() || undefined);
  }

  const current = listing?.path ?? null;

  return (
    <Dialog
      open
      title={title}
      description="可以浏览整台机器上的文件夹；选中不在允许的项目根目录内的目录时，添加/创建时会提示把所在目录加入白名单后重试。"
      wide
      showActions={false}
      initialFocus=".folder-browser-root"
      onConfirm={() => {}}
      onClose={onClose}
    >
      <div className="folder-browser">
        {listing && listing.shortcuts.length > 0 && (
          <div className="folder-browser-roots" role="group" aria-label="快捷入口">
            {listing.shortcuts.map((shortcut) => (
              <button
                key={shortcut.path}
                type="button"
                className="btn folder-browser-root"
                data-current={samePath(shortcut.path, current) || undefined}
                disabled={!shortcut.exists || loading}
                title={shortcut.exists ? shortcut.path : `${shortcut.path}（不存在）`}
                onClick={() => void load(shortcut.path)}
              >
                {shortcut.name}
              </button>
            ))}
          </div>
        )}

        <form className="folder-browser-path" onSubmit={onSubmit}>
          <input
            value={pathInput}
            placeholder="~/projects 或 /srv/repos"
            autoComplete="off"
            spellCheck={false}
            aria-label="目录路径"
            onChange={(event) => setPathInput(event.target.value)}
          />
          <button className="btn" type="submit" disabled={loading}>
            前往
          </button>
        </form>

        {notice && <Notice tone="warn" onDismiss={() => setNotice("")}>{notice}</Notice>}
        {error && <Notice tone="error" onDismiss={() => setError("")}>{error}</Notice>}

        <div className="folder-browser-bar">
          <button
            className="btn"
            type="button"
            disabled={!listing?.parent || loading}
            onClick={() => listing?.parent && void load(listing.parent)}
          >
            上一级
          </button>
          <span className="folder-browser-current mono" title={current ?? undefined}>
            {current ?? "没有可访问的目录"}
          </span>
        </div>

        {loading && !listing ? (
          <div className="folder-browser-loading" role="status" aria-live="polite">
            <Skeleton lines={4} />
            <span className="visually-hidden">正在读取目录…</span>
          </div>
        ) : listing ? (
          <>
            <ul className="folder-browser-list" aria-label="子目录" aria-busy={loading || undefined}>
              {listing.entries.map((entry) => (
                <li key={entry.path}>
                  <button
                    type="button"
                    className="folder-browser-entry"
                    disabled={loading}
                    title={entry.path}
                    onClick={() => void load(entry.path)}
                  >
                    <span className="folder-browser-entry-name">{entry.name}</span>
                    {entry.git && <span className="folder-browser-git">git</span>}
                  </button>
                </li>
              ))}
              {!loading && listing.entries.length === 0 && (
                <li className="folder-browser-empty muted">没有子目录</li>
              )}
            </ul>
            {listing.truncated && (
              <p className="folder-browser-hint muted">
                子目录太多，只显示前 {listing.entries.length} 个；可以输入完整路径直接前往。
              </p>
            )}
          </>
        ) : null}

        <div className="dialog-actions">
          <button className="btn" type="button" onClick={onClose}>
            取消
          </button>
          <button
            className="btn btn-primary"
            type="button"
            disabled={!current || loading}
            onClick={() => current && onPick(current)}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
