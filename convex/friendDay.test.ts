/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const TORONTO = "America/Toronto";
const MUMBAI = "Asia/Kolkata";

type Person = { timezone: string; finished: string[] };

/** What a viewer's card for their friend says at a moment, given the days each finished. */
async function cardAt(now: string, friend: Person, viewer: Person = { timezone: TORONTO, finished: [] }) {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(now) });
  const t = convexTest(schema, modules);
  const add = (name: string, { timezone, finished }: Person) =>
    t.run(async (ctx) => {
      const userId = await ctx.db.insert("users", {
        clerkId: `clerk_${name}`,
        displayName: name,
        preferences: { timezone, waterUnit: "oz" },
        onboardingComplete: true,
      });
      const challengeId = await ctx.db.insert("challenges", {
        userId,
        startDate: "2026-12-20",
        currentDay: 4,
        status: "active",
        visibility: "friends",
      });
      const habitDefinitionId = await ctx.db.insert("habitDefinitions", {
        challengeId,
        userId,
        name: "Walk",
        blockType: "task",
        isHard: true,
        isActive: true,
        sortOrder: 0,
      });
      for (const date of finished) {
        await ctx.db.insert("habitEntries", {
          habitDefinitionId,
          challengeId,
          userId,
          dayNumber: Number(date.slice(-2)) - 19,
          date,
          completed: true,
        });
      }
      return userId;
    });
  const userId = await add("viewer", viewer);
  const friendId = await add("friend", friend);
  await t.run((ctx) =>
    ctx.db.insert("friendships", { userId, friendId, status: "accepted", createdAt: now }),
  );
  const [card] = await t.withIdentity({ subject: "clerk_viewer" }).query(api.feed.getFriendProgress, {});
  return { todayComplete: card?.todayComplete, coStreak: card?.coStreak };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("a friend's card follows the friend's own day", () => {
  const EIGHT_PM_IN_TORONTO = "2026-12-24T01:00:00Z"; // Still the 23rd there.

  test("someone in Toronto who has finished is still done at 8 PM", async () => {
    const friend = { timezone: TORONTO, finished: ["2026-12-23"] };
    expect(await cardAt(EIGHT_PM_IN_TORONTO, friend)).toMatchObject({ todayComplete: true });
  });

  test("their next day starts at their midnight", async () => {
    const friend = { timezone: TORONTO, finished: ["2026-12-23"] };
    expect(await cardAt("2026-12-24T04:59:00Z", friend)).toMatchObject({ todayComplete: true });
    expect(await cardAt("2026-12-24T05:01:00Z", friend)).toMatchObject({ todayComplete: false });
  });

  test("someone ahead of UTC is on their new day, not on yesterday's", async () => {
    const at1amInMumbai = "2026-12-23T19:30:00Z"; // Already the 24th there.
    expect(
      await cardAt(at1amInMumbai, { timezone: MUMBAI, finished: ["2026-12-23"] }),
    ).toMatchObject({ todayComplete: false });
    expect(
      await cardAt(at1amInMumbai, { timezone: MUMBAI, finished: ["2026-12-24"] }),
    ).toMatchObject({ todayComplete: true });
  });

  test("a time zone that isn't one counts as UTC, and doesn't break the page", async () => {
    const friend = { timezone: "Not/AZone", finished: ["2026-12-24"] };
    expect(await cardAt(EIGHT_PM_IN_TORONTO, friend)).toMatchObject({ todayComplete: true });
  });
});

describe("days together wait for both people's day to end", () => {
  const both = (timezone: string, ...finished: string[]) => ({ timezone, finished });

  test("in one time zone, an unfinished evening keeps the run", async () => {
    const days = both(TORONTO, "2026-12-21", "2026-12-22");
    expect(await cardAt("2026-12-24T01:00:00Z", days, days)).toMatchObject({ coStreak: 2 });
    // The 23rd ended without them.
    expect(await cardAt("2026-12-24T05:01:00Z", days, days)).toMatchObject({ coStreak: 0 });
  });

  test("across time zones, a day counts as open while it is for either one", async () => {
    // 6:30 AM on the 24th in Mumbai, 8 PM on the 23rd in Toronto.
    const now = "2026-12-24T01:00:00Z";
    const mumbai = both(MUMBAI, "2026-12-21", "2026-12-22", "2026-12-23");
    const notYet = both(TORONTO, "2026-12-21", "2026-12-22");
    const done = both(TORONTO, "2026-12-21", "2026-12-22", "2026-12-23");
    expect(await cardAt(now, mumbai, notYet)).toMatchObject({ coStreak: 2 });
    expect(await cardAt(now, notYet, mumbai)).toMatchObject({ coStreak: 2 });
    expect(await cardAt(now, mumbai, done)).toMatchObject({ coStreak: 3 });
    // Toronto's 23rd ended unfinished.
    expect(await cardAt("2026-12-24T05:01:00Z", mumbai, notYet)).toMatchObject({ coStreak: 0 });
  });

  test("a gap before today still ends the run", async () => {
    const days = both(TORONTO, "2026-12-20", "2026-12-22", "2026-12-23");
    expect(await cardAt("2026-12-24T01:00:00Z", days, days)).toMatchObject({ coStreak: 2 });
  });
});
