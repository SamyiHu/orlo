import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  KeyRound,
  LogOut,
  Moon,
  RefreshCw,
  ShieldCheck,
  Sun,
  X,
} from "lucide-react";
import {
  api,
  ApiError,
  appendAuthToken,
  getAuthToken,
  setMobileAuthToken,
} from "../api/client";
import type { InboxItem } from "../types";
import { setUiLocale, useI18n } from "../i18n";
import "../styles/views/mobile-inbox.css";

type SseState = "connected" | "connecting" | "offline";

interface NoticeState {
  tone: "ok" | "error" | "info";
  text: string;
}

const DESKTOP_THEME_KEY = "wf_studio_theme";
const MOBILE_THEME_KEY = "wf_mobile_inbox_theme";

function extractTokenInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith("/")) {
      const parsed = new URL(trimmed, window.location.origin);
      const q = parsed.searchParams.get("token");
      if (q && q.trim()) return q.trim();
    }
  } catch {
    // fall through to regex extraction
  }
  const match = trimmed.match(/[?&]token=([^&#\s]+)/i);
  if (match && match[1]) {
    try {
      return decodeURIComponent(match[1]).trim();
    } catch {
      return match[1].trim();
    }
  }
  return trimmed;
}

function kindMeta(kind: InboxItem["kind"], isEn: boolean): { label: string; cls: string } {
  switch (kind) {
    case "waiting_human":
      return { label: isEn ? "Human Gate · L2" : "流程确认 · L2", cls: "is-human" };
    case "pending_permission":
      return { label: isEn ? "Tool Permission" : "敏感操作授权", cls: "is-perm" };
    case "pending_board_decision":
      return { label: isEn ? "Board Review" : "多工程联席评审", cls: "is-board" };
    case "pending_proposal":
      return { label: isEn ? "Proposal" : "进化优化提案", cls: "is-proposal" };
    case "bot_failed":
      return { label: isEn ? "Automation Error" : "自动化异常", cls: "is-perm" };
    default:
      return { label: isEn ? "Alert" : "运行告警", cls: "" };
  }
}

function formatTime(iso?: string): string {
  if (!iso) return "";
  return iso.replace("T", " ").slice(5, 19);
}

export const MobileInboxView: React.FC = () => {
  const { isEn, t, pick } = useI18n();
  const [theme, setTheme] = useState<"dark" | "light">(() => {
    try {
      const saved =
        window.localStorage.getItem(MOBILE_THEME_KEY) ||
        window.localStorage.getItem(DESKTOP_THEME_KEY);
      return saved === "light" ? "light" : "dark";
    } catch {
      return "dark";
    }
  });

  const [tokenReady, setTokenReady] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string>("");
  const [tokenInput, setTokenInput] = useState<string>("");

  const [items, setItems] = useState<InboxItem[]>([]);
  const [privacyEnabled, setPrivacyEnabled] = useState<boolean>(true);
  const [loading, setLoading] = useState<boolean>(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [sseState, setSseState] = useState<SseState>("offline");
  const [notice, setNotice] = useState<NoticeState | null>(null);

  const noticeTimerRef = useRef<number | null>(null);
  const refreshTimerRef = useRef<number | null>(null);

  const pushNotice = useCallback((text: string, tone: NoticeState["tone"] = "info") => {
    setNotice({ text, tone });
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = window.setTimeout(() => {
      setNotice(null);
      noticeTimerRef.current = null;
    }, 3600);
  }, []);

  // Dismiss initial HTML boot splash mask immediately before first paint
  useLayoutEffect(() => {
    (window as any).__hideBootMask?.();
  }, []);

  // Hydrate & synchronize data-theme with mobile-scoped localStorage key
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    try {
      window.localStorage.setItem(MOBILE_THEME_KEY, theme);
    } catch {
      // ignore storage quota errors
    }
  }, [theme]);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
      if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
    };
  }, []);

  // Strict allowlist fetch: ONLY GET /api/inbox
  const loadInbox = useCallback(async (silent = false) => {
    const tok = getAuthToken();
    if (!tok) {
      setTokenReady(false);
      setItems([]);
      return;
    }
    if (!silent) setLoading(true);
    try {
      const res = await api.getInbox();
      setItems(Array.isArray(res.items) ? res.items : []);
      if (typeof res.privacy_enabled === "boolean") {
        setPrivacyEnabled(res.privacy_enabled);
      }
      setAuthError("");
      setTokenReady(true);
    } catch (err: any) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setTokenReady(false);
        setItems([]);
        setSseState("offline");
        setAuthError(
          err.status === 401
            ? "令牌无效或已被桌面端轮换/吊销，请重新扫码或粘贴最新配对链接。"
            : "当前令牌权限受限，请重新粘贴有效的移动签批令牌。"
        );
      } else if (!silent) {
        pushNotice(err?.message || "刷新待办失败，请检查网络连接", "error");
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, [pushNotice]);

  // Extract token from ?token=... / sessionStorage on mount and load inbox
  useEffect(() => {
    const tok = getAuthToken();
    if (tok) {
      setTokenReady(true);
      void loadInbox(false);
    } else {
      setTokenReady(false);
    }
  }, [loadInbox]);

  // Live SSE auto-refresh on GET /api/events (strictly allowlisted)
  useEffect(() => {
    if (!tokenReady || authError) {
      setSseState("offline");
      return;
    }
    const tok = getAuthToken();
    if (!tok) {
      setSseState("offline");
      return;
    }

    setSseState("connecting");
    const es = new EventSource(appendAuthToken("/api/events"));

    const scheduleSilentRefresh = () => {
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
      }
      refreshTimerRef.current = window.setTimeout(() => {
        refreshTimerRef.current = null;
        void loadInbox(true);
      }, 160);
    };

    es.onopen = () => {
      setSseState("connected");
    };

    es.onmessage = (ev) => {
      try {
        const data = JSON.parse(ev.data);
        const type = String(data?.type || "");
        if (type === "connected") {
          setSseState("connected");
          return;
        }
        if (
          type.startsWith("run_") ||
          type.startsWith("permission_") ||
          type.startsWith("program_") ||
          type.startsWith("proposal_") ||
          type.startsWith("inbox_") ||
          type === "remote_access_updated"
        ) {
          scheduleSilentRefresh();
        }
      } catch {
        // ignore non-JSON heartbeat payloads
      }
    };

    es.onerror = () => {
      setSseState(es.readyState === EventSource.CONNECTING ? "connecting" : "offline");
    };

    return () => {
      es.close();
      setSseState("offline");
    };
  }, [tokenReady, authError, loadInbox]);

  const handleSubmitToken = async (e: React.FormEvent) => {
    e.preventDefault();
    const extracted = extractTokenInput(tokenInput);
    if (!extracted) {
      setAuthError("请输入配对链接或 wf_mob_ 隔离令牌。");
      return;
    }
    setMobileAuthToken(extracted);
    setTokenInput("");
    setAuthError("");
    setTokenReady(true);
    await loadInbox(false);
  };

  const handleDisconnectToken = () => {
    setMobileAuthToken("");
    setTokenReady(false);
    setItems([]);
    setAuthError("");
    setSseState("offline");
    pushNotice("已断开当前移动配对会话", "info");
  };

  const getNote = (itemId: string) => (notes[itemId] || "").trim();
  const clearNote = (itemId: string) =>
    setNotes((prev) => {
      if (!(itemId in prev)) return prev;
      const next = { ...prev };
      delete next[itemId];
      return next;
    });

  const handleGate = async (item: InboxItem, approve: boolean) => {
    if (!item.run_id) return;
    setBusyId(item.id);
    try {
      const note = getNote(item.id) || (approve ? "Mobile Inbox 人工批准放行" : "Mobile Inbox 人工驳回中止");
      await api.approveGate(item.run_id, {
        decision: approve ? "approve" : "reject",
        note,
      });
      clearNote(item.id);
      pushNotice(approve ? `已批准放行 ${item.run_id}` : `已驳回并中止 ${item.run_id}`, "ok");
      await loadInbox(true);
    } catch (err: any) {
      pushNotice(err?.message || "签批提交失败", "error");
    } finally {
      setBusyId(null);
    }
  };

  const handlePerm = async (
    item: InboxItem,
    optionId?: string,
    cancelled = false
  ) => {
    if (!item.session_id || !item.request_id) return;
    setBusyId(item.id);
    try {
      await api.resolvePermission(item.session_id, item.request_id, optionId, cancelled);
      pushNotice(cancelled ? "已拒绝该工具权限请求" : "已签批授权该操作", "ok");
      await loadInbox(true);
    } catch (err: any) {
      pushNotice(err?.message || "权限操作提交失败", "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleBoardDecision = async (
    item: InboxItem,
    approve: boolean,
    selectedOptionId?: string
  ) => {
    if (!item.program_id || !item.review_id) return;
    setBusyId(item.id);
    try {
      const note = getNote(item.id) || (approve ? "Mobile Inbox 签批采纳" : "Mobile Inbox 人工驳回");
      await api.decideProgramBoard(item.program_id, item.review_id, {
        approve,
        selected_option_id: selectedOptionId,
        note,
      });
      clearNote(item.id);
      pushNotice(approve ? "已签批采纳联席评审方案" : "已驳回联席评审呈批", "ok");
      await loadInbox(true);
    } catch (err: any) {
      pushNotice(err?.message || "评审签批失败", "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleProposal = async (item: InboxItem, accept: boolean) => {
    if (!item.proposal_id) return;
    setBusyId(item.id);
    try {
      const note = getNote(item.id) || (accept ? "Mobile Inbox 采纳合并" : "Mobile Inbox 驳回提案");
      await api.reviewProposal(item.proposal_id, accept, note);
      clearNote(item.id);
      pushNotice(accept ? "优化提案已签批合并" : "优化提案已驳回", "ok");
      await loadInbox(true);
    } catch (err: any) {
      pushNotice(err?.message || "提案审核失败", "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleDismissAlert = async (item: InboxItem) => {
    setBusyId(item.id);
    try {
      await api.dismissInboxAlert(
        item.bot_run_id ? { bot_run_id: item.bot_run_id } : { all_alerts: true }
      );
      pushNotice("已确认并清除该异常提醒", "ok");
      await loadInbox(true);
    } catch (err: any) {
      pushNotice(err?.message || "清除提醒失败", "error");
    } finally {
      setBusyId(null);
    }
  };

  const sseLabel =
    sseState === "connected"
      ? pick("实时同步", "Live Sync")
      : sseState === "connecting"
        ? pick("连接中", "Connecting")
        : pick("未连接", "Offline");

  return (
    <div className="mi-page" data-testid="mobile-inbox-view">
      <div className="mi-shell">
        <header className="mi-header">
          <svg
            className="mi-header-art"
            viewBox="0 0 196 92"
            fill="none"
            aria-hidden="true"
          >
            <path d="M18 0V92M72 0V92M132 0V92" stroke="currentColor" strokeWidth="1" strokeDasharray="3 4" />
            <path d="M0 28H196M0 64H196" stroke="currentColor" strokeWidth="1" />
            <rect x="132" y="28" width="64" height="36" stroke="var(--accent)" strokeWidth="1" strokeOpacity="0.45" />
            <circle cx="132" cy="28" r="2.5" fill="var(--accent)" fillOpacity="0.7" />
          </svg>

          <div className="mi-header-top">
            <div className="mi-brand-block">
              <span className="mi-eyebrow">&gt;_ WORKFLOW MOBILE</span>
              <h1 className="mi-title" title={t("inbox.mobileTitle")}>
                {t("inbox.mobileTitle")}
              </h1>
            </div>
            <div className="mi-header-tools">
              <button
                type="button"
                className="mi-icon-btn mono"
                onClick={() => setUiLocale(isEn ? "zh-CN" : "en-US")}
                aria-label={isEn ? "切换为简体中文" : "Switch to English"}
                title={isEn ? "切换为简体中文" : "Switch to English"}
              >
                <span>{isEn ? "中文" : "EN"}</span>
              </button>
              {tokenReady && (
                <button
                  type="button"
                  className="mi-icon-btn"
                  disabled={loading}
                  onClick={() => void loadInbox(false)}
                  aria-label={t("common.refresh")}
                  title={t("common.refresh")}
                >
                  <RefreshCw size={13} className={loading ? "spin" : ""} />
                  <span>{t("common.refresh")}</span>
                </button>
              )}
              <button
                type="button"
                className="mi-icon-btn"
                data-testid="mobile-theme-toggle"
                onClick={() => setTheme((prev) => (prev === "dark" ? "light" : "dark"))}
                aria-label={theme === "dark" ? t("nav.switchLight") : t("nav.switchDark")}
                title={theme === "dark" ? t("nav.switchLight") : t("nav.switchDark")}
              >
                {theme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
              </button>
              {tokenReady && (
                <button
                  type="button"
                  className="mi-icon-btn"
                  onClick={handleDisconnectToken}
                  aria-label={pick("更换或退出令牌", "Disconnect token")}
                  title={pick("更换或退出令牌", "Disconnect token")}
                >
                  <LogOut size={13} />
                </button>
              )}
            </div>
          </div>

          <div className="mi-status-strip">
            <span
              className={`mi-pill ${
                sseState === "connected" ? "is-live" : sseState === "connecting" ? "is-warn" : ""
              }`}
            >
              <span className="mi-live-dot" />
              <span>{sseLabel}</span>
            </span>
            {privacyEnabled && (
              <span className="mi-pill is-privacy">
                <ShieldCheck size={11} />
                <span>{pick("PrivacyGate 脱敏保护", "PrivacyGate Active")}</span>
              </span>
            )}
            <span className="mi-pill mono">{pick(`待审 ${items.length}`, `Pending ${items.length}`)}</span>
          </div>
        </header>

        {notice && (
          <div className={`mi-notice is-${notice.tone}`} role="status">
            <span>{notice.text}</span>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              onClick={() => setNotice(null)}
              aria-label={t("common.close")}
            >
              <X size={12} />
            </button>
          </div>
        )}

        <main className="mi-body">
          {!tokenReady ? (
            <form className="mi-pair-card" onSubmit={(e) => void handleSubmitToken(e)}>
              <div className="mi-pair-head">
                <KeyRound size={15} style={{ color: "var(--accent)", flexShrink: 0 }} />
                <h2 className="mi-pair-title">{pick("配对移动签批令牌", "Pair Mobile Approval Token")}</h2>
              </div>
              <p className="mi-pair-desc">
                {pick(
                  "请在桌面端「设置 → 远程与资源锁 → 手机远程签批」扫描二维码，或粘贴完整配对链接 / wf_mob_ 隔离令牌。",
                  "Scan the QR code in Desktop Settings → Remote & Locks → Mobile Approvals, or paste the pairing URL / wf_mob_ token."
                )}
              </p>
              {authError && (
                <div className="mi-pair-error" role="alert">
                  {authError}
                </div>
              )}
              <input
                type="text"
                className="input mono mi-note-input"
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                placeholder={pick("粘贴配对链接或 wf_mob_...", "Paste pairing URL or wf_mob_...")}
                autoComplete="off"
                spellCheck={false}
              />
              <button
                type="submit"
                className="btn btn-primary mi-btn"
                disabled={!tokenInput.trim() || loading}
              >
                <Check size={15} />
                <span>{pick("验证并进入签批台", "Verify & Open Approvals")}</span>
              </button>
            </form>
          ) : items.length === 0 ? (
            <div className="mi-empty" data-testid="mobile-inbox-empty">
              <div className="mi-empty-icon">
                <CheckCircle2 size={20} />
              </div>
              <div className="mi-empty-title">{t("inbox.emptyTitle")}</div>
              <p className="mi-empty-sub">{t("inbox.emptyDesc")}</p>
            </div>
          ) : (
            items.map((item) => {
              const meta = kindMeta(item.kind, isEn);
              const isBusy = busyId === item.id;
              const noteVal = notes[item.id] ?? "";

              return (
                <article
                  key={item.id}
                  className={`mi-card ${meta.cls}`}
                  data-testid={`mobile-inbox-card-${item.kind}`}
                >
                  <div className="mi-card-top">
                    <div className="mi-card-badges">
                      <span className={`mi-kind-badge ${meta.cls}`}>{meta.label}</span>
                      {item.severity === "high" && (
                        <span className="mi-kind-badge is-perm">{pick("高优先", "High")}</span>
                      )}
                    </div>
                    <span className="mi-card-time">{formatTime(item.created_at)}</span>
                  </div>

                  <h2 className="mi-card-title">{item.title}</h2>

                  {item.summary && <p className="mi-card-summary">{item.summary}</p>}

                  {item.kind === "pending_permission" && (item.purpose || item.target_preview) && (
                    <div className="mi-detail-block">
                      {item.purpose && (
                        <div className="mi-detail-row">
                          <span className="mi-detail-label">{t("perm.purpose")}</span>
                          <span className="mi-detail-text">{item.purpose}</span>
                        </div>
                      )}
                      {item.target_preview && (
                        <div className="mi-detail-row">
                          <span className="mi-detail-label">{pick("目标预览", "Target")}</span>
                          <code
                            className="mi-target-code"
                            tabIndex={0}
                            role="region"
                            aria-label={pick("敏感操作目标预览", "Action target preview")}
                            title={item.target_preview}
                          >
                            {item.target_preview}
                          </code>
                        </div>
                      )}
                    </div>
                  )}

                  {item.kind === "pending_permission" && item.privacy_warning && (
                    <div className="mi-privacy-warn" role="alert">
                      <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
                      <span>{item.privacy_warning}</span>
                    </div>
                  )}

                  {item.kind === "waiting_human" && item.run_id && (
                    <>
                      <input
                        type="text"
                        className="input mi-note-input"
                        value={noteVal}
                        disabled={isBusy}
                        onChange={(e) =>
                          setNotes((prev) => ({ ...prev, [item.id]: e.target.value }))
                        }
                        placeholder={pick("签批备注（可选）", "Approval note (optional)")}
                      />
                      <div className="mi-action-grid">
                        <button
                          type="button"
                          className="btn btn-danger mi-btn"
                          disabled={isBusy}
                          onClick={() => void handleGate(item, false)}
                        >
                          <X size={15} />
                          <span>{t("inbox.reject")}</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary mi-btn"
                          disabled={isBusy}
                          onClick={() => void handleGate(item, true)}
                        >
                          <Check size={15} />
                          <span>{t("inbox.approve")}</span>
                        </button>
                      </div>
                    </>
                  )}

                  {item.kind === "pending_permission" &&
                    item.session_id &&
                    item.request_id &&
                    (() => {
                      const opts = item.options || [];
                      const hasRejectOpt = opts.some((o) =>
                        String(o.kind || "").toLowerCase().includes("reject")
                      );
                      return (
                        <div className="mi-action-stack">
                          {opts.map((opt) => {
                            const optKind = String(opt.kind || "").toLowerCase();
                            const isReject = optKind.includes("reject");
                            const isAllowAlways = optKind === "allow_always";
                            return (
                              <button
                                key={opt.optionId}
                                type="button"
                                className={`btn mi-btn ${
                                  isReject
                                    ? "btn-danger"
                                    : isAllowAlways
                                      ? "btn-secondary"
                                      : "btn-primary"
                                }`}
                                disabled={isBusy}
                                onClick={() => void handlePerm(item, opt.optionId, false)}
                              >
                                {isReject ? <X size={15} /> : <Check size={15} />}
                                <span>{opt.name}</span>
                              </button>
                            );
                          })}
                          {!hasRejectOpt && (
                            <button
                              type="button"
                              className="btn btn-danger mi-btn"
                              disabled={isBusy}
                              onClick={() => void handlePerm(item, undefined, true)}
                            >
                              <X size={15} />
                              <span>{t("inbox.reject")}</span>
                            </button>
                          )}
                        </div>
                      );
                    })()}

                  {item.kind === "pending_board_decision" &&
                    item.program_id &&
                    item.review_id && (
                      <>
                        <input
                          type="text"
                          className="input mi-note-input"
                          value={noteVal}
                          disabled={isBusy}
                          onChange={(e) =>
                            setNotes((prev) => ({ ...prev, [item.id]: e.target.value }))
                          }
                          placeholder={pick("联席评审签批意见（可选）", "Review note (optional)")}
                        />
                        <div className="mi-action-stack">
                          {(item.options || []).length > 0 ? (
                            (item.options || []).map((opt, idx) => (
                              <button
                                key={opt.optionId}
                                type="button"
                                className={`btn ${idx === 0 ? "btn-primary" : "btn-secondary"} mi-btn`}
                                disabled={isBusy}
                                onClick={() =>
                                  void handleBoardDecision(item, true, opt.optionId)
                                }
                              >
                                <Check size={15} />
                                <span>{pick("采纳", "Adopt")} · {opt.name}</span>
                              </button>
                            ))
                          ) : (
                            <button
                              type="button"
                              className="btn btn-primary mi-btn"
                              disabled={isBusy}
                              onClick={() => void handleBoardDecision(item, true)}
                            >
                              <Check size={15} />
                              <span>{t("inbox.approve")}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-danger mi-btn"
                            disabled={isBusy}
                            onClick={() => void handleBoardDecision(item, false)}
                          >
                            <X size={15} />
                            <span>{t("inbox.rejectProposal")}</span>
                          </button>
                        </div>
                      </>
                    )}

                  {item.kind === "pending_proposal" && item.proposal_id && (
                    <>
                      <input
                        type="text"
                        className="input mi-note-input"
                        value={noteVal}
                        disabled={isBusy}
                        onChange={(e) =>
                          setNotes((prev) => ({ ...prev, [item.id]: e.target.value }))
                        }
                        placeholder={pick("评审备注（可选）", "Review note (optional)")}
                      />
                      <div className="mi-action-grid">
                        <button
                          type="button"
                          className="btn btn-danger mi-btn"
                          disabled={isBusy}
                          onClick={() => void handleProposal(item, false)}
                        >
                          <X size={15} />
                          <span>{t("inbox.rejectProposal")}</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary mi-btn"
                          disabled={isBusy}
                          onClick={() => void handleProposal(item, true)}
                        >
                          <Check size={15} />
                          <span>{t("inbox.acceptProposal")}</span>
                        </button>
                      </div>
                    </>
                  )}

                  {item.kind === "bot_failed" && (
                    <div className="mi-action-stack">
                      <button
                        type="button"
                        className="btn btn-secondary mi-btn"
                        disabled={isBusy}
                        onClick={() => void handleDismissAlert(item)}
                      >
                        <Check size={15} />
                        <span>{t("inbox.acknowledge")}</span>
                      </button>
                    </div>
                  )}
                </article>
              );
            })
          )}
        </main>

        <footer className="mi-footer-hint">
          {t("inbox.mobileSubtitle")}
        </footer>
      </div>
    </div>
  );
};
