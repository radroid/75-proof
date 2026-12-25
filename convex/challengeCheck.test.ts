/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { CHECK_ENDS_DEADLINES_FROM } from "./challenges";
import { addDays, getDateForDay } from "./lib/dayCalculation";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
type T = ReturnType<typeof convexTest>;
const DAY = 24 * 60 * 60 * 1000;

let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  log = vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Someone who finished every day up to `finishedDays` and nothing after. */
async function addPerson(t: T, timezone: string, startDate: string, finishedDays: number, extra = {}) {
  return await t.run(async (ctx) => {
    const userId = await ctx.db.insert("users", {
      clerkId: `clerk_${Math.random()}`, displayName: "Someone", preferences: { timezone, waterUnit: "oz" },
    });
    const challengeId = await ctx.db.insert("challenges", {
      userId, startDate, currentDay: 1, status: "active", visibility: "private", ...extra,
    });
    await ctx.db.patch(userId, { currentChallengeId: challengeId });
    const habitDefinitionId = await ctx.db.insert("habitDefinitions", {
      challengeId, userId, name: "Walk", blockType: "task", isHard: true, isActive: true, sortOrder: 0,
    });
    for (let dayNumber = 1; dayNumber <= finishedDays; dayNumber++) {
      await ctx.db.insert("habitEntries", {
        habitDefinitionId, challengeId, userId, dayNumber, date: getDateForDay(startDate, dayNumber), completed: true,
      });
    }
    return challengeId;
  });
}

async function checkAt(t: T, now: string | number) {
  vi.setSystemTime(new Date(now));
  await t.mutation(internal.challenges.checkAllActiveChallenges, {});
}

const challengeOf = (t: T, challengeId: Awaited<ReturnType<typeof addPerson>>) =>
  t.run((ctx) => ctx.db.get(challengeId));

describe("the 4-hourly check", () => {
  test.each(["America/Toronto", "Asia/Kolkata", "Pacific/Kiritimati", "Pacific/Pago_Pago", "UTC", "", "Not/AZone"])(
    "ends a missed January 11 at 12:00 UTC on January 19 with %j saved",
    async (timezone) => {
      const t = convexTest(schema, modules);
      const challengeId = await addPerson(t, timezone, "2027-01-01", 10);

      await checkAt(t, "2027-01-19T11:59:59Z");
      expect(await challengeOf(t, challengeId)).toMatchObject({ status: "active" });
      expect(log).not.toHaveBeenCalled();

      await checkAt(t, "2027-01-19T12:00:00Z");
      expect(await challengeOf(t, challengeId)).toMatchObject({ status: "failed", failedOnDay: 11 });
      expect(log.mock.calls).toEqual([
        ["4-hourly check ended a challenge: missed 2027-01-11, deadline 2027-01-19T12:00:00.000Z"],
      ]);
    },
  );

  test("still writes the day number from the saved time zone", async () => {
    const t = convexTest(schema, modules);
    const toronto = await addPerson(t, "America/Toronto", "2027-01-01", 10);
    const india = await addPerson(t, "Asia/Kolkata", "2027-01-01", 10);

    await checkAt(t, "2027-01-12T02:00:00Z"); // The 11th in Toronto, the 12th in India.

    expect(await challengeOf(t, toronto)).toMatchObject({ currentDay: 11 });
    expect(await challengeOf(t, india)).toMatchObject({ currentDay: 12 });
  });

  test("ends a missed last day, and never a day past the end", async () => {
    const t = convexTest(schema, modules);
    const missedLast = await addPerson(t, "UTC", "2027-01-01", 9, { daysTotal: 10 });
    const finished = await addPerson(t, "UTC", "2027-01-01", 10, { daysTotal: 10 });

    await checkAt(t, "2027-03-01T12:00:00Z");

    expect(await challengeOf(t, missedLast)).toMatchObject({ status: "failed", failedOnDay: 10 });
    expect(await challengeOf(t, finished)).toMatchObject({ status: "active", currentDay: 10 });
  });

  test("keeps the day number between 1 and the end, and a habit tracker's has no end", async () => {
    const t = convexTest(schema, modules);
    const notStarted = await addPerson(t, "UTC", "2027-04-01", 0);
    const finished = await addPerson(t, "UTC", "2027-01-01", 75);
    const tracker = await addPerson(t, "UTC", "2027-01-01", 89, { isHabitTracker: true });

    await checkAt(t, "2027-03-31T12:00:00Z");

    expect(await challengeOf(t, notStarted)).toMatchObject({ status: "active", currentDay: 1 });
    expect(await challengeOf(t, finished)).toMatchObject({ status: "active", currentDay: 75 });
    expect(await challengeOf(t, tracker)).toMatchObject({ status: "active", currentDay: 90 });
  });

  test("ends only deadlines from the cutoff on, and logs the ones it leaves", async () => {
    const t = convexTest(schema, modules);
    const cutoff = new Date(CHECK_ENDS_DEADLINES_FROM).toISOString();
    expect(cutoff.slice(11)).toBe("12:00:00.000Z"); // The moment deadlines fall on.
    /** Nothing done since a start this many days before the cutoff's day; the deadline comes 8 days after the start. */
    const startedDaysBefore = (days: number) => addPerson(t, "UTC", addDays(cutoff.slice(0, 10), -days), 0);
    const abandoned = await startedDaysBefore(200);
    const dayBefore = await startedDaysBefore(9);
    const onCutoff = await startedDaysBefore(8);
    const dayAfter = await startedDaysBefore(7);

    await checkAt(t, CHECK_ENDS_DEADLINES_FROM);
    expect(await challengeOf(t, onCutoff)).toMatchObject({ status: "failed", failedOnDay: 1 });
    expect(await challengeOf(t, dayAfter)).toMatchObject({ status: "active" });
    const lines = log.mock.calls.map(([line]: unknown[]) => String(line).split(":")[0]);
    expect(lines).toEqual([
      "4-hourly check left an old challenge alone",
      "4-hourly check left an old challenge alone",
      "4-hourly check ended a challenge",
    ]);

    // Later missed days don't end the old ones either.
    await checkAt(t, CHECK_ENDS_DEADLINES_FROM + 60 * DAY);
    expect(await challengeOf(t, dayAfter)).toMatchObject({ status: "failed", failedOnDay: 1 });
    expect(await challengeOf(t, dayBefore)).toMatchObject({ status: "active" });
    expect(await challengeOf(t, abandoned)).toMatchObject({ status: "active", currentDay: 75 });
  });
});

