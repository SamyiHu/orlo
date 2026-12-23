import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Minus,
  Plus,
  X,
} from "lucide-react";
import { api } from "../api/client";
import { useRunStore } from "../stores/runStore";
import { useWindowStore } from "../stores/windowStore";

const MIN_SCALE = 0.5;
const MAX_SCALE = 4;

async function copyImageToClipboard(src: string): Promise<"image" | "url"> {
  if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
    try {
      const resp = await fetch(src);
      const blob = await resp.blob();
      let pngBlob = blob;
      if (blob.type !== "image/png") {
        const img = new Image();
        img.crossOrigin = "anonymous";
        const objUrl = URL.createObjectURL(blob);
        try {
          await new Promise<void>((resolve, reject) => {
            img.onload = () => resolve();
            img.onerror = () => reject(new Error("decode failed"));
            img.src = objUrl;
          });
          const canvas = document.createElement("canvas");
          canvas.width = img.naturalWidth || img.width;
          canvas.height = img.naturalHeight || img.height;
          const ctx = canvas.getContext("2d");
          if (ctx) {
            ctx.drawImage(img, 0, 0);
            const converted = await new Promise<Blob | null>((r) =>
              canvas.toBlob((b) => r(b), "image/png")
            );
            if (converted) pngBlob = converted;
          }
        } finally {
          URL.revokeObjectURL(objUrl);
        }
      }
      await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
      return "image";
    } catch {
      // Fall through to URL/text copy
    }
  }
  await navigator.clipboard?.writeText(src);
  return "url";
}

