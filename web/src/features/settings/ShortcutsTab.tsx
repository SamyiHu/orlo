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
import { useI18n } from "../../i18n";

export interface ShortcutsTabProps {
  tabPanelAnimClass: string;
  uiPrefs: UiPrefs;
  patchUiPrefs: (patch: Partial<UiPrefs>) => void;
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

const SCOPE_ORDER: readonly ShortcutScope[] = ["global", "daily", "studio"];

export const ShortcutsTab: React.FC<ShortcutsTabProps> = React.memo(({
  tabPanelAnimClass,
  uiPrefs,
  patchUiPrefs,
  showToast,
}) => {
  const { pick } = useI18n();
  const unboundLabel = pick("未绑定", "Unbound");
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

      const pretty = formatComboDisplay(check.combo, false, unboundLabel);
      const defName = pick(def.label, def.labelEn);
      if (conflicts.length > 0) {
        const names = conflicts.map((c) => pick(`「${c.label}」`, `"${c.labelEn}"`)).join(pick("、", ", "));
        showToast(
          pick(
            `已将「${def.label}」设为 ${pretty}（注意：与 ${names} 存在冲突）`,
            `Set "${defName}" to ${pretty} (conflicts with ${names})`
          ),
          "info"
        );
      } else {
        showToast(
          pick(`已将「${def.label}」快捷键更新为 ${pretty}`, `Updated "${defName}" shortcut to ${pretty}`),
          "ok"
        );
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
  }, [recordingId, keybindings, patchUiPrefs, showToast, pick, unboundLabel]);

  const handleClearShortcut = (def: ShortcutDef) => {
    const next: Record<string, string> = { ...keybindings, [def.id]: "" };
    patchUiPrefs({ keybindings: next });
    if (recordingId === def.id) {
      setRecordingId(null);
      setRecordError("");
    }
    showToast(pick(`已解绑「${def.label}」快捷键`, `Unbound "${def.labelEn}" shortcut`), "info");
  };

  const handleResetOne = (def: ShortcutDef) => {
    const next: Record<string, string> = { ...keybindings };
    delete next[def.id];
    patchUiPrefs({ keybindings: next });
    if (recordingId === def.id) {
      setRecordingId(null);
      setRecordError("");
    }
    showToast(
      pick(
        `已恢复「${def.label}」为默认快捷键 ${formatComboDisplay(def.defaultCombo)}`,
        `Reset "${def.labelEn}" to ${formatComboDisplay(def.defaultCombo, false, unboundLabel)}`
      ),
      "ok"
    );
  };

  const handleResetAll = () => {
    patchUiPrefs({ keybindings: {} });
    setRecordingId(null);
    setRecordError("");
    showToast(pick("已将全部快捷键恢复为默认配置", "Reset all shortcuts to defaults"), "ok");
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
          def.labelEn,
          def.detail,
          def.detailEn,
          def.defaultCombo,
          effective,
          formatComboDisplay(effective, false, unboundLabel),
          SHORTCUT_SCOPE_META[scope].title,
          SHORTCUT_SCOPE_META[scope].titleEn,
        ]
          .join(" ")
          .toLowerCase();
        return hay.includes(normalizedQuery);
      });
      return { scope, meta: SHORTCUT_SCOPE_META[scope], items };
    }).filter((g) => g.items.length > 0);
  }, [normalizedQuery, keybindings, unboundLabel]);

  return (
    <div
      key="panel-shortcuts"
      className={`ade-shortcuts-page ${tabPanelAnimClass}`.trim()}
      data-testid="settings-shortcuts-section"
    >
      <div className="ade-shortcuts-top">
        <div className="ade-shortcuts-head">
          <div className="ade-shortcuts-head-copy">
            <h3>{pick("快捷键", "Keyboard Shortcuts")}</h3>
            <p>
              {pick(
                "查看并自定义全局导航、日常会话与工作流画布快捷键；点击右侧键位后直接按下新的组合键即可修改。",
                "View and customize global, chat, and canvas shortcuts. Click any keycap and press a new key combination."
              )}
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
            <span>
              {customCount > 0
                ? pick(`恢复全部默认 (${customCount})`, `Reset All (${customCount})`)
                : pick("恢复全部默认", "Reset All Defaults")}
            </span>
          </button>
        </div>

        <div className="ade-shortcuts-search-wrap">
          <Search size={14} className="ade-shortcuts-search-ico" aria-hidden="true" />
          <input
            type="text"
            className="ade-shortcuts-search-input"
            data-testid="shortcuts-search-input"
            placeholder={pick("搜索快捷键名称、说明或按键组合…", "Search shortcuts by action or key combo…")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button
              type="button"
              className="ade-shortcuts-search-clear"
              aria-label={pick("清空搜索", "Clear search")}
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
          <span>{pick(`未找到匹配「${query}」的快捷键`, `No shortcuts match "${query}"`)}</span>
          <button
            type="button"
            className="btn btn-xs btn-secondary"
            onClick={() => setQuery("")}
          >
            {pick("清空筛选", "Clear Filter")}
          </button>
        </div>
      ) : (
        <div className="ade-shortcuts-groups">
          {groupedItems.map(({ scope, meta, items }) => (
            <section key={scope} className="ade-shortcuts-group" aria-label={pick(meta.title, meta.titleEn)}>
              <div className="ade-shortcuts-group-head">
                <h4>{pick(meta.title, meta.titleEn)}</h4>
                <span>{pick(meta.subtitle, meta.subtitleEn)}</span>
              </div>
              <div className="ade-shortcuts-ledger">
                {items.map((def) => {
                  const effective = getEffectiveShortcut(def.id, keybindings);
                  const customized = isShortcutCustomized(def.id, keybindings);
                  const isRecording = recordingId === def.id;
                  const conflicts = effective
                    ? findShortcutConflicts(def.id, effective, keybindings)
                    : [];
                  const defLabel = pick(def.label, def.labelEn);
                  const defDetail = pick(def.detail, def.detailEn);

                  return (
                    <div
                      key={def.id}
                      className={`ade-shortcut-row ${isRecording ? "is-recording" : ""}`}
                      data-testid={`shortcut-row-${def.id}`}
                    >
                      <div className="ade-shortcut-info">
                        <div className="ade-shortcut-title-line">
                          <span className="ade-shortcut-label">{defLabel}</span>
                          {customized && effective && (
                            <span className="ade-shortcut-tag">{pick("已自定义", "Customized")}</span>
                          )}
                          {!effective && (
                            <span className="ade-shortcut-tag is-muted">{pick("已禁用", "Disabled")}</span>
                          )}
                          {conflicts.length > 0 && (
                            <span
                              className="ade-shortcut-tag is-conflict"
                              title={pick(
                                `与 ${conflicts.map((c) => c.label).join("、")} 键位冲突`,
                                `Conflicts with ${conflicts.map((c) => c.labelEn).join(", ")}`
                              )}
                            >
                              <AlertTriangle size={11} />
                              <span>
                                {pick(`与「${conflicts[0].label}」冲突`, `Conflicts with "${conflicts[0].labelEn}"`)}
                              </span>
                            </span>
                          )}
                        </div>
                        <span className="ade-shortcut-detail">{defDetail}</span>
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
                              ? pick("请按下新组合键，按 Esc 取消", "Press a new key combo, or Esc to cancel")
                              : pick(
                                  `点击修改快捷键（默认：${formatComboDisplay(def.defaultCombo)}）`,
                                  `Click to rebind (Default: ${formatComboDisplay(def.defaultCombo, false, unboundLabel)})`
                                )
                          }
                          onClick={() => {
                            setRecordError("");
                            setRecordingId((prev) => (prev === def.id ? null : def.id));
                          }}
                        >
                          {isRecording ? (
                            <>
                              <span className="ade-shortcut-rec-dot" aria-hidden="true" />
                              <span>{pick("按下组合键…", "Press keys…")}</span>
                            </>
                          ) : (
                            <span>{formatComboDisplay(effective, false, unboundLabel)}</span>
                          )}
                        </button>

                        <button
                          type="button"
                          className={`ade-shortcut-iconbtn ${customized ? "is-visible" : ""}`}
                          data-testid={`shortcut-reset-${def.id}`}
                          disabled={!customized}
                          title={pick(
                            `恢复默认（${formatComboDisplay(def.defaultCombo)}）`,
                            `Reset to default (${formatComboDisplay(def.defaultCombo, false, unboundLabel)})`
                          )}
                          aria-label={pick(`恢复「${def.label}」为默认快捷键`, `Reset "${def.labelEn}" shortcut`)}
                          onClick={() => handleResetOne(def)}
                        >
                          <RotateCcw size={13} />
                        </button>

                        <button
                          type="button"
                          className="ade-shortcut-iconbtn"
                          data-testid={`shortcut-clear-${def.id}`}
                          disabled={!effective}
                          title={
                            effective
                              ? pick("解绑（禁用此快捷键）", "Unbind (disable shortcut)")
                              : pick("当前未绑定", "Currently unbound")
                          }
                          aria-label={pick(`解绑「${def.label}」快捷键`, `Unbind "${def.labelEn}" shortcut`)}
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
});
