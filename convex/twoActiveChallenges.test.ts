/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
type T = ReturnType<typeof convexTest>;

const TODAY = "2026-12-23";

beforeEach(() => {
  // A held setTimeout keeps the pushes the job schedules from being sent.
  vi.useFakeTimers({ toFake: ["Date", "setTimeout"], now: new Date(`${TODAY}T20:00:00Z`) });
});
afterEach(() => {
  vi.useRealTimers();
});

type Active = { day: number; linked?: boolean; visibility?: "friends" | "private" };

/** Someone whose evening reminder is due now, with these active challenges, oldest first. */
async function addPerson(t: T, name: string, challenges: Active[]) {
  return await t.run(async (ctx) => {
    const userId = await ctx.db.insert("users", {
      clerkId: `clerk_${name}`,
      displayName: name,
      onboardingComplete: true,
      preferences: {
        timezone: "UTC",
        waterUnit: "oz",
        notifications: {
          enabled: true,
          morningReminder: false,
          eveningReminder: true,
          morningTime: "08:00",
          eveningTime: "20:00",
        },
      },
    });
    for (const { day, linked, visibility = "friends" } of challenges) {
      const challengeId = await ctx.db.insert("challenges", {
        userId, startDate: `2026-12-${24 - day}`, currentDay: day, status: "active", visibility,
      });
      if (linked) await ctx.db.patch(userId, { currentChallengeId: challengeId });
    }
    return userId;
  });
}

const befriend = (t: T, userId: Awaited<ReturnType<typeof addPerson>>, friendId: typeof userId) =>
  t.run((ctx) => ctx.db.insert("friendships", { userId, friendId, status: "accepted", createdAt: TODAY }));

const LINKED_OLDER: Active[] = [{ day: 9, linked: true }, { day: 5 }];
const LINKED_NEWER: Active[] = [{ day: 9 }, { day: 5, linked: true }];
const NO_LINK: Active[] = [{ day: 9 }, { day: 5 }];

test.each([
  ["the older linked", LINKED_OLDER],
  ["the newer linked", LINKED_NEWER],
  ["neither linked", NO_LINK],
])("someone with two active challenges, %s, doesn't stop anyone's evening reminder", async (_, challenges) => {
  const t = convexTest(schema, modules);
  const doubled = await addPerson(t, "doubled", challenges);
  const fine = await addPerson(t, "fine", [{ day: 5, linked: true }]);

  await t.action(internal.reminders.dispatchDueReminders, {});

  const reminded = await t.run((ctx) => ctx.db.query("notificationDeliveries").collect());
  expect(reminded.map((delivery) => delivery.userId)).toEqual([doubled, fine]);
});

test.each([
  ["the linked one counts, even when it's older", LINKED_OLDER, 9],
  ["the linked one counts when it's newer", LINKED_NEWER, 5],
  ["the newest counts when neither is linked", NO_LINK, 5],
])("%s, on friends' screens and on their own", async (_, challenges, day) => {
  const t = convexTest(schema, modules);
  const doubled = await addPerson(t, "doubled", challenges);
  const viewer = await addPerson(t, "viewer", [{ day: 7, linked: true }]);
  await befriend(t, viewer, doubled);

  for (const name of ["viewer", "doubled"]) {
    const as = t.withIdentity({ subject: `clerk_${name}` });
    expect(await as.query(api.feed.getFriendProgress, {})).toHaveLength(1);
    expect((await as.query(api.todayPulse.getTodayPulse, {})).friends).toHaveLength(1);
    const { rows } = await as.query(api.leaderboard.getFriendsLeaderboard, {});
    expect(rows.find((row) => row.user._id === doubled)?.currentDay).toBe(day);
  }
  const doubledSelf = t.withIdentity({ subject: "clerk_doubled" });
  expect(await doubledSelf.query(api.challenges.getActiveChallenge, { userId: doubled })).toMatchObject({ currentDay: day });
  await expect(
    doubledSelf.mutation(api.challenges.startChallenge, { userId: doubled, startDate: TODAY, visibility: "friends" }),
  ).rejects.toThrow("already has an active challenge");
});

