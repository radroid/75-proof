/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { firstNameFrom, nameForOthers } from "./lib/displayName";
import { getTodayInTimezone } from "./lib/dayCalculation";
import schema from "./schema";

const pushed = vi.hoisted(() => [] as string[]);
vi.mock("web-push", () => ({
  default: {
    setVapidDetails: () => {},
    sendNotification: async (_to: unknown, payload: string) => {
      pushed.push(payload);
    },
  },
}));

const modules = import.meta.glob("./**/*.ts");
const EMAIL = "sam.lee@example.test";
type T = ReturnType<typeof convexTest>;

async function addPerson(t: T, id: string, displayName: string) {
  return await t.run(async (ctx) => {
    const date = getTodayInTimezone("UTC");
    const userId = await ctx.db.insert("users", {
      clerkId: `clerk_${id}`,
      displayName,
      preferences: { timezone: "UTC", waterUnit: "oz" },
    });
    const challengeId = await ctx.db.insert("challenges", {
      userId,
      startDate: date,
      currentDay: 1,
      status: "active",
      visibility: "friends",
      daysTotal: 75,
    });
    await ctx.db.patch(userId, { currentChallengeId: challengeId });
    const activityId = await ctx.db.insert("activityFeed", {
      userId,
      type: "day_completed",
      challengeId,
      dayNumber: 1,
      message: "Completed Day 1 of 75!",
      createdAt: new Date().toISOString(),
    });
    await ctx.db.insert("pushSubscriptions", {
      userId,
      endpoint: `https://push.example/${id}`,
      keys: { auth: "a", p256dh: "b" },
      platform: "android",
      createdAt: 1,
      lastSeenAt: 1,
      enabled: true,
    });
    return { userId, activityId };
  });
}

const befriend = (
  t: T,
  from: Id<"users">,
  to: Id<"users">,
  status: "accepted" | "pending",
) =>
  t.run((ctx) =>
    ctx.db.insert("friendships", {
      userId: from,
      friendId: to,
      status,
      createdAt: new Date().toISOString(),
    }),
  );

describe("the name other people see", () => {
  test.each([
    ["Sam Lee", "Sam Lee"],
    ["@raj", "@raj"],
    ["Sam @ home", "Sam @ home"],
    ["sam@", "sam@"],
    [EMAIL, "User"],
    [`Sam (${EMAIL})`, "User"],
    ["sam@localhost", "User"],
    ["", "User"],
    ["  ", "User"],
  ])("%j is shown as %j", (displayName, shown) => {
    expect(nameForOthers({ displayName })).toBe(shown);
  });
});

test("the coach doesn't call anyone by their email address", () => {
  expect(firstNameFrom(EMAIL)).toBe("They");
  expect(firstNameFrom("Sam Lee")).toBe("Sam");
});

describe("signing in", () => {
  const signIn = async (
    claims: { name?: string; email?: string },
    stored?: string,
  ) => {
    const t = convexTest(schema, modules);
    if (stored !== undefined) await addPerson(t, "sam", stored);
    const as = t.withIdentity({ subject: "clerk_sam", ...claims });
    await as.mutation(api.users.createOrGetUser, {});
    return (await as.query(api.users.getCurrentUser, {}))?.displayName;
  };

  test.each([
    [{ name: "Sam Lee", email: EMAIL }, "Sam Lee"],
    [{ email: EMAIL }, "User"],
    [{ name: EMAIL, email: EMAIL }, "User"],
    [{ name: "  ", email: EMAIL }, "User"],
    [{}, "User"],
  ])("a new account with %j is named %j", async (claims, name) => {
    expect(await signIn(claims)).toBe(name);
  });

  test.each([
    ["Sam", { name: "Samuel Lee", email: EMAIL }, "Sam"],
    // Someone may have typed their address on purpose, so it's never replaced.
    [EMAIL, { name: "Sam Lee", email: EMAIL }, EMAIL],
    [EMAIL, { email: EMAIL }, EMAIL],
    ["", { name: "Sam Lee", email: EMAIL }, "Sam Lee"],
    [" ", { email: EMAIL }, "User"],
  ])("an account named %j signing in with %j is named %j", async (stored, claims, name) => {
    expect(await signIn(claims, stored)).toBe(name);
  });
});

