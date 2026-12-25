import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { SelectPopover, type SelectOption } from "./SelectPopover";
import {
  Activity,
  ArrowUp,
  AtSign,
  Blocks,
  Brain,
  ClipboardCheck,
  Compass,
  Cpu,
  Eraser,
  FileCode2,
  FileDiff,
  FileText,
  FlaskConical,
  FolderOpen,
  HelpCircle,
  ImagePlus,
  Layers,
  Loader2,
  Palette,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ScanSearch,
  Slash,
  Sparkles,
  Square,
  SquarePen,
  Terminal,
  Workflow,
  Wrench,
  X,
} from "lucide-react";
import { api, appendAuthToken } from "../api/client";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { useWindowStore } from "../stores/windowStore";
import type { ChatAttachment } from "../types";
import {
  loadUiPrefs,
  subscribeUiPrefs,
  type BusySendMode,
  type SendShortcutMode,
} from "../utils/uiPrefs";
import {
  FOOTER_PILL_FLOORS,
  computePillMinWidth,
  pickComposerFooterTier,
  type ComposerFooterTier,
  type FooterFitMetrics,
} from "../utils/composerFooterLayout";
import { ModelPickerPopover } from "./ModelPickerPopover";
import { CODE_ONLY_PROMPT_SENTINEL, FILE_ONLY_PROMPT_SENTINEL } from "../utils/userMessageContext";

const ACCEPTED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_ATTACHED_IMAGES = 8;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

function SlashCmdIcon({ cmd, size = 15 }: { cmd: string; size?: number }) {
  const key = cmd.toLowerCase();
  if (key === "new") return <SquarePen size={size} strokeWidth={1.7} />;
  if (key === "diff") return <FileDiff size={size} strokeWidth={1.7} />;
  if (key === "run") return <Play size={size} strokeWidth={1.7} />;
  if (key === "memory") return <Brain size={size} strokeWidth={1.7} />;
  if (key === "compact") return <Layers size={size} strokeWidth={1.7} />;
  if (key === "evolve") return <Sparkles size={size} strokeWidth={1.7} />;
  if (key === "theme") return <Palette size={size} strokeWidth={1.7} />;
  if (key === "reconnect") return <RefreshCw size={size} strokeWidth={1.7} />;
  if (key === "studio") return <Workflow size={size} strokeWidth={1.7} />;
  if (key === "clear") return <Eraser size={size} strokeWidth={1.7} />;
  if (key === "status") return <Activity size={size} strokeWidth={1.7} />;
  if (key === "review") return <ScanSearch size={size} strokeWidth={1.7} />;
  if (key === "test") return <FlaskConical size={size} strokeWidth={1.7} />;
  if (key === "ft") return <Cpu size={size} strokeWidth={1.7} />;
  if (key === "swarm") return <Layers size={size} strokeWidth={1.7} />;
  if (key === "router") return <Compass size={size} strokeWidth={1.7} />;
  if (key === "heal") return <Wrench size={size} strokeWidth={1.7} />;
  if (key === "fix") return <Sparkles size={size} strokeWidth={1.7} />;
  if (key === "audit") return <ClipboardCheck size={size} strokeWidth={1.7} />;
  if (key === "why") return <HelpCircle size={size} strokeWidth={1.7} />;
  if (key === "rerun") return <RotateCcw size={size} strokeWidth={1.7} />;
  return <Terminal size={size} strokeWidth={1.7} />;
}

export interface ContextChip {
  id: string;
  kind: "node" | "skill" | "file" | "tool" | "workflow" | "code";
  label: string;
  value: string;
  path?: string;
  lineRange?: string;
  language?: string;
  snippet?: string;
}

export interface SlashSubOption {
  value: string;
  label?: string;
  desc: string;
  /** true = clicking/Enter runs command immediately; false = fills `/${cmd} ${value}` for further typing */
  execute?: boolean;
}

export interface SlashCommandDef {
  cmd: string;
  label: string;
  desc: string;
  kind?: "action" | "template";
  argHint?: string;
  expectsArgs?: boolean;
  subOptions?: SlashSubOption[];
  template?: string;
}

export interface ConfigOptionValue {
  value: string;
  name: string;
  description?: string;
}

export interface ConfigOptionGroup {
  group: string;
  name: string;
  options: ConfigOptionValue[];
}

export interface ConfigOptionItem {
  id: string;
  name: string;
  category?: string;
  currentValue?: string;
  options?: Array<ConfigOptionValue | ConfigOptionGroup>;
}

interface AgentComposerProps {
  placeholder: string;
  providerId: string;
  onChangeProvider: (pid: string) => void;
  configOptions?: ConfigOptionItem[];
  onChangeConfig?: (configId: string, value: string, label?: string) => void;
  loadingModels?: boolean;
  turning: boolean;
  disabled?: boolean;
  slashCommands?: SlashCommandDef[];
  autoAttachSelectedNode?: boolean;
  allowImages?: boolean;
  contextMode?: "canvas" | "thread";
  projectId?: string;
  worktreePath?: string;
  variant?: "dock" | "hero" | "main";
  extraFooterLeft?: React.ReactNode;
  /** Optional controlled draft — lets the parent store persist unsent text/chips across unmounts. */
  draftText?: string;
  onDraftTextChange?: (text: string) => void;
  draftChips?: ContextChip[];
  onDraftChipsChange?: (chips: ContextChip[]) => void;
  onSlashCommand?: (cmd: string, args: string, chips: ContextChip[]) => boolean | void | Promise<boolean | void>;
  onSend: (
    composedPrompt: string,
    rawText: string,
    chips: ContextChip[],
    attachments?: ChatAttachment[],
    busyMode?: BusySendMode
  ) => void;
  onStop?: () => void;
  stopping?: boolean;
  allowQueueWhileTurning?: boolean;
  queuedCount?: number;
}