test("a link to a finished challenge, or to someone else's, doesn't count", async () => {
  const t = convexTest(schema, modules);
  const other = await addPerson(t, "other", [{ day: 3, linked: true }]);
  const doubled = await addPerson(t, "doubled", NO_LINK);
  const self = t.withIdentity({ subject: "clerk_doubled" });
  const current = () => self.query(api.challenges.getActiveChallenge, { userId: doubled });

  await t.run(async (ctx) => {
    const finished = await ctx.db.insert("challenges", {
      userId: doubled, startDate: "2026-10-01", currentDay: 75, status: "completed", visibility: "friends",
    });
    await ctx.db.patch(doubled, { currentChallengeId: finished });
  });
  expect(await current()).toMatchObject({ currentDay: 5 });

  await t.run(async (ctx) => {
    await ctx.db.patch(doubled, { currentChallengeId: (await ctx.db.get(other))!.currentChallengeId });
  });
  expect(await current()).toMatchObject({ currentDay: 5 });
});

test.each([
  ["linked and older", [{ day: 9, linked: true, visibility: "private" }, { day: 5 }]],
  ["linked and newer", [{ day: 9 }, { day: 5, linked: true, visibility: "private" }]],
  ["the newest of two unlinked", [{ day: 9 }, { day: 5, visibility: "private" }]],
] as [string, Active[]][])("a private one that's %s stays private", async (_, challenges) => {
  const t = convexTest(schema, modules);
  const doubled = await addPerson(t, "doubled", challenges);
  const viewer = await addPerson(t, "viewer", [{ day: 7, linked: true }]);
  await befriend(t, viewer, doubled);

  const as = t.withIdentity({ subject: "clerk_viewer" });
  expect(await as.query(api.feed.getFriendProgress, {})).toEqual([]);
  expect((await as.query(api.todayPulse.getTodayPulse, {})).friends).toEqual([]);
  const { rows } = await as.query(api.leaderboard.getFriendsLeaderboard, {});
  expect(rows.map((row) => row.user._id)).not.toContain(doubled);
});

test("whether today is done comes from the linked one, not the newer one", async () => {
  const t = convexTest(schema, modules);
  const doubled = await addPerson(t, "doubled", LINKED_OLDER);
  const viewer = await addPerson(t, "viewer", [{ day: 7, linked: true }]);
  await befriend(t, viewer, doubled);
  await t.run(async (ctx) => {
    const linked = (await ctx.db.get(doubled))!.currentChallengeId;
    const challenges = await ctx.db.query("challenges").withIndex("by_user", (q) => q.eq("userId", doubled)).collect();
    for (const { _id: challengeId, currentDay: dayNumber } of challenges) {
      const habitDefinitionId = await ctx.db.insert("habitDefinitions", {
        challengeId, userId: doubled, name: "Walk", blockType: "task", isHard: true, isActive: true, sortOrder: 0,
      });
      await ctx.db.insert("habitEntries", {
        habitDefinitionId, challengeId, userId: doubled, dayNumber, date: TODAY, completed: challengeId === linked,
      });
    }
  });

  const self = t.withIdentity({ subject: "clerk_doubled" });
  const friend = t.withIdentity({ subject: "clerk_viewer" });
  expect((await self.query(api.todayPulse.getTodayPulse, {})).youCompleteToday).toBe(true);
  expect((await friend.query(api.todayPulse.getTodayPulse, {})).friendsCompleteToday).toBe(1);
  expect(await friend.query(api.feed.getFriendProgress, {})).toMatchObject([{ todayComplete: true }]);
  expect(await t.query(internal.reminders.isDayAlreadyComplete, { userId: doubled, localDate: TODAY })).toBe(true);
});
