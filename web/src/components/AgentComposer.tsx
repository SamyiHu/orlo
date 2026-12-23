import React, { useEffect, useMemo, useRef, useState } from "react";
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
import { loadUiPrefs, subscribeUiPrefs, type SendShortcutMode } from "../utils/uiPrefs";
import { ModelPickerPopover } from "./ModelPickerPopover";

const ACCEPTED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_ATTACHED_IMAGES = 8;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

function SlashCmdIcon({ cmd, size = 15 }: { cmd: string; size?: number }) {
  const key = cmd.toLowerCase();
  if (key === "new") return <SquarePen size={size} strokeWidth={1.7} />;
  if (key === "diff") return <FileDiff size={size} strokeWidth={1.7} />;
  if (key === "run") return <Play size={size} strokeWidth={1.7} />;
  if (key === "memory") return <Brain size={size} strokeWidth={1.7} />;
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
  kind: "node" | "skill" | "file" | "tool" | "workflow";
  label: string;
  value: string;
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
  onSend: (composedPrompt: string, rawText: string, chips: ContextChip[], attachments?: ChatAttachment[]) => void;
  onStop?: () => void;
  stopping?: boolean;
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
  const setText = (next: string | ((prev: string) => string)) => {
    const value = typeof next === "function" ? next(text) : next;
    if (onDraftTextChange) onDraftTextChange(value);
    else setInnerText(value);
  };
  const setChips = (next: ContextChip[] | ((prev: ContextChip[]) => ContextChip[])) => {
    const value = typeof next === "function" ? next(chips) : next;
    if (onDraftChipsChange) onDraftChipsChange(value);
    else setInnerChips(value);
  };
  const [dismissedAutoNode, setDismissedAutoNode] = useState<string | null>(null);
  const [menuMode, setMenuMode] = useState<"none" | "mention" | "slash" | "slash_arg">("none");
  const [activeSlashCmd, setActiveSlashCmd] = useState("");
  const [menuQuery, setMenuQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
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
  const plusWrapRef = useRef<HTMLDivElement>(null);
  const imgInputRef = useRef<HTMLInputElement>(null);
  const popoverListRef = useRef<HTMLDivElement>(null);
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

  // Auto-grow textarea cleanly (compact 30..96px in canvas dock, spacious 44..140px in main/hero)
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const minH = isDock ? 30 : 44;
    const maxH = isDock ? 96 : 140;
    el.style.height = "auto";
    el.style.height = `${Math.min(maxH, Math.max(minH, el.scrollHeight))}px`;
  }, [text, isDock]);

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

  const submit = () => {
    const clean = text.trim();
    if ((!clean && readyImages.length === 0) || hasUploadingImages || turning || disabled) return;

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
        let composed = expanded;
        if (effectiveChips.length > 0) {
          const ctxLines = effectiveChips.map((c) =>
            c.kind === "node"
              ? `- 聚焦画布节点: \`${c.value}\` (${c.label})`
              : c.kind === "workflow"
              ? `- 关联工作流: \`${c.value}\` (${c.label})`
              : c.kind === "skill"
              ? `- 挂载/参考本地 Skill: \`${c.value}\``
              : c.kind === "file"
              ? `- 关联本地路径: \`${c.value}\``
              : `- 关联插件工具: \`${c.value}\``
          );
          composed = `【附加聚焦上下文】\n${ctxLines.join("\n")}\n\n${expanded}`;
        }
        const sentImages = [...readyImages];
        setText("");
        setImages([]);
        setMenuMode("none");
        onSend(composed, expanded, effectiveChips, sentImages.length > 0 ? sentImages : undefined);
        return;
      }
    }

    let composed = clean;
    if (effectiveChips.length > 0 && clean) {
      const ctxLines = effectiveChips.map((c) =>
        c.kind === "node"
          ? `- 聚焦画布节点: \`${c.value}\` (${c.label})`
          : c.kind === "workflow"
          ? `- 关联工作流: \`${c.value}\` (${c.label})`
          : c.kind === "skill"
          ? `- 挂载/参考本地 Skill: \`${c.value}\``
          : c.kind === "file"
          ? `- 关联本地路径: \`${c.value}\``
          : `- 关联插件工具: \`${c.value}\``
      );
      composed = `【附加聚焦上下文】\n${ctxLines.join("\n")}\n\n${clean}`;
    }
    const sentImages = [...readyImages];
    setText("");
    setImages([]);
    setMenuMode("none");
    onSend(composed, clean, effectiveChips, sentImages.length > 0 ? sentImages : undefined);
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
        className={`composer-card ${turning ? "is-turning" : ""} ${dragOver ? "is-drag-over" : ""}`}
        onDragOver={(e) => {
          if (!allowImages) return;
          if (Array.from(e.dataTransfer.types || []).includes("Files")) {
            e.preventDefault();
            if (!dragOver) setDragOver(true);
          }
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) {
            setDragOver(false);
          }
        }}
        onDrop={(e) => {
          if (!allowImages) return;
          const files = e.dataTransfer.files;
          if (files && files.length > 0) {
            e.preventDefault();
            setDragOver(false);
            void attachImageFiles(files);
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
            {effectiveChips.map((chip) => (
              <span
                key={chip.id}
                className={`ctx-chip ${chip.kind === "skill" ? "ctx-skill" : chip.kind === "file" ? "ctx-file" : ""}`}
                title={chip.label}
              >
                {chip.kind === "skill" ? (
                  <Sparkles size={10} style={{ flexShrink: 0 }} />
                ) : chip.kind === "file" ? (
                  <FileCode2 size={10} style={{ flexShrink: 0 }} />
                ) : (
                  <Workflow size={10} style={{ flexShrink: 0 }} />
                )}
                <span
                  className="mono"
                  style={{ maxWidth: 200, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", display: "inline-block" }}
                >
                  {chip.kind === "node" ? `@${chip.value}` : chip.label}
                </span>
                <button
                  type="button"
                  className="ctx-chip-x"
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
            ))}
          </div>
        )}

        <textarea
          ref={textareaRef}
          className="composer-textarea"
          rows={isDock ? 1 : 2}
          placeholder={placeholder}
          value={text}
          onChange={(e) => handleInputChange(e.target.value)}
          onPaste={(e) => {
            if (!allowImages) return;
            const items = Array.from(e.clipboardData?.items || []);
            const imgFiles = items
              .filter((it) => it.kind === "file" && it.type.startsWith("image/"))
              .map((it) => it.getAsFile())
              .filter((f): f is File => Boolean(f));
            if (imgFiles.length > 0) {
              const hasPlainText = Boolean(e.clipboardData?.getData("text/plain")?.trim());
              if (!hasPlainText) e.preventDefault();
              void attachImageFiles(imgFiles);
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
                  submit();
                }
              } else if (!e.shiftKey || e.ctrlKey || e.metaKey) {
                e.preventDefault();
                submit();
              }
            }
          }}
        />

        {/* Integrated Bottom Bar: Left (+ / Engine / Permission) & Right (Model + Effort + Send) */}
        <div className="composer-footer">
          <div className="composer-footer-left">
            <div className="composer-plus-wrap" ref={plusWrapRef}>
              <button
                type="button"
                className={`composer-plus-btn ${plusMenuOpen ? "open" : ""}`}
                title="添加上下文、文件或快捷指令"
                aria-expanded={plusMenuOpen}
                onClick={() => setPlusMenuOpen((v) => !v)}
              >
                <Plus size={isDock ? 13 : 15} strokeWidth={2} />
              </button>

              {plusMenuOpen && (
                <div className="composer-plus-menu is-above" role="menu">
                  {allowImages && (
                    <button
                      type="button"
                      className="composer-plus-item"
                      role="menuitem"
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
                    onClick={() => {
                      setPlusMenuOpen(false);
                      openFsPicker({
                        title: "附加文件或目录作为 AI 上下文",
                        mode: "any",
                        onPick: (picked) =>
                          addChip({
                            id: `file:${picked}`,
                            kind: "file",
                            label: picked.split("/").pop() || picked,
                            value: picked,
                          }),
                      });
                    }}
                  >
                    <FolderOpen size={13} />
                    <span className="composer-plus-item-label">附加文件或目录</span>
                  </button>
                </div>
              )}
            </div>

            <SelectPopover
              size="pill"
              mono
              preferDirection="up"
              minMenuWidth={196}
              title="切换当前会话引擎（自动保留界面历史）"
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
                  return (
                    <SelectPopover
                      key={opt.id}
                      size="pill"
                      preferDirection="up"
                      minMenuWidth={220}
                      maxMenuWidth={310}
                      className="composer-effort-pill"
                      style={{ "--effort-max-w": `${isDock ? 64 : 112}px` } as React.CSSProperties}
                      title={`引擎原生选项 · ${opt.name}`}
                      value={opt.currentValue || ""}
                      options={flatOpts}
                      onChange={(val, chosen) => onChangeConfig?.(opt.id, val, chosen?.label || val)}
                    />
                  );
                })}
              </div>
            )}

            {turning ? (
              <button
                type="button"
                className={`composer-send-btn stop${stopping ? " is-stopping" : ""}`}
                disabled={false}
                title={stopping ? "正在中止… 再次点击强制中断" : "中止当前连接或生成"}
                onClick={onStop}
              >
                <Square size={isDock ? 10 : 12} />
              </button>
            ) : (
              <button
                type="button"
                className="composer-send-btn"
                disabled={(!text.trim() && readyImages.length === 0) || hasUploadingImages || disabled}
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