export const AgentComposer: React.FC<AgentComposerProps> = ({
  placeholder,
  providerId,
  onChangeProvider,
  configOptions = [],
  onChangeConfig,
  loadingModels = false,
  turning,
  disabled = false,
  slashCommands = [],
  autoAttachSelectedNode = true,
  allowImages = true,
  contextMode = "canvas",
  projectId,
  worktreePath,
  variant = "dock",
  extraFooterLeft,
  draftText,
  onDraftTextChange,
  draftChips,
  onDraftChipsChange,
  onSlashCommand,
  onSend,
  onStop,
  stopping = false,
  allowQueueWhileTurning = false,
}) => {
  const activeGraph = useGraphStore((s) => s.activeGraph);
  const selectedNodeId = useGraphStore((s) => s.selectedNodeId);
  const skills = useGraphStore((s) => s.skills);
  const overview = useRunStore((s) => s.overview);
  const openFsPicker = useRunStore((s) => s.openFsPicker);
  const showToast = useRunStore((s) => s.showToast);
  const openImageLightbox = useWindowStore((s) => s.openImageLightbox);

  const [innerText, setInnerText] = useState("");
  const [innerChips, setInnerChips] = useState<ContextChip[]>([]);
  const [images, setImages] = useState<ChatAttachment[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const text = draftText !== undefined ? draftText : innerText;
  const chips = draftChips !== undefined ? draftChips : innerChips;
  const chipsRef = useRef<ContextChip[]>(chips);
  chipsRef.current = chips;
  const setText = (next: string | ((prev: string) => string)) => {
    const value = typeof next === "function" ? next(text) : next;
    if (onDraftTextChange) onDraftTextChange(value);
    else setInnerText(value);
  };
  const setChips = (next: ContextChip[] | ((prev: ContextChip[]) => ContextChip[])) => {
    const value = typeof next === "function" ? next(chipsRef.current) : next;
    chipsRef.current = value;
    if (onDraftChipsChange) onDraftChipsChange(value);
    else setInnerChips(value);
  };
  const [dismissedAutoNode, setDismissedAutoNode] = useState<string | null>(null);
  const [menuMode, setMenuMode] = useState<"none" | "mention" | "slash" | "slash_arg">("none");
  const [activeSlashCmd, setActiveSlashCmd] = useState("");
  const [menuQuery, setMenuQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [plusHoverPill, setPlusHoverPill] = useState<{
    y: number;
    h: number;
    visible: boolean;
    instant: boolean;
  }>({ y: 0, h: 0, visible: false, instant: true });
  const [sendShortcut, setSendShortcut] = useState<SendShortcutMode>(() => loadUiPrefs().sendShortcut || "enter");
  const [projectFiles, setProjectFiles] = useState<Array<{ path: string; name: string; dir: string; language: string }>>([]);
  const filesCacheRef = useRef<Map<string, Array<{ path: string; name: string; dir: string; language: string }>>>(new Map());

  useEffect(
    () =>
      subscribeUiPrefs((next) => {
        setSendShortcut(next.sendShortcut || "enter");
      }),
    []
  );

  useEffect(() => {
    if (menuMode !== "mention" || !projectId || projectId === "__none__") {
      return;
    }
    const q = menuQuery.trim();
    const cacheKey = `${projectId}::${worktreePath || ""}`;
    if (!q && filesCacheRef.current.has(cacheKey)) {
      setProjectFiles(filesCacheRef.current.get(cacheKey) || []);
      return;
    }
    const ac = new AbortController();
    const timer = window.setTimeout(() => {
      void api
        .listProjectFiles(projectId, { q: q || undefined, worktreePath, limit: 16 }, { signal: ac.signal })
        .then((res) => {
          if (ac.signal.aborted) return;
          const list = Array.isArray(res?.files) ? res.files : [];
          if (!q) {
            filesCacheRef.current.set(cacheKey, list);
          }
          setProjectFiles(list);
        })
        .catch(() => {});
    }, q ? 80 : 0);
    return () => {
      window.clearTimeout(timer);
      ac.abort();
    };
  }, [menuMode, menuQuery, projectId, worktreePath]);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const suppressNextNewlineUntilRef = useRef<number>(0);
  const plusWrapRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);
  const footerMetricsRef = useRef<FooterFitMetrics>({ fullWidth: 0, minRowWidth: 0 });
  const footerTierRef = useRef<ComposerFooterTier>("full");
  const [footerTier, setFooterTier] = useState<ComposerFooterTier>("full");
  const imgInputRef = useRef<HTMLInputElement>(null);
  const popoverListRef = useRef<HTMLDivElement>(null);
  const composerCardRef = useRef<HTMLDivElement>(null);
  const blobUrlsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    return () => {
      blobUrlsRef.current.forEach((u) => URL.revokeObjectURL(u));
      blobUrlsRef.current.clear();
    };
  }, []);

  useEffect(() => {
    if (menuMode === "none") return;
    const activeEl = popoverListRef.current?.querySelector(".popover-item.active") as HTMLElement | null;
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [activeIdx, menuMode]);

  const attachImageFiles = async (rawFiles: FileList | File[]) => {
    if (!allowImages) return;
    const files = Array.from(rawFiles || []).filter((f) => {
      if (ACCEPTED_IMAGE_TYPES.has(f.type)) return true;
      return /\.(png|jpe?g|webp|gif)$/i.test(f.name || "");
    });
    if (files.length === 0) {
      showToast("仅支持 PNG / JPEG / WebP / GIF 图片格式", "error");
      return;
    }
    const remaining = Math.max(0, MAX_ATTACHED_IMAGES - images.length);
    if (remaining === 0) {
      showToast(`单条消息最多附带 ${MAX_ATTACHED_IMAGES} 张图片`, "info");
      return;
    }
    const batch = files.slice(0, remaining);
    for (const file of batch) {
      if (file.size > MAX_IMAGE_BYTES) {
        showToast(`图片 ${file.name} 超过 20 MB 限制`, "error");
        continue;
      }
      const tempId = `tmp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const previewUrl = URL.createObjectURL(file);
      blobUrlsRef.current.add(previewUrl);
      const placeholder: ChatAttachment = {
        id: tempId,
        name: file.name || "image.png",
        mime_type: file.type || "image/png",
        path: "",
        url: "",
        size_bytes: file.size,
        previewUrl,
        uploading: true,
      };
      setImages((prev) => [...prev, placeholder]);
      try {
        const uploaded = await api.uploadChatAttachment(file);
        setImages((prev) =>
          prev.map((item) =>
            item.id === tempId ? { ...uploaded, previewUrl, uploading: false } : item
          )
        );
      } catch (err: any) {
        URL.revokeObjectURL(previewUrl);
        blobUrlsRef.current.delete(previewUrl);
        setImages((prev) => prev.filter((item) => item.id !== tempId));
        showToast(err?.message || `上传图片 ${file.name} 失败`, "error");
      }
    }
  };

  const isImageFileName = (name: string) => /\.(png|jpe?g|webp|gif)$/i.test(name || "");

  const attachDroppedFiles = async (rawFiles: FileList | File[]) => {
    const all = Array.from(rawFiles || []);
    if (all.length === 0) return;
    const imageBatch: File[] = [];
    const generalBatch: File[] = [];
    for (const f of all) {
      if (allowImages && (ACCEPTED_IMAGE_TYPES.has(f.type) || isImageFileName(f.name))) {
        imageBatch.push(f);
      } else {
        generalBatch.push(f);
      }
    }
    if (imageBatch.length > 0) {
      await attachImageFiles(imageBatch);
    }
    let addedGeneral = 0;
    for (const file of generalBatch) {
      const nativePath = typeof (file as any)?.path === "string" ? String((file as any).path).trim() : "";
      if (nativePath) {
        addChip({
          id: `file:${nativePath}`,
          kind: "file",
          label: nativePath.split(/[\\/]/).pop() || file.name || nativePath,
          value: nativePath,
        });
        addedGeneral += 1;
        continue;
      }
      if (file.size > MAX_IMAGE_BYTES) {
        showToast(`文件 ${file.name} 超过 20 MB 限制`, "error");
        continue;
      }
      if (file.size === 0) {
        showToast(`无法读取空文件或目录「${file.name}」，请通过 + → 附加文件夹选择`, "info");
        continue;
      }
      try {
        const uploaded = await api.uploadDroppedFile(file);
        addChip({
          id: `file:${uploaded.path}`,
          kind: "file",
          label: uploaded.name || file.name,
          value: uploaded.path,
        });
        addedGeneral += 1;
      } catch (err: any) {
        showToast(err?.message || `添加文件 ${file.name} 失败`, "error");
      }
    }
    if (addedGeneral > 0) {
      textareaRef.current?.focus();
      showToast(`已附加 ${addedGeneral} 个文件到上下文`, "ok");
    }
  };

  const attachDroppedPathsRef = useRef<(paths: string[]) => Promise<void>>(async () => {});
  attachDroppedPathsRef.current = async (rawPaths: string[]) => {
    const cleaned = rawPaths.map((p) => p.trim()).filter(Boolean);
    if (cleaned.length === 0) return;
    let addedChips = 0;
    let addedImgs = 0;
    for (const rawPath of cleaned) {
      if (allowImages && isImageFileName(rawPath)) {
        if (images.length + addedImgs >= MAX_ATTACHED_IMAGES) {
          showToast(`单条消息最多附带 ${MAX_ATTACHED_IMAGES} 张图片`, "info");
          continue;
        }
        try {
          const uploaded = await api.attachImageFromPath(rawPath);
          setImages((prev) => [...prev, { ...uploaded, uploading: false }]);
          addedImgs += 1;
          continue;
        } catch {
          // If reading as image fails (e.g. directory named .png), fall back to path chip
        }
      }
      const norm = rawPath.replace(/\\/g, "/");
      const label = norm.replace(/\/+$/, "").split("/").filter(Boolean).pop() || norm;
      addChip({
        id: `file:${norm}`,
        kind: "file",
        label,
        value: norm,
      });
      addedChips += 1;
    }
    if (addedChips > 0 || addedImgs > 0) {
      textareaRef.current?.focus();
      const total = addedChips + addedImgs;
      showToast(`已拖入 ${total} 项到输入框上下文`, "ok");
    }
  };

  // Native Tauri v2 OS drag-and-drop bridge (WebView2 swallows HTML5 drop when dragDropEnabled=true)
  useEffect(() => {
    const isDropTarget = (x?: number, y?: number): boolean => {
      const cardEl = composerCardRef.current;
      if (!cardEl) return false;
      // Ignore if an open Top-Layer modal dialog is blocking the workspace
      if (document.querySelector("dialog[open]")) return false;
      const cardRect = cardEl.getBoundingClientRect();
      if (cardRect.width <= 0 || cardRect.height <= 0) return false;

      if (typeof x === "number" && typeof y === "number") {
        const dpr = window.devicePixelRatio || 1;
        const cx = x / dpr;
        const cy = y / dpr;
        const hitEl =
          (cardEl.closest(".ade-home-console") as HTMLElement | null) ||
          (cardEl.closest(".ade-composer-dock") as HTMLElement | null) ||
          cardEl;
        const r = hitEl.getBoundingClientRect();
        const pad = 28;
        if (cx >= r.left - pad && cx <= r.right + pad && cy >= r.top - pad && cy <= r.bottom + pad) {
          return true;
        }
        // If user drops anywhere inside the main chat column (outside floating/dock panels), accept on the main composer
        const mainCol = cardEl.closest(".ade-main-column") as HTMLElement | null;
        if (mainCol) {
          const mr = mainCol.getBoundingClientRect();
          if (cx >= mr.left && cx <= mr.right && cy >= mr.top && cy <= mr.bottom) {
            return true;
          }
        }
        return false;
      }
      return true;
    };

    const onNativeDrag = (e: Event) => {
      const detail = (e as CustomEvent<{ kind?: string; paths?: string[]; x?: number; y?: number }>).detail;
      if (!detail?.kind) return;
      if (detail.kind === "leave") {
        setDragOver(false);
        return;
      }
      const hit = isDropTarget(detail.x, detail.y);
      if (detail.kind === "enter" || detail.kind === "over") {
        setDragOver(hit);
        return;
      }
      if (detail.kind === "drop") {
        setDragOver(false);
        if (hit && Array.isArray(detail.paths) && detail.paths.length > 0) {
          void attachDroppedPathsRef.current(detail.paths);
        }
      }
    };
    window.addEventListener("wf:native-drag", onNativeDrag);
    return () => window.removeEventListener("wf:native-drag", onNativeDrag);
  }, []);

  const removeImage = (id: string) => {
    setImages((prev) => {
      const target = prev.find((x) => x.id === id);
      if (target?.previewUrl && blobUrlsRef.current.has(target.previewUrl)) {
        URL.revokeObjectURL(target.previewUrl);
        blobUrlsRef.current.delete(target.previewUrl);
      }
      return prev.filter((x) => x.id !== id);
    });
  };

  const clearImages = () => {
    setImages((prev) => {
      for (const item of prev) {
        if (item.previewUrl && blobUrlsRef.current.has(item.previewUrl)) {
          URL.revokeObjectURL(item.previewUrl);
          blobUrlsRef.current.delete(item.previewUrl);
        }
      }
      return [];
    });
  };

  useEffect(() => {
    if (!plusMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (plusWrapRef.current && !plusWrapRef.current.contains(e.target as Node)) {
        setPlusMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPlusMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [plusMenuOpen]);

  const selectedNode = useMemo(
    () => activeGraph?.nodes.find((n) => n.id === selectedNodeId) || null,
    [activeGraph, selectedNodeId]
  );

  // Reset dismissed state when selected node changes
  useEffect(() => {
    setDismissedAutoNode(null);
  }, [selectedNodeId]);

  const isDock = variant === "dock";
  const isHero = variant === "hero";

  const footerContentKey = useMemo(() => {
    const optSig = configOptions
      .slice(0, 4)
      .map((o) => {
        const cur = o.currentValue || "";
        let curName = "";
        for (const entry of o.options || []) {
          if ("options" in entry && Array.isArray(entry.options)) {
            const hit = entry.options.find((sub) => sub.value === cur);
            if (hit) {
              curName = hit.name || hit.value;
              break;
            }
          } else if ("value" in entry && entry.value === cur) {
            curName = entry.name || entry.value;
            break;
          }
        }
        return `${o.id}:${cur}:${curName}:${o.name || ""}`;
      })
      .join("|");
    const hasFooterSendable = Boolean(
      text.trim() ||
        images.some((img) => !img.uploading && img.url) ||
        chips.length > 0 ||
        (autoAttachSelectedNode && selectedNode && dismissedAutoNode !== selectedNode.id)
    );
    return `${variant}|${providerId}|${loadingModels ? 1 : 0}|${extraFooterLeft ? 1 : 0}|${turning ? 1 : 0}|${hasFooterSendable ? 1 : 0}|${optSig}`;
  }, [variant, providerId, loadingModels, extraFooterLeft, turning, text, images, chips, autoAttachSelectedNode, selectedNode, dismissedAutoNode, configOptions]);

  // Measure actual required full width vs. icon-only + 1.5-char readability floor dynamically:
  // only compress when display space is genuinely insufficient to fit all options in full.
  useLayoutEffect(() => {
    const footerEl = footerRef.current;
    if (!footerEl) return;

    const measureAndApply = (remeasureContent: boolean) => {
      const availWidth = Math.floor(footerEl.clientWidth);
      if (availWidth <= 0) return;

      if (remeasureContent || footerMetricsRef.current.fullWidth <= 0) {
        const prevMeasure = footerEl.dataset.footerMeasure;
        footerEl.dataset.footerMeasure = "full";

        const style = window.getComputedStyle(footerEl);
        const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
        const leftEl = footerEl.querySelector<HTMLElement>(".composer-footer-left");
        const rightEl = footerEl.querySelector<HTMLElement>(".composer-footer-right");
        const fullGap = isDock ? 6 : 10;
        const fullLeftItemGap = isDock ? 3 : 6;
        const fullRightItemGap = isDock ? 4 : 8;

        const iconOnlyW = isDock ? FOOTER_PILL_FLOORS.dockIconOnly : FOOTER_PILL_FLOORS.iconOnly;
        const plusW = isDock ? 24 : 26;
        const sendW = isDock ? 26 : 28;
        const compactPadX = isDock ? 14 : 20;
        const itemGap = isDock ? 3 : 4;
        const groupGap = isDock ? 4 : 6;
        const chromeDelta = isDock ? 4 : 8;
        const effortChromeDelta = isDock ? 3 : 5;

        let leftChildrenFull = 0;
        let leftMin = 0;
        let leftCount = 0;
        if (leftEl) {
          for (const child of Array.from(leftEl.children) as HTMLElement[]) {
            const rectW = Math.ceil(child.getBoundingClientRect().width);
            if (rectW <= 0) continue;
            leftCount += 1;
            leftChildrenFull += rectW;
            if (child.classList.contains("composer-plus-wrap")) {
              leftMin += plusW;
            } else if (child.querySelector(".sp-leading-icon")) {
              leftMin += iconOnlyW;
            } else {
              const floor = child.classList.contains("composer-provider-pill")
                ? isDock
                  ? FOOTER_PILL_FLOORS.dockProvider
                  : FOOTER_PILL_FLOORS.provider
                : isDock
                ? FOOTER_PILL_FLOORS.dockGeneric
                : FOOTER_PILL_FLOORS.generic;
              const pillMin = computePillMinWidth(rectW, floor, chromeDelta);
              child.style.setProperty("--pill-min-w", `${pillMin}px`);
              leftMin += pillMin;
            }
          }
          if (leftCount > 1) {
            leftChildrenFull += (leftCount - 1) * fullLeftItemGap;
            leftMin += (leftCount - 1) * itemGap;
          }
          leftEl.style.setProperty("--group-min-w", `${Math.ceil(leftMin)}px`);
        }

        let rightChildrenFull = 0;
        let rightMin = 0;
        let rightCount = 0;
        if (rightEl) {
          for (const child of Array.from(rightEl.children) as HTMLElement[]) {
            const rectW = Math.ceil(child.getBoundingClientRect().width);
            if (rectW <= 0) continue;
            rightCount += 1;
            if (child.classList.contains("composer-send-btn")) {
              rightChildrenFull += rectW;
              rightMin += sendW;
            } else if (child.classList.contains("composer-model-cluster")) {
              let clusterFull = 0;
              let clusterMin = 0;
              let clusterCount = 0;
              for (const item of Array.from(child.children) as HTMLElement[]) {
                const itemW = Math.ceil(item.getBoundingClientRect().width);
                if (itemW <= 0) continue;
                clusterCount += 1;
                clusterFull += itemW;
                if (item.querySelector(".sp-leading-icon")) {
                  clusterMin += iconOnlyW;
                } else if (item.classList.contains("model-picker-trigger")) {
                  const floor = isDock ? FOOTER_PILL_FLOORS.dockModel : FOOTER_PILL_FLOORS.model;
                  const pillMin = computePillMinWidth(itemW, floor, chromeDelta);
                  item.style.setProperty("--pill-min-w", `${pillMin}px`);
                  clusterMin += pillMin;
                } else {
                  const floor = isDock ? FOOTER_PILL_FLOORS.dockEffort : FOOTER_PILL_FLOORS.effort;
                  const pillMin = computePillMinWidth(itemW, floor, effortChromeDelta);
                  item.style.setProperty("--pill-min-w", `${pillMin}px`);
                  clusterMin += pillMin;
                }
              }
              if (clusterCount > 1) {
                clusterFull += (clusterCount - 1) * 2;
                clusterMin += (clusterCount - 1) * 2;
              }
              child.style.setProperty("--group-min-w", `${Math.ceil(clusterMin)}px`);
              rightChildrenFull += Math.max(rectW, clusterFull);
              rightMin += clusterMin;
            } else {
              rightChildrenFull += rectW;
              rightMin += rectW;
            }
          }
          if (rightCount > 1) {
            rightChildrenFull += (rightCount - 1) * fullRightItemGap;
            rightMin += (rightCount - 1) * itemGap;
          }
          rightEl.style.setProperty("--group-min-w", `${Math.ceil(rightMin)}px`);
        }

        const leftFull = leftEl
          ? Math.max(Math.ceil(leftEl.getBoundingClientRect().width), Math.ceil(leftChildrenFull))
          : 0;
        const rightFull = rightEl
          ? Math.max(Math.ceil(rightEl.getBoundingClientRect().width), Math.ceil(rightChildrenFull))
          : 0;
        const fullWidth = Math.ceil(padX + leftFull + rightFull + fullGap);
        const minRowWidth = Math.ceil(compactPadX + leftMin + rightMin + groupGap + 4);
        footerMetricsRef.current = { fullWidth, minRowWidth };
        footerEl.dataset.footerFullW = String(fullWidth);
        footerEl.dataset.footerMinW = String(minRowWidth);

        if (prevMeasure === undefined) {
          delete footerEl.dataset.footerMeasure;
        } else {
          footerEl.dataset.footerMeasure = prevMeasure;
        }
      }

      const nextTier = pickComposerFooterTier(
        availWidth,
        footerMetricsRef.current,
        footerTierRef.current
      );
      if (nextTier !== footerTierRef.current) {
        footerTierRef.current = nextTier;
        setFooterTier(nextTier);
      }
    };

    measureAndApply(true);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => measureAndApply(false));
      ro.observe(footerEl);
    }

    let mo: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined") {
      mo = new MutationObserver((records) => {
        const onlyPlusMenu = records.every((r) => {
          const target = r.target instanceof Element ? r.target : r.target.parentElement;
          if (target?.closest(".composer-plus-menu")) return true;
          const nodes = [...Array.from(r.addedNodes), ...Array.from(r.removedNodes)];
          return (
            nodes.length > 0 &&
            nodes.every((n) => n instanceof Element && n.classList.contains("composer-plus-menu"))
          );
        });
        if (!onlyPlusMenu) {
          measureAndApply(true);
        }
      });
      mo.observe(footerEl, { childList: true, subtree: true, characterData: true });
    }

    let cancelled = false;
    if (typeof document !== "undefined" && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (!cancelled) measureAndApply(true);
      });
    }

    return () => {
      cancelled = true;
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [footerContentKey, isDock]);

  // Auto-grow textarea cleanly (compact 30..96px in canvas dock, sleek 40..140px in main, 60..148px in classic hero)
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const minH = isDock ? 30 : isHero ? 60 : 40;
    const maxH = isDock ? 96 : isHero ? 148 : 140;
    el.style.height = "auto";
    el.style.height = `${Math.min(maxH, Math.max(minH, el.scrollHeight))}px`;
  }, [text, isDock, isHero]);

  const effectiveChips = useMemo(() => {
    const list = [...chips];
    if (
      autoAttachSelectedNode &&
      selectedNode &&
      dismissedAutoNode !== selectedNode.id &&
      !list.some((c) => c.kind === "node" && c.value === selectedNode.id)
    ) {
      list.unshift({
        id: `auto:${selectedNode.id}`,
        kind: "node",
        label: selectedNode.name,
        value: selectedNode.id,
      });
    }
    return list;
  }, [autoAttachSelectedNode, chips, dismissedAutoNode, selectedNode]);

  const mentionCandidates = useMemo(() => {
    const q = menuQuery.toLowerCase();
    const out: Array<{ id: string; kind: ContextChip["kind"]; label: string; value: string; sub: string }> = [];
    if (contextMode === "canvas") {
      for (const n of activeGraph?.nodes || []) {
        if (!q || n.id.toLowerCase().includes(q) || n.name.toLowerCase().includes(q)) {
          out.push({ id: `node:${n.id}`, kind: "node", label: n.name, value: n.id, sub: `节点 · ${n.kind}` });
        }
      }
    } else {
      if (projectId && projectId !== "__none__") {
        for (const f of projectFiles) {
          out.push({
            id: `file:${f.path}`,
            kind: "file",
            label: f.name,
            value: f.path,
            sub: f.dir ? `文件 · ${f.dir}` : "项目文件",
          });
        }
      }
      for (const wf of overview?.workflows || []) {
        if (!q || wf.id.toLowerCase().includes(q) || wf.name.toLowerCase().includes(q)) {
          out.push({ id: `wf:${wf.id}`, kind: "workflow", label: wf.name, value: wf.id, sub: "工作流" });
        }
      }
    }
    for (const sk of skills) {
      if (!q || sk.name.toLowerCase().includes(q) || sk.description.toLowerCase().includes(q)) {
        out.push({ id: `skill:${sk.name}`, kind: "skill", label: sk.name, value: sk.name, sub: `Skill · ${sk.source}` });
      }
    }
    for (const tid of Object.keys(overview?.tools || {})) {
      if (!q || tid.toLowerCase().includes(q)) {
        out.push({ id: `tool:${tid}`, kind: "tool", label: tid, value: tid, sub: "插件工具" });
      }
    }
    return out.slice(0, 20);
  }, [activeGraph, contextMode, menuQuery, overview, projectFiles, projectId, skills]);

  const filteredSlashes = useMemo(() => {
    const q = menuQuery.toLowerCase();
    return slashCommands.filter(
      (c) => !q || c.cmd.toLowerCase().includes(q) || c.label.toLowerCase().includes(q)
    );
  }, [menuQuery, slashCommands]);

  const activeSlashDef = useMemo(
    () => slashCommands.find((c) => c.cmd.toLowerCase() === activeSlashCmd.toLowerCase()) || null,
    [activeSlashCmd, slashCommands]
  );

  const filteredSlashArgs = useMemo(() => {
    if (!activeSlashDef?.subOptions?.length) return [];
    const q = menuQuery.trim().toLowerCase();
    return activeSlashDef.subOptions.filter(
      (opt) =>
        !q ||
        opt.value.toLowerCase().includes(q) ||
        (opt.label || "").toLowerCase().includes(q) ||
        opt.desc.toLowerCase().includes(q)
    );
  }, [activeSlashDef, menuQuery]);

  const handleInputChange = (val: string) => {
    setText(val);
    const mAt = val.match(/(?:^|\s)@([^\s]*)$/);
    if (mAt) {
      setMenuMode("mention");
      setMenuQuery(mAt[1] || "");
      setActiveIdx(0);
      return;
    }
    const mSlashArg = val.match(/^\/([a-zA-Z0-9_-]+)\s+([^\n]*)$/);
    if (mSlashArg && slashCommands.length > 0) {
      const matchedCmd = slashCommands.find(
        (c) => c.cmd.toLowerCase() === mSlashArg[1].toLowerCase()
      );
      if (matchedCmd?.subOptions?.length) {
        setMenuMode("slash_arg");
        setActiveSlashCmd(matchedCmd.cmd);
        setMenuQuery(mSlashArg[2] || "");
        setActiveIdx(0);
        return;
      }
      setMenuMode("none");
      return;
    }
    const mSlash = val.match(/^\/([^\s]*)$/);
    if (mSlash && slashCommands.length > 0) {
      setMenuMode("slash");
      setMenuQuery(mSlash[1] || "");
      setActiveIdx(0);
      return;
    }
    setMenuMode("none");
  };

  const addChip = (chip: ContextChip) => {
    setChips((prev) => (prev.some((c) => c.id === chip.id) ? prev : [...prev, chip]));
  };

  const focusTextareaEnd = () => {
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const len = el.value.length;
      el.setSelectionRange(len, len);
    });
  };

  const pickMention = (item: (typeof mentionCandidates)[number]) => {
    addChip({ id: item.id, kind: item.kind, label: item.label, value: item.value });
    setText((prev) => prev.replace(/(?:^|\s)@[^\s]*$/, (m) => (m.startsWith(" ") ? " " : "")));
    setMenuMode("none");
    focusTextareaEnd();
  };

  const pickSlash = (item: SlashCommandDef, forceFill = false) => {
    const needsArgs = Boolean(item.expectsArgs || item.argHint || item.subOptions?.length);
    if (!forceFill && item.kind === "action" && !needsArgs && onSlashCommand) {
      setMenuMode("none");
      if (item.cmd === "clear") {
        setText("");
        setChips([]);
        clearImages();
      } else {
        setText("");
      }
      void onSlashCommand(item.cmd, "", effectiveChips);
      focusTextareaEnd();
      return;
    }
    if (item.kind === "template" && item.template) {
      setMenuMode("none");
      setText(item.template);
      focusTextareaEnd();
      return;
    }
    // Parameterized slash command: fill `/<cmd> ` so the user can pick a sub-option or type free-form args
    setText(`/${item.cmd} `);
    if (item.subOptions?.length) {
      setMenuMode("slash_arg");
      setActiveSlashCmd(item.cmd);
      setMenuQuery("");
      setActiveIdx(0);
    } else {
      setMenuMode("none");
    }
    focusTextareaEnd();
  };

  const pickSlashArg = (cmd: string, opt: SlashSubOption) => {
    setMenuMode("none");
    if (opt.execute && onSlashCommand) {
      setText("");
      void onSlashCommand(cmd, opt.value.trim(), effectiveChips);
      focusTextareaEnd();
      return;
    }
    const suffix = opt.value.endsWith(" ") ? opt.value : `${opt.value} `;
    setText(`/${cmd} ${suffix}`);
    focusTextareaEnd();
  };

  const readyImages = images.filter((img) => !img.uploading && img.url);
  const hasUploadingImages = images.some((img) => img.uploading);
  const hasSendableContent = Boolean(text.trim() || readyImages.length > 0 || effectiveChips.length > 0);

  const buildContextLines = (chipList: ContextChip[]) =>
    chipList.map((c) => {
      if (c.kind === "node") {
        return `- 聚焦画布节点: \`${c.value}\` (${c.label})`;
      }
      if (c.kind === "workflow") {
        return `- 关联工作流: \`${c.value}\` (${c.label})`;
      }
      if (c.kind === "skill") {
        return `- 挂载/参考本地 Skill: \`${c.value}\``;
      }
      if (c.kind === "file") {
        return `- 关联本地路径: \`${c.value}\``;
      }
      if (c.kind === "code") {
        const header = `- 引用代码片段: \`${c.value}\` (${c.label})`;
        const snip = (c.snippet || "").replace(/\r\n/g, "\n").trimEnd();
        if (!snip) return header;
        const lang = c.language && c.language !== "plaintext" ? c.language : "";
        const indented = snip
          .split("\n")
          .map((ln) => `  ${ln}`)
          .join("\n");
        return `${header}\n  \`\`\`${lang}\n${indented}\n  \`\`\``;
      }
      return `- 关联插件工具: \`${c.value}\``;
    });

  const submit = () => {
    const clean = text.trim();
    const blockedByTurn = turning && !allowQueueWhileTurning;
    if ((!clean && readyImages.length === 0 && effectiveChips.length === 0) || hasUploadingImages || blockedByTurn || disabled) {
      return;
    }

    // Direct /command execution or template expansion on Enter
    const slashMatch = clean.match(/^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/);
    if (slashMatch) {
      const cmdName = slashMatch[1].toLowerCase();
      const cmdArgs = (slashMatch[2] || "").trim();
      const matched = slashCommands.find((c) => c.cmd.toLowerCase() === cmdName);
      if (matched?.kind === "action" && onSlashCommand) {
        setText("");
        if (cmdName === "clear") {
          setChips([]);
          clearImages();
        }
        setMenuMode("none");
        void onSlashCommand(cmdName, cmdArgs, effectiveChips);
        return;
      }
      if (matched?.template) {
        const expanded = cmdArgs ? `${matched.template}\n\n补充说明：${cmdArgs}` : matched.template;
        const sentChips = [...effectiveChips];
        let composed = expanded;
        if (sentChips.length > 0) {
          const ctxLines = buildContextLines(sentChips);
          composed = `【附加聚焦上下文】\n${ctxLines.join("\n")}\n\n${expanded}`;
        }
        const sentImages = [...readyImages];
        setText("");
        setChips([]);
        setImages([]);
        setMenuMode("none");
        onSend(
          composed,
          expanded,
          sentChips,
          sentImages.length > 0 ? sentImages : undefined,
          turning && allowQueueWhileTurning ? "queue" : undefined
        );
        return;
      }
    }

    const sentChips = [...effectiveChips];
    let composed = clean;
    if (sentChips.length > 0) {
      const ctxLines = buildContextLines(sentChips);
      const hasCodeChip = sentChips.some((c) => c.kind === "code");
      const fallbackPrompt = hasCodeChip ? CODE_ONLY_PROMPT_SENTINEL : FILE_ONLY_PROMPT_SENTINEL;
      composed = `【附加聚焦上下文】\n${ctxLines.join("\n")}\n\n${clean || fallbackPrompt}`;
    }
    const sentImages = [...readyImages];
    setText("");
    setChips([]);
    setImages([]);
    setMenuMode("none");
    onSend(
      composed,
      clean,
      sentChips,
      sentImages.length > 0 ? sentImages : undefined,
      turning && allowQueueWhileTurning ? "queue" : undefined
    );
  };

  const providers = overview?.acp_providers || [];
  const showSlashArgPopover = menuMode === "slash_arg" && filteredSlashArgs.length > 0;
  const showPopover =
    menuMode === "mention" || menuMode === "slash" || showSlashArgPopover;

  return (
    <div className={`composer-wrap composer-variant-${variant}`}>
      {/* Minimalist Floating @ Mention / Slash Command / Sub-Option Popover */}
      {showPopover && (
        <div
          className="composer-popover"
          role="listbox"
          aria-label={
            menuMode === "mention"
              ? "引用上下文"
              : menuMode === "slash_arg"
              ? `/${activeSlashCmd} 参数选项`
              : "斜杠命令"
          }
        >
          <div className="composer-popover-list" ref={popoverListRef}>
            {menuMode === "mention" ? (
              mentionCandidates.length === 0 ? (
                <div className="composer-popover-empty">无匹配项</div>
              ) : (
                mentionCandidates.map((item, idx) => (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={idx === activeIdx}
                    className={`popover-item ${idx === activeIdx ? "active" : ""}`}
                    onMouseEnter={() => setActiveIdx(idx)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      pickMention(item);
                    }}
                  >
                    <span className="popover-item-icon">
                      {item.kind === "file" ? (
                        <FileCode2 size={15} strokeWidth={1.7} />
                      ) : item.kind === "skill" ? (
                        <Sparkles size={15} strokeWidth={1.7} />
                      ) : item.kind === "tool" ? (
                        <Blocks size={15} strokeWidth={1.7} />
                      ) : (
                        <Workflow size={15} strokeWidth={1.7} />
                      )}
                    </span>
                    <span className="popover-item-cmd">{item.label}</span>
                    <span className="popover-item-desc">{item.sub}</span>
                  </button>
                ))
              )
            ) : menuMode === "slash_arg" ? (
              filteredSlashArgs.map((opt, idx) => (
                <button
                  key={`${activeSlashCmd}:${opt.value}`}
                  type="button"
                  role="option"
                  aria-selected={idx === activeIdx}
                  className={`popover-item ${idx === activeIdx ? "active" : ""}`}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pickSlashArg(activeSlashCmd, opt);
                  }}
                >
                  <span className="popover-item-icon">
                    <SlashCmdIcon cmd={activeSlashCmd} size={15} />
                  </span>
                  <span className="popover-item-cmd">
                    /{activeSlashCmd} {opt.label || opt.value.trim()}
                  </span>
                  <span className="popover-item-desc">{opt.desc}</span>
                </button>
              ))
            ) : filteredSlashes.length === 0 ? (
              <div className="composer-popover-empty">无匹配指令</div>
            ) : (
              filteredSlashes.map((item, idx) => (
                <button
                  key={item.cmd}
                  type="button"
                  role="option"
                  aria-selected={idx === activeIdx}
                  className={`popover-item ${idx === activeIdx ? "active" : ""}`}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pickSlash(item);
                  }}
                >
                  <span className="popover-item-icon">
                    <SlashCmdIcon cmd={item.cmd} size={15} />
                  </span>
                  <span className="popover-item-cmd">
                    /{item.cmd}
                    {item.argHint ? <span className="popover-item-arg">{item.argHint}</span> : null}
                  </span>
                  <span className="popover-item-desc">{item.desc}</span>
                </button>
              ))
            )}
          </div>
        </div>
      )}

      {/* Hidden Image File Picker */}
      {allowImages && (
        <input
          ref={imgInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          multiple
          style={{ display: "none" }}
          onChange={(e) => {
            if (e.target.files?.length) {
              void attachImageFiles(e.target.files);
            }
            e.target.value = "";
          }}
        />
      )}

      {/* Unified Modern Composer Card */}
      <div
        ref={composerCardRef}
        className={`composer-card ${turning ? "is-turning" : ""} ${dragOver ? "is-drag-over" : ""}`}
        onDragOver={(e) => {
          if (Array.from(e.dataTransfer.types || []).includes("Files")) {
            e.preventDefault();
            e.dataTransfer.dropEffect = "copy";
            if (!dragOver) setDragOver(true);
          }
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) {
            setDragOver(false);
          }
        }}
        onDrop={(e) => {
          const files = e.dataTransfer.files;
          if (files && files.length > 0) {
            e.preventDefault();
            setDragOver(false);
            void attachDroppedFiles(files);
          }
        }}
      >
        {/* Image Attachment Thumbnail Tray */}
        {images.length > 0 && (
          <div className="composer-attachments">
            {images.map((img, idx) => {
              const src = img.previewUrl || (img.url ? appendAuthToken(img.url) : "");
              return (
                <div key={img.id} className="composer-img-item" title={img.name}>
                  <button
                    type="button"
                    className="composer-img-thumb-btn"
                    onClick={() => {
                      if (!src) return;
                      const gallery = images
                        .map((item) => {
                          const itemSrc = item.previewUrl || (item.url ? appendAuthToken(item.url) : "");
                          return {
                            id: item.id,
                            src: itemSrc,
                            title: item.name,
                            mimeType: item.mime_type,
                            externalUrl: item.url ? appendAuthToken(item.url) : undefined,
                          };
                        })
                        .filter((item) => Boolean(item.src));
                      const targetIdx = gallery.findIndex((item) => item.id === img.id);
                      openImageLightbox(gallery, targetIdx >= 0 ? targetIdx : idx);
                    }}
                  >
                    <img src={src} alt={img.name} className="composer-img-thumb" />
                    {img.uploading && (
                      <span className="composer-img-loading">
                        <Loader2 size={14} className="spin" />
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    className="composer-img-remove"
                    title="移除图片"
                    aria-label={`移除图片 ${img.name}`}
                    onClick={() => removeImage(img.id)}
                  >
                    <X size={10} strokeWidth={2.4} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
        {/* Attached Context Pills */}
        {effectiveChips.length > 0 && (
          <div className="composer-chips">
            {effectiveChips.map((chip) => {
              const snippetTip =
                chip.kind === "code" && chip.snippet
                  ? `\n${chip.snippet.split(/\r?\n/).slice(0, 4).join("\n")}`
                  : "";
              const chipTitle = chip.kind === "code" ? `${chip.value}${snippetTip}` : chip.label;
              return (
              <span
                key={chip.id}
                className={`ctx-chip ${
                  chip.kind === "skill"
                    ? "ctx-skill"
                    : chip.kind === "file"
                      ? "ctx-file"
                      : chip.kind === "code"
                        ? "ctx-code"
                        : ""
                }`}
                data-testid={chip.kind === "code" ? "composer-code-chip" : undefined}
                title={chipTitle}
              >
                {chip.kind === "skill" ? (
                  <Sparkles size={10} style={{ flexShrink: 0 }} />
                ) : chip.kind === "file" || chip.kind === "code" ? (
                  <FileCode2 size={10.5} style={{ flexShrink: 0 }} />
                ) : (
                  <Workflow size={10} style={{ flexShrink: 0 }} />
                )}
                <span
                  className="mono"
                  style={{ maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", display: "inline-block" }}
                >
                  {chip.kind === "node" ? `@${chip.value}` : chip.label}
                </span>
                <button
                  type="button"
                  className="ctx-chip-x"
                  aria-label={`移除 ${chip.label}`}
                  onClick={() => {
                    if (chip.id.startsWith("auto:")) {
                      setDismissedAutoNode(chip.value);
                    } else {
                      setChips((prev) => prev.filter((c) => c.id !== chip.id));
                    }
                  }}
                >
                  <X size={10} />
                </button>
              </span>
              );
            })}
          </div>
        )}

        <textarea
          ref={textareaRef}
          className="composer-textarea"
          rows={1}
          placeholder={placeholder}
          value={text}
          onBeforeInput={(e) => {
            const native = e.nativeEvent as InputEvent;
            if (
              performance.now() < suppressNextNewlineUntilRef.current &&
              (native.inputType === "insertLineBreak" || native.data === "\n" || native.data === "\r")
            ) {
              e.preventDefault();
            }
          }}
          onChange={(e) => {
            const v = e.target.value;
            if (
              performance.now() < suppressNextNewlineUntilRef.current &&
              (v === "\n" || v === "\r" || v === "\r\n")
            ) {
              suppressNextNewlineUntilRef.current = 0;
              handleInputChange("");
              return;
            }
            handleInputChange(v);
          }}
          onPaste={(e) => {
            const items = Array.from(e.clipboardData?.items || []);
            const pastedFiles = items
              .filter((it) => it.kind === "file")
              .map((it) => it.getAsFile())
              .filter((f): f is File => Boolean(f));
            if (pastedFiles.length > 0) {
              const hasPlainText = Boolean(e.clipboardData?.getData("text/plain")?.trim());
              if (!hasPlainText) e.preventDefault();
              void attachDroppedFiles(pastedFiles);
            }
          }}
          onKeyDown={(e) => {
            if (showPopover) {
              const len =
                menuMode === "mention"
                  ? mentionCandidates.length
                  : menuMode === "slash_arg"
                  ? filteredSlashArgs.length
                  : filteredSlashes.length;
              if (e.key === "ArrowDown" && len > 0) {
                e.preventDefault();
                setActiveIdx((i) => (i + 1) % len);
                return;
              }
              if (e.key === "ArrowUp" && len > 0) {
                e.preventDefault();
                setActiveIdx((i) => (i - 1 + len) % len);
                return;
              }
              if ((e.key === "Enter" || e.key === "Tab") && len > 0) {
                e.preventDefault();
                const safeIdx = Math.min(activeIdx, len - 1);
                if (menuMode === "mention") {
                  pickMention(mentionCandidates[safeIdx]);
                } else if (menuMode === "slash_arg") {
                  pickSlashArg(activeSlashCmd, filteredSlashArgs[safeIdx]);
                } else {
                  pickSlash(filteredSlashes[safeIdx], e.key === "Tab");
                }
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setMenuMode("none");
                return;
              }
            }
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              if (sendShortcut === "ctrl_enter") {
                if (e.ctrlKey || e.metaKey) {
                  e.preventDefault();
                  e.stopPropagation();
                  suppressNextNewlineUntilRef.current = performance.now() + 80;
                  submit();
                }
              } else if (!e.shiftKey || e.ctrlKey || e.metaKey) {
                e.preventDefault();
                e.stopPropagation();
                suppressNextNewlineUntilRef.current = performance.now() + 80;
                submit();
              }
            }
          }}
        />

        {/* Integrated Bottom Bar: Left (+ / Engine / Permission) & Right (Model + Effort + Send) */}
        <div ref={footerRef} className="composer-footer" data-footer-tier={footerTier}>
          <div className="composer-footer-left">
            <div className="composer-plus-wrap" ref={plusWrapRef}>
              <button
                type="button"
                className={`composer-plus-btn ${plusMenuOpen ? "open" : ""}`}
                title="添加上下文、文件或快捷指令"
                aria-expanded={plusMenuOpen}
                onClick={() => {
                  setPlusHoverPill((p) => (p.visible ? { ...p, visible: false, instant: true } : p));
                  setPlusMenuOpen((v) => !v);
                }}
              >
                <Plus size={isDock ? 13 : 15} strokeWidth={2} />
              </button>

              <div
                className={`composer-plus-menu is-above ${plusMenuOpen ? "is-open" : ""}`}
                role="menu"
                aria-hidden={!plusMenuOpen}
                onMouseLeave={() =>
                  setPlusHoverPill((p) => (p.visible ? { ...p, visible: false } : p))
                }
              >
                <div className="composer-plus-menu-list">
                  <span
                    aria-hidden="true"
                    className={`sp-hover-pill ${plusHoverPill.instant ? "is-instant" : ""}`}
                    style={{
                      opacity: plusMenuOpen && plusHoverPill.visible ? 1 : 0,
                      height: plusHoverPill.h,
                      transform: `translate3d(0, ${plusHoverPill.y}px, 0)`,
                    }}
                  />
                  {allowImages && (
                    <button
                      type="button"
                      className="composer-plus-item"
                      role="menuitem"
                      tabIndex={plusMenuOpen ? 0 : -1}
                      onMouseEnter={(e) => {
                        const el = e.currentTarget;
                        setPlusHoverPill((prev) => ({
                          y: el.offsetTop,
                          h: el.offsetHeight,
                          visible: true,
                          instant: !prev.visible,
                        }));
                      }}
                      onClick={() => {
                        setPlusMenuOpen(false);
                        imgInputRef.current?.click();
                      }}
                    >
                      <ImagePlus size={14} strokeWidth={1.7} />
                      <span className="composer-plus-item-label">添加图片</span>
                      <span className="composer-plus-item-hint">Ctrl+V</span>
                    </button>
                  )}

                  <button
                    type="button"
                    className="composer-plus-item"
                    role="menuitem"
                    tabIndex={plusMenuOpen ? 0 : -1}
                    onMouseEnter={(e) => {
                      const el = e.currentTarget;
                      setPlusHoverPill((prev) => ({
                        y: el.offsetTop,
                        h: el.offsetHeight,
                        visible: true,
                        instant: !prev.visible,
                      }));
                    }}
                    onClick={() => {
                      setPlusMenuOpen(false);
                      setMenuMode("mention");
                      setMenuQuery("");
                      setActiveIdx(0);
                      textareaRef.current?.focus();
                    }}
                  >
                    <AtSign size={13} />
                    <span className="composer-plus-item-label">引用上下文</span>
                    <span className="composer-plus-item-hint">@</span>
                  </button>

                  {slashCommands.length > 0 && (
                    <button
                      type="button"
                      className="composer-plus-item"
                      role="menuitem"
                      tabIndex={plusMenuOpen ? 0 : -1}
                      onMouseEnter={(e) => {
                        const el = e.currentTarget;
                        setPlusHoverPill((prev) => ({
                          y: el.offsetTop,
                          h: el.offsetHeight,
                          visible: true,
                          instant: !prev.visible,
                        }));
                      }}
                      onClick={() => {
                        setPlusMenuOpen(false);
                        setMenuMode("slash");
                        setMenuQuery("");
                        setActiveIdx(0);
                        textareaRef.current?.focus();
                      }}
                    >
                      <Slash size={13} />
                      <span className="composer-plus-item-label">快捷编排指令</span>
                      <span className="composer-plus-item-hint">/</span>
                    </button>
                  )}

                  <button
                    type="button"
                    className="composer-plus-item"
                    role="menuitem"
                    tabIndex={plusMenuOpen ? 0 : -1}
                    onMouseEnter={(e) => {
                      const el = e.currentTarget;
                      setPlusHoverPill((prev) => ({
                        y: el.offsetTop,
                        h: el.offsetHeight,
                        visible: true,
                        instant: !prev.visible,
                      }));
                    }}
                    onClick={() => {
                      setPlusMenuOpen(false);
                      openFsPicker({
                        title: "选择文件作为 AI 上下文",
                        mode: "file",
                        initialPath: worktreePath || undefined,
                        onPick: (picked) =>
                          addChip({
                            id: `file:${picked}`,
                            kind: "file",
                            label: picked.split(/[\\/]/).pop() || picked,
                            value: picked,
                          }),
                      });
                    }}
                  >
                    <FileText size={13} />
                    <span className="composer-plus-item-label">附加文件</span>
                  </button>

                  <button
                    type="button"
                    className="composer-plus-item"
                    role="menuitem"
                    tabIndex={plusMenuOpen ? 0 : -1}
                    onMouseEnter={(e) => {
                      const el = e.currentTarget;
                      setPlusHoverPill((prev) => ({
                        y: el.offsetTop,
                        h: el.offsetHeight,
                        visible: true,
                        instant: !prev.visible,
                      }));
                    }}
                    onClick={() => {
                      setPlusMenuOpen(false);
                      openFsPicker({
                        title: "选择文件夹作为 AI 上下文",
                        mode: "dir",
                        initialPath: worktreePath || undefined,
                        onPick: (picked) =>
                          addChip({
                            id: `file:${picked}`,
                            kind: "file",
                            label: picked.split(/[\\/]/).pop() || picked,
                            value: picked,
                          }),
                      });
                    }}
                  >
                    <FolderOpen size={13} />
                    <span className="composer-plus-item-label">附加文件夹</span>
                  </button>
                </div>
              </div>
            </div>

            <SelectPopover
              size="pill"
              mono
              preferDirection="up"
              minMenuWidth={196}
              className="composer-provider-pill"
              title={
                providerId
                  ? `会话引擎：${providerId}（切换自动保留界面历史）`
                  : "切换当前会话引擎（自动保留界面历史）"
              }
              value={providerId}
              options={providers.map((p): SelectOption => {
                const pid = p.provider_id || p.id || "";
                return {
                  value: pid,
                  label: pid,
                  badge: p.available ? "就绪" : "未装",
                  disabled: !p.available,
                };
              })}
              onChange={(val) => onChangeProvider(val)}
            />

            {extraFooterLeft}
          </div>

          <div className="composer-footer-right">
            {loadingModels && configOptions.length === 0 && (
              <span className="badge" style={{ height: 22, fontSize: 10.5 }}>
                连接中...
              </span>
            )}

            {configOptions.length > 0 && (
              <div className="composer-model-cluster">
                {configOptions.slice(0, 4).map((opt) => {
                  const isModelOpt = opt.id === "model" || opt.category === "model";
                  if (isModelOpt) {
                    return (
                      <ModelPickerPopover
                        key={opt.id}
                        option={opt}
                        placement="up"
                        maxWidth={isDock ? 116 : 210}
                        onSelect={(val, label) => onChangeConfig?.(opt.id, val, label)}
                      />
                    );
                  }
                  const flatOpts: SelectOption[] = [];
                  for (const entry of opt.options || []) {
                    if ("options" in entry && Array.isArray(entry.options)) {
                      for (const sub of entry.options) {
                        flatOpts.push({
                          value: sub.value,
                          label: sub.name,
                          subtitle: sub.description,
                          group: entry.name || entry.group,
                        });
                      }
                    } else {
                      const flat = entry as ConfigOptionValue;
                      flatOpts.push({
                        value: flat.value,
                        label: flat.value === "" && flat.name === "Provider default" ? "默认深度" : flat.name,
                        subtitle: flat.description,
                      });
                    }
                  }
                  const curOptLabel =
                    flatOpts.find((o) => o.value === (opt.currentValue || ""))?.label ||
                    opt.currentValue ||
                    "";
                  return (
                    <SelectPopover
                      key={opt.id}
                      size="pill"
                      preferDirection="up"
                      minMenuWidth={220}
                      maxMenuWidth={310}
                      className="composer-effort-pill"
                      style={{ "--effort-max-w": `${isDock ? 64 : 112}px` } as React.CSSProperties}
                      title={curOptLabel ? `${opt.name}：${curOptLabel}` : `引擎原生选项 · ${opt.name}`}
                      value={opt.currentValue || ""}
                      options={flatOpts}
                      onChange={(val, chosen) => onChangeConfig?.(opt.id, val, chosen?.label || val)}
                    />
                  );
                })}
              </div>
            )}

            {turning && allowQueueWhileTurning && hasSendableContent && !hasUploadingImages && !disabled ? (
              <button
                key="queue-send"
                type="button"
                className="composer-send-btn is-queue-send"
                data-testid="composer-queue-send-btn"
                title="加入排队（本轮结束后自动发送；可在上方浮条右侧点发送插队）"
                onClick={submit}
              >
                <ArrowUp size={isDock ? 13 : 15} strokeWidth={2.3} />
              </button>
            ) : turning ? (
              <button
                key="stop"
                type="button"
                className={`composer-send-btn stop${stopping ? " is-stopping" : ""}`}
                data-testid="composer-stop-btn"
                disabled={false}
                title={stopping ? "正在中止… 再次点击强制中断" : "中止当前连接或生成"}
                onClick={onStop}
              >
                <Square size={isDock ? 10 : 12} />
              </button>
            ) : (
              <button
                key="send"
                type="button"
                className="composer-send-btn"
                data-testid="composer-send-btn"
                disabled={!hasSendableContent || hasUploadingImages || disabled}
                title={
                  sendShortcut === "ctrl_enter"
                    ? "发送 (Ctrl+Enter；Enter 换行；支持粘贴/拖入图片)"
                    : "发送 (Enter；Shift+Enter 换行；支持粘贴/拖入图片)"
                }
                onClick={submit}
              >
                <ArrowUp size={isDock ? 13 : 15} strokeWidth={2.3} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
