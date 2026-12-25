/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
type T = ReturnType<typeof convexTest>;

const TODAY = "2027-01-23";
const START = "2027-01-14"; // At noon UTC on day 10, day 2 reaches its deadline.

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${TODAY}T12:00:00Z`) });
});
afterEach(() => {
  vi.useRealTimers();
});

/** Someone whose morning reminder and planned block are due at noon, on day 10 of a challenge. */
async function addPerson(t: T, name: string, timezone: string, finishedDays: number) {
  return await t.run(async (ctx) => {
    const userId = await ctx.db.insert("users", {
      clerkId: `clerk_${name}`,
      displayName: name,
      preferences: {
        timezone,
        waterUnit: "oz",
        notifications: {
          enabled: true,
          morningReminder: true,
          eveningReminder: false,
          morningTime: "12:00",
          eveningTime: "20:00",
        },
        workSchedule: { defaultStart: "09:00", defaultEnd: "17:00", windDownAt: "22:00", workdays: [1] },
      },
    });
    const challengeId = await ctx.db.insert("challenges", {
      userId, startDate: START, currentDay: 9, status: "active", visibility: "friends",
    });
    await ctx.db.patch(userId, { currentChallengeId: challengeId });
    const habitDefinitionId = await ctx.db.insert("habitDefinitions", {
      challengeId, userId, name: "Walk", blockType: "task", isHard: true, isActive: true, sortOrder: 0,
    });
    for (let dayNumber = 1; dayNumber <= finishedDays; dayNumber++) {
      const date = `2027-01-${13 + dayNumber}`;
      await ctx.db.insert("habitEntries", {
        habitDefinitionId, challengeId, userId, dayNumber, date, completed: true,
      });
    }
    const dayPlanId = await ctx.db.insert("dayPlans", {
      userId, challengeId, date: TODAY, workStart: null, workEnd: null, windDownAt: "22:00",
    });
    await ctx.db.insert("planBlocks", {
      userId, dayPlanId, date: TODAY, kind: "habit", title: "Walk", startMin: 12 * 60, durationMin: 30, reminderEnabled: true,
    });
    return { userId, challengeId };
  });
}

const checkEveryone = (t: T) => t.mutation(internal.challenges.checkAllActiveChallenges, {});

const challengeOf = (t: T, person: Awaited<ReturnType<typeof addPerson>>) =>
  t.run((ctx) => ctx.db.get(person.challengeId));

describe.each([
  ["blank", ""],
  ["unknown", "Not/AZone"],
])("one account whose time zone is %s", (_, badTimeZone) => {
  test("doesn't stop the challenge check for anyone else", async () => {
    const t = convexTest(schema, modules);
    const before = await addPerson(t, "before", "UTC", 9);
    await addPerson(t, "bad", badTimeZone, 9);
    const after = await addPerson(t, "after", "UTC", 9);
    const overdue = await addPerson(t, "overdue", "UTC", 1);

    await checkEveryone(t);

    expect(await challengeOf(t, before)).toMatchObject({ status: "active", currentDay: 10 });
    expect(await challengeOf(t, after)).toMatchObject({ status: "active", currentDay: 10 });
    expect(await challengeOf(t, overdue)).toMatchObject({ status: "failed", failedOnDay: 2 });
  });

  test("gets the same deadline as everyone, and its day number on UTC time", async () => {
    const t = convexTest(schema, modules);
    const upToDate = await addPerson(t, "upToDate", badTimeZone, 9);
    const overdue = await addPerson(t, "overdue", badTimeZone, 1);

    vi.setSystemTime(new Date(`${TODAY}T11:59:59Z`));
    await checkEveryone(t);
    expect(await challengeOf(t, upToDate)).toMatchObject({ status: "active", currentDay: 10 });
    expect(await challengeOf(t, overdue)).toMatchObject({ status: "active", currentDay: 10 });

    vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`));
    await checkEveryone(t);
    expect(await challengeOf(t, upToDate)).toMatchObject({ status: "active" });
    expect(await challengeOf(t, overdue)).toMatchObject({ status: "failed", failedOnDay: 2 });
  });

  test("doesn't stop anyone's reminders, and gets its own on UTC time", async () => {
    const t = convexTest(schema, modules);
    const bad = await addPerson(t, "bad", badTimeZone, 9);
    const fine = await addPerson(t, "fine", "UTC", 9);
    const everyone = [bad.userId, fine.userId];

    const reminders = await t.query(internal.reminders.findDueReminders, {});
    expect(reminders.map((due) => due.userId)).toEqual(everyone);
    const blocks = await t.query(internal.planReminders.findDueBlockReminders, {});
    expect(blocks.map((due) => due.userId)).toEqual(everyone);
  });
});

test("someone with a good time zone still gets reminders at their own noon", async () => {
  const t = convexTest(schema, modules);
  await addPerson(t, "toronto", "America/Toronto", 9);
  const dueAt = async (now: string) => {
    vi.setSystemTime(new Date(now));
    return [
      (await t.query(internal.reminders.findDueReminders, {})).length,
      (await t.query(internal.planReminders.findDueBlockReminders, {})).length,
    ];
  };

  expect(await dueAt(`${TODAY}T12:00:00Z`)).toEqual([0, 0]);
  expect(await dueAt(`${TODAY}T17:00:00Z`)).toEqual([1, 1]);
});

test("a challenge whose account is gone doesn't stop the check either", async () => {
  const t = convexTest(schema, modules);
  const gone = await addPerson(t, "gone", "UTC", 1);
  await t.run((ctx) => ctx.db.delete(gone.userId));
  const fine = await addPerson(t, "fine", "UTC", 9);

  await checkEveryone(t);

  expect(await challengeOf(t, fine)).toMatchObject({ status: "active", currentDay: 10 });
});