/** Another challenge for the same person, who is now on that one instead. */
async function moveOnFrom(t: T, old: Awaited<ReturnType<typeof addPerson>>, startDate: string) {
  return await t.run(async (ctx) => {
    const { userId } = (await ctx.db.get(old))!;
    const challengeId = await ctx.db.insert("challenges", {
      userId, startDate, currentDay: 1, status: "active", visibility: "private",
    });
    await ctx.db.insert("habitDefinitions", {
      challengeId, userId, name: "Walk", blockType: "task", isHard: true, isActive: true, sortOrder: 0,
    });
    await ctx.db.patch(userId, { currentChallengeId: challengeId });
    return challengeId;
  });
}

// Its owner can't see it, so they were never asked about the missed day.
describe("a challenge its owner isn't on", () => {
  const cutoffDate = new Date(CHECK_ENDS_DEADLINES_FROM).toISOString().slice(0, 10);

  test.each([
    ["long before", 200],
    ["a day before", 9],
    ["at", 8],
    ["a day after", 7],
  ])("is never ended by the 4-hourly check, with a deadline %s the cutoff", async (_, startedDaysBefore) => {
    const t = convexTest(schema, modules);
    const startDate = addDays(cutoffDate, -startedDaysBefore);
    const noLink = await addPerson(t, "UTC", startDate, 0);
    await t.run(async (ctx) => ctx.db.patch((await ctx.db.get(noLink))!.userId, { currentChallengeId: undefined }));
    const movedOn = await addPerson(t, "UTC", startDate, 0);
    const current = await moveOnFrom(t, movedOn, addDays(cutoffDate, 58));

    for (const days of [0, 1, 60]) await checkAt(t, CHECK_ENDS_DEADLINES_FROM + days * DAY);

    for (const left of [noLink, movedOn, current]) {
      expect(await challengeOf(t, left)).toMatchObject({ status: "active" });
    }
    const line = "4-hourly check never ends an active challenge its owner isn't on: 2 now";
    expect(log.mock.calls).toEqual([[line], [line], [line]]);
  });

  test("doesn't protect the one they're on", async () => {
    const t = convexTest(schema, modules);
    const old = await addPerson(t, "UTC", "2027-01-01", 0);
    const current = await moveOnFrom(t, old, "2027-01-11");

    await checkAt(t, "2027-01-19T12:00:00Z");

    expect(await challengeOf(t, current)).toMatchObject({ status: "failed", failedOnDay: 1 });
    expect(await challengeOf(t, old)).toMatchObject({ status: "active" });
  });
});

test("ending an old challenge on opening keeps the link to the current one", async () => {
  const t = convexTest(schema, modules);
  const old = await addPerson(t, "UTC", "2027-01-01", 10);
  const current = await moveOnFrom(t, old, "2027-01-17");
  const userId: Id<"users"> = (await challengeOf(t, old))!.userId;
  const { clerkId } = (await t.run((ctx) => ctx.db.get(userId)))!;

  vi.setSystemTime(new Date("2027-01-19T12:00:00Z"));
  await t
    .withIdentity({ subject: clerkId })
    .mutation(api.challenges.checkChallengeStatus, { challengeId: old, userTimezone: "UTC" });

  expect(await challengeOf(t, old)).toMatchObject({ status: "failed" });
  expect(await challengeOf(t, current)).toMatchObject({ status: "active" });
  expect((await t.run((ctx) => ctx.db.get(userId)))!.currentChallengeId).toBe(current);
});

test("opening the app ends a missed January 11 when January 19 starts on the device", async () => {
  const t = convexTest(schema, modules);
  const challengeId = await addPerson(t, "Asia/Kolkata", "2027-01-01", 10);
  const userId: Id<"users"> = (await challengeOf(t, challengeId))!.userId;
  const { clerkId } = (await t.run((ctx) => ctx.db.get(userId)))!;
  const openAt = async (now: string) => {
    vi.setSystemTime(new Date(now));
    const me = t.withIdentity({ subject: clerkId });
    return await me.mutation(api.challenges.checkChallengeStatus, { challengeId, userTimezone: "America/Toronto" });
  };

  expect(await openAt("2027-01-19T04:59:00Z")).toMatchObject({ status: "needs_reconciliation" });
  expect(await openAt("2027-01-19T05:00:00Z")).toEqual({ status: "failed", failedOnDay: 11 });
  // It was the one they were on, so they can start again.
  expect((await t.run((ctx) => ctx.db.get(userId)))!.currentChallengeId).toBeUndefined();
});
