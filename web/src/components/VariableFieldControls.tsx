import React, { useEffect, useMemo, useRef, useState } from "react";
import { AutoGrowTextarea } from "./AutoGrowTextarea";
import { createPortal } from "react-dom";
import { Braces, ChevronDown, Code2, Plus, Search, X } from "lucide-react";
import type { GraphIR } from "../types";
import {
  resolveVariableExpr,
  type VariableCatalogItem,
  type VariableTone,
} from "../features/studio/constants";

function groupCatalog(items: VariableCatalogItem[]): Array<[string, VariableCatalogItem[]]> {
  const map = new Map<string, VariableCatalogItem[]>();
  for (const it of items) {
    const arr = map.get(it.group) || [];
    arr.push(it);
    map.set(it.group, arr);
  }
  return [...map.entries()];
}

const VarPopover: React.FC<{
  anchorEl: HTMLElement | null;
  items: VariableCatalogItem[];
  onPick: (expr: string) => void;
  onClose: () => void;
}> = ({ anchorEl, items, onPick, onClose }) => {
  const popRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [pos, setPos] = useState<{ top: number; left: number; width: number }>({
    top: 100,
    left: 100,
    width: 280,
  });

  useEffect(() => {
    if (!anchorEl) return;
    const updatePos = () => {
      const rect = anchorEl.getBoundingClientRect();
      const width = Math.max(264, Math.min(340, Math.max(rect.width, 280)));
      const left = Math.max(12, Math.min(window.innerWidth - width - 12, rect.right - width));
      const estH = 310;
      const top =
        rect.bottom + estH + 12 > window.innerHeight && rect.top > estH
          ? Math.max(12, rect.top - estH - 6)
          : Math.min(window.innerHeight - 160, rect.bottom + 6);
      setPos({ top, left, width });
    };
    updatePos();
    window.addEventListener("resize", updatePos);
    window.addEventListener("scroll", updatePos, true);
    const id = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => {
      window.removeEventListener("resize", updatePos);
      window.removeEventListener("scroll", updatePos, true);
      window.clearTimeout(id);
    };
  }, [anchorEl]);

  useEffect(() => {
    const onDocDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (popRef.current?.contains(target)) return;
      if (anchorEl?.contains(target)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [anchorEl, onClose]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((it) => {
      const hay = `${it.sourceLabel} ${it.fieldLabel} ${it.fieldKey} ${it.group} ${it.expr}`.toLowerCase();
      return hay.includes(q);
    });
  }, [items, query]);

  const groups = useMemo(() => groupCatalog(filtered), [filtered]);

  return createPortal(
    <div
      ref={popRef}
      className="var-picker-popover"
      style={{ top: pos.top, left: pos.left, width: pos.width }}
      role="dialog"
      aria-label="选择上游变量"
    >
      <div className="var-picker-search">
        <Search size={12} />
        <input
          ref={inputRef}
          type="text"
          value={query}
          placeholder="搜索前置输入、节点输出或子任务字段..."
          onChange={(e) => setQuery(e.target.value)}
        />
        {query && (
          <button type="button" className="var-chip-x" aria-label="清空搜索" onClick={() => setQuery("")}>
            <X size={11} />
          </button>
        )}
      </div>
      <div className="var-picker-list">
        {groups.length === 0 ? (
          <div className="var-picker-empty">没有匹配的上游变量</div>
        ) : (
          groups.map(([gName, gItems]) => (
            <div key={gName} className="var-picker-group">
              <div className="var-picker-group-head">{gName}</div>
              {gItems.map((it) => (
                <button
                  key={it.expr}
                  type="button"
                  className="var-picker-item"
                  onClick={() => {
                    onPick(it.expr);
                    onClose();
                  }}
                >
                  <span className={`var-tone-dot is-${it.tone}`} aria-hidden="true" />
                  <span className="var-picker-item-main">
                    <span className="var-picker-item-label">{it.fieldLabel}</span>
                    <span className="var-picker-item-key mono">{it.fieldKey}</span>
                  </span>
                  {it.typeLabel && <span className="var-picker-item-type">{it.typeLabel}</span>}
                </button>
              ))}
            </div>
          ))
        )}
      </div>
    </div>,
    document.body
  );
};

export interface VariableExprPickerProps {
  value: string;
  catalog: VariableCatalogItem[];
  activeGraph?: GraphIR | null;
  disabled?: boolean;
  placeholder?: string;
  onChange: (nextVal: string) => void;
}

export const VariableExprPicker: React.FC<VariableExprPickerProps> = ({
  value,
  catalog,
  activeGraph,
  disabled = false,
  placeholder = "点击选择变量或输入固定值",
  onChange,
}) => {
  const [open, setOpen] = useState(false);
  const [rawMode, setRawMode] = useState(false);
  const triggerRef = useRef<HTMLDivElement>(null);

  const resolved = useMemo(
    () => (value ? resolveVariableExpr(value, catalog, activeGraph) : null),
    [value, catalog, activeGraph]
  );

  const showRaw = rawMode || (Boolean(value.trim()) && !resolved);

  return (
    <div className="var-expr-field" ref={triggerRef}>
      {!showRaw ? (
        <div
          className={`var-expr-box ${disabled ? "is-disabled" : ""}`}
          role="button"
          tabIndex={disabled ? -1 : 0}
          onClick={() => {
            if (!disabled) setOpen((v) => !v);
          }}
          onKeyDown={(e) => {
            if (disabled) return;
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setOpen((v) => !v);
            }
          }}
        >
          {resolved ? (
            <span className={`var-chip is-${resolved.tone}`} title={resolved.expr}>
              <span className="var-chip-src">{resolved.sourceLabel}</span>
              <span className="var-chip-sep">·</span>
              <span className="var-chip-name">{resolved.fieldLabel}</span>
              {!disabled && (
                <button
                  type="button"
                  className="var-chip-x"
                  aria-label="清除绑定"
                  onClick={(e) => {
                    e.stopPropagation();
                    onChange("");
                  }}
                >
                  <X size={10} />
                </button>
              )}
            </span>
          ) : (
            <span className="var-expr-placeholder">{placeholder}</span>
          )}
          {!disabled && (
            <span className="var-expr-actions" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className="var-mode-btn"
                title="切换到手写表达式 / 固定值"
                aria-label="切换表达式模式"
                onClick={() => {
                  setOpen(false);
                  setRawMode(true);
                }}
              >
                <Code2 size={11} />
              </button>
              <button
                type="button"
                className="var-mode-btn"
                title="选择上游变量"
                aria-label="选择上游变量"
                onClick={() => setOpen((v) => !v)}
              >
                <ChevronDown size={12} />
              </button>
            </span>
          )}
        </div>
      ) : (
        <div className="var-expr-raw-row">
          <input
            className="input mono var-raw-input"
            disabled={disabled}
            placeholder={placeholder}
            value={value}
            onChange={(e) => onChange(e.target.value)}
          />
          {!disabled && (
            <>
              <button
                type="button"
                className="var-mode-btn is-boxed"
                title="从上游变量中选择"
                aria-label="插入变量"
                onClick={() => setOpen((v) => !v)}
              >
                <Braces size={12} />
              </button>
              {resolved && (
                <button
                  type="button"
                  className="var-mode-btn is-boxed"
                  title="切回可视化标签"
                  aria-label="切回标签模式"
                  onClick={() => setRawMode(false)}
                >
                  <X size={11} />
                </button>
              )}
            </>
          )}
        </div>
      )}

      {open && !disabled && (
        <VarPopover
          anchorEl={triggerRef.current}
          items={catalog}
          onPick={(expr) => {
            onChange(expr);
            setRawMode(false);
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
};

interface PromptPart {
  kind: "text" | "var";
  text: string;
  sourceLabel?: string;
  fieldLabel?: string;
  tone?: VariableTone;
  expr?: string;
}

function tokenizePrompt(
  text: string,
  catalog: VariableCatalogItem[],
  activeGraph?: GraphIR | null
): PromptPart[] {
  const parts: PromptPart[] = [];
  const re = /\{\{\s*([a-zA-Z0-9_.*:-]+)\s*\}\}/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      parts.push({ kind: "text", text: text.slice(last, m.index) });
    }
    const raw = m[0];
    const resolved = resolveVariableExpr(raw, catalog, activeGraph);
    if (resolved) {
      parts.push({
        kind: "var",
        text: raw,
        sourceLabel: resolved.sourceLabel,
        fieldLabel: resolved.fieldLabel,
        tone: resolved.tone,
        expr: resolved.expr,
      });
    } else {
      parts.push({
        kind: "var",
        text: raw,
        sourceLabel: "插槽",
        fieldLabel: m[1],
        tone: "workspace",
        expr: raw,
      });
    }
    last = re.lastIndex;
  }
  if (last < text.length) {
    parts.push({ kind: "text", text: text.slice(last) });
  }
  return parts;
}

export interface RichPromptEditorProps {
  label: string;
  value: string;
  catalog: VariableCatalogItem[];
  activeGraph?: GraphIR | null;
  disabled?: boolean;
  rows?: number;
  placeholder?: string;
  onChange: (nextVal: string) => void;
}

export const RichPromptEditor: React.FC<RichPromptEditorProps> = ({
  label,
  value,
  catalog,
  activeGraph,
  disabled = false,
  rows = 4,
  placeholder,
  onChange,
}) => {
  const [open, setOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  const hasVars = useMemo(() => /\{\{[^}]+\}\}/.test(value || ""), [value]);
  const parts = useMemo(
    () => (hasVars ? tokenizePrompt(value, catalog, activeGraph) : []),
    [hasVars, value, catalog, activeGraph]
  );

  const insertAtCursor = (expr: string) => {
    const el = textareaRef.current;
    if (!el) {
      onChange(`${value || ""}${expr}`);
      return;
    }
    const start = el.selectionStart ?? value.length;
    const end = el.selectionEnd ?? value.length;
    const next = `${value.slice(0, start)}${expr}${value.slice(end)}`;
    onChange(next);
    window.setTimeout(() => {
      el.focus();
      const caret = start + expr.length;
      el.setSelectionRange(caret, caret);
    }, 0);
  };

  return (
    <div className="field-group">
      <div className="field-label">
        <span>{label}</span>
        {!disabled && catalog.length > 0 && (
          <button
            ref={btnRef}
            type="button"
            className="var-insert-btn"
            onClick={() => setOpen((v) => !v)}
          >
            <Plus size={11} />
            <span>插入变量</span>
          </button>
        )}
      </div>
      <AutoGrowTextarea
        ref={textareaRef}
        className="textarea"
        minHeight={Math.max(76, rows * 24)}
        maxHeight={320}
        disabled={disabled}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      {hasVars && (
        <div className="var-prompt-preview" aria-label="可读预览">
          <span className="var-prompt-preview-tag">预览</span>
          <div className="var-prompt-preview-body">
            {parts.map((pt, idx) =>
              pt.kind === "text" ? (
                <span key={idx}>{pt.text}</span>
              ) : (
                <span
                  key={idx}
                  className={`var-chip is-inline is-${pt.tone || "workspace"}`}
                  title={pt.expr || pt.text}
                >
                  <span className="var-chip-src">{pt.sourceLabel}</span>
                  <span className="var-chip-sep">·</span>
                  <span className="var-chip-name">{pt.fieldLabel}</span>
                </span>
              )
            )}
          </div>
        </div>
      )}
      {open && !disabled && (
        <VarPopover
          anchorEl={btnRef.current}
          items={catalog}
          onPick={insertAtCursor}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
};
