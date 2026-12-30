import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../api/client";
import { useI18n } from "../i18n";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import {
  BINARY_PREVIEW_BLOCKED_EXTS,
  BLOCKED_OPEN_EXTS,
  resolveAbsoluteAndRelativePaths,
} from "../utils/fileRefPaths";
import { measureRelativeBox } from "../utils/measureOffset";

export interface FileContextMenuPayload {
  path: string;
  href?: string;
  label?: string;
  lineTag?: string;
  cwd?: string;
  isDir?: boolean;
}

interface OpenMenuState extends FileContextMenuPayload {
  x: number;
  y: number;
}

interface MenuItemDef {
  id: "preview" | "reveal" | "open_default" | "mention" | "copy_abs" | "copy_rel";
  label: string;
  hint?: string;
  disabled?: boolean;
  title?: string;
  onSelect: () => void | Promise<void>;
}

const OPEN_EVENT = "wf:open-file-context-menu";

export function openFileRefContextMenu(
  e: React.MouseEvent,
  payload: FileContextMenuPayload
): void {
  if (!payload.path && !payload.href) return;
  e.preventDefault();
  e.stopPropagation();
  window.dispatchEvent(
    new CustomEvent<OpenMenuState>(OPEN_EVENT, {
      detail: {
        ...payload,
        x: e.clientX,
        y: e.clientY,
      },
    })
  );
}

function getActiveWorkspaceCwd(): string | undefined {
  return (window as unknown as { __WF_ACTIVE_WORKSPACE_CWD__?: string })
    .__WF_ACTIVE_WORKSPACE_CWD__;
}

