import { useCallback, useEffect, useState } from "react";
import { api } from "../api/client";
import { loadUiPrefs, saveUiPrefs, subscribeUiPrefs } from "../utils/uiPrefs";
import { enUS } from "./en-US";
import { resolveLocale, SUPPORTED_LOCALE_CHOICES, type ResolvedLocale, type UiLocaleChoice } from "./types";
import { zhCN, type I18nKey } from "./zh-CN";

export { resolveLocale, SUPPORTED_LOCALE_CHOICES, type ResolvedLocale, type UiLocaleChoice, type I18nKey };
export { BUILTIN_ORCHESTRATOR_PROFILE_IDS, localizeOrchestratorProfile } from "./orchestratorProfiles";

const DICTIONARIES: Record<ResolvedLocale, Record<I18nKey, string>> = {
  "zh-CN": zhCN,
  "en-US": enUS,
};

let lastSyncedBackendLocale: ResolvedLocale | null = null;

export function getLocaleChoice(): UiLocaleChoice {
  return loadUiPrefs().locale || "auto";
}

export function getLocale(): ResolvedLocale {
  return resolveLocale(getLocaleChoice());
}

export function isEnglishLocale(locale?: ResolvedLocale): boolean {
  return (locale ?? getLocale()) === "en-US";
}

export function translate(
  locale: ResolvedLocale,
  key: I18nKey,
  vars?: Record<string, string | number>
): string {
  const dict = DICTIONARIES[locale] || zhCN;
  let msg = dict[key] ?? zhCN[key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      msg = msg.replace(new RegExp(`\\{${k}\\}`, "g"), String(v));
    }
  }
  return msg;
}

export function t(key: I18nKey, vars?: Record<string, string | number>): string {
  return translate(getLocale(), key, vars);
}

export function pickLang<T>(zh: T, en: T, locale?: ResolvedLocale): T {
  return isEnglishLocale(locale) ? en : zh;
}

export function formatRelativeTimeI18n(iso?: string, locale?: ResolvedLocale): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const loc = locale ?? getLocale();
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return translate(loc, "common.justNow");
  if (diffSec < 3600) return translate(loc, "common.minsAgo", { n: Math.floor(diffSec / 60) });
  if (diffSec < 86400) return translate(loc, "common.hoursAgo", { n: Math.floor(diffSec / 3600) });
  return translate(loc, "common.daysAgo", { n: Math.floor(diffSec / 86400) });
}

export function syncBackendLocale(locale?: ResolvedLocale, force = false): void {
  const resolved = locale ?? getLocale();
  if (!force && lastSyncedBackendLocale === resolved) return;
  lastSyncedBackendLocale = resolved;
  void api
    .updateSettings({ general: { ui_locale: resolved } } as any)
    .catch(() => {
      // ignore when backend is booting or in read-only mobile scope
      if (lastSyncedBackendLocale === resolved) {
        lastSyncedBackendLocale = null;
      }
    });
}

export function setUiLocale(choice: UiLocaleChoice): ResolvedLocale {
  const next = saveUiPrefs({ locale: choice });
  const resolved = resolveLocale(next.locale);
  syncBackendLocale(resolved, true);
  return resolved;
}

export function useI18n() {
  const [localeChoice, setChoice] = useState<UiLocaleChoice>(() => getLocaleChoice());

  useEffect(() => {
    return subscribeUiPrefs((next) => {
      const nextChoice = next.locale || "auto";
      setChoice((prev) => (prev === nextChoice ? prev : nextChoice));
    });
  }, []);

  const locale = resolveLocale(localeChoice);
  const isEn = locale === "en-US";

  const tf = useCallback(
    (key: I18nKey, vars?: Record<string, string | number>) => translate(locale, key, vars),
    [locale]
  );

  const pick = useCallback(<T,>(zh: T, en: T): T => (isEn ? en : zh), [isEn]);

  return {
    locale,
    localeChoice,
    isEn,
    t: tf,
    pick,
    setLocale: setUiLocale,
  };
}
