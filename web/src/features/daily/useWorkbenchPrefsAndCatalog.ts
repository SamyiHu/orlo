import React, { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../api/client";
import type { MorphButtonStatus } from "../../components/MorphActionButton";
import type { McpServerConfig, OrchestratorProfile, SupervisorMessage } from "../../types";
import {
  applyActiveThemeFromBackend,
  loadUiPrefs,
  resolveActiveHoliday,
  setHolidayTestMode,
  subscribeUiPrefs,
  type HolidayThemeId,
  type HomeLayoutPreset,
  type SendShortcutMode,
  type TraceDisplayMode,
} from "../../utils/uiPrefs";

function parseThemeSpecBlock(content: string): Record<string, any> | null {
  const m = content.match(/```wf_theme_spec\s*([\s\S]*?)\s*```/i);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[1].trim());
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, any>;
    }
  } catch {
    return null;
  }
  return null;
}

export interface UseWorkbenchPrefsAndCatalogParams {
  activeThreadId: string | null;
  detailProjectId?: string | null;
  overviewTestMode?: boolean;
  messages: SupervisorMessage[];
  turning: boolean;
  setTraceDisplayMode: React.Dispatch<React.SetStateAction<TraceDisplayMode>>;
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

export function useWorkbenchPrefsAndCatalog({
  activeThreadId,
  detailProjectId,
  overviewTestMode,
  messages,
  turning,
  setTraceDisplayMode,
  showToast,
}: UseWorkbenchPrefsAndCatalogParams) {
  const [orchProfiles, setOrchProfiles] = useState<OrchestratorProfile[]>([]);
  const [orchProfileId, setOrchProfileId] = useState<string>("single");
  const [mcpServers, setMcpServers] = useState<McpServerConfig[]>([]);
  const [mcpPopoverOpen, setMcpPopoverOpen] = useState(false);
  const mcpPopoverRef = useRef<HTMLDivElement>(null);
  const [mcpHoverPill, setMcpHoverPill] = useState<{
    y: number;
    h: number;
    visible: boolean;
    instant: boolean;
  }>({
    y: 0,
    h: 36,
    visible: false,
    instant: true,
  });

  const [extractingMemory, setExtractingMemory] = useState(false);
  const [extractStatus, setExtractStatus] = useState<MorphButtonStatus>("idle");
  const extractTimerRef = useRef<number | null>(null);

  // R2: Home layout, send shortcut & seasonal holiday presets synced with UiPrefs
  const [homeLayout, setHomeLayout] = useState<HomeLayoutPreset>(
    () => loadUiPrefs().homeLayout || "classic"
  );
  const [sendShortcut, setSendShortcut] = useState<SendShortcutMode>(
    () => loadUiPrefs().sendShortcut || "enter"
  );
  const [holidayTheme, setHolidayTheme] = useState<HolidayThemeId | null>(() =>
    resolveActiveHoliday(loadUiPrefs())
  );

  // R5: Auto-apply fenced ```wf_theme_spec``` JSON returned by Agent after /theme prompt
  const pendingThemeApplyRef = useRef(false);
  const appliedThemeMsgKeysRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    void api
      .listMcpServers()
      .then((res) => setMcpServers(res.servers || []))
      .catch(() => {});
  }, [activeThreadId]);

  useEffect(() => {
    if (!mcpPopoverOpen) return;
    const onDown = (e: MouseEvent) => {
      if (mcpPopoverRef.current && !mcpPopoverRef.current.contains(e.target as Node)) {
        setMcpPopoverOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMcpPopoverOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [mcpPopoverOpen]);

  const handleQuickToggleMcp = useCallback(
    async (srv: McpServerConfig) => {
      if (srv.builtin) return;
      try {
        const res = await api.patchMcpServer(srv.name, { enabled: !srv.enabled });
        setMcpServers(res.servers || []);
        showToast(
          `MCP「${srv.label || srv.name}」已${!srv.enabled ? "启用" : "停用"}（新建/重连会话生效）`,
          "info"
        );
      } catch (err: any) {
        showToast(err?.message || "切换 MCP 开关失败", "error");
      }
    },
    [showToast]
  );

  useEffect(() => {
    void api
      .getOrchestratorCatalog(activeThreadId || undefined)
      .then((cat) => {
        setOrchProfiles(cat.profiles || []);
        setOrchProfileId(cat.active_profile || cat.default_profile || "single");
      })
      .catch(() => {});
  }, [activeThreadId]);

  useEffect(
    () => () => {
      if (extractTimerRef.current !== null) window.clearTimeout(extractTimerRef.current);
    },
    []
  );

  const handleExtractMemory = useCallback(async () => {
    if (!activeThreadId || extractingMemory) return;
    setExtractingMemory(true);
    setExtractStatus("loading");
    if (extractTimerRef.current !== null) window.clearTimeout(extractTimerRef.current);
    try {
      const res = await api.extractMemoriesWithAgent({
        session_id: activeThreadId,
        project_id: detailProjectId || undefined,
        allow_heuristic_fallback: true,
      });
      if (res.added > 0) {
        showToast(
          `Agent 已提炼 ${res.added} 条长期记忆${res.skipped > 0 ? `（去重 ${res.skipped} 条）` : ""}`,
          "ok"
        );
      } else if (res.skipped > 0) {
        showToast(`已检查当前会话，${res.skipped} 条记忆已在记忆库中（自动去重）`, "info");
      } else {
        showToast("当前会话暂未检测到新的可提炼长期记忆", "info");
      }
      setExtractStatus("done");
      extractTimerRef.current = window.setTimeout(() => setExtractStatus("idle"), 1600);
    } catch (err: any) {
      setExtractStatus("idle");
      showToast(err?.message || "提炼记忆失败", "error");
    } finally {
      setExtractingMemory(false);
    }
  }, [activeThreadId, detailProjectId, extractingMemory, showToast]);

  useEffect(() => {
    if (typeof overviewTestMode === "boolean") {
      setHolidayTestMode(overviewTestMode);
      return;
    }
    let cancelled = false;
    void api
      .listAuthProviders()
      .then((res) => {
        if (!cancelled && typeof res?.test_mode === "boolean") {
          setHolidayTestMode(res.test_mode);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [overviewTestMode]);

  useEffect(() => {
    return subscribeUiPrefs((next) => {
      setHomeLayout(next.homeLayout || "classic");
      setTraceDisplayMode(next.traceDisplayMode || "segmented");
      setSendShortcut(next.sendShortcut || "enter");
      setHolidayTheme(resolveActiveHoliday(next));
    });
  }, [setTraceDisplayMode]);

  // Re-evaluate seasonal holiday effects across midnight and when resuming from tray/sleep.
  useEffect(() => {
    const syncHolidayByClock = () => {
      const next = resolveActiveHoliday(loadUiPrefs());
      setHolidayTheme((prev) => (prev === next ? prev : next));
    };

    let midnightTimer: number | null = null;
    const scheduleNextMidnight = () => {
      if (midnightTimer !== null) window.clearTimeout(midnightTimer);
      const now = new Date();
      const nextMidnight = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate() + 1,
        0,
        0,
        2,
        0
      );
      const delayMs = Math.max(1000, Math.min(nextMidnight.getTime() - now.getTime(), 86_400_000));
      midnightTimer = window.setTimeout(() => {
        syncHolidayByClock();
        scheduleNextMidnight();
      }, delayMs);
    };

    const onResume = () => {
      if (document.visibilityState === "hidden") return;
      syncHolidayByClock();
      scheduleNextMidnight();
    };

    scheduleNextMidnight();
    document.addEventListener("visibilitychange", onResume);
    window.addEventListener("focus", onResume);
    return () => {
      if (midnightTimer !== null) window.clearTimeout(midnightTimer);
      document.removeEventListener("visibilitychange", onResume);
      window.removeEventListener("focus", onResume);
    };
  }, []);

  useEffect(() => {
    if (turning || !pendingThemeApplyRef.current) return;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m.role !== "assistant" || !m.content) continue;
      if (!m.content.includes("wf_theme_spec")) break;
      const key = `${activeThreadId || "draft"}:${m.id ?? i}:${m.content.length}`;
      if (appliedThemeMsgKeysRef.current.has(key)) {
        pendingThemeApplyRef.current = false;
        break;
      }
      const spec = parseThemeSpecBlock(m.content);
      if (spec) {
        appliedThemeMsgKeysRef.current.add(key);
        pendingThemeApplyRef.current = false;
        void api
          .saveTheme({
            id: typeof spec.id === "string" ? spec.id : undefined,
            name:
              typeof spec.name === "string" && spec.name.trim()
                ? spec.name.trim()
                : "Agent 定制主题",
            description: typeof spec.description === "string" ? spec.description : "",
            base_style: spec.base_style || spec.style || "apple",
            mode: spec.mode === "light" ? "light" : "dark",
            custom_colors: spec.custom_colors,
            tokens: spec.tokens,
            apply: true,
            source: "agent",
          })
          .then((saved) => {
            if (saved?.active) {
              applyActiveThemeFromBackend(saved.active);
            }
            showToast(
              `已自动保存并应用定制主题「${saved?.theme?.name || spec.name || "定制主题"}」`,
              "ok"
            );
          })
          .catch((err: any) => {
            showToast(err?.message || "自动应用主题失败", "error");
          });
      }
      break;
    }
  }, [messages, turning, activeThreadId, showToast]);

  return {
    orchProfiles,
    orchProfileId,
    setOrchProfileId,
    mcpServers,
    mcpPopoverOpen,
    setMcpPopoverOpen,
    mcpPopoverRef,
    mcpHoverPill,
    setMcpHoverPill,
    handleQuickToggleMcp,
    extractingMemory,
    extractStatus,
    handleExtractMemory,
    homeLayout,
    sendShortcut,
    holidayTheme,
    pendingThemeApplyRef,
  };
}
