import React, { useEffect, useMemo, useState } from "react";
import { AlertTriangle, RotateCcw, Search, Trash2, X } from "lucide-react";
import {
  SHORTCUT_CATALOG,
  SHORTCUT_SCOPE_META,
  countCustomizedShortcuts,
  eventToCombo,
  findShortcutConflicts,
  formatComboDisplay,
  getEffectiveShortcut,
  isShortcutCustomized,
  setShortcutRecording,
  validateRecordedCombo,
  type ShortcutDef,
  type ShortcutId,
  type ShortcutScope,
} from "../../utils/shortcuts";
import type { UiPrefs } from "../../utils/uiPrefs";

export interface ShortcutsTabProps {
  tabPanelAnimClass: string;
  uiPrefs: UiPrefs;
  patchUiPrefs: (patch: Partial<UiPrefs>) => void;
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

const SCOPE_ORDER: readonly ShortcutScope[] = ["global", "daily", "studio"];

export const ShortcutsTab: React.FC<ShortcutsTabProps> = ({
  tabPanelAnimClass,
  uiPrefs,
  patchUiPrefs,
  showToast,
}) => {
  const keybindings = uiPrefs.keybindings || {};
  const [query, setQuery] = useState("");
  const [recordingId, setRecordingId] = useState<ShortcutId | null>(null);
  const [recordError, setRecordError] = useState<string>("");

  const customCount = useMemo(() => countCustomizedShortcuts(keybindings), [keybindings]);

  useEffect(() => {
    setShortcutRecording(Boolean(recordingId));
    return () => {
      setShortcutRecording(false);
    };
  }, [recordingId]);

  useEffect(() => {
    if (!recordingId) return;
    const def = SHORTCUT_CATALOG.find((d) => d.id === recordingId);
    if (!def) {
      setRecordingId(null);
      return;
    }

    const onCapture = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();

      if (e.key === "Escape" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        setRecordingId(null);
        setRecordError("");
        return;
      }

      const raw = eventToCombo(e);
      if (!raw) return;

      const check = validateRecordedCombo(raw, Boolean(def.allowSingleKey));
      if (!check.ok) {
        setRecordError(check.reason);
        return;
      }

      const next: Record<string, string> = { ...keybindings };
      if (check.combo === def.defaultCombo) {
        delete next[def.id];
      } else {
        next[def.id] = check.combo;
      }

      const conflicts = findShortcutConflicts(def.id, check.combo, next);
      patchUiPrefs({ keybindings: next });
      setRecordingId(null);
      setRecordError("");

      const pretty = formatComboDisplay(check.combo);
      if (conflicts.length > 0) {
        const names = conflicts.map((c) => `「${c.label}」`).join("、");
        showToast(`已将「${def.label}」设为 ${pretty}（注意：与 ${names} 存在冲突）`, "info");
      } else {
        showToast(`已将「${def.label}」快捷键更新为 ${pretty}`, "ok");
      }
    };

    const onBlur = () => {
      setRecordingId(null);
      setRecordError("");
    };

    window.addEventListener("keydown", onCapture, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onCapture, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [recordingId, keybindings, patchUiPrefs, showToast]);

  const handleClearShortcut = (def: ShortcutDef) => {
    const next: Record<string, string> = { ...keybindings, [def.id]: "" };
    patchUiPrefs({ keybindings: next });
    if (recordingId === def.id) {
      setRecordingId(null);
      setRecordError("");
    }
    showToast(`已解绑「${def.label}」快捷键`, "info");
  };

  const handleResetOne = (def: ShortcutDef) => {
    const next: Record<string, string> = { ...keybindings };
    delete next[def.id];
    patchUiPrefs({ keybindings: next });
    if (recordingId === def.id) {
      setRecordingId(null);
      setRecordError("");
    }
    showToast(`已恢复「${def.label}」为默认快捷键 ${formatComboDisplay(def.defaultCombo)}`, "ok");
  };

  const handleResetAll = () => {
    patchUiPrefs({ keybindings: {} });
    setRecordingId(null);
    setRecordError("");
    showToast("已将全部快捷键恢复为默认配置", "ok");
  };

  const normalizedQuery = query.trim().toLowerCase();

  const groupedItems = useMemo(() => {
    return SCOPE_ORDER.map((scope) => {
      const items = SHORTCUT_CATALOG.filter((def) => {
        if (def.scope !== scope) return false;
        if (!normalizedQuery) return true;
        const effective = getEffectiveShortcut(def.id, keybindings);
        const hay = [
          def.label,
          def.detail,
          def.defaultCombo,
          effective,
          formatComboDisplay(effective),
          SHORTCUT_SCOPE_META[scope].title,
        ]
          .join(" ")
          .toLowerCase();
        return hay.includes(normalizedQuery);
      });
      return { scope, meta: SHORTCUT_SCOPE_META[scope], items };
    }).filter((g) => g.items.length > 0);
  }, [normalizedQuery, keybindings]);

  return (
    <div
      key="panel-shortcuts"
      className={`ade-shortcuts-page ${tabPanelAnimClass}`.trim()}
      data-testid="settings-shortcuts-section"
    >
      <div className="ade-shortcuts-top">
        <div className="ade-shortcuts-head">
          <div className="ade-shortcuts-head-copy">
            <h3>快捷键</h3>
            <p>
              查看并自定义全局导航、日常会话与工作流画布快捷键；点击右侧键位后直接按下新的组合键即可修改。
            </p>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-secondary"
            data-testid="shortcuts-reset-all-btn"
            disabled={customCount === 0}
            onClick={handleResetAll}
          >
            <RotateCcw size={13} />
            <span>{customCount > 0 ? `恢复全部默认 (${customCount})` : "恢复全部默认"}</span>
          </button>
        </div>

        <div className="ade-shortcuts-search-wrap">
          <Search size={14} className="ade-shortcuts-search-ico" aria-hidden="true" />
          <input
            type="text"
            className="ade-shortcuts-search-input"
            data-testid="shortcuts-search-input"
            placeholder="搜索快捷键名称、说明或按键组合…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button
              type="button"
              className="ade-shortcuts-search-clear"
              aria-label="清空搜索"
              onClick={() => setQuery("")}
            >
              <X size={13} />
            </button>
          )}
        </div>

        {recordError && recordingId && (
          <div className="ade-shortcuts-record-hint" role="alert">
            <AlertTriangle size={13} />
            <span>{recordError}</span>
          </div>
        )}
      </div>

      {groupedItems.length === 0 ? (
        <div className="ade-shortcuts-empty">
          <span>未找到匹配「{query}」的快捷键</span>
          <button
            type="button"
            className="btn btn-xs btn-secondary"
            onClick={() => setQuery("")}
          >
            清空筛选
          </button>
        </div>
      ) : (
        <div className="ade-shortcuts-groups">
          {groupedItems.map(({ scope, meta, items }) => (
            <section key={scope} className="ade-shortcuts-group" aria-label={meta.title}>
              <div className="ade-shortcuts-group-head">
                <h4>{meta.title}</h4>
                <span>{meta.subtitle}</span>
              </div>
              <div className="ade-shortcuts-ledger">
                {items.map((def) => {
                  const effective = getEffectiveShortcut(def.id, keybindings);
                  const customized = isShortcutCustomized(def.id, keybindings);
                  const isRecording = recordingId === def.id;
                  const conflicts = effective
                    ? findShortcutConflicts(def.id, effective, keybindings)
                    : [];

                  return (
                    <div
                      key={def.id}
                      className={`ade-shortcut-row ${isRecording ? "is-recording" : ""}`}
                      data-testid={`shortcut-row-${def.id}`}
                    >
                      <div className="ade-shortcut-info">
                        <div className="ade-shortcut-title-line">
                          <span className="ade-shortcut-label">{def.label}</span>
                          {customized && effective && (
                            <span className="ade-shortcut-tag">已自定义</span>
                          )}
                          {!effective && (
                            <span className="ade-shortcut-tag is-muted">已禁用</span>
                          )}
                          {conflicts.length > 0 && (
                            <span
                              className="ade-shortcut-tag is-conflict"
                              title={`与 ${conflicts.map((c) => c.label).join("、")} 键位冲突`}
                            >
                              <AlertTriangle size={11} />
                              <span>与「{conflicts[0].label}」冲突</span>
                            </span>
                          )}
                        </div>
                        <span className="ade-shortcut-detail">{def.detail}</span>
                      </div>

                      <div className="ade-shortcut-controls">
                        <button
                          type="button"
                          className={`ade-shortcut-keybtn mono ${
                            isRecording ? "is-recording" : ""
                          } ${!effective ? "is-unbound" : ""}`}
                          data-testid={`shortcut-keycap-${def.id}`}
                          title={
                            isRecording
                              ? "请按下新组合键，按 Esc 取消"
                              : `点击修改快捷键（默认：${formatComboDisplay(def.defaultCombo)}）`
                          }
                          onClick={() => {
                            setRecordError("");
                            setRecordingId((prev) => (prev === def.id ? null : def.id));
                          }}
                        >
                          {isRecording ? (
                            <>
                              <span className="ade-shortcut-rec-dot" aria-hidden="true" />
                              <span>按下组合键…</span>
                            </>
                          ) : (
                            <span>{formatComboDisplay(effective)}</span>
                          )}
                        </button>

                        <button
                          type="button"
                          className={`ade-shortcut-iconbtn ${customized ? "is-visible" : ""}`}
                          data-testid={`shortcut-reset-${def.id}`}
                          disabled={!customized}
                          title={`恢复默认（${formatComboDisplay(def.defaultCombo)}）`}
                          aria-label={`恢复「${def.label}」为默认快捷键`}
                          onClick={() => handleResetOne(def)}
                        >
                          <RotateCcw size={13} />
                        </button>

                        <button
                          type="button"
                          className="ade-shortcut-iconbtn"
                          data-testid={`shortcut-clear-${def.id}`}
                          disabled={!effective}
                          title={effective ? "解绑（禁用此快捷键）" : "当前未绑定"}
                          aria-label={`解绑「${def.label}」快捷键`}
                          onClick={() => handleClearShortcut(def)}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
};
