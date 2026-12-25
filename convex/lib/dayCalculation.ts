/**
 * Shared pure utility functions for day calculation logic.
 * Used by both server-side Convex functions and can be mirrored client-side.
 * No Convex imports — these are plain TypeScript.
 */

/** Get today's date string (YYYY-MM-DD) in a given timezone. */
export function getTodayInTimezone(tz: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date());
}

/**
 * Today's date for someone else, from the timezone saved in their preferences.
 * Falls back to UTC when that isn't a timezone, so one bad row can't break
 * their friends' screens.
 */
export function getTodayFor(user: { preferences: { timezone: string } }): string {
  try {
    return getTodayInTimezone(user.preferences.timezone);
  } catch {
    return getTodayInTimezone("UTC");
  }
}

/** Parse a YYYY-MM-DD string into a UTC-midnight Date. */
function parseDate(dateStr: string): Date {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

/** Compute the day number (1-based) given a start date and today's date (both YYYY-MM-DD). */
export function computeDayNumber(startDate: string, todayDate: string): number {
  const start = parseDate(startDate);
  const today = parseDate(todayDate);
  const diffMs = today.getTime() - start.getTime();
  return Math.floor(diffMs / (1000 * 60 * 60 * 24)) + 1;
}

/** How many days back a missed day remains reconcilable via the dialog. */
export const RECONCILIATION_WINDOW_DAYS = 7;

/** Is a given day still editable via the normal checklist? Today only. */
export function isDayEditable(dayNumber: number, todayDayNumber: number): boolean {
  return todayDayNumber === dayNumber;
}

/**
 * Highest day number that's eligible for auto-fail (i.e. outside the 7-day
 * reconciliation window). Returns 0 or less when nothing is past the window
 * yet. Capped at the challenge length so we never scan beyond it; pass null
 * for habit-tracker mode (no upper cap).
 */
export function getAutoFailUpperBound(
  todayDayNumber: number,
  daysTotal: number | null = 75
): number {
  const beyondWindow = todayDayNumber - RECONCILIATION_WINDOW_DAYS - 1;
  return daysTotal === null ? beyondWindow : Math.min(beyondWindow, daysTotal);
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * When a missed day ends the challenge, if it's still unanswered: 12:00 UTC on
 * the eighth day after it. The seventh day is then over in every timezone
 * (UTC-12 is the last), so nobody loses time because a saved zone or a device's
 * zone is wrong. An ended challenge can't be restored.
 */
export function missedDayDeadline(startDate: string, dayNumber: number): number {
  return parseDate(startDate).getTime() + (dayNumber + RECONCILIATION_WINDOW_DAYS + 0.5) * DAY_MS;
}

/** The last day number whose deadline has passed. Below 1 when there is none yet. */
export function lastExpiredDay(startDate: string, now: number): number {
  return Math.floor((now - missedDayDeadline(startDate, 0)) / DAY_MS);
}

/** Add days to a YYYY-MM-DD date string, returning a new YYYY-MM-DD string. */
export function addDays(dateStr: string, days: number): string {
  const d = parseDate(dateStr);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().split("T")[0];
}

/** Get the ISO date string (YYYY-MM-DD) for a given day number relative to a start date. */
export function getDateForDay(startDate: string, dayNumber: number): string {
  return addDays(startDate, dayNumber - 1);
}

// ===== Time-of-day helpers (for the after-work Plan timeline) =====

/** Parse "HH:mm" (24h) into minutes from midnight. Returns null on malformed input. */
export function parseHHmm(hhmm: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

/**
 * The timezone saved for someone, or null when it isn't one. It's free text
 * from the client, and Intl throws on anything it doesn't know, so a job must
 * read it through here.
 */
export function savedTimezone(user: { preferences: { timezone: string } }): string | null {
  const { timezone } = user.preferences;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: timezone });
    return timezone;
  } catch {
    return null;
  }
}

/**
 * Current wall-clock "HH:mm" in a timezone (DST-safe). Falls back to UTC when
 * the tz string is invalid — `preferences.timezone` is a free-form client
 * value, and a single malformed row must not throw and abort a cron that scans
 * all users in one transaction (see findDueBlockReminders).
 */
export function getLocalHHmm(tz: string, now: Date): string {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: tz,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(now);
  } catch {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: "UTC",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(now);
  }
}

/** Current minutes-from-midnight in a timezone (DST-safe). */
export function nowMinutesInTz(tz: string, now: Date): number {
  const parsed = parseHHmm(getLocalHHmm(tz, now));
  return parsed ?? 0;
}

/** Get the list of editable day numbers for a given today. Pass null for habit-tracker mode (no upper bound). */
export function getEditableDays(
  todayDayNumber: number,
  daysTotal: number | null = 75
): number[] {
  if (todayDayNumber < 1) return [];
  if (daysTotal !== null && todayDayNumber > daysTotal) return [];
  return [todayDayNumber];
}

/** Get the list of past day numbers eligible for reconciliation (within the 7-day window). Pass null for habit-tracker mode. */
export function getReconciliationWindow(
  todayDayNumber: number,
  daysTotal: number | null = 75
): number[] {
  if (todayDayNumber <= 1) return [];
  const start = Math.max(1, todayDayNumber - RECONCILIATION_WINDOW_DAYS);
  const upper = todayDayNumber - 1;
  const end = daysTotal === null ? upper : Math.min(daysTotal, upper);
  const days: number[] = [];
  for (let d = start; d <= end; d++) days.push(d);
  return days;
}

/**
 * Resolve the effective challenge length. Returns null for habit-tracker mode
 * (no end date), the stored daysTotal when set, or 75 for legacy rows that
 * predate the configurable-duration feature.
 */
export function effectiveDaysTotal(challenge: {
  daysTotal?: number;
  isHabitTracker?: boolean;
}): number | null {
  if (challenge.isHabitTracker) return null;
  return challenge.daysTotal ?? 75;
}
