import assert from "node:assert/strict";
import {
  detectHolidayForDate,
  getChineseNewYearDate,
  getNewYearDisplayYear,
  resolveHolidayTheme,
} from "../src/utils/holidayCalendar.ts";

// 1. Verified Chinese New Year dates
const cny2026 = getChineseNewYearDate(2026);
assert.ok(cny2026);
assert.equal(cny2026.getMonth(), 1); // Feb
assert.equal(cny2026.getDate(), 17);

const cny2027 = getChineseNewYearDate(2027);
assert.ok(cny2027);
assert.equal(cny2027.getMonth(), 1); // Feb
assert.equal(cny2027.getDate(), 7);

// 2. Gregorian holiday detection: Christmas (Dec 24–26) & New Year (Dec 31–Jan 2)
assert.equal(detectHolidayForDate(new Date(2026, 11, 23)), null);
assert.equal(detectHolidayForDate(new Date(2026, 11, 24)), "christmas");
assert.equal(detectHolidayForDate(new Date(2026, 11, 25)), "christmas");
assert.equal(detectHolidayForDate(new Date(2026, 11, 26)), "christmas");
assert.equal(detectHolidayForDate(new Date(2026, 11, 27)), null);
assert.equal(detectHolidayForDate(new Date(2026, 11, 28)), null);
assert.equal(detectHolidayForDate(new Date(2026, 11, 30)), null);
assert.equal(detectHolidayForDate(new Date(2026, 11, 31)), "new_year");
assert.equal(detectHolidayForDate(new Date(2027, 0, 1)), "new_year");
assert.equal(detectHolidayForDate(new Date(2027, 0, 2)), "new_year");
assert.equal(detectHolidayForDate(new Date(2027, 0, 3)), null);

// 3. Lunar holiday detection (2026: CNY = Feb 17, 除夕 = Feb 16, 初五 = Feb 21, 元宵 = Mar 3)
assert.equal(detectHolidayForDate(new Date(2026, 1, 15)), null);
assert.equal(detectHolidayForDate(new Date(2026, 1, 16)), "lunar_eve");
assert.equal(detectHolidayForDate(new Date(2026, 1, 17)), "spring_festival");
assert.equal(detectHolidayForDate(new Date(2026, 1, 21)), "spring_festival");
assert.equal(detectHolidayForDate(new Date(2026, 1, 22)), null);
assert.equal(detectHolidayForDate(new Date(2026, 2, 2)), null);
assert.equal(detectHolidayForDate(new Date(2026, 2, 3)), "lantern_festival");
assert.equal(detectHolidayForDate(new Date(2026, 2, 4)), null);

// 4. Lunar holiday detection (2027: CNY = Feb 7, 除夕 = Feb 6, 元宵 = Feb 21)
assert.equal(detectHolidayForDate(new Date(2027, 1, 6)), "lunar_eve");
assert.equal(detectHolidayForDate(new Date(2027, 1, 7)), "spring_festival");
assert.equal(detectHolidayForDate(new Date(2027, 1, 21)), "lantern_festival");

// 5. Release behavior (allowManualPreview = false): ON strictly follows calendar dates; no manual override
assert.equal(resolveHolidayTheme("off", "spring_festival", false, new Date(2026, 1, 17), false), null);
assert.equal(resolveHolidayTheme("auto", "spring_festival", true, new Date(2026, 1, 17), false), null);
assert.equal(resolveHolidayTheme("auto", "spring_festival", false, new Date(2026, 6, 15), false), null);
assert.equal(resolveHolidayTheme("on", "lantern_festival", false, new Date(2026, 6, 15), false), null);
assert.equal(
  resolveHolidayTheme("auto", "lantern_festival", false, new Date(2026, 11, 24), false),
  "christmas"
);

// 6. Dev / --test-mode preview (allowManualPreview = true): allows inspecting any festival
assert.equal(
  resolveHolidayTheme("auto", "lantern_festival", false, new Date(2026, 6, 15), true),
  "lantern_festival"
);
assert.equal(
  resolveHolidayTheme("off", "lantern_festival", false, new Date(2026, 6, 15), true),
  null
);

// 7. New Year display year rollover (Dec preview / Dec 31 -> next year, Jan 1 -> current year)
assert.equal(getNewYearDisplayYear(new Date(2026, 11, 24)), 2027);
assert.equal(getNewYearDisplayYear(new Date(2026, 11, 31)), 2027);
assert.equal(getNewYearDisplayYear(new Date(2027, 0, 1)), 2027);

console.log("PASS holidayCalendar.test.ts (all assertions ok)");