export const FileRefContextMenuHost: React.FC = () => {
  const { pick } = useI18n();
  const showToast = useRunStore((s) => s.showToast);

  const [menu, setMenu] = useState<OpenMenuState | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 8, top: 8 });
  const [activeIdx, setActiveIdx] = useState<number>(-1);
  const [hoverPill, setHoverPill] = useState<{
    y: number;
    h: number;
    visible: boolean;
    instant: boolean;
  }>({ y: 0, h: 0, visible: false, instant: true });

  const menuRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const closeMenu = useCallback(() => {
    setMenu(null);
    setActiveIdx(-1);
    setHoverPill((prev) => (prev.visible ? { ...prev, visible: false } : prev));
  }, []);

  useEffect(() => {
    const onOpen = (ev: Event) => {
      const detail = (ev as CustomEvent<OpenMenuState>).detail;
      if (!detail || (!detail.path && !detail.href)) return;
      setActiveIdx(-1);
      setHoverPill({ y: 0, h: 0, visible: false, instant: true });
      setPos({ left: Math.round(detail.x), top: Math.round(detail.y) });
      setMenu(detail);
    };
    const onModalOpened = () => closeMenu();
    window.addEventListener(OPEN_EVENT, onOpen);
    window.addEventListener("wf:modal-opened", onModalOpened);
    return () => {
      window.removeEventListener(OPEN_EVENT, onOpen);
      window.removeEventListener("wf:modal-opened", onModalOpened);
    };
  }, [closeMenu]);

  // Promote to Top Layer via native popover="manual" and clamp strictly within viewport
  useLayoutEffect(() => {
    const el = menuRef.current as
      | (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void })
      | null;
    if (!menu || !el) return;
    if (typeof el.showPopover === "function") {
      try {
        if (!el.matches(":popover-open")) el.showPopover();
      } catch {
        // graceful fixed-position fallback
      }
    }

    const margin = 8;
    const w = el.offsetWidth || 224;
    const h = el.offsetHeight || 240;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left = menu.x;
    if (left + w + margin > vw) {
      left = Math.max(margin, menu.x - w);
    }
    left = Math.max(margin, Math.min(left, vw - w - margin));

    let top = menu.y;
    if (top + h + margin > vh) {
      top = Math.max(margin, menu.y - h);
    }
    top = Math.max(margin, Math.min(top, vh - h - margin));

    setPos({ left: Math.round(left), top: Math.round(top) });

    return () => {
      if (typeof el.hidePopover === "function") {
        try {
          if (el.matches(":popover-open")) el.hidePopover();
        } catch {
          // ignore
        }
      }
    };
  }, [menu]);

  const effectiveCwd = menu?.cwd || getActiveWorkspaceCwd();
  const resolved = useMemo(() => {
    if (!menu) return null;
    return resolveAbsoluteAndRelativePaths(menu.path || menu.href || "", effectiveCwd);
  }, [menu, effectiveCwd]);

  const cleanHeaderName = useMemo(() => {
    if (!menu || !resolved) return "";
    const base =
      resolved.basename ||
      (menu.label || "").replace(/^`(.+)`$/, "").trim() ||
      resolved.absolutePath;
    return menu.lineTag && !base.includes(menu.lineTag) ? `${base}:${menu.lineTag}` : base;
  }, [menu, resolved]);

  const items = useMemo<MenuItemDef[]>(() => {
    if (!menu || !resolved) return [];
    const ext = resolved.ext;
    const isDir = Boolean(menu.isDir);
    const previewDisabled = isDir || BINARY_PREVIEW_BLOCKED_EXTS.has(ext);
    const openDefaultDisabled = !isDir && BLOCKED_OPEN_EXTS.has(ext);
    const displayLabel = resolved.basename || menu.label || resolved.absolutePath;

    const dispatchPreview = () => {
      const detail = {
        href: menu.href,
        path: resolved.normalizedPath || menu.path,
        displayPath: resolved.absolutePath,
        label: displayLabel,
        lineTag: menu.lineTag,
        cwd: effectiveCwd,
      };
      const fire = () => {
        const ev = new CustomEvent("wf:preview-local-file", {
          cancelable: true,
          detail,
        });
        const unhandled = window.dispatchEvent(ev);
        if (unhandled) {
          void api
            .revealLocalPath(menu.href || resolved.absolutePath, effectiveCwd)
            .then(() =>
              showToast(
                pick(`已在资源管理器中定位：${displayLabel}`, `Revealed in File Explorer: ${displayLabel}`),
                "ok"
              )
            )
            .catch(() =>
              showToast(
                pick(`无法预览文件：${displayLabel}`, `Unable to preview: ${displayLabel}`),
                "error"
              )
            );
        }
      };
      if (useGraphStore.getState().activeTab !== "threads") {
        useGraphStore.getState().setActiveTab("threads");
        window.requestAnimationFrame(() => window.requestAnimationFrame(fire));
      } else {
        fire();
      }
    };

    const dispatchMention = () => {
      const detail = {
        path: resolved.normalizedPath || menu.path,
        label: resolved.basename || displayLabel,
        lineTag: menu.lineTag,
      };
      const fire = () => {
        const ev = new CustomEvent("wf:attach-composer-file-ref", {
          cancelable: true,
          detail,
        });
        return !window.dispatchEvent(ev);
      };
      if (fire()) return;
      useGraphStore.getState().setActiveTab("threads");
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          if (!fire()) {
            showToast(
              pick("当前页面暂无可用输入框", "No active composer available"),
              "info"
            );
          }
        });
      });
    };

    return [
      {
        id: "preview",
        label: pick("在右侧检视台预览", "Preview in Right Inspector"),
        disabled: previewDisabled,
        title: previewDisabled
          ? pick("目录或可执行二进制文件不支持检视台预览", "Preview unavailable for folders or executables")
          : undefined,
        onSelect: () => {
          closeMenu();
          dispatchPreview();
        },
      },
      {
        id: "reveal",
        label: pick("在文件夹中显示", "Reveal in File Explorer"),
        onSelect: async () => {
          closeMenu();
          try {
            const res = await api.revealLocalPath(
              menu.href || resolved.absolutePath,
              effectiveCwd
            );
            showToast(
              res.fallback_parent
                ? pick(
                    `未找到原文件，已打开所在目录：${displayLabel}`,
                    `File not found — opened parent folder: ${displayLabel}`
                  )
                : pick(
                    `已在文件夹中显示：${displayLabel}`,
                    `Revealed in folder: ${displayLabel}`
                  ),
              "ok"
            );
          } catch (err: any) {
            showToast(
              String(err?.message || pick(`无法定位路径：${displayLabel}`, `Cannot reveal: ${displayLabel}`)),
              "error"
            );
          }
        },
      },
      {
        id: "open_default",
        label: pick("使用系统默认程序打开", "Open with Default App"),
        disabled: openDefaultDisabled,
        title: openDefaultDisabled
          ? pick(
              "出于安全限制，不允许直接运行可执行文件或脚本",
              "Blocked for executable files and scripts for safety"
            )
          : undefined,
        onSelect: async () => {
          closeMenu();
          try {
            await api.openLocalPath(menu.href || resolved.absolutePath, effectiveCwd);
            showToast(
              pick(
                `已使用系统默认程序打开：${displayLabel}`,
                `Opened with default app: ${displayLabel}`
              ),
              "ok"
            );
          } catch (err: any) {
            showToast(
              String(
                err?.message ||
                  pick(`无法使用系统默认程序打开：${displayLabel}`, `Failed to open: ${displayLabel}`)
              ),
              "error"
            );
          }
        },
      },
      {
        id: "mention",
        label: pick("作为 @ 引用 填入输入框", "Insert as @ Mention"),
        hint: "@",
        onSelect: () => {
          closeMenu();
          dispatchMention();
        },
      },
      {
        id: "copy_abs",
        label: pick("复制绝对路径", "Copy Absolute Path"),
        onSelect: async () => {
          closeMenu();
          try {
            await navigator.clipboard?.writeText(resolved.absolutePath);
            showToast(
              pick(`已复制绝对路径：${displayLabel}`, `Copied absolute path: ${displayLabel}`),
              "ok"
            );
          } catch {
            showToast(pick("复制绝对路径失败", "Failed to copy absolute path"), "error");
          }
        },
      },
      {
        id: "copy_rel",
        label: pick("复制相对路径", "Copy Relative Path"),
        onSelect: async () => {
          closeMenu();
          try {
            await navigator.clipboard?.writeText(resolved.relativePath);
            showToast(
              pick(
                `已复制相对路径：${resolved.relativePath}`,
                `Copied relative path: ${resolved.relativePath}`
              ),
              "ok"
            );
          } catch {
            showToast(pick("复制相对路径失败", "Failed to copy relative path"), "error");
          }
        },
      },
    ];
  }, [menu, resolved, effectiveCwd, pick, closeMenu, showToast]);

  const syncPillToIndex = useCallback((idx: number) => {
    const btn = itemRefs.current[idx];
    const listEl = listRef.current;
    if (!btn || !listEl) return;
    const box = measureRelativeBox(btn, listEl);
    if (!box || box.height <= 0) return;
    setHoverPill((prev) => ({
      y: Math.max(0, Math.round(box.y)),
      h: Math.round(box.height),
      visible: true,
      instant: !prev.visible,
    }));
  }, []);

  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target;
      if (target instanceof Node && menuRef.current?.contains(target)) return;
      closeMenu();
    };
    const onScroll = (e: Event) => {
      if (e.target instanceof Node && menuRef.current?.contains(e.target)) return;
      closeMenu();
    };
    const onResize = () => closeMenu();
    const onBlur = () => closeMenu();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeMenu();
        return;
      }
      const enabledIndices = items
        .map((it, i) => (it.disabled ? -1 : i))
        .filter((i) => i >= 0);
      if (enabledIndices.length === 0) return;

      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        const curPos = enabledIndices.indexOf(activeIdx);
        let nextPos: number;
        if (e.key === "ArrowDown") {
          nextPos = curPos < 0 ? 0 : (curPos + 1) % enabledIndices.length;
        } else {
          nextPos =
            curPos < 0
              ? enabledIndices.length - 1
              : (curPos - 1 + enabledIndices.length) % enabledIndices.length;
        }
        const nextIdx = enabledIndices[nextPos];
        setActiveIdx(nextIdx);
        syncPillToIndex(nextIdx);
        itemRefs.current[nextIdx]?.focus();
        return;
      }
      if (e.key === "Home") {
        e.preventDefault();
        e.stopPropagation();
        const nextIdx = enabledIndices[0];
        setActiveIdx(nextIdx);
        syncPillToIndex(nextIdx);
        itemRefs.current[nextIdx]?.focus();
        return;
      }
      if (e.key === "End") {
        e.preventDefault();
        e.stopPropagation();
        const nextIdx = enabledIndices[enabledIndices.length - 1];
        setActiveIdx(nextIdx);
        syncPillToIndex(nextIdx);
        itemRefs.current[nextIdx]?.focus();
        return;
      }
      if (e.key === "Enter" && activeIdx >= 0 && items[activeIdx] && !items[activeIdx].disabled) {
        e.preventDefault();
        e.stopPropagation();
        void items[activeIdx].onSelect();
      }
    };

    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("blur", onBlur);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [menu, items, activeIdx, closeMenu, syncPillToIndex]);

  if (!menu || !resolved) return null;

  return (
    <div
      ref={menuRef}
      {...({ popover: "manual" } as Record<string, string>)}
      role="menu"
      aria-label={cleanHeaderName || pick("文件操作菜单", "File Actions")}
      data-testid="file-ref-context-menu"
      className="ade-file-ctx-menu"
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="ade-file-ctx-head" title={resolved.absolutePath}>
        {cleanHeaderName}
      </div>
      <div className="ade-file-ctx-sep" role="separator" />
      <div
        ref={listRef}
        className="ade-file-ctx-list"
        onMouseLeave={() => {
          setActiveIdx(-1);
          setHoverPill((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        }}
      >
        <span
          aria-hidden="true"
          className={`sp-hover-pill ${hoverPill.instant ? "is-instant" : ""}`}
          style={{
            opacity: hoverPill.visible ? 1 : 0,
            height: hoverPill.h,
            transform: `translate3d(0, ${hoverPill.y}px, 0)`,
          }}
        />
        {items.map((item, idx) => (
          <button
            key={item.id}
            ref={(el) => {
              itemRefs.current[idx] = el;
            }}
            type="button"
            role="menuitem"
            disabled={item.disabled}
            data-testid={`file-ctx-item-${item.id}`}
            className={`ade-file-ctx-item ${activeIdx === idx ? "is-active" : ""}`}
            title={item.title}
            onMouseEnter={() => {
              if (item.disabled) return;
              setActiveIdx(idx);
              syncPillToIndex(idx);
            }}
            onFocus={() => {
              if (item.disabled) return;
              setActiveIdx(idx);
              syncPillToIndex(idx);
            }}
            onClick={() => void item.onSelect()}
          >
            <span className="ade-file-ctx-label">{item.label}</span>
            {item.hint && <span className="ade-file-ctx-hint mono">{item.hint}</span>}
          </button>
        ))}
      </div>
    </div>
  );
};