export const ImageLightbox: React.FC = () => {
  const lightbox = useWindowStore((s) => s.lightbox);
  const closeImageLightbox = useWindowStore((s) => s.closeImageLightbox);
  const setLightboxIndex = useWindowStore((s) => s.setLightboxIndex);
  const showToast = useRunStore((s) => s.showToast);

  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [copied, setCopied] = useState(false);

  const dragOriginRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const didDragRef = useRef(false);

  const items = lightbox?.items ?? [];
  const total = items.length;
  const safeIndex = total > 0 ? Math.min(Math.max(lightbox?.index ?? 0, 0), total - 1) : 0;
  const current = total > 0 ? items[safeIndex] : null;

  const resetView = useCallback(() => {
    setScale(1);
    setPan({ x: 0, y: 0 });
    setDragging(false);
    dragOriginRef.current = null;
  }, []);

  useEffect(() => {
    resetView();
    setCopied(false);
  }, [current?.src, safeIndex, resetView]);

  const applyScale = useCallback((updater: (prev: number) => number) => {
    setScale((prev) => {
      const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, Number(updater(prev).toFixed(2))));
      if (next <= 1) {
        setPan({ x: 0, y: 0 });
      }
      return next;
    });
  }, []);

  const stepIndex = useCallback(
    (delta: number) => {
      if (total <= 1) return;
      setLightboxIndex((safeIndex + delta + total) % total);
    },
    [safeIndex, setLightboxIndex, total]
  );

  useEffect(() => {
    if (!current) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (document.querySelector(".sp-popover")) return;
        e.preventDefault();
        closeImageLightbox();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        stepIndex(-1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        stepIndex(1);
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        applyScale((z) => z + 0.25);
      } else if (e.key === "-") {
        e.preventDefault();
        applyScale((z) => z - 0.25);
      } else if (e.key === "0") {
        e.preventDefault();
        resetView();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [applyScale, closeImageLightbox, current, resetView, stepIndex]);

  if (!current) return null;

  const handleWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    applyScale((z) => z * factor);
  };

  const handlePointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || scale <= 1) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragOriginRef.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y };
    didDragRef.current = false;
    setDragging(true);
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    const origin = dragOriginRef.current;
    if (!origin) return;
    const dx = e.clientX - origin.x;
    const dy = e.clientY - origin.y;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      didDragRef.current = true;
    }
    setPan({ x: origin.panX + dx, y: origin.panY + dy });
  };

  const handlePointerUp = () => {
    if (!dragOriginRef.current) return;
    dragOriginRef.current = null;
    setDragging(false);
    window.setTimeout(() => {
      didDragRef.current = false;
    }, 0);
  };

  const handleDoubleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (scale > 1.05) {
      resetView();
    } else {
      setScale(2);
    }
  };

  const handleCopy = async () => {
    try {
      const mode = await copyImageToClipboard(current.src);
      setCopied(true);
      showToast(mode === "image" ? "已复制图片" : "已复制图片地址", "ok");
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      showToast("复制失败", "error");
    }
  };

  const handleDownload = () => {
    const rawTitle = (current.title || "image.png").trim();
    const filename = rawTitle.includes(".") ? rawTitle : `${rawTitle}.png`;
    const a = document.createElement("a");
    a.href = current.externalUrl || current.src;
    a.download = filename;
    a.click();
  };

  const handleRevealInFolder = async () => {
    if (!current.filePath) return;
    try {
      await api.revealLocalPath(current.filePath);
      showToast(`已在文件夹中显示：${current.title || "图片"}`, "ok");
    } catch (err: any) {
      showToast(err?.message || "无法打开所在文件夹", "error");
    }
  };

  return (
    <div
      className="ade-lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={current.title ? `图片预览 ${current.title}` : "图片预览"}
      onWheel={handleWheel}
      onClick={(e) => {
        if (didDragRef.current) return;
        if (e.target === e.currentTarget) {
          closeImageLightbox();
        }
      }}
    >
      {current.title && (
        <div className="ade-lightbox-caption" title={current.title}>
          <span className="ade-lightbox-caption-text">{current.title}</span>
        </div>
      )}

      <button
        type="button"
        className="ade-lightbox-close"
        title="关闭 (Esc)"
        aria-label="关闭图片预览"
        onClick={closeImageLightbox}
      >
        <X size={18} />
      </button>

      {total > 1 && (
        <>
          <button
            type="button"
            className="ade-lightbox-nav is-prev"
            title="上一张 (←)"
            aria-label="上一张"
            onClick={(e) => {
              e.stopPropagation();
              stepIndex(-1);
            }}
          >
            <ChevronLeft size={20} />
          </button>
          <button
            type="button"
            className="ade-lightbox-nav is-next"
            title="下一张 (→)"
            aria-label="下一张"
            onClick={(e) => {
              e.stopPropagation();
              stepIndex(1);
            }}
          >
            <ChevronRight size={20} />
          </button>
        </>
      )}

      <div
        className="ade-lightbox-stage"
        onClick={(e) => {
          if (didDragRef.current) return;
          if (e.target === e.currentTarget) {
            closeImageLightbox();
          }
        }}
      >
        <img
          src={current.src}
          alt={current.title || "预览图片"}
          draggable={false}
          className={`ade-lightbox-img ${scale > 1 ? (dragging ? "is-grabbing" : "is-zoomed") : ""}`}
          style={{
            transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})`,
            transition: dragging ? "none" : undefined,
          }}
          onDoubleClick={handleDoubleClick}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
        />
      </div>

      <div
        className="ade-lightbox-pill"
        onClick={(e) => e.stopPropagation()}
      >
        {total > 1 && (
          <>
            <span className="ade-lightbox-counter mono">
              {safeIndex + 1} / {total}
            </span>
            <span className="ade-lightbox-sep" aria-hidden="true" />
          </>
        )}

        <button
          type="button"
          className="ade-lightbox-btn"
          title="缩小 (-)"
          aria-label="缩小"
          disabled={scale <= MIN_SCALE}
          onClick={() => applyScale((z) => z - 0.25)}
        >
          <Minus size={14} />
        </button>
        <button
          type="button"
          className="ade-lightbox-pct mono"
          title="点击重置为适配大小 (0)"
          onClick={resetView}
        >
          {Math.round(scale * 100)}%
        </button>
        <button
          type="button"
          className="ade-lightbox-btn"
          title="放大 (+)"
          aria-label="放大"
          disabled={scale >= MAX_SCALE}
          onClick={() => applyScale((z) => z + 0.25)}
        >
          <Plus size={14} />
        </button>

        <span className="ade-lightbox-sep" aria-hidden="true" />

        <button
          type="button"
          className="ade-lightbox-btn"
          title="复制图片"
          aria-label="复制图片"
          onClick={() => void handleCopy()}
        >
          {copied ? <Check size={14} /> : <Copy size={14} />}
        </button>
        <button
          type="button"
          className="ade-lightbox-btn"
          title="下载原图"
          aria-label="下载原图"
          onClick={handleDownload}
        >
          <Download size={14} />
        </button>
        {current.filePath && (
          <button
            type="button"
            className="ade-lightbox-btn"
            title="在文件夹中显示"
            aria-label="在文件夹中显示"
            onClick={() => void handleRevealInFolder()}
          >
            <FolderOpen size={14} />
          </button>
        )}
        {current.externalUrl && (
          <a
            href={current.externalUrl}
            target="_blank"
            rel="noreferrer"
            className="ade-lightbox-btn"
            title="在浏览器中打开"
            aria-label="在浏览器中打开"
          >
            <ExternalLink size={14} />
          </a>
        )}
      </div>
    </div>
  );
};
