import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { HarnessAvatar } from "./HarnessAvatar";
import { SelectPopover, type SelectOption } from "./SelectPopover";
import { resolveProviderDisplayName } from "../utils/providerIdentity";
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
  Globe,
  HelpCircle,
  ImagePlus,
  Layers,
  Loader2,
  MessageSquare,
  Palette,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ScanSearch,
  Slash,
  SlidersHorizontal,
  Sparkles,
  Square,
  SquarePen,
  Terminal,
  Workflow,
  Wrench,
  X,
} from "lucide-react";
import { api, appendAuthToken } from "../api/client";
import {
  extractDroppedFileRefs,
  hasDroppableFileTransfer,
  type DroppedFileRef,
} from "../utils/droppedFileRefs";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { useWindowStore } from "../stores/windowStore";
import { useWorkbenchStore } from "../stores/workbenchStore";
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
import { measureRelativeBox } from "../utils/measureOffset";
import {
  createDropDeduper,
  normalizeTauriDragEvent,
  physicalToCssCoords,
  type NormalizedNativeDragPayload,
} from "../utils/nativeDragDrop";
import { useI18n } from "../i18n";

const ACCEPTED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_ATTACHED_IMAGES = 8;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_DROPPED_FILE_BYTES = 1024 * 1024 * 1024; // 1 GiB streaming cap

function formatUploadBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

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
  kind: "node" | "skill" | "file" | "tool" | "workflow" | "code" | "browser" | "thread";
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
  /** Optional locked/custom provider indicator slot replacing the editable provider SelectPopover. */
  providerSlot?: React.ReactNode;
  extraFooterLeft?: React.ReactNode;
  /** Optional quiet status or extra controls rendered in the right footer before send/stop. */
  extraFooterRight?: React.ReactNode;
  /** Optional testid overrides for focused composer surfaces (e.g. SubSessionView). */
  inputTestId?: string;
  sendTestId?: string;
  stopTestId?: string;
  /** Optional tooltip overrides for composer action buttons. */
  sendTitle?: string;
  queueSendTitle?: string;
  stopTitle?: string;
  /** Optional controlled draft — lets the parent store persist unsent text/chips/attachments across threads & unmounts. */
  draftKey?: string;
  draftText?: string;
  onDraftTextChange?: (text: string | ((prev: string) => string)) => void;
  draftChips?: ContextChip[];
  onDraftChipsChange?: (chips: ContextChip[] | ((prev: ContextChip[]) => ContextChip[])) => void;
  draftAttachments?: ChatAttachment[];
  onDraftAttachmentsChange?: (
    attachments: ChatAttachment[] | ((prev: ChatAttachment[]) => ChatAttachment[])
  ) => void;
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
  providerSlot,
  extraFooterLeft,
  extraFooterRight,
  inputTestId,
  sendTestId,
  stopTestId,
  sendTitle,
  queueSendTitle,
  stopTitle,
  draftKey,
  draftText,
  onDraftTextChange,
  draftChips,
  onDraftChipsChange,
  draftAttachments,
  onDraftAttachmentsChange,
  onSlashCommand,
  onSend,
  onStop,
  stopping = false,
  allowQueueWhileTurning = false,
}) => {
  const { isEn, pick } = useI18n();
  const activeGraph = useGraphStore((s) => s.activeGraph);
  const selectedNodeId = useGraphStore((s) => s.selectedNodeId);
  const skills = useGraphStore((s) => s.skills);
  const overview = useRunStore((s) => s.overview);
  const openFsPicker = useRunStore((s) => s.openFsPicker);
  const showToast = useRunStore((s) => s.showToast);
  const openImageLightbox = useWindowStore((s) => s.openImageLightbox);

  const [innerText, setInnerText] = useState("");
  const [innerChips, setInnerChips] = useState<ContextChip[]>([]);
  const [innerImages, setInnerImages] = useState<ChatAttachment[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const draftKeyRef = useRef<string | undefined>(draftKey);
  draftKeyRef.current = draftKey;
  const text = draftText !== undefined ? draftText : innerText;
  const chips = draftChips !== undefined ? draftChips : innerChips;
  const images = draftAttachments !== undefined ? draftAttachments : innerImages;
  const chipsRef = useRef<ContextChip[]>(chips);
  chipsRef.current = chips;
  const imagesRef = useRef<ChatAttachment[]>(images);
  imagesRef.current = images;
  const setText = (next: string | ((prev: string) => string)) => {
    if (onDraftTextChange) {
      onDraftTextChange(next);
    } else {
      setInnerText(next);
    }
  };
  const setChips = (next: ContextChip[] | ((prev: ContextChip[]) => ContextChip[])) => {
    if (onDraftChipsChange) {
      onDraftChipsChange(next);
    } else {
      setInnerChips((prev) => {
        const value = typeof next === "function" ? next(prev) : next;
        chipsRef.current = value;
        return value;
      });
    }
  };
  const setImages = (
    next: ChatAttachment[] | ((prev: ChatAttachment[]) => ChatAttachment[])
  ) => {
    if (onDraftAttachmentsChange) {
      onDraftAttachmentsChange(next);
    } else {
      setInnerImages((prev) => {
        const value = typeof next === "function" ? next(prev) : next;
        imagesRef.current = value;
        return value;
      });
    }
  };
  // Snapshot origin-scoped updaters at the start of async uploads/drops so switching threads
  // mid-upload never reads or mutates the newly selected thread's draft.
  const makeOriginDraftUpdaters = () => {
    const originKey = draftKey;
    const originOnChips = onDraftChipsChange;
    const originOnImages = onDraftAttachmentsChange;
    return {
      appendChip: (chip: ContextChip) => {
        const updater = (prev: ContextChip[]) =>
          prev.some((c) => c.id === chip.id) ? prev : [...prev, chip];
        if (originOnChips) {
          originOnChips(updater);
        } else if (draftKeyRef.current === originKey) {
          setInnerChips(updater);
        }
      },
      updateImages: (
        next: ChatAttachment[] | ((prev: ChatAttachment[]) => ChatAttachment[])
      ) => {
        if (originOnImages) {
          originOnImages(next);
        } else if (draftKeyRef.current === originKey) {
          setInnerImages(next);
        }
      },
    };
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
  const [cmdHoverPill, setCmdHoverPill] = useState<{
    y: number;
    h: number;
    visible: boolean;
    instant: boolean;
  }>({ y: 0, h: 36, visible: false, instant: true });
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
  const plusListRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);
  const footerMetricsRef = useRef<FooterFitMetrics>({ fullWidth: 0, minRowWidth: 0 });
  const footerTierRef = useRef<ComposerFooterTier>("full");
  const [footerTier, setFooterTier] = useState<ComposerFooterTier>("full");
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [overflowCoords, setOverflowCoords] = useState<{ left: number; bottom: number } | null>(null);
  const overflowBtnRef = useRef<HTMLButtonElement>(null);
  const overflowPopRef = useRef<
    (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void }) | null
  >(null);
  const imgInputRef = useRef<HTMLInputElement>(null);
  const popoverListRef = useRef<HTMLDivElement>(null);
  const popoverInnerRef = useRef<HTMLDivElement>(null);
  const composerCardRef = useRef<HTMLDivElement>(null);
  const blobUrlsRef = useRef<Set<string>>(new Set());

  const syncPlusHoverPill = (el: HTMLElement) => {
    const box = measureRelativeBox(el, plusListRef.current);
    if (!box || box.height <= 0) return;
    setPlusHoverPill((prev) => ({
      y: Math.max(0, Math.round(box.y)),
      h: Math.round(box.height),
      visible: true,
      instant: !prev.visible,
    }));
  };

  useEffect(() => {
    setInnerText("");
    setInnerChips([]);
    setInnerImages([]);
    setDismissedAutoNode(null);
    setMenuMode("none");
    setPlusMenuOpen(false);
    setDragOver(false);
  }, [draftKey]);

  useEffect(() => {
    return () => {
      blobUrlsRef.current.forEach((u) => URL.revokeObjectURL(u));
      blobUrlsRef.current.clear();
    };
  }, []);

  useLayoutEffect(() => {
    if (menuMode === "none") {
      setCmdHoverPill((p) => (p.visible ? { ...p, visible: false, instant: true } : p));
      return;
    }
    const innerEl = popoverInnerRef.current;
    const activeEl = innerEl?.querySelector(".popover-item.active") as HTMLElement | null;
    activeEl?.scrollIntoView({ block: "nearest" });
    const box = measureRelativeBox(activeEl, innerEl);
    if (!box || box.height <= 0) {
      setCmdHoverPill((p) => (p.visible ? { ...p, visible: false } : p));
      return;
    }
    setCmdHoverPill((prev) => ({
      y: Math.max(0, Math.round(box.y)),
      h: Math.round(box.height),
      visible: true,
      instant: !prev.visible,
    }));
  }, [activeIdx, menuMode, menuQuery, projectFiles.length]);

  const attachGeneralFile = async (
    file: File,
    opts?: { downgradedFromImage?: boolean; origin?: ReturnType<typeof makeOriginDraftUpdaters> }
  ): Promise<boolean> => {
    const origin = opts?.origin || makeOriginDraftUpdaters();
    const nativePath =
      typeof (file as any)?.path === "string" ? String((file as any).path).trim() : "";
    if (nativePath) {
      origin.appendChip({
        id: `file:${nativePath}`,
        kind: "file",
        label: nativePath.split(/[\\/]/).pop() || file.name || nativePath,
        value: nativePath,
      });
      if (opts?.downgradedFromImage) {
        showToast(
          pick(
            `图片 ${file.name} 超过 20 MB，已自动降级为文件路径引用`,
            `Image ${file.name} exceeds 20 MB — attached as file path reference`
          ),
          "info"
        );
      }
      return true;
    }
    if (file.size === 0) {
      showToast(
        pick(
          `无法读取空文件或目录「${file.name}」，请通过 + → 附加文件夹选择`,
          `Cannot read empty file or folder "${file.name}" — use + → Attach Folder`
        ),
        "info"
      );
      return false;
    }
    if (file.size > MAX_DROPPED_FILE_BYTES) {
      showToast(
        pick(
          `文件 ${file.name} (${formatUploadBytes(file.size)}) 超过 1 GB 浏览器上传上限，请改用 + → 附加文件 选择本地路径`,
          `File ${file.name} (${formatUploadBytes(file.size)}) exceeds the 1 GB browser upload cap — use + → Attach File instead`
        ),
        "error"
      );
      return false;
    }
    if (opts?.downgradedFromImage) {
      showToast(
        pick(
          `图片 ${file.name} (${formatUploadBytes(file.size)}) 超过 20 MB，正在按文件路径上传引用…`,
          `Image ${file.name} (${formatUploadBytes(file.size)}) exceeds 20 MB — uploading as file reference…`
        ),
        "info"
      );
    } else if (file.size > MAX_IMAGE_BYTES) {
      showToast(
        pick(
          `正在上传大文件 ${file.name} (${formatUploadBytes(file.size)})…`,
          `Uploading large file ${file.name} (${formatUploadBytes(file.size)})…`
        ),
        "info"
      );
    }
    try {
      const uploaded = await api.uploadDroppedFile(file);
      origin.appendChip({
        id: `file:${uploaded.path}`,
        kind: "file",
        label: uploaded.name || file.name,
        value: uploaded.path,
      });
      return true;
    } catch (err: any) {
      showToast(err?.message || pick(`添加文件 ${file.name} 失败`, `Failed to attach ${file.name}`), "error");
      return false;
    }
  };

  const attachImageFiles = async (
    rawFiles: FileList | File[],
    originOverride?: ReturnType<typeof makeOriginDraftUpdaters>
  ) => {
    if (!allowImages) return;
    const origin = originOverride || makeOriginDraftUpdaters();
    const files = Array.from(rawFiles || []).filter((f) => {
      if (ACCEPTED_IMAGE_TYPES.has(f.type)) return true;
      return /\.(png|jpe?g|webp|gif)$/i.test(f.name || "");
    });
    if (files.length === 0) {
      showToast(pick("仅支持 PNG / JPEG / WebP / GIF 图片格式", "Only PNG / JPEG / WebP / GIF images are supported"), "error");
      return;
    }
    const inlineCandidates: File[] = [];
    const oversizedImages: File[] = [];
    for (const file of files) {
      if (file.size > MAX_IMAGE_BYTES) {
        oversizedImages.push(file);
      } else {
        inlineCandidates.push(file);
      }
    }
    let downgradedAdded = 0;
    for (const bigImg of oversizedImages) {
      if (await attachGeneralFile(bigImg, { downgradedFromImage: true, origin })) {
        downgradedAdded += 1;
      }
    }
    if (downgradedAdded > 0) {
      textareaRef.current?.focus();
    }
    if (inlineCandidates.length === 0) return;

    const remaining = Math.max(0, MAX_ATTACHED_IMAGES - images.length);
    if (remaining === 0) {
      showToast(pick(`单条消息最多附带 ${MAX_ATTACHED_IMAGES} 张图片`, `Up to ${MAX_ATTACHED_IMAGES} images per message`), "info");
      return;
    }
    const batch = inlineCandidates.slice(0, remaining);
    for (const file of batch) {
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
      origin.updateImages((prev) => [...prev, placeholder]);
      try {
        const uploaded = await api.uploadChatAttachment(file);
        origin.updateImages((prev) =>
          prev.map((item) =>
            item.id === tempId
              ? { ...uploaded, previewUrl: uploaded.url ? undefined : previewUrl, uploading: false }
              : item
          )
        );
        if (uploaded.url && blobUrlsRef.current.has(previewUrl)) {
          URL.revokeObjectURL(previewUrl);
          blobUrlsRef.current.delete(previewUrl);
        }
      } catch (err: any) {
        URL.revokeObjectURL(previewUrl);
        blobUrlsRef.current.delete(previewUrl);
        origin.updateImages((prev) => prev.filter((item) => item.id !== tempId));
        showToast(err?.message || pick(`上传图片 ${file.name} 失败`, `Failed to upload image ${file.name}`), "error");
      }
    }
  };

  const isImageFileName = (name: string) => /\.(png|jpe?g|webp|gif)$/i.test(name || "");

  const attachDroppedFiles = async (rawFiles: FileList | File[]) => {
    const origin = makeOriginDraftUpdaters();
    const all = Array.from(rawFiles || []);
    if (all.length === 0) return;
    const imageBatch: File[] = [];
    const oversizedImageBatch: File[] = [];
    const generalBatch: File[] = [];
    for (const f of all) {
      if (allowImages && (ACCEPTED_IMAGE_TYPES.has(f.type) || isImageFileName(f.name))) {
        if (f.size > MAX_IMAGE_BYTES) {
          oversizedImageBatch.push(f);
        } else {
          imageBatch.push(f);
        }
      } else {
        generalBatch.push(f);
      }
    }
    if (imageBatch.length > 0) {
      await attachImageFiles(imageBatch, origin);
    }
    let addedGeneral = 0;
    let addedDowngraded = 0;
    for (const file of oversizedImageBatch) {
      if (await attachGeneralFile(file, { downgradedFromImage: true, origin })) {
        addedDowngraded += 1;
      }
    }
    for (const file of generalBatch) {
      if (await attachGeneralFile(file, { origin })) {
        addedGeneral += 1;
      }
    }
    if (addedGeneral > 0 || addedDowngraded > 0) {
      textareaRef.current?.focus();
      if (addedGeneral > 0) {
        showToast(
          pick(
            `已附加 ${addedGeneral} 个文件到上下文`,
            `Attached ${addedGeneral} ${addedGeneral === 1 ? "file" : "files"} to context`
          ),
          "ok"
        );
      }
    }
  };

  const attachDroppedFileRefsRef = useRef<(refs: DroppedFileRef[]) => Promise<void>>(async () => {});
  attachDroppedFileRefsRef.current = async (rawRefs: DroppedFileRef[]) => {
    const origin = makeOriginDraftUpdaters();
    const cleaned = rawRefs
      .map((r) => ({
        path: (r.path || "").trim(),
        label: r.label?.trim() || undefined,
        lineTag: r.lineTag?.trim() || undefined,
      }))
      .filter((r) => Boolean(r.path));
    if (cleaned.length === 0) return;
    let addedChips = 0;
    let addedImgs = 0;
    const downgradedImages: string[] = [];
    for (const ref of cleaned) {
      const rawPath = ref.path;
      if (allowImages && !ref.lineTag && isImageFileName(rawPath)) {
        if (images.length + addedImgs >= MAX_ATTACHED_IMAGES) {
          showToast(pick(`单条消息最多附带 ${MAX_ATTACHED_IMAGES} 张图片`, `Up to ${MAX_ATTACHED_IMAGES} images per message`), "info");
          continue;
        }
        try {
          const uploaded = await api.attachImageFromPath(rawPath);
          origin.updateImages((prev) => [...prev, { ...uploaded, uploading: false }]);
          addedImgs += 1;
          continue;
        } catch (err: any) {
          const errMsg = String(err?.message || "");
          if (/20\s*MB|超过|large|size/i.test(errMsg)) {
            const nameOnly = rawPath.replace(/\\/g, "/").split("/").pop() || rawPath;
            downgradedImages.push(nameOnly);
          }
          // Fall back to local path chip (oversized image or directory named .png)
        }
      }
      const norm = rawPath.replace(/\\/g, "/");
      const baseLabel = ref.label || norm.replace(/\/+$/, "").split("/").filter(Boolean).pop() || norm;
      const chipLabel =
        ref.lineTag && !baseLabel.includes(ref.lineTag)
          ? `${baseLabel}:${ref.lineTag}`
          : baseLabel;
      const chipValue = ref.lineTag ? `${norm}#${ref.lineTag}` : norm;
      origin.appendChip({
        id: `file:${chipValue}`,
        kind: "file",
        label: chipLabel,
        value: chipValue,
      });
      addedChips += 1;
    }
    if (addedChips > 0 || addedImgs > 0) {
      textareaRef.current?.focus();
      const total = addedChips + addedImgs;
      if (downgradedImages.length > 0) {
        const sample =
          downgradedImages.length === 1
            ? pick(`图片 ${downgradedImages[0]}`, `Image ${downgradedImages[0]}`)
            : pick(`${downgradedImages.length} 张图片`, `${downgradedImages.length} images`);
        showToast(
          pick(
            `${sample} 超过 20 MB，已自动降级为本地文件路径引用`,
            `${sample} exceeds 20 MB — attached as local file path reference`
          ),
          "info"
        );
      } else {
        showToast(
          pick(
            `已拖入 ${total} 项到输入框上下文`,
            `Added ${total} ${total === 1 ? "item" : "items"} to composer context`
          ),
          "ok"
        );
      }
    }
  };

  const attachDroppedPathsRef = useRef<(paths: string[]) => Promise<void>>(async () => {});
  attachDroppedPathsRef.current = async (rawPaths: string[]) => {
    await attachDroppedFileRefsRef.current(rawPaths.map((p) => ({ path: p })));
  };

  const attachFileMentionRef = useRef<(ref: DroppedFileRef) => void>(() => {});
  attachFileMentionRef.current = (ref: DroppedFileRef) => {
    const rawPath = (ref.path || "").trim();
    if (!rawPath) return;
    const origin = makeOriginDraftUpdaters();
    const norm = rawPath.replace(/\\/g, "/");
    const baseLabel =
      ref.label?.trim() || norm.replace(/\/+$/, "").split("/").filter(Boolean).pop() || norm;
    const lineTag = ref.lineTag?.trim() || undefined;
    const chipLabel =
      lineTag && !baseLabel.includes(lineTag) ? `${baseLabel}:${lineTag}` : baseLabel;
    const chipValue = lineTag ? `${norm}#${lineTag}` : norm;
    origin.appendChip({
      id: `file:${chipValue}`,
      kind: "file",
      label: chipLabel,
      value: chipValue,
    });
    textareaRef.current?.focus();
    showToast(
      pick(`已填入 @ 引用：${chipLabel}`, `Inserted @ mention: ${chipLabel}`),
      "ok"
    );
  };

  useEffect(() => {
    const onAttachMention = (e: Event) => {
      if (e.defaultPrevented) return;
      const cardEl = composerCardRef.current;
      if (!cardEl) return;
      const rect = cardEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      if (document.querySelector("dialog[open]") && !cardEl.closest("dialog[open]")) return;
      const detail = (e as CustomEvent<DroppedFileRef>).detail;
      if (!detail?.path) return;
      e.preventDefault();
      attachFileMentionRef.current(detail);
    };
    window.addEventListener("wf:attach-composer-file-ref", onAttachMention);
    return () => window.removeEventListener("wf:attach-composer-file-ref", onAttachMention);
  }, []);

  // Native Tauri v2 OS drag-and-drop bridge (WebView2 swallows HTML5 drop when dragDropEnabled=true;
  // under `unstable` multi-webview, drops arrive on WebviewEvent / `tauri://drag-*` instead of WindowEvent)
  useEffect(() => {
    const isDropTarget = (x?: number, y?: number): boolean => {
      const cardEl = composerCardRef.current;
      if (!cardEl) return false;
      // Ignore if an open Top-Layer modal dialog is blocking the workspace
      if (document.querySelector("dialog[open]")) return false;
      const cardRect = cardEl.getBoundingClientRect();
      if (cardRect.width <= 0 || cardRect.height <= 0) return false;

      if (typeof x === "number" && typeof y === "number") {
        const cssZoom = parseFloat(document.documentElement.style.zoom || "1") || 1;
        const { x: cx, y: cy } = physicalToCssCoords(x, y, window.devicePixelRatio || 1, cssZoom);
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

    const shouldAcceptDrop = createDropDeduper(250);
    const handleDragPayload = (item: NormalizedNativeDragPayload | null) => {
      if (!item) return;
      if (item.kind === "leave") {
        setDragOver(false);
        return;
      }
      const hit = isDropTarget(item.x, item.y);
      if (item.kind === "enter" || item.kind === "over") {
        setDragOver(hit);
        return;
      }
      if (item.kind === "drop") {
        setDragOver(false);
        if (hit && item.paths.length > 0 && shouldAcceptDrop(item.paths)) {
          void attachDroppedPathsRef.current(item.paths);
        }
      }
    };

    const onNativeDrag = (e: Event) => {
      handleDragPayload(normalizeTauriDragEvent((e as CustomEvent).detail));
    };
    window.addEventListener("wf:native-drag", onNativeDrag);

    let disposed = false;
    const unlisteners: Array<() => void> = [];
    const trackUnlisten = (promise: unknown) => {
      if (!promise || typeof (promise as Promise<unknown>).then !== "function") return;
      void (promise as Promise<unknown>)
        .then((fn) => {
          if (typeof fn !== "function") return;
          const unlisten = fn as () => void;
          if (disposed) {
            unlisten();
          } else {
            unlisteners.push(unlisten);
          }
        })
        .catch(() => {
          // Ignore when running in plain browser mode or capability unavailable
        });
    };

    const tauriGlobal = (window as unknown as {
      __TAURI__?: {
        webview?: {
          getCurrentWebview?: () => {
            onDragDropEvent?: (cb: (ev: unknown) => void) => Promise<() => void>;
          };
        };
        event?: {
          listen?: (eventName: string, cb: (ev: { payload?: unknown }) => void) => Promise<() => void>;
        };
      };
    }).__TAURI__;

    const curWv = tauriGlobal?.webview?.getCurrentWebview?.();
    if (typeof curWv?.onDragDropEvent === "function") {
      trackUnlisten(
        curWv.onDragDropEvent((ev) => {
          handleDragPayload(normalizeTauriDragEvent(ev));
        })
      );
    } else if (typeof tauriGlobal?.event?.listen === "function") {
      for (const eventName of [
        "tauri://drag-enter",
        "tauri://drag-over",
        "tauri://drag-drop",
        "tauri://drag-leave",
      ]) {
        trackUnlisten(
          tauriGlobal.event.listen(eventName, (ev) => {
            handleDragPayload(
              normalizeTauriDragEvent({
                event: eventName,
                payload: ev && typeof ev === "object" && "payload" in ev ? ev.payload : ev,
              })
            );
          })
        );
      }
    }

    return () => {
      disposed = true;
      window.removeEventListener("wf:native-drag", onNativeDrag);
      for (const unlisten of unlisteners) {
        try {
          unlisten();
        } catch {
          // ignore
        }
      }
    };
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
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setPlusMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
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
    return `${variant}|${providerId}|${loadingModels ? 1 : 0}|${providerSlot ? 1 : 0}|${extraFooterLeft ? 1 : 0}|${extraFooterRight ? 1 : 0}|${turning ? 1 : 0}|${hasFooterSendable ? 1 : 0}|${optSig}`;
  }, [variant, providerId, loadingModels, providerSlot, extraFooterLeft, extraFooterRight, turning, text, images, chips, autoAttachSelectedNode, selectedNode, dismissedAutoNode, configOptions]);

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
        let hasFlexibleRight = false;
        if (rightEl) {
          for (const child of Array.from(rightEl.children) as HTMLElement[]) {
            if (child.dataset.footerFlexible === "true") {
              hasFlexibleRight = true;
              continue;
            }
            if (child.dataset.footerOverflow === "true") {
              continue;
            }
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
          ? hasFlexibleRight
            ? Math.ceil(rightChildrenFull)
            : Math.max(Math.ceil(rightEl.getBoundingClientRect().width), Math.ceil(rightChildrenFull))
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

    let roRaf = 0;
    let lastObservedWidth = Math.round(footerEl.clientWidth);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        const w = Math.round(footerEl.clientWidth);
        if (w === lastObservedWidth) return;
        lastObservedWidth = w;
        if (roRaf) window.cancelAnimationFrame(roRaf);
        roRaf = window.requestAnimationFrame(() => {
          roRaf = 0;
          measureAndApply(false);
        });
      });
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
      if (roRaf) window.cancelAnimationFrame(roRaf);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [footerContentKey, isDock]);

  // Auto-close the compact overflow popover when the composer widens back to 1-row inline pills
  useEffect(() => {
    if (footerTier !== "wrap" && overflowOpen) {
      setOverflowOpen(false);
    }
  }, [footerTier, overflowOpen]);

  // Top-layer positioning & dismissal for the single-row narrow tuning popover
  useLayoutEffect(() => {
    if (!overflowOpen) {
      setOverflowCoords(null);
      return;
    }
    const syncPos = () => {
      const btn = overflowBtnRef.current;
      if (!btn) return;
      const r = btn.getBoundingClientRect();
      const popW = 248;
      const left = Math.max(10, Math.min(window.innerWidth - popW - 10, Math.round(r.right - popW)));
      const bottom = Math.max(12, Math.round(window.innerHeight - r.top + 8));
      setOverflowCoords({ left, bottom });
    };
    syncPos();
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node | null;
      if (!t) return;
      if (overflowBtnRef.current?.contains(t) || overflowPopRef.current?.contains(t)) return;
      if (t instanceof Element && t.closest(".sp-popover")) return;
      setOverflowOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Let an open inner SelectPopover handle Escape first
      try {
        if (document.querySelector(".sp-popover:popover-open")) return;
      } catch {
        // ignore unsupported selector
      }
      e.stopPropagation();
      setOverflowOpen(false);
      overflowBtnRef.current?.focus();
    };
    window.addEventListener("resize", syncPos);
    window.addEventListener("scroll", syncPos, true);
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("resize", syncPos);
      window.removeEventListener("scroll", syncPos, true);
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [overflowOpen]);

  // Promote the mounted overflow portal into the native browser Top Layer (also auto-hides WebView2)
  const hasOverflowCoords = Boolean(overflowCoords);
  useLayoutEffect(() => {
    if (!overflowOpen || !hasOverflowCoords) return;
    const popEl = overflowPopRef.current;
    if (!popEl || typeof popEl.showPopover !== "function") return;
    try {
      if (!popEl.matches(":popover-open")) popEl.showPopover();
    } catch {
      // ignore if already open
    }
    return () => {
      if (typeof popEl.hidePopover === "function") {
        try {
          if (popEl.matches(":popover-open")) popEl.hidePopover();
        } catch {
          // ignore
        }
      }
    };
  }, [overflowOpen, hasOverflowCoords]);

  // Auto-grow textarea cleanly (compact 30..96px in canvas dock, sleek 40..140px in main, 60..148px in classic hero)
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const minH = isDock ? 30 : isHero ? 60 : 40;
    const maxH = isDock ? 96 : isHero ? 148 : 140;
    el.style.height = "auto";
    const contentH = el.scrollHeight;
    el.style.height = `${Math.min(maxH, Math.max(minH, contentH))}px`;
    el.style.overflowY = contentH > maxH ? "auto" : "hidden";
  }, [text, isDock, isHero]);

  const localizeConfigOptionName = (rawName: string): string => {
    const trimmed = (rawName || "").trim();
    if (isEn) return trimmed;
    const low = trimmed.toLowerCase();
    const zhNameMap: Record<string, string> = {
      "thinking level": "思考深度",
      "reasoning effort": "思考深度",
      "thinking effort": "思考深度",
      "thought level": "思考深度",
      effort: "思考深度",
      mode: "模式",
      model: "模型",
    };
    return zhNameMap[low] || trimmed;
  };

  const localizeConfigOptionLabel = (val: string, rawName: string): string => {
    const trimmed = (rawName || "").trim();
    const lowName = trimmed.toLowerCase();
    const lowVal = (val || "").trim().toLowerCase();
    if (isEn) {
      if (val === "" && (lowName === "provider default" || lowName === "default")) return "Default";
      return trimmed;
    }
    if (val === "" && (lowName === "provider default" || lowName === "default")) return "默认深度";
    const zhEffortMap: Record<string, string> = {
      "provider default": "默认深度",
      default: "默认",
      auto: "自动",
      "accept edits": "接受编辑",
      "accept-edits": "接受编辑",
      accept_edits: "接受编辑",
      plan: "规划",
      "plan mode": "规划",
      ask: "询问",
      off: "关闭",
      none: "无",
      minimal: "极简",
      low: "低",
      medium: "中",
      high: "高",
      extra: "超高",
      xhigh: "超高",
      "extra high": "超高",
      max: "最高",
    };
    return zhEffortMap[lowName] || zhEffortMap[lowVal] || trimmed;
  };

  const flattenConfigOptions = (opt: ConfigOptionItem): SelectOption[] => {
    const isEffortOrModeLike =
      opt.id !== "model" &&
      opt.category !== "model" &&
      /(?:effort|thought|reason|think|depth|level|mode)/i.test(`${opt.id || ""} ${opt.category || ""} ${opt.name || ""}`);
    const flatOpts: SelectOption[] = [];
    for (const entry of opt.options || []) {
      if ("options" in entry && Array.isArray(entry.options)) {
        for (const sub of entry.options) {
          flatOpts.push({
            value: sub.value,
            label: isEffortOrModeLike ? localizeConfigOptionLabel(sub.value, sub.name) : sub.name,
            subtitle: sub.description,
            group: entry.name || entry.group,
          });
        }
      } else {
        const flat = entry as ConfigOptionValue;
        flatOpts.push({
          value: flat.value,
          label: isEffortOrModeLike || (flat.value === "" && flat.name === "Provider default")
            ? localizeConfigOptionLabel(flat.value, flat.name)
            : flat.name,
          subtitle: flat.description,
        });
      }
    }
    return flatOpts;
  };

  const secondaryConfigOptions = useMemo(
    () =>
      configOptions
        .slice(0, 4)
        .filter((opt) => opt.id !== "model" && opt.category !== "model"),
    [configOptions]
  );

  const hasOverflowControls = providerSlot === undefined || secondaryConfigOptions.length > 0;

  const overflowSummaryTitle = useMemo(() => {
    const parts: string[] = [];
    if (providerSlot === undefined && providerId) parts.push(providerId);
    for (const opt of secondaryConfigOptions) {
      const flat = flattenConfigOptions(opt);
      const lbl =
        flat.find((o) => o.value === (opt.currentValue || ""))?.label || opt.currentValue || "";
      if (lbl) parts.push(lbl);
    }
    return parts.length > 0
      ? pick(`引擎与参数（${parts.join(" · ")}）`, `Engine & Options (${parts.join(" · ")})`)
      : pick("引擎与参数设置", "Engine & Options");
  }, [providerSlot, providerId, secondaryConfigOptions, isEn, pick]);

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

  const mentionThreads = useWorkbenchStore((s) => s.threads);
  const activeMentionThreadId = useWorkbenchStore((s) => s.activeThreadId);
  const archivedThreadIds = useWorkbenchStore((s) => s.archivedThreadIds);

  const mentionCandidates = useMemo(() => {
    const q = menuQuery.toLowerCase();
    const out: Array<{ id: string; kind: ContextChip["kind"]; label: string; value: string; sub: string }> = [];
    if (contextMode === "canvas") {
      for (const n of activeGraph?.nodes || []) {
        if (!q || n.id.toLowerCase().includes(q) || n.name.toLowerCase().includes(q)) {
          out.push({ id: `node:${n.id}`, kind: "node", label: n.name, value: n.id, sub: `${pick("节点", "Node")} · ${n.kind}` });
        }
      }
    } else {
      const archivedSet = new Set(archivedThreadIds);
      const hasProj = Boolean(projectId && projectId !== "__none__");
      const threadMatches = mentionThreads
        .filter((t) => {
          if (t.session_id === activeMentionThreadId) return false;
          if (archivedSet.has(t.session_id)) return false;
          if (hasProj && (t.project_id || "__none__") !== projectId) return false;
          if (!q) return true;
          return (
            (t.title || "").toLowerCase().includes(q) ||
            t.session_id.toLowerCase().includes(q)
          );
        })
        .slice(0, 6);
      for (const t of threadMatches) {
        const cleanTitle = (t.title || t.session_id).trim();
        out.push({
          id: `thread:${t.session_id}`,
          kind: "thread",
          label: cleanTitle,
          value: t.session_id,
          sub: `${pick("历史会话", "Past Thread")} · ${t.provider_id || "acp"}`,
        });
      }
      if (hasProj) {
        for (const f of projectFiles) {
          out.push({
            id: `file:${f.path}`,
            kind: "file",
            label: f.name,
            value: f.path,
            sub: f.dir ? `${pick("文件", "File")} · ${f.dir}` : pick("项目文件", "Project File"),
          });
        }
      }
      for (const wf of overview?.workflows || []) {
        if (!q || wf.id.toLowerCase().includes(q) || wf.name.toLowerCase().includes(q)) {
          out.push({ id: `wf:${wf.id}`, kind: "workflow", label: wf.name, value: wf.id, sub: pick("工作流", "Workflow") });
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
        out.push({ id: `tool:${tid}`, kind: "tool", label: tid, value: tid, sub: pick("插件工具", "Plugin Tool") });
      }
    }
    return out.slice(0, 20);
  }, [
    activeGraph,
    activeMentionThreadId,
    archivedThreadIds,
    contextMode,
    mentionThreads,
    menuQuery,
    overview,
    pick,
    projectFiles,
    projectId,
    skills,
  ]);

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
      if (c.kind === "thread") {
        return `- 引用历史会话: \`${c.value}\` (${c.label})`;
      }
      if (c.kind === "code" || c.kind === "browser") {
        const prefix =
          c.kind === "browser"
            ? c.id.startsWith("browser:console:")
              ? "引用浏览器日志"
              : "引用网页元素"
            : "引用代码片段";
        const header = `- ${prefix}: \`${c.value}\` (${c.label})`;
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
      const hasCodeChip = sentChips.some((c) => c.kind === "code" || c.kind === "browser");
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
              ? pick("引用上下文", "Mention Context")
              : menuMode === "slash_arg"
              ? pick(`/${activeSlashCmd} 参数选项`, `/${activeSlashCmd} options`)
              : pick("斜杠命令", "Slash Commands")
          }
        >
          <div className="composer-popover-list" ref={popoverListRef}>
            <div
              ref={popoverInnerRef}
              className={`composer-popover-inner ${cmdHoverPill.visible ? "has-hover-pill" : ""}`}
            >
              <span
                aria-hidden="true"
                className={`sp-hover-pill ${cmdHoverPill.instant ? "is-instant" : ""}`}
                style={{
                  opacity: cmdHoverPill.visible ? 1 : 0,
                  height: cmdHoverPill.h,
                  transform: `translate3d(0, ${cmdHoverPill.y}px, 0)`,
                }}
              />
              {menuMode === "mention" ? (
                mentionCandidates.length === 0 ? (
                  <div className="composer-popover-empty">{pick("无匹配项", "No matches")}</div>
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
                        ) : item.kind === "thread" ? (
                          <MessageSquare size={15} strokeWidth={1.7} />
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
                <div className="composer-popover-empty">{pick("无匹配指令", "No matching commands")}</div>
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
          if (hasDroppableFileTransfer(e.dataTransfer)) {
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
          setDragOver(false);
          const droppedRefs = extractDroppedFileRefs(e.dataTransfer);
          if (droppedRefs.length > 0) {
            e.preventDefault();
            void attachDroppedFileRefsRef.current(droppedRefs);
            return;
          }
          const files = e.dataTransfer.files;
          if (files && files.length > 0) {
            e.preventDefault();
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
                    title={pick("移除图片", "Remove image")}
                    aria-label={pick(`移除图片 ${img.name}`, `Remove image ${img.name}`)}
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
                (chip.kind === "code" || chip.kind === "browser") && chip.snippet
                  ? `\n${chip.snippet.split(/\r?\n/).slice(0, 4).join("\n")}`
                  : "";
              const chipTitle =
                chip.kind === "code" || chip.kind === "browser"
                  ? `${chip.value}${snippetTip}`
                  : chip.label;
              return (
              <span
                key={chip.id}
                className={`ctx-chip ${
                  chip.kind === "skill"
                    ? "ctx-skill"
                    : chip.kind === "file"
                      ? "ctx-file"
                      : chip.kind === "code" || chip.kind === "browser"
                        ? "ctx-code"
                        : ""
                }`}
                data-testid={
                  chip.kind === "code"
                    ? "composer-code-chip"
                    : chip.kind === "browser"
                      ? "composer-browser-chip"
                      : chip.kind === "thread"
                        ? "composer-thread-chip"
                        : undefined
                }
                title={chipTitle}
              >
                {chip.kind === "skill" ? (
                  <Sparkles size={10} style={{ flexShrink: 0 }} />
                ) : chip.kind === "browser" ? (
                  <Globe size={10.5} style={{ flexShrink: 0 }} />
                ) : chip.kind === "thread" ? (
                  <MessageSquare size={10.5} style={{ flexShrink: 0 }} />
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
                  aria-label={pick(`移除 ${chip.label}`, `Remove ${chip.label}`)}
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
          data-testid={inputTestId}
          aria-label={placeholder || pick("输入消息或指令", "Type a message or instruction")}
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
                e.stopPropagation();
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
                title={pick("添加上下文、文件或快捷指令", "Add context, files, or slash commands")}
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
                <div ref={plusListRef} className="composer-plus-menu-list">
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
                      onMouseEnter={(e) => syncPlusHoverPill(e.currentTarget)}
                      onClick={() => {
                        setPlusMenuOpen(false);
                        imgInputRef.current?.click();
                      }}
                    >
                      <ImagePlus size={14} strokeWidth={1.7} />
                      <span className="composer-plus-item-label">{pick("添加图片", "Add Image")}</span>
                      <span className="composer-plus-item-hint">Ctrl+V</span>
                    </button>
                  )}

                  <button
                    type="button"
                    className="composer-plus-item"
                    role="menuitem"
                    tabIndex={plusMenuOpen ? 0 : -1}
                    onMouseEnter={(e) => syncPlusHoverPill(e.currentTarget)}
                    onClick={() => {
                      setPlusMenuOpen(false);
                      setMenuMode("mention");
                      setMenuQuery("");
                      setActiveIdx(0);
                      textareaRef.current?.focus();
                    }}
                  >
                    <AtSign size={13} />
                    <span className="composer-plus-item-label">{pick("引用上下文", "Mention Context")}</span>
                    <span className="composer-plus-item-hint">@</span>
                  </button>

                  {slashCommands.length > 0 && (
                    <button
                      type="button"
                      className="composer-plus-item"
                      role="menuitem"
                      tabIndex={plusMenuOpen ? 0 : -1}
                      onMouseEnter={(e) => syncPlusHoverPill(e.currentTarget)}
                      onClick={() => {
                        setPlusMenuOpen(false);
                        setMenuMode("slash");
                        setMenuQuery("");
                        setActiveIdx(0);
                        textareaRef.current?.focus();
                      }}
                    >
                      <Slash size={13} />
                      <span className="composer-plus-item-label">{pick("快捷编排指令", "Slash Commands")}</span>
                      <span className="composer-plus-item-hint">/</span>
                    </button>
                  )}

                  <button
                    type="button"
                    className="composer-plus-item"
                    role="menuitem"
                    tabIndex={plusMenuOpen ? 0 : -1}
                    onMouseEnter={(e) => syncPlusHoverPill(e.currentTarget)}
                    onClick={() => {
                      setPlusMenuOpen(false);
                      openFsPicker({
                        title: pick("选择文件作为 AI 上下文", "Select File as AI Context"),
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
                    <span className="composer-plus-item-label">{pick("附加文件", "Attach File")}</span>
                  </button>

                  <button
                    type="button"
                    className="composer-plus-item"
                    role="menuitem"
                    tabIndex={plusMenuOpen ? 0 : -1}
                    onMouseEnter={(e) => syncPlusHoverPill(e.currentTarget)}
                    onClick={() => {
                      setPlusMenuOpen(false);
                      openFsPicker({
                        title: pick("选择文件夹作为 AI 上下文", "Select Folder as AI Context"),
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
                    <span className="composer-plus-item-label">{pick("附加文件夹", "Attach Folder")}</span>
                  </button>
                </div>
              </div>
            </div>

            {providerSlot !== undefined ? (
              providerSlot
            ) : (
              <SelectPopover
                size="pill"
                preferDirection="up"
                minMenuWidth={208}
                className="composer-provider-pill"
                leadingIcon={<HarnessAvatar providerId={providerId} size={13.5} />}
                title={
                  providerId
                    ? pick(
                        `会话引擎：${resolveProviderDisplayName(providerId, providers, isEn)} (${providerId})`,
                        `Session Engine: ${resolveProviderDisplayName(providerId, providers, isEn)} (${providerId})`
                      )
                    : pick("切换当前会话引擎（自动保留界面历史）", "Switch session engine (preserves visible history)")
                }
                value={providerId}
                options={providers.map((p): SelectOption => {
                  const pid = p.provider_id || p.id || "";
                  const friendly = resolveProviderDisplayName(pid, providers, isEn);
                  return {
                    value: pid,
                    label: friendly,
                    shortLabel: friendly,
                    icon: <HarnessAvatar providerId={pid} icon={p.icon} size={14} />,
                    badge: p.available ? pick("就绪", "Ready") : pick("未装", "Missing"),
                    disabled: !p.available,
                    statusDot: "none",
                  };
                })}
                onChange={(val) => onChangeProvider(val)}
              />
            )}

            {extraFooterLeft}
          </div>

          <div className="composer-footer-right">
            {loadingModels && configOptions.length === 0 && (
              <span className="badge" style={{ height: 22, fontSize: 10.5 }}>
                {pick("连接中...", "Connecting…")}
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
                  const flatOpts = flattenConfigOptions(opt);
                  const curOptLabel =
                    flatOpts.find((o) => o.value === (opt.currentValue || ""))?.label ||
                    opt.currentValue ||
                    "";
                  const optDisplayName = localizeConfigOptionName(opt.name);
                  return (
                    <SelectPopover
                      key={opt.id}
                      size="pill"
                      preferDirection="up"
                      minMenuWidth={220}
                      maxMenuWidth={310}
                      className="composer-effort-pill"
                      style={{ "--effort-max-w": `${isDock ? 64 : 112}px` } as React.CSSProperties}
                      title={
                        curOptLabel
                          ? `${optDisplayName}: ${curOptLabel}`
                          : pick(`引擎原生选项 · ${optDisplayName}`, `Engine Option · ${optDisplayName}`)
                      }
                      value={opt.currentValue || ""}
                      options={flatOpts}
                      onChange={(val, chosen) => onChangeConfig?.(opt.id, val, chosen?.label || val)}
                    />
                  );
                })}
              </div>
            )}

            {extraFooterRight}

            {hasOverflowControls && (
              <button
                ref={overflowBtnRef}
                type="button"
                className={`composer-overflow-btn ${overflowOpen ? "open" : ""}`}
                data-footer-overflow="true"
                data-testid="composer-overflow-btn"
                aria-expanded={overflowOpen}
                aria-label={pick("引擎与参数设置", "Engine & Options")}
                title={overflowSummaryTitle}
                onClick={() => setOverflowOpen((v) => !v)}
              >
                <SlidersHorizontal size={isDock ? 12 : 13.5} strokeWidth={1.85} />
              </button>
            )}

            {turning && allowQueueWhileTurning && hasSendableContent && !hasUploadingImages && !disabled ? (
              <button
                key="queue-send"
                type="button"
                className="composer-send-btn is-queue-send"
                data-testid={sendTestId || "composer-queue-send-btn"}
                title={
                  queueSendTitle ||
                  pick(
                    "加入排队（本轮结束后自动发送；可在上方浮条右侧点发送插队）",
                    "Queue message (sends automatically when this turn finishes)"
                  )
                }
                onClick={submit}
              >
                <ArrowUp size={isDock ? 13 : 15} strokeWidth={2.3} />
              </button>
            ) : turning ? (
              <button
                key="stop"
                type="button"
                className={`composer-send-btn stop${stopping ? " is-stopping" : ""}`}
                data-testid={stopTestId || "composer-stop-btn"}
                disabled={false}
                title={
                  stopTitle ||
                  (stopping
                    ? pick("正在中止… 再次点击强制中断", "Stopping… click again to force abort")
                    : pick("中止当前连接或生成", "Stop current generation"))
                }
                onClick={onStop}
              >
                <Square size={isDock ? 10 : 12} />
              </button>
            ) : (
              <button
                key="send"
                type="button"
                className="composer-send-btn"
                data-testid={sendTestId || "composer-send-btn"}
                disabled={!hasSendableContent || hasUploadingImages || disabled}
                title={
                  sendTitle ||
                  (sendShortcut === "ctrl_enter"
                    ? pick("发送 (Ctrl+Enter；Enter 换行；支持粘贴/拖入图片)", "Send (Ctrl+Enter; Enter for newline; paste/drop images supported)")
                    : pick("发送 (Enter；Shift+Enter 换行；支持粘贴/拖入图片)", "Send (Enter; Shift+Enter for newline; paste/drop images supported)"))
                }
                onClick={submit}
              >
                <ArrowUp size={isDock ? 13 : 15} strokeWidth={2.3} />
              </button>
            )}
          </div>
        </div>
      </div>

      {overflowOpen &&
        overflowCoords &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={overflowPopRef}
            popover="manual"
            role="dialog"
            aria-label={pick("引擎与参数设置", "Engine & Options")}
            data-testid="composer-overflow-popover"
            className="composer-overflow-popover"
            style={{ left: overflowCoords.left, bottom: overflowCoords.bottom }}
          >
            <div className="composer-overflow-head">{pick("引擎与参数", "Engine & Options")}</div>
            {providerSlot === undefined && (
              <div className="composer-overflow-row">
                <span className="composer-overflow-label">{pick("会话引擎", "Session Engine")}</span>
                <SelectPopover
                  size="sm"
                  preferDirection="up"
                  minMenuWidth={196}
                  leadingIcon={<HarnessAvatar providerId={providerId} size={13} />}
                  value={providerId}
                  options={providers.map((p): SelectOption => {
                    const pid = p.provider_id || p.id || "";
                    const friendly = resolveProviderDisplayName(pid, providers, isEn);
                    return {
                      value: pid,
                      label: friendly,
                      shortLabel: friendly,
                      icon: <HarnessAvatar providerId={pid} icon={p.icon} size={13.5} />,
                      badge: p.available ? pick("就绪", "Ready") : pick("未装", "Missing"),
                      disabled: !p.available,
                      statusDot: "none",
                    };
                  })}
                  onChange={(val) => onChangeProvider(val)}
                />
              </div>
            )}
            {secondaryConfigOptions.map((opt) => {
              const flatOpts = flattenConfigOptions(opt);
              return (
                <div key={opt.id} className="composer-overflow-row">
                  <span className="composer-overflow-label">{localizeConfigOptionName(opt.name)}</span>
                  <SelectPopover
                    size="sm"
                    preferDirection="up"
                    minMenuWidth={196}
                    maxMenuWidth={280}
                    value={opt.currentValue || ""}
                    options={flatOpts}
                    onChange={(val, chosen) => onChangeConfig?.(opt.id, val, chosen?.label || val)}
                  />
                </div>
              );
            })}
          </div>,
          document.body
        )}
    </div>
  );
};
