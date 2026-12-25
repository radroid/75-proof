import { describe, expect, test } from "vitest";
import { addDays, lastExpiredDay, missedDayDeadline } from "./dayCalculation";

const START = "2026-12-01"; // Day 11 is December 11.
const at = (iso: string) => Date.parse(iso);

describe("a missed day's deadline", () => {
  test("is 12:00 UTC on the eighth day after it", () => {
    expect(missedDayDeadline(START, 11)).toBe(at("2026-12-19T12:00:00Z"));
  });

  test("falls exactly then, not a millisecond sooner", () => {
    const deadline = missedDayDeadline(START, 11);
    expect(lastExpiredDay(START, deadline - 1)).toBe(10);
    expect(lastExpiredDay(START, deadline)).toBe(11);
  });

  test("is never before the seventh day after it is over, in any time zone", () => {
    // Midnights around both clock changes, a leap day and a year's end.
    const missedDates = ["2026-03-01", "2026-03-22", "2026-10-18", "2026-10-25", "2026-12-24", "2028-02-22"];
    const { supportedValuesOf } = Intl as unknown as { supportedValuesOf(key: "timeZone"): string[] };
    const zones = [...supportedValuesOf("timeZone"), "Etc/GMT+12", "Etc/GMT-14", "UTC", "US/Samoa"];
    expect(zones.length).toBeGreaterThan(400);
    for (const timeZone of zones) {
      const localDate = new Intl.DateTimeFormat("en-CA", { timeZone });
      for (const missed of missedDates) {
        const deadline = missedDayDeadline(missed, 1);
        expect(localDate.format(deadline) >= addDays(missed, 8), `${timeZone} ${missed}`).toBe(true);
      }
    }
  });
});