describe("someone whose name is an email address", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("VAPID_PUBLIC_KEY", "public");
    vi.stubEnv("VAPID_PRIVATE_KEY", "private");
    pushed.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  async function cast() {
    const t = convexTest(schema, modules);
    const sam = await addPerson(t, "sam", EMAIL);
    const viewer = await addPerson(t, "viewer", "Viewer");
    return {
      t,
      sam,
      viewer,
      asSam: t.withIdentity({ subject: "clerk_sam" }),
      asViewer: t.withIdentity({ subject: "clerk_viewer" }),
    };
  }

  test("is 'User' everywhere a friend sees them", async () => {
    const { t, sam, viewer, asSam, asViewer } = await cast();
    await befriend(t, sam.userId, viewer.userId, "accepted");
    await asSam.mutation(api.nudges.sendNudge, { toUserId: viewer.userId });

    const { rows } = await asViewer.query(api.leaderboard.getFriendsLeaderboard, {});
    const seen = {
      friends: (await asViewer.query(api.friends.getFriends, {}))[0]?.displayName,
      cards: (await asViewer.query(api.feed.getFriendProgress, {}))[0]?.user.displayName,
      feed: (await asViewer.query(api.feed.getFriendsFeed, {}))[0]?.user?.displayName,
      leaderboard: rows.find((row) => !row.isSelf)?.user.displayName,
      pulse: (await asViewer.query(api.todayPulse.getTodayPulse, {})).friends[0]?.user.displayName,
      nudges: (await asViewer.query(api.nudges.getIncomingNudges, {}))[0]?.from.displayName,
    };
    expect(seen).toEqual({
      friends: "User",
      cards: "User",
      feed: "User",
      leaderboard: "User",
      pulse: "User",
      nudges: "User",
    });
  });

  test("is 'User' in friend requests, both ways", async () => {
    for (const samAsks of [true, false]) {
      const { t, sam, viewer, asViewer } = await cast();
      const [from, to] = samAsks ? [sam, viewer] : [viewer, sam];
      await befriend(t, from.userId, to.userId, "pending");
      const requests = samAsks
        ? await asViewer.query(api.friends.getPendingRequests, {})
        : await asViewer.query(api.friends.getSentRequests, {});
      expect(requests.map((r) => r.user?.displayName)).toEqual(["User"]);
      expect(JSON.stringify(requests)).not.toContain("example.test");
    }
  });

  test("is 'User' in the notifications they cause", async () => {
    const { t, sam, viewer, asSam } = await cast();
    await befriend(t, sam.userId, viewer.userId, "accepted");
    await asSam.mutation(api.nudges.sendNudge, { toUserId: viewer.userId });
    await asSam.mutation(api.reactions.toggleReaction, {
      activityId: viewer.activityId,
      emoji: "👏",
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(pushed.map((payload) => JSON.parse(payload).title)).toEqual([
      "User nudged you 👊",
      "User reacted 👏",
    ]);
    expect(pushed.join()).not.toContain("example.test");
  });

  test.each([EMAIL, "sam", "sam.lee", "sam.lee@", "@example.test", "example", "lee", "test", "User"])(
    "can't be found by searching %j",
    async (searchTerm) => {
      const { asViewer } = await cast();
      expect(await asViewer.query(api.friends.searchUsers, { searchTerm })).toEqual([]);
    },
  );

  test("isn't found through an ordinary name by searching for an address", async () => {
    const { t, asViewer } = await cast();
    await addPerson(t, "kim", "Kim Lee");
    const search = async (searchTerm: string) =>
      (await asViewer.query(api.friends.searchUsers, { searchTerm })).length;
    expect(await search("kim")).toBe(1);
    expect(await search("kim kim@example.test")).toBe(0);
  });

  test("doesn't push people with ordinary names out of the search results", async () => {
    const { t, asViewer } = await cast();
    for (let i = 0; i < 30; i++) await addPerson(t, `e${i}`, `alex${i}@example.test alex`);
    for (let i = 0; i < 12; i++) await addPerson(t, `n${i}`, `Alex ${i}`);
    const found = await asViewer.query(api.friends.searchUsers, { searchTerm: "alex" });
    expect(found).toHaveLength(10);
    expect(found.every((person) => /^Alex \d+$/.test(person.displayName))).toBe(true);
  });

  test("can't be guessed from who else a search finds", async () => {
    const { t, asViewer } = await cast();
    // Someone fills the results with accounts of their own, and watches one.
    for (let i = 0; i < 60; i++) await addPerson(t, `f${i}`, `sam${i}@b sam`);
    await addPerson(t, "watched", "Sam Watched");
    const found = await asViewer.query(api.friends.searchUsers, { searchTerm: "sam" });
    expect(found.map((person) => person.displayName)).toEqual(["Sam Watched"]);
  });

  test("leaves only the number of matches in the server log", async () => {
    const { t, asViewer } = await cast();
    for (let i = 0; i < 11; i++) await addPerson(t, `s${i}`, `Sam ${i}`);
    const kinds = ["log", "info", "warn", "error", "debug"] as const;
    const spies = kinds.map((kind) => vi.spyOn(console, kind).mockImplementation(() => {}));
    const logged = () => spies.flatMap((spy) => spy.mock.calls);
    try {
      await t.query(api.friends.searchUsers, { searchTerm: "sam" });
      await asViewer.query(api.friends.searchUsers, { searchTerm: EMAIL });
      await asViewer.query(api.friends.searchUsers, { searchTerm: "s" });
      expect(logged(), "signed out, an address, too short").toEqual([]);
      await asViewer.query(api.friends.searchUsers, { searchTerm: "sam" });
      // Everyone who matched, not the ten shown: the hidden ones matter most.
      expect(logged()).toEqual([["Name search matches:", 12]]);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });

  test("still sees their own name, and can change it to be found", async () => {
    const { t, sam, viewer, asSam, asViewer } = await cast();
    await befriend(t, sam.userId, viewer.userId, "accepted");
    expect((await asSam.query(api.users.getCurrentUser, {}))?.displayName).toBe(EMAIL);

    await asSam.mutation(api.users.updateUser, { displayName: "Sam Lee" });
    expect((await asViewer.query(api.friends.getFriends, {}))[0]?.displayName).toBe("Sam Lee");
    const found = await asViewer.query(api.friends.searchUsers, { searchTerm: "Sam" });
    expect(found.map((person) => person.displayName)).toEqual(["Sam Lee"]);
  });
});
