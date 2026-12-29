export type HolidayThemeId =
  | "christmas"
  | "new_year"
  | "lunar_eve"
  | "spring_festival"
  | "lantern_festival";

export type HolidayThemeChoice = "auto" | HolidayThemeId;

export interface HolidayThemeMeta {
  id: HolidayThemeChoice;
  label: string;
  labelEn: string;
}

export const HOLIDAY_THEME_OPTIONS: readonly HolidayThemeMeta[] = [
  { id: "auto", label: "自动", labelEn: "Auto" },
  { id: "christmas", label: "圣诞", labelEn: "Christmas" },
  { id: "new_year", label: "元旦", labelEn: "New Year" },
  { id: "lunar_eve", label: "除夕", labelEn: "Lunar Eve" },
  { id: "spring_festival", label: "春节", labelEn: "Spring" },
  { id: "lantern_festival", label: "元宵", labelEn: "Lantern" },
] as const;

/**
 * Verified Gregorian dates [month (1-12), day (1-31)] of Chinese New Year (正月初一)
 * cross-checked against ICU Chinese lunar calendar.
 */
const CNY_DATES: Record<number, readonly [number, number]> = {
  2024: [2, 10],
  2025: [1, 29],
  2026: [2, 17],
  2027: [2, 7],
  2028: [1, 26],
  2029: [2, 13],
  2030: [2, 2],
  2031: [1, 23],
  2032: [2, 11],
  2033: [1, 31],
  2034: [2, 19],
  2035: [2, 8],
  2036: [1, 28],
};

function startOfLocalDay(year: number, monthIndex0: number, day: number): Date {
  return new Date(year, monthIndex0, day, 0, 0, 0, 0);
}

function diffLocalDays(a: Date, b: Date): number {
  const utcA = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate());
  const utcB = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((utcA - utcB) / 86_400_000);
}

/**
 * Returns the local Gregorian Date of Chinese New Year (正月初一) for `year`,
 * using the verified lookup table first and Intl Chinese calendar fallback beyond 2036.
 */
export function getChineseNewYearDate(year: number): Date | null {
  const known = CNY_DATES[year];
  if (known) {
    return startOfLocalDay(year, known[0] - 1, known[1]);
  }
  try {
    const fmt = new Intl.DateTimeFormat("en-US-u-ca-chinese", {
      month: "numeric",
      day: "numeric",
    });
    for (let m = 0; m < 2; m += 1) {
      for (let d = 1; d <= 31; d += 1) {
        const dt = startOfLocalDay(year, m, d);
        if (dt.getMonth() !== m) continue;
        const parts = fmt.formatToParts(dt);
        const lm = parts.find((p) => p.type === "month")?.value;
        const ld = parts.find((p) => p.type === "day")?.value;
        if (lm === "1" && ld === "1") {
          return dt;
        }
      }
    }
  } catch {
    // ignore environments without ICU Chinese calendar
  }
  return null;
}

/**
 * Detects whether `now` falls inside one of the supported seasonal holidays:
 * - 圣诞 (christmas): Dec 24 – Dec 26 (平安夜 – 节礼日)
 * - 元旦 (new_year): Dec 31 – Jan 2 (跨年夜 – 元旦次日)
 * - 除夕 (lunar_eve): 除夕当天 (offset -1)
 * - 春节 (spring_festival): 正月初一 – 正月初五 (offset 0..4)
 * - 元宵 (lantern_festival): 正月十五当天 (offset 14)
 */
export function detectHolidayForDate(now: Date = new Date()): HolidayThemeId | null {
  const y = now.getFullYear();
  const m = now.getMonth() + 1; // 1..12
  const d = now.getDate();

  // 1. Check Lunar festivals around current year's CNY (and next year's CNY if late Dec ever approaches early Jan CNY)
  for (const candidateYear of [y, y + 1]) {
    const cny = getChineseNewYearDate(candidateYear);
    if (!cny) continue;
    const offset = diffLocalDays(now, cny);
    if (offset === -1) return "lunar_eve";
    if (offset >= 0 && offset <= 4) return "spring_festival";
    if (offset === 14) return "lantern_festival";
  }

  // 2. Gregorian winter holidays
  if (m === 12 && d >= 24 && d <= 26) return "christmas";
  if ((m === 12 && d === 31) || (m === 1 && d <= 2)) return "new_year";

  return null;
}

/**
 * Fallback theme when user explicitly turns holiday effects ON with theme="auto"
 * outside an active festival window.
 */
export function resolveNearestHolidayForDate(now: Date = new Date()): HolidayThemeId {
  const active = detectHolidayForDate(now);
  if (active) return active;

  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  const d = now.getDate();

  const cny = getChineseNewYearDate(y);
  if (cny) {
    const offset = diffLocalDays(now, cny);
    if (offset >= -10 && offset < 0) return "lunar_eve";
    if (offset >= 0 && offset <= 10) return "spring_festival";
    if (offset > 10 && offset <= 22) return "lantern_festival";
  }

  if (m === 12 && d >= 27) return "new_year";
  if (m === 1 && d <= 10) return "new_year";
  return "christmas";
}

export function getNewYearDisplayYear(now: Date = new Date()): number {
  const m = now.getMonth() + 1;
  // In the second half of the year (including Dec New Year's Eve & Dec preview), New Year celebrates the incoming year.
  if (m >= 7) return now.getFullYear() + 1;
  return now.getFullYear();
}

/**
 * Resolves the active seasonal holiday effect:
 * - Release builds (`allowManualPreview === false`): turning the switch ON (`"auto"` or legacy `"on"`)
 *   strictly auto-activates only on actual festival dates; manual overrides are ignored.
 * - Dev / `--test-mode` (`allowManualPreview === true`): allows previewing any festival immediately.
 */
export function resolveHolidayTheme(
  mode: "auto" | "on" | "off",
  themeChoice: HolidayThemeChoice = "auto",
  reduceMotion = false,
  now: Date = new Date(),
  allowManualPreview = false
): HolidayThemeId | null {
  if (reduceMotion || mode === "off") return null;
  if (allowManualPreview && themeChoice !== "auto") {
    return themeChoice;
  }
  return detectHolidayForDate(now);
}
