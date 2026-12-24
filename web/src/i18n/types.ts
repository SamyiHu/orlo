export type UiLocaleChoice = "auto" | "zh-CN" | "en-US";
export type ResolvedLocale = "zh-CN" | "en-US";

export interface LocaleOptionMeta {
  id: UiLocaleChoice;
  nativeLabel: string;
}

export const SUPPORTED_LOCALE_CHOICES: readonly LocaleOptionMeta[] = [
  { id: "auto", nativeLabel: "Auto" },
  { id: "zh-CN", nativeLabel: "简体中文" },
  { id: "en-US", nativeLabel: "English" },
] as const;

export function resolveLocale(choice?: string | null): ResolvedLocale {
  const norm = String(choice || "auto").trim().toLowerCase();
  if (norm === "en" || norm.startsWith("en-")) return "en-US";
  if (norm === "zh" || norm.startsWith("zh-")) return "zh-CN";
  if (typeof navigator !== "undefined") {
    const lang = (navigator.language || navigator.languages?.[0] || "zh-CN").toLowerCase();
    if (lang.startsWith("zh")) return "zh-CN";
    if (lang.startsWith("en")) return "en-US";
    // Non-CJK browser defaults cleanly to English
    return "en-US";
  }
  return "zh-CN";
}
