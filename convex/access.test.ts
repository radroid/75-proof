/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  getDateForDay,
  getLocalHHmm,
  getTodayInTimezone,
  parseHHmm,
} from "./lib/dayCalculation";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const TZ = "UTC";

type Visibility = "private" | "friends" | "public";
type T = ReturnType<typeof convexTest>;

async function addPerson(t: T, name: string, visibility: Visibility = "private") {
  return await t.run(async (ctx) => {
    const today = getTodayInTimezone(TZ);
    const userId = await ctx.db.insert("users", {
      clerkId: `clerk_${name}`,
      displayName: name,
      preferences: { timezone: TZ, waterUnit: "oz" },
      onboarding: {
        completedAt: today,
        healthConditions: ["asthma"],
        healthAdvisoryAcknowledged: true,
        setupTier: "original",
      },
    });
    const challengeId = await ctx.db.insert("challenges", {
      userId,
      startDate: today,
      currentDay: 1,
      status: "active",
      visibility,
      daysTotal: 75,
    });
    await ctx.db.patch(userId, { currentChallengeId: challengeId });
    const habitDefinitionId = await ctx.db.insert("habitDefinitions", {
      challengeId,
      userId,
      name: `${name}'s habit`,
      blockType: "counter",
      target: 10,
      isHard: true,
      isActive: true,
      sortOrder: 0,
    });
    const activityId = await ctx.db.insert("activityFeed", {
      userId,
      type: "day_completed",
      challengeId,
      dayNumber: 1,
      message: "Completed Day 1 of 75!",
      createdAt: new Date().toISOString(),
    });
    return { userId, challengeId, habitDefinitionId, activityId, date: today };
  });
}

/** The owner, their accepted friend, and someone with no connection to them. */
async function cast(visibility: Visibility) {
  const t = convexTest(schema, modules);
  const owner = await addPerson(t, "owner", visibility);
  const friend = await addPerson(t, "friend");
  const stranger = await addPerson(t, "stranger");
  await t.run(async (ctx) => {
    await ctx.db.insert("friendships", {
      userId: friend.userId,
      friendId: owner.userId,
      status: "accepted",
      createdAt: "2026-06-01",
    });
  });
  return {
    t,
    owner,
    friend,
    stranger,
    as: {
      owner: t.withIdentity({ subject: "clerk_owner" }),
      friend: t.withIdentity({ subject: "clerk_friend" }),
      stranger: t.withIdentity({ subject: "clerk_stranger" }),
      "signed out": t,
    },
  };
}

async function addPhoto(t: T, person: Awaited<ReturnType<typeof addPerson>>) {
  return await t.run(async (ctx) => {
    const photo = await ctx.storage.store(new Blob(["photo"]));
    const thumb = await ctx.storage.store(new Blob(["thumb"]));
    await ctx.db.insert("dailyLogs", {
      challengeId: person.challengeId,
      userId: person.userId,
      dayNumber: 1,
      date: person.date,
      outdoorWorkoutCompleted: false,
      dietFollowed: false,
      noAlcohol: false,
      waterIntakeOz: 0,
      readingMinutes: 0,
      progressPhotoId: photo,
      progressPhotoThumbId: thumb,
      photoAttachedFresh: true,
      allRequirementsMet: false,
    });
    return { photo, thumb };
  });
}

const EVERYONE_ELSE = ["friend", "stranger", "signed out"] as const;
const VISIBILITIES = ["private", "friends", "public"] as const;

describe.each(VISIBILITIES)("a %s challenge's raw records", (visibility) => {
  test("are readable by their owner", async () => {
    const { t, owner, as } = await cast(visibility);
    await addPhoto(t, owner);
    const { userId, challengeId, date } = owner;
    const q = as.owner;

    expect((await q.query(api.challenges.getChallenge, { challengeId }))?._id).toBe(challengeId);
    expect((await q.query(api.challenges.getActiveChallenge, { userId }))?._id).toBe(challengeId);
    expect(await q.query(api.challenges.getUserChallenges, { userId })).toHaveLength(1);
    expect(await q.query(api.challenges.getDayCompletionMap, { challengeId })).toEqual({ 1: false });
    expect(await q.query(api.challenges.getEditableWindow, { challengeId, userTimezone: TZ })).toEqual([1]);
    expect(await q.query(api.dailyLogs.getChallengeLogs, { challengeId })).toHaveLength(1);
    expect(await q.query(api.dailyLogs.getDailyLog, { challengeId, dayNumber: 1 })).not.toBeNull();
    expect(await q.query(api.dailyLogs.getDailyLogByDate, { userId, date })).not.toBeNull();
    expect(await q.query(api.habitDefinitions.getHabitDefinitions, { challengeId })).toHaveLength(1);
    expect(await q.query(api.habitDefinitions.getActiveHabitDefinitions, { challengeId })).toHaveLength(1);
    expect((await q.query(api.users.getUserById, { userId }))?._id).toBe(userId);
    expect((await q.query(api.users.getUser, { clerkId: "clerk_owner" }))?._id).toBe(userId);
  });

  test.each(EVERYONE_ELSE)("look missing to %s", async (who) => {
    const { t, owner, as } = await cast(visibility);
    await addPhoto(t, owner);
    await as.owner.mutation(api.habitEntries.updateCounterEntry, {
      ...habitArgs(owner),
      value: 10,
    });
    const { userId, challengeId, date } = owner;
    const q = as[who];

    expect(await q.query(api.challenges.getChallenge, { challengeId })).toBeNull();
    expect(await q.query(api.challenges.getActiveChallenge, { userId })).toBeNull();
    expect(await q.query(api.challenges.getUserChallenges, { userId })).toEqual([]);
    expect(await q.query(api.challenges.getDayCompletionMap, { challengeId })).toEqual({});
    expect(await q.query(api.challenges.getEditableWindow, { challengeId, userTimezone: TZ })).toEqual([]);
    expect((await q.query(api.challenges.getLifetimeStats, { userId })).currentStreak).toBe(0);
    expect(await q.query(api.dailyLogs.getChallengeLogs, { challengeId })).toEqual([]);
    expect(await q.query(api.dailyLogs.getDailyLog, { challengeId, dayNumber: 1 })).toBeNull();
    expect(await q.query(api.dailyLogs.getDailyLogByDate, { userId, date })).toBeNull();
    expect(await q.query(api.habitDefinitions.getHabitDefinitions, { challengeId })).toEqual([]);
    expect(await q.query(api.habitDefinitions.getActiveHabitDefinitions, { challengeId })).toEqual([]);
    expect(await q.query(api.habitEntries.getEntriesForDay, { challengeId, dayNumber: 1 })).toEqual([]);
    expect(await q.query(api.habitEntries.getAllEntriesForChallenge, { challengeId })).toEqual([]);
    expect(await q.query(api.habitEntries.checkDayComplete, { challengeId, dayNumber: 1 })).toBe(false);
    expect(await q.query(api.users.getUserById, { userId })).toBeNull();
    expect(await q.query(api.users.getUser, { clerkId: "clerk_owner" })).toBeNull();
  });
});

function habitArgs(person: Awaited<ReturnType<typeof addPerson>>) {
  return {
    habitDefinitionId: person.habitDefinitionId,
    challengeId: person.challengeId,
    userId: person.userId,
    dayNumber: 1,
    date: person.date,
    userTimezone: TZ,
  };
}

describe("progress photos", () => {
  test.each(VISIBILITIES)("on a %s challenge are linked only for their owner", async (visibility) => {
    const { t, owner, as } = await cast(visibility);
    const { photo, thumb } = await addPhoto(t, owner);
    const { challengeId } = owner;

    const mine = await as.owner.query(api.dailyLogs.getProgressPhotos, { challengeId });
    expect(mine).toHaveLength(1);
    expect(mine[0].url).toContain("https://");
    for (const storageId of [photo, thumb]) {
      expect(await as.owner.query(api.dailyLogs.getProgressPhotoUrl, { storageId })).toContain("https://");
    }

    for (const who of EVERYONE_ELSE) {
      expect(await as[who].query(api.dailyLogs.getProgressPhotos, { challengeId })).toEqual([]);
      for (const storageId of [photo, thumb]) {
        expect(await as[who].query(api.dailyLogs.getProgressPhotoUrl, { storageId })).toBeNull();
      }
    }
  });

  test("cannot be claimed by putting someone else's photo on your own log", async () => {
    const { t, owner, stranger, as } = await cast("private");
    const { photo, thumb } = await addPhoto(t, owner);
    const log = {
      challengeId: stranger.challengeId,
      userId: stranger.userId,
      dayNumber: 1,
      date: stranger.date,
    };

    for (const storageId of [photo, thumb]) {
      for (const field of ["progressPhotoId", "progressPhotoThumbId"]) {
        await expect(
          as.stranger.mutation(api.dailyLogs.createOrUpdateDailyLog, {
            ...log,
            [field]: storageId,
          }),
        ).rejects.toThrow("Photo not found");
      }
    }
    expect(
      await as.stranger.query(api.dailyLogs.getProgressPhotos, { challengeId: stranger.challengeId }),
    ).toEqual([]);
  });

  test("copied onto someone else's log before this was checked are linked for nobody", async () => {
    // Two people's logs name the same file, and nothing says whose it was first.
    const { t, owner, stranger, as } = await cast("private");
    const { photo, thumb } = await addPhoto(t, owner);
    const copy = await addPhoto(t, stranger);
    await t.run(async (ctx) => {
      const log = (await ctx.db.query("dailyLogs").collect()).find(
        (row) => row.progressPhotoId === copy.photo,
      )!;
      await ctx.db.patch(log._id, { progressPhotoId: photo, progressPhotoThumbId: thumb });
    });

    for (const [who, person] of [["stranger", stranger], ["owner", owner]] as const) {
      expect(
        await as[who].query(api.dailyLogs.getProgressPhotos, { challengeId: person.challengeId }),
      ).toEqual([]);
      for (const storageId of [photo, thumb]) {
        expect(await as[who].query(api.dailyLogs.getProgressPhotoUrl, { storageId })).toBeNull();
      }
    }
  });

  test("attached before this was checked get no link, even once their owner has moved on", async () => {
    const { t, owner, stranger, as } = await cast("private");
    const { photo, thumb } = await addPhoto(t, stranger);
    await t.run(async (ctx) => {
      const [log] = await ctx.db.query("dailyLogs").collect();
      await ctx.db.patch(log._id, { photoAttachedFresh: undefined });
    });
    // Saving the same photo again proves nothing new.
    await as.stranger.mutation(api.dailyLogs.createOrUpdateDailyLog, {
      challengeId: stranger.challengeId,
      userId: stranger.userId,
      dayNumber: 1,
      date: stranger.date,
      progressPhotoId: photo,
    });
    for (const storageId of [photo, thumb]) {
      expect(await as.stranger.query(api.dailyLogs.getProgressPhotoUrl, { storageId })).toBeNull();
    }
    expect(
      await as.stranger.query(api.dailyLogs.getProgressPhotos, { challengeId: stranger.challengeId }),
    ).toEqual([]);
    expect(owner.userId).not.toBe(stranger.userId);
  });

  test("replaced without a thumbnail don't keep the old one", async () => {
    const { t, owner, as } = await cast("private");
    await addPhoto(t, owner);
    const retake = await t.run((ctx) => ctx.storage.store(new Blob(["retake"])));
    await as.owner.mutation(api.dailyLogs.createOrUpdateDailyLog, {
      challengeId: owner.challengeId,
      userId: owner.userId,
      dayNumber: 1,
      date: owner.date,
      progressPhotoId: retake,
    });
    expect(
      await as.owner.query(api.dailyLogs.getProgressPhotos, { challengeId: owner.challengeId }),
    ).toMatchObject([{ storageId: retake, thumbUrl: null }]);
  });

  test("cannot be claimed after their owner replaces them", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { t, owner, stranger, as } = await cast("private");
      const { photo: replaced } = await addPhoto(t, owner);
      vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
      const retake = await t.run((ctx) => ctx.storage.store(new Blob(["retake"])));
      const save = (person: typeof owner, progressPhotoId: Id<"_storage">) => ({
        challengeId: person.challengeId,
        userId: person.userId,
        dayNumber: 1,
        date: person.date,
        progressPhotoId,
      });
      await as.owner.mutation(api.dailyLogs.createOrUpdateDailyLog, save(owner, retake));

      await expect(
        as.stranger.mutation(api.dailyLogs.createOrUpdateDailyLog, save(stranger, replaced)),
      ).rejects.toThrow("Photo not found");
    } finally {
      vi.useRealTimers();
    }
  });

  test("can be saved by their owner, and saved again", async () => {
    const { t, owner, as } = await cast("private");
    const photo = await t.run((ctx) => ctx.storage.store(new Blob(["photo"])));
    expect(await as.owner.mutation(api.dailyLogs.generateUploadUrl, {})).toContain("https://");
    for (let save = 0; save < 2; save++) {
      await as.owner.mutation(api.dailyLogs.createOrUpdateDailyLog, {
        challengeId: owner.challengeId,
        userId: owner.userId,
        dayNumber: 1,
        date: owner.date,
        progressPhotoId: photo,
      });
    }
    expect(
      await as.owner.query(api.dailyLogs.getProgressPhotos, { challengeId: owner.challengeId }),
    ).toHaveLength(1);
  });

  test("need sign-in to upload", async () => {
    const { t } = await cast("private");
    await expect(t.mutation(api.dailyLogs.generateUploadUrl, {})).rejects.toThrow("Not authenticated");
  });
});

/** Every change a signed-in client makes to a challenge, with the arguments it sends. */
function changesTo(target: Awaited<ReturnType<typeof addPerson>>) {
  const { challengeId, userId, date } = target;
  const day = { challengeId, userId, dayNumber: 1, date, userTimezone: TZ };
  return {
    advanceDay: [api.challenges.advanceDay, { challengeId }],
    failChallenge: [api.challenges.failChallenge, { challengeId, failedOnDay: 1 }],
    resetAndReOnboard: [api.challenges.resetAndReOnboard, { challengeId, failedOnDay: 1 }],
    resetKeepingSetup: [api.challenges.resetKeepingSetup, { challengeId, failedOnDay: 1, startDate: date }],
    updateVisibility: [api.challenges.updateVisibility, { challengeId, visibility: "public" }],
    updateChallengeDuration: [api.challenges.updateChallengeDuration, { challengeId, newDaysTotal: 100 }],
    convertToHabitTracker: [api.challenges.convertToHabitTracker, { challengeId }],
    setCurrentChallenge: [api.users.setCurrentChallenge, { challengeId }],
    createOrUpdateDailyLog: [api.dailyLogs.createOrUpdateDailyLog, { ...day, dietFollowed: true }],
    updateWaterIntake: [api.dailyLogs.updateWaterIntake, { ...day, waterIntakeOz: 64 }],
    quickLogWorkout: [api.dailyLogs.quickLogWorkout, { ...day, workoutNumber: 1 }],
    clearWorkout: [
      api.dailyLogs.clearWorkout,
      { challengeId, dayNumber: 1, workoutNumber: 1, userTimezone: TZ },
    ],
    toggleTaskEntry: [api.habitEntries.toggleTaskEntry, habitArgs(target)],
    updateCounterEntry: [api.habitEntries.updateCounterEntry, { ...habitArgs(target), value: 3 }],
  } as const;
}
type Change = keyof ReturnType<typeof changesTo>;
const CHANGES = Object.keys(
  changesTo({} as Awaited<ReturnType<typeof addPerson>>),
) as Change[];

async function personRows(t: T, userId: Id<"users">) {
  return await t.run(async (ctx) => {
    const own = async (
      table: "challenges" | "dailyLogs" | "habitEntries" | "habitDefinitions" | "activityFeed",
    ) => (await ctx.db.query(table).collect()).filter((row) => row.userId === userId);
    return {
      user: await ctx.db.get(userId),
      challenges: await own("challenges"),
      dailyLogs: await own("dailyLogs"),
      habitEntries: await own("habitEntries"),
      habitDefinitions: await own("habitDefinitions"),
      activityFeed: await own("activityFeed"),
    };
  });
}

describe.each(CHANGES)("%s", (change) => {
  test("works for the owner with the arguments clients send", async () => {
    const { owner, as } = await cast("private");
    const [mutation, args] = changesTo(owner)[change];
    await expect(as.owner.mutation(mutation, args as never)).resolves.not.toThrow();
  });

  test.each(EVERYONE_ELSE)("is refused for %s, even on a public challenge", async (who) => {
    const { t, owner, as } = await cast("public");
    const before = await personRows(t, owner.userId);
    const [mutation, args] = changesTo(owner)[change];

    await expect(as[who].mutation(mutation, args as never)).rejects.toThrow(
      who === "signed out" ? "Not authenticated" : "Challenge not found",
    );
    expect(await personRows(t, owner.userId)).toEqual(before);
  });
});

describe("ids that don't belong together", () => {
  test.each(["createOrUpdateDailyLog", "updateWaterIntake", "quickLogWorkout", "toggleTaskEntry", "updateCounterEntry"] as const)(
    "%s refuses someone else's userId on your own challenge",
    async (change) => {
      const { t, owner, stranger, as } = await cast("private");
      const before = await personRows(t, owner.userId);
      const [mutation, args] = changesTo(stranger)[change];
      await expect(
        as.stranger.mutation(mutation, { ...args, userId: owner.userId } as never),
      ).rejects.toThrow("Challenge not found");
      expect(await personRows(t, owner.userId)).toEqual(before);
    },
  );

  test.each(["toggleTaskEntry", "updateCounterEntry"] as const)(
    "%s refuses someone else's habit on your own challenge",
    async (change) => {
      const { t, owner, stranger, as } = await cast("private");
      await as.owner.mutation(api.habitEntries.toggleTaskEntry, habitArgs(owner));
      const before = await personRows(t, owner.userId);
      const [mutation, args] = changesTo(stranger)[change];
      await expect(
        as.stranger.mutation(mutation, {
          ...args,
          habitDefinitionId: owner.habitDefinitionId,
        } as never),
      ).rejects.toThrow("Habit not found");
      expect(await personRows(t, owner.userId)).toEqual(before);
    },
  );

  test("checking someone else's challenge status changes nothing and says it isn't there", async () => {
    const { t, owner, as } = await cast("public");
    // Overdue by more than the 7-day window, so a real check would fail it.
    await t.run((ctx) =>
      ctx.db.patch(owner.challengeId, { startDate: getDateForDay(owner.date, -20) }),
    );
    const before = await personRows(t, owner.userId);
    for (const who of EVERYONE_ELSE) {
      expect(
        await as[who].mutation(api.challenges.checkChallengeStatus, {
          challengeId: owner.challengeId,
          userTimezone: TZ,
        }),
      ).toEqual({ status: "not_found" });
    }
    expect(await personRows(t, owner.userId)).toEqual(before);

    expect(
      await as.owner.mutation(api.challenges.checkChallengeStatus, {
        challengeId: owner.challengeId,
        userTimezone: TZ,
      }),
    ).toMatchObject({ status: "failed" });
  });

  test("a current challenge that isn't yours adds nothing to your stats", async () => {
    // Older versions let anyone store another person's challenge id.
    const { t, owner, stranger, as } = await cast("public");
    await as.owner.mutation(api.habitEntries.toggleTaskEntry, habitArgs(owner));
    await t.run((ctx) =>
      ctx.db.patch(stranger.userId, { currentChallengeId: owner.challengeId }),
    );
    const stats = (who: "owner" | "stranger", userId: Id<"users">) =>
      as[who].query(api.challenges.getLifetimeStats, { userId });
    expect((await stats("owner", owner.userId)).currentStreak).toBe(1);
    expect((await stats("stranger", stranger.userId)).currentStreak).toBe(0);
  });
});

/**
 * Until ownership was checked, anyone could save a row that joined their own
 * account to someone else's challenge. Such rows may still exist, so the
 * challenge decides who a row belongs to, not the user id saved on it.
 */
describe("rows filed under the wrong person", () => {
  async function plantLog(
    t: T,
    challengeOf: Awaited<ReturnType<typeof addPerson>>,
    labelled: Awaited<ReturnType<typeof addPerson>>,
    date: string,
  ) {
    return await t.run((ctx) =>
      ctx.db.insert("dailyLogs", {
        challengeId: challengeOf.challengeId,
        userId: labelled.userId,
        dayNumber: 1,
        date,
        outdoorWorkoutCompleted: false,
        dietFollowed: false,
        noAlcohol: false,
        waterIntakeOz: 0,
        readingMinutes: 0,
        allRequirementsMet: false,
      }),
    );
  }

  test("a daily log in your challenge is yours, whoever's id is on it", async () => {
    const { t, owner, stranger, as } = await cast("private");
    await plantLog(t, owner, stranger, "2020-01-01");
    const photo = await t.run((ctx) => ctx.storage.store(new Blob(["photo"])));
    await as.owner.mutation(api.dailyLogs.createOrUpdateDailyLog, {
      challengeId: owner.challengeId,
      userId: owner.userId,
      dayNumber: 1,
      date: owner.date,
      dietFollowed: true,
      progressPhotoId: photo,
    });

    for (const date of ["2020-01-01", owner.date]) {
      expect(
        await as.stranger.query(api.dailyLogs.getDailyLogByDate, { userId: stranger.userId, date }),
      ).toBeNull();
    }
    expect(await as.stranger.query(api.dailyLogs.getProgressPhotoUrl, { storageId: photo })).toBeNull();
    expect(await as.owner.query(api.dailyLogs.getProgressPhotoUrl, { storageId: photo })).toContain("https://");
    expect(
      await as.owner.query(api.dailyLogs.getDailyLogByDate, { userId: owner.userId, date: owner.date }),
    ).toMatchObject({ userId: owner.userId, dietFollowed: true });
  });

  test("a wrongly labelled log is not readable even before its owner touches it", async () => {
    const { t, owner, stranger, as } = await cast("private");
    await plantLog(t, owner, stranger, stranger.date);
    expect(
      await as.stranger.query(api.dailyLogs.getDailyLogByDate, {
        userId: stranger.userId,
        date: stranger.date,
      }),
    ).toBeNull();
  });

  test.each(["updateWaterIntake", "quickLogWorkout", "clearWorkout", "reconcileMissedDays"] as const)(
    "%s takes a wrongly labelled log back",
    async (change) => {
      const { t, owner, stranger, as } = await cast("private");
      const logId = await plantLog(t, owner, stranger, "2020-01-01");
      if (change === "reconcileMissedDays") {
        await t.run(async (ctx) => {
          await ctx.db.patch(owner.challengeId, { startDate: getDateForDay(owner.date, 0) });
          await ctx.db.delete(owner.habitDefinitionId);
        });
        await as.owner.mutation(api.challenges.reconcileMissedDays, {
          challengeId: owner.challengeId,
          missedDays: [1],
          mode: "hard",
          userTimezone: TZ,
        });
      } else {
        const [mutation, args] = changesTo(owner)[change];
        await as.owner.mutation(mutation, args as never);
      }
      const log = await t.run((ctx) => ctx.db.get(logId));
      expect(log?.userId).toBe(owner.userId);
      expect(log?.date).not.toBe("2020-01-01");
    },
  );

  test("a log elsewhere with your id on it doesn't break your own day", async () => {
    const { t, owner, friend, stranger, as } = await cast("friends");
    await addPhoto(t, owner);
    await plantLog(t, stranger, owner, owner.date);
    await t.run((ctx) => ctx.db.delete(owner.habitDefinitionId));

    expect(
      await as.owner.query(api.dailyLogs.getDailyLogByDate, { userId: owner.userId, date: owner.date }),
    ).toMatchObject({ challengeId: owner.challengeId });
    expect((await as.owner.query(api.todayPulse.getTodayPulse, {})).youCompleteToday).toBe(false);
    expect((await as.friend.query(api.todayPulse.getTodayPulse, {})).friends).toHaveLength(1);
    expect(friend.userId).not.toBe(owner.userId);
    expect(
      await t.query(internal.reminders.isDayAlreadyComplete, {
        userId: owner.userId,
        localDate: owner.date,
      }),
    ).toBe(false);
  });

  async function plantEntry(
    t: T,
    habitOf: Awaited<ReturnType<typeof addPerson>>,
    challengeOf: Awaited<ReturnType<typeof addPerson>>,
  ) {
    await t.run((ctx) =>
      ctx.db.insert("habitEntries", {
        habitDefinitionId: habitOf.habitDefinitionId,
        challengeId: challengeOf.challengeId,
        userId: challengeOf.userId,
        dayNumber: 1,
        date: "2020-01-01",
        value: 7,
        completed: true,
      }),
    );
  }

  test("someone else's habit never shows up among your entries", async () => {
    const { t, owner, stranger, as } = await cast("private");
    await plantEntry(t, owner, stranger);
    const { challengeId } = stranger;
    expect(await as.stranger.query(api.habitEntries.getAllEntriesForChallenge, { challengeId })).toEqual([]);
    expect(await as.stranger.query(api.habitEntries.getEntriesForDay, { challengeId, dayNumber: 1 })).toEqual([]);
  });

  test.each(["toggleTaskEntry", "updateCounterEntry", "reconcileMissedDays"] as const)(
    "%s brings your habit's entry back to your challenge",
    async (change) => {
      const { t, owner, stranger, as } = await cast("private");
      await plantEntry(t, owner, stranger);
      if (change === "reconcileMissedDays") {
        await t.run((ctx) =>
          ctx.db.patch(owner.challengeId, { startDate: getDateForDay(owner.date, 0) }),
        );
        await as.owner.mutation(api.challenges.reconcileMissedDays, {
          challengeId: owner.challengeId,
          missedDays: [1],
          mode: "hard",
          userTimezone: TZ,
        });
      } else {
        const [mutation, args] = changesTo(owner)[change];
        await as.owner.mutation(mutation, {
          ...args,
          ...(change === "updateCounterEntry" && { value: 12 }),
        } as never);
      }

      expect(
        await as.owner.query(api.habitEntries.checkDayComplete, {
          challengeId: owner.challengeId,
          dayNumber: 1,
        }),
      ).toBe(true);
      const [entry] = await as.owner.query(api.habitEntries.getAllEntriesForChallenge, {
        challengeId: owner.challengeId,
      });
      expect(entry.userId).toBe(owner.userId);
      expect(entry.date).not.toBe("2020-01-01");
    },
  );
});

describe("rows planted before ownership was checked", () => {
  const line = (
    labelled: { userId: Id<"users"> },
    challengeOf: { challengeId: Id<"challenges"> },
  ) => ({
    userId: labelled.userId,
    type: "day_completed" as const,
    challengeId: challengeOf.challengeId,
    dayNumber: 1,
    message: "Completed Day 1 of 75!",
    createdAt: new Date().toISOString(),
  });

  test("a feed line joining two people reaches neither one's friends", async () => {
    const { t, owner, stranger, as } = await cast("private");
    const activityId = await t.run(async (ctx) => {
      await ctx.db.patch(stranger.challengeId, { visibility: "public" });
      return await ctx.db.insert("activityFeed", line(owner, stranger));
    });
    await t.run(async (ctx) => {
      // Shared with friends, so only the planted line is in question.
      await ctx.db.patch(owner.challengeId, { visibility: "friends" });
      await ctx.db.delete(owner.activityId);
    });

    expect(await as.friend.query(api.feed.getFriendsFeed, {})).toEqual([]);
    expect(await as.owner.query(api.feed.getPersonalFeed, {})).toEqual([]);
    const { rows } = await as.friend.query(api.leaderboard.getFriendsLeaderboard, {});
    expect(rows.find((row) => row.user._id === owner.userId)?.daysThisWeek).toBe(0);
    await expect(
      as.friend.mutation(api.reactions.toggleReaction, { activityId, emoji: "👏" }),
    ).rejects.toThrow("Activity not found");
  });

  test("repeated feed lines don't stop their owner finishing or backfilling a day", async () => {
    const { t, owner, as } = await cast("private");
    await t.run(async (ctx) => {
      await ctx.db.insert("activityFeed", line(owner, owner));
      await ctx.db.patch(owner.challengeId, { startDate: getDateForDay(owner.date, 0) });
    });
    const { challengeId } = owner;
    await as.owner.mutation(api.challenges.reconcileMissedDays, {
      challengeId,
      missedDays: [1],
      mode: "hard",
      userTimezone: TZ,
    });
    await as.owner.mutation(api.habitEntries.markDayComplete, { challengeId, dayNumber: 1 });
    expect(await as.owner.query(api.habitEntries.checkDayComplete, { challengeId, dayNumber: 1 })).toBe(true);
  });

  test("a current challenge that isn't yours doesn't get in the way or show its status", async () => {
    const { t, owner, stranger, as } = await cast("private");
    await t.run(async (ctx) => {
      await ctx.db.patch(stranger.userId, { currentChallengeId: owner.challengeId });
      await ctx.db.patch(stranger.challengeId, { status: "completed" });
    });
    const { challengeId } = stranger;
    const pointAtOwner = () =>
      t.run(async (ctx) => {
        await ctx.db.patch(stranger.userId, { currentChallengeId: owner.challengeId });
        await ctx.db.patch(stranger.challengeId, { status: "completed" });
      });
    await as.stranger.mutation(api.challenges.updateChallengeDuration, { challengeId, newDaysTotal: 100 });
    await pointAtOwner();
    await as.stranger.mutation(api.challenges.convertToHabitTracker, { challengeId });
    await pointAtOwner();
    await as.stranger.mutation(api.onboarding.completeOnboarding, {
      displayName: "stranger",
      timezone: TZ,
      healthAdvisoryAcknowledged: true,
      setupTier: "added",
      startDate: stranger.date,
      visibility: "private",
      daysTotal: 75,
      habits: [],
    });
  });
});

describe("the day plan", () => {
  const hours = { workStart: null, workEnd: null, windDownAt: "22:00" };

  test("refuses blocks for someone else's habit", async () => {
    const { t, owner, stranger, as } = await cast("public");
    const block = {
      habitDefinitionId: owner.habitDefinitionId,
      kind: "habit" as const,
      startMin: 600,
      durationMin: 30,
      reminderEnabled: true,
    };
    await expect(
      as.stranger.mutation(api.dayPlans.addBlock, { date: stranger.date, ...hours, block }),
    ).rejects.toThrow("Habit not found");
    await expect(
      as.stranger.mutation(api.dayPlans.replacePlannedBlocks, {
        date: stranger.date,
        ...hours,
        blocks: [block],
      }),
    ).rejects.toThrow("Habit not found");
    expect(await t.run((ctx) => ctx.db.query("planBlocks").collect())).toEqual([]);

    await as.owner.mutation(api.dayPlans.addBlock, { date: owner.date, ...hours, block });
    expect(await t.run((ctx) => ctx.db.query("planBlocks").collect())).toHaveLength(1);
  });

  test("sends no reminder for a saved block that names someone else's habit", async () => {
    const { t, owner, stranger } = await cast("public");
    await t.run(async (ctx) => {
      for (const person of [owner, stranger]) {
        await ctx.db.patch(person.userId, {
          preferences: {
            timezone: TZ,
            waterUnit: "oz",
            workSchedule: {
              defaultStart: "09:00",
              defaultEnd: "17:00",
              windDownAt: "22:00",
              workdays: [1],
            },
          },
        });
        const dayPlanId = await ctx.db.insert("dayPlans", {
          userId: person.userId,
          challengeId: person.challengeId,
          date: person.date,
          ...hours,
        });
        await ctx.db.insert("planBlocks", {
          userId: person.userId,
          dayPlanId,
          date: person.date,
          habitDefinitionId: owner.habitDefinitionId,
          kind: "habit",
          startMin: parseHHmm(getLocalHHmm(TZ, new Date()))!,
          durationMin: 30,
          reminderEnabled: true,
        });
      }
    });
    // An entry someone else saved for the owner's habit doesn't mark it done.
    await t.run((ctx) =>
      ctx.db.insert("habitEntries", {
        habitDefinitionId: owner.habitDefinitionId,
        challengeId: stranger.challengeId,
        userId: stranger.userId,
        dayNumber: 1,
        date: owner.date,
        completed: true,
      }),
    );
    const due = await t.query(internal.planReminders.findDueBlockReminders, {});
    expect(due.map((d) => d.userId)).toEqual([owner.userId]);
  });
});

describe("the public feed", () => {
  test.each(VISIBILITIES)("is empty for everyone, with a %s challenge", async (visibility) => {
    const { as } = await cast(visibility);
    for (const who of ["owner", ...EVERYONE_ELSE] as const) {
      expect(await as[who].query(api.feed.getPublicFeed, {})).toEqual([]);
    }
  });
});

describe("what friends see", () => {
  test("no start date when the owner hides their day number", async () => {
    const { t, owner, as } = await cast("friends");
    const shown = async () =>
      (await as.friend.query(api.feed.getFriendProgress, {}))[0]?.challenge;
    expect(await shown()).toMatchObject({ currentDay: 1, startDate: owner.date });

    await t.run((ctx) =>
      ctx.db.patch(owner.userId, {
        preferences: {
          timezone: TZ,
          waterUnit: "oz",
          sharing: { showStreak: true, showDayNumber: false, showCompletionStatus: true },
        },
      }),
    );
    expect(await shown()).toMatchObject({ currentDay: null, startDate: "" });
  });

  const names = (rows: Array<{ user: { displayName: string } | null } | null>) =>
    rows.map((row) => row?.user?.displayName);

  test.each([
    ["private", []],
    ["friends", ["owner"]],
    ["public", ["owner"]],
  ] as const)("a friend's %s challenge", async (visibility, seen) => {
    const { as } = await cast(visibility);
    expect(names(await as.friend.query(api.feed.getFriendProgress, {}))).toEqual(seen);
    expect(names(await as.friend.query(api.feed.getFriendsFeed, {}))).toEqual(seen);
    expect(names((await as.friend.query(api.todayPulse.getTodayPulse, {})).friends)).toEqual(seen);

    for (const who of ["stranger", "signed out"] as const) {
      expect(await as[who].query(api.feed.getFriendProgress, {})).toEqual([]);
      expect(await as[who].query(api.feed.getFriendsFeed, {})).toEqual([]);
      expect((await as[who].query(api.todayPulse.getTodayPulse, {})).friends).toEqual([]);
    }
  });
});

type Switch = "showStreak" | "showDayNumber" | "showCompletionStatus" | "showHabits";

describe("sharing choices", () => {
  /** An owner who finished a habit today, with one feed line of every kind. */
  async function sharing(visibility: Visibility = "friends") {
    const seeded = await cast(visibility);
    const { t, owner, friend, as } = seeded;
    const lines = await t.run(async (ctx) => {
      await ctx.db.patch(owner.habitDefinitionId, { category: "fitness" });
      const line = {
        userId: owner.userId,
        challengeId: owner.challengeId,
        createdAt: new Date().toISOString(),
      };
      const add = (type: "challenge_started" | "milestone" | "challenge_failed" | "challenge_completed", message: string, dayNumber?: number) =>
        ctx.db.insert("activityFeed", { ...line, type, message, dayNumber });
      return {
        day_completed: owner.activityId,
        challenge_started: await add("challenge_started", "Started a 75-day challenge!"),
        milestone: await add("milestone", "Reached Day 7 of 75!", 7),
        challenge_failed: await add("challenge_failed", "Challenge ended on Day 9.", 9),
        challenge_completed: await add("challenge_completed", "Completed the 75-day challenge!", 75),
      };
    });
    await t.run((ctx) =>
      ctx.db.insert("feedReactions", {
        activityId: owner.activityId,
        userId: owner.userId,
        emoji: "🔥",
        createdAt: owner.date,
      }),
    );
    for (const [who, person] of [["owner", owner], ["friend", friend]] as const) {
      await as[who].mutation(api.habitEntries.updateCounterEntry, {
        habitDefinitionId: person.habitDefinitionId,
        challengeId: person.challengeId,
        userId: person.userId,
        dayNumber: 1,
        date: person.date,
        value: 10,
        userTimezone: TZ,
      });
    }
    return {
      ...seeded,
      lines,
      turnOff: async (person: { userId: Id<"users"> }, ...off: Switch[]) => {
        const shown = (name: Switch) => !off.includes(name);
        await t.run((ctx) =>
          ctx.db.patch(person.userId, {
            preferences: {
              timezone: TZ,
              waterUnit: "oz",
              sharing: {
                showStreak: shown("showStreak"),
                showDayNumber: shown("showDayNumber"),
                showCompletionStatus: shown("showCompletionStatus"),
                showHabits: shown("showHabits"),
              },
            },
          }),
        );
      },
      friendSees: async () => {
        const feed = await as.friend.query(api.feed.getFriendsFeed, {});
        const board = (await as.friend.query(api.leaderboard.getFriendsLeaderboard, {})).rows;
        return {
          card: (await as.friend.query(api.feed.getFriendProgress, {}))[0],
          feed,
          types: feed.map((line) => line.type).sort(),
          board,
          row: board.find((row) => row.user._id === owner.userId),
          pulse: await as.friend.query(api.todayPulse.getTodayPulse, {}),
          reactions: await as.friend.query(api.reactions.getReactionsForActivities, {
            activityIds: Object.values(lines),
          }),
        };
      },
    };
  }

  test("share everything until one is turned off", async () => {
    const { friendSees, owner } = await sharing();
    const seen = await friendSees();
    expect(seen.card).toMatchObject({ coStreak: 1, todayComplete: true });
    expect(seen.types).toEqual([
      "challenge_completed",
      "challenge_failed",
      "challenge_started",
      "day_completed",
      "milestone",
    ]);
    expect(seen.feed.find((line) => line.type === "day_completed")).toMatchObject({
      dayNumber: 1,
      challengeId: owner.challengeId,
      message: "Completed Day 1 of 75!",
    });
    expect(seen.row).toMatchObject({ daysThisWeek: 1, currentDay: 1 });
    expect(seen.pulse.categories).toMatchObject([{ category: "fitness", completed: 1 }]);
  });

  test.each([
    ["a private challenge", "private", []],
    ["completion turned off", "friends", ["showCompletionStatus"]],
  ] as const)("%s takes the whole leaderboard row away, before ranking", async (_, visibility, off) => {
    const { owner, turnOff, friendSees, as } = await sharing(visibility);
    await turnOff(owner, ...off);
    const { board, card } = await friendSees();
    expect(board.map((row) => row.isSelf)).toEqual([true]);
    expect(JSON.stringify(board)).not.toContain(owner.userId);
    expect(card?.coStreak ?? 0).toBe(0);

    const own = await as.owner.query(api.leaderboard.getFriendsLeaderboard, {});
    expect(own.rows.find((row) => row.isSelf)).toMatchObject({ daysThisWeek: 1, currentDay: 1 });
  });

  test("an ended private challenge stays private until there is a shared one", async () => {
    const { t, owner, friendSees } = await sharing("private");
    await t.run((ctx) => ctx.db.patch(owner.challengeId, { status: "failed" }));
    expect((await friendSees()).row).toBeUndefined();

    await t.run((ctx) =>
      ctx.db.insert("challenges", {
        userId: owner.userId,
        startDate: owner.date,
        currentDay: 1,
        status: "active",
        visibility: "friends",
      }),
    );
    // The days on the private one still don't count.
    expect((await friendSees()).row).toMatchObject({ daysThisWeek: 0 });
  });

  test("between challenges, the newest one decides", async () => {
    const { t, owner, friendSees } = await sharing("friends");
    await t.run(async (ctx) => {
      await ctx.db.patch(owner.challengeId, { status: "completed" });
      await ctx.db.insert("challenges", {
        userId: owner.userId,
        startDate: owner.date,
        currentDay: 1,
        status: "failed",
        visibility: "private",
      });
    });
    expect((await friendSees()).row).toBeUndefined();
  });

  test("today's log from an earlier private challenge stays out of the pulse", async () => {
    const { t, owner, friendSees } = await sharing("private");
    await t.run(async (ctx) => {
      await ctx.db.insert("dailyLogs", {
        challengeId: owner.challengeId,
        userId: owner.userId,
        dayNumber: 1,
        date: owner.date,
        outdoorWorkoutCompleted: true,
        dietFollowed: true,
        noAlcohol: true,
        waterIntakeOz: 128,
        readingMinutes: 20,
        allRequirementsMet: true,
      });
      await ctx.db.patch(owner.challengeId, { status: "failed" });
      await ctx.db.insert("challenges", {
        userId: owner.userId,
        startDate: owner.date,
        currentDay: 1,
        status: "active",
        visibility: "friends",
      });
    });
    expect((await friendSees()).pulse).toMatchObject({
      categories: [],
      totalFriendsWithChallenge: 1,
      friendsCompleteToday: 0,
      friends: [{ completedToday: false }],
    });
  });

  test("a backfilled day reaches friends in neither the feed nor its reactions", async () => {
    const { t, owner, lines, friendSees, as } = await sharing();
    await t.run((ctx) => ctx.db.patch(owner.activityId, { backfilled: true }));
    const seen = await friendSees();
    expect(seen.types).not.toContain("day_completed");
    expect(seen.reactions[lines.day_completed]).toEqual([]);
    expect(await as.owner.query(api.feed.getPersonalFeed, {})).toHaveLength(5);
  });

  test("the order of leaderboard rows doesn't give a hidden day number away", async () => {
    const { t, owner, friend, turnOff, friendSees, as } = await sharing();
    await t.run((ctx) => ctx.db.patch(owner.challengeId, { currentDay: 40 }));
    const order = async () => (await friendSees()).board.map((row) => row.isSelf);
    expect(await order()).toEqual([false, true]);
    await turnOff(owner, "showDayNumber");
    expect(await order()).toEqual([true, false]);

    // The viewer's own choices hide nothing from the viewer.
    await turnOff(owner);
    await turnOff(friend, "showDayNumber", "showCompletionStatus");
    expect((await friendSees()).row).toMatchObject({ currentDay: 40, daysThisWeek: 1 });
    expect((await as.friend.query(api.leaderboard.getFriendsLeaderboard, {})).rows).toHaveLength(2);
  });

  test("a backfilled day counts on the leaderboard for its owner only", async () => {
    const { t, owner, friendSees, as } = await sharing();
    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const addDay = (createdAt: string, backfilled?: boolean) =>
      t.run((ctx) =>
        ctx.db.insert("activityFeed", {
          userId: owner.userId,
          challengeId: owner.challengeId,
          type: "day_completed",
          message: "Completed a day",
          createdAt,
          backfilled,
        }),
      );
    // Today was finished for real, so backfilling another day today changes nothing.
    await addDay(new Date().toISOString(), true);
    await addDay(daysAgo(2), true);
    await addDay(daysAgo(9), true);
    await addDay(daysAgo(10));

    expect((await friendSees()).row).toMatchObject({ daysThisWeek: 1, daysLastWeek: 1 });
    const own = await as.owner.query(api.leaderboard.getFriendsLeaderboard, {});
    expect(own.rows.find((row) => row.isSelf)).toMatchObject({ daysThisWeek: 2, daysLastWeek: 2 });
  });

  /** Days 2 and 3 of someone's challenge, yesterday and the day before, with their feed lines. */
  async function addEarlierDays(t: T, person: Awaited<ReturnType<typeof addPerson>>) {
    return await t.run(async (ctx) => {
      const lines = [];
      for (const dayNumber of [2, 3]) {
        const day = { userId: person.userId, challengeId: person.challengeId, dayNumber };
        const date = daysBefore(person.date, dayNumber - 1);
        await ctx.db.insert("habitEntries", {
          ...day,
          habitDefinitionId: person.habitDefinitionId,
          date,
          completed: true,
        });
        lines.push(
          await ctx.db.insert("activityFeed", {
            ...day,
            type: "day_completed",
            message: `Completed Day ${dayNumber} of 75!`,
            createdAt: `${date}T12:00:00.000Z`,
          }),
        );
      }
      return lines;
    });
  }
  const daysBefore = (date: string, days: number) =>
    new Date(Date.parse(date) - days * 86_400_000).toISOString().split("T")[0];

  test.each(["owner", "friend"] as const)(
    "a day the %s backfilled ends the days in a row together",
    async (who) => {
      const { t, owner, friend, friendSees } = await sharing();
      const person = { owner, friend }[who];
      const lines = { owner: await addEarlierDays(t, owner), friend: await addEarlierDays(t, friend) };
      const yesterdays = lines[who][0];
      const card = async () => (await friendSees()).card;
      const addLine = (type: "day_completed" | "milestone", challengeId = person.challengeId, backfilled?: boolean) =>
        t.run((ctx) =>
          ctx.db.insert("activityFeed", {
            userId: person.userId,
            challengeId,
            dayNumber: 2,
            type,
            message: "Day 2",
            createdAt: `${person.date}T12:00:00.000Z`,
            backfilled,
          }),
        );
      const elsewhere = await t.run((ctx) =>
        ctx.db.insert("challenges", {
          userId: person.userId,
          startDate: person.date,
          currentDay: 2,
          status: "failed",
          visibility: "friends",
        }),
      );
      expect(await card()).toMatchObject({ coStreak: 3 });

      await t.run((ctx) => ctx.db.patch(yesterdays, { backfilled: true }));
      expect(await card()).toMatchObject({ coStreak: 1, todayComplete: true });
      await addLine("milestone");
      await addLine("day_completed", elsewhere);
      expect(await card(), "other lines about a day 2").toMatchObject({ coStreak: 1 });

      const live = await addLine("day_completed");
      expect(await card(), "finished before it was backfilled").toMatchObject({ coStreak: 3 });

      await t.run(async (ctx) => {
        await ctx.db.delete(live);
        await ctx.db.delete(yesterdays);
      });
      await addLine("day_completed", elsewhere, true);
      expect(await card(), "every backfill leaves a line, so none means it wasn't").toMatchObject({ coStreak: 3 });
    },
  );

  test.each(["habits", "daily logs"])(
    "backfilling a challenge kept in %s marks its days as backfilled",
    async (kind) => {
      const { t, owner, friend, friendSees, as } = await sharing();
      await addEarlierDays(t, friend);
      await t.run(async (ctx) => {
        await ctx.db.patch(owner.challengeId, { startDate: daysBefore(owner.date, 3) });
        if (kind === "habits") return;
        await ctx.db.delete(owner.habitDefinitionId);
        const log = {
          challengeId: owner.challengeId,
          userId: owner.userId,
          outdoorWorkoutCompleted: true,
          dietFollowed: true,
          noAlcohol: true,
          waterIntakeOz: 128,
          readingMinutes: 20,
        };
        await ctx.db.insert("dailyLogs", { ...log, dayNumber: 4, date: owner.date, allRequirementsMet: true });
        // Yesterday was half filled in at the time. Day 2 has no log at all.
        await ctx.db.insert("dailyLogs", {
          ...log,
          readingMinutes: 5,
          dayNumber: 3,
          date: daysBefore(owner.date, 1),
          allRequirementsMet: false,
        });
      });
      const { backfilledDays } = await as.owner.mutation(api.challenges.reconcileMissedDays, {
        challengeId: owner.challengeId,
        missedDays: [2, 3],
        mode: "all",
        userTimezone: TZ,
      });
      expect(backfilledDays).toEqual([2, 3]);
      const lines = await t.run((ctx) => ctx.db.query("activityFeed").collect());
      expect(
        lines.filter((line) => line.userId === owner.userId && line.backfilled).map((line) => line.dayNumber),
      ).toEqual([2, 3]);
      expect((await friendSees()).card).toMatchObject({ coStreak: 1 });
    },
  );

  test("only backfilling can finish a past day", async () => {
    const { t, owner, as } = await sharing();
    await t.run((ctx) => ctx.db.patch(owner.challengeId, { startDate: daysBefore(owner.date, 3) }));
    const day = {
      challengeId: owner.challengeId,
      userId: owner.userId,
      dayNumber: 3,
      date: daysBefore(owner.date, 1),
      userTimezone: TZ,
    };
    const habit = { ...day, habitDefinitionId: owner.habitDefinitionId };
    for (const attempt of [
      as.owner.mutation(api.habitEntries.toggleTaskEntry, habit),
      as.owner.mutation(api.habitEntries.updateCounterEntry, { ...habit, value: 10 }),
      as.owner.mutation(api.dailyLogs.createOrUpdateDailyLog, { ...day, readingMinutes: 20 }),
      as.owner.mutation(api.dailyLogs.quickLogWorkout, { ...day, workoutNumber: 1 }),
    ]) {
      await expect(attempt).rejects.toThrow(/no longer editable/);
    }
  });

  test("everything that can finish a day is known, so a new way to backfill can't go unmarked", () => {
    const finishes = /\b(completed|allRequirementsMet)(:(?!\s*(false|v\.))|\s*[,}])/;
    const sources = import.meta.glob("./**/*.ts", { query: "?raw", import: "default", eager: true });
    const writers = Object.entries(sources as Record<string, string>)
      .filter(([path]) => !/\.test\.ts$|_generated/.test(path))
      .flatMap(([path, source]) =>
        source
          .split(/^(?=(?:export )?(?:const|async function|function) \w+)/m)
          .filter((part) => /\.(insert|patch|replace)\(/.test(part) && finishes.test(part))
          .map((part) => `${path.slice(2, -3)}:${part.match(/(?:const|function) (\w+)/)?.[1]}`),
      )
      .sort();
    // A day counts with friends unless it's marked as backfilled. Before adding
    // to this list: if it can finish a past day, it has to mark the daily log or
    // write a backfilled feed line, as reconcileMissedDays does.
    expect(writers).toEqual([
      "challenges:backfillStandardHabitsIfEmpty", // Copies days already finished.
      "challenges:reconcileMissedDays", // Marks each day.
      // The rest refuse past days when the app sends its time zone, as it does.
      "dailyLogs:createOrUpdateDailyLog",
      "dailyLogs:quickLogWorkout",
      "habitEntries:toggleTaskEntry",
      "habitEntries:updateCounterEntry",
    ]);
  });

  test("a daily log says itself whether its day was backfilled", async () => {
    const { t, owner, friendSees } = await sharing();
    const logId = await t.run(async (ctx) => {
      await ctx.db.delete(owner.habitDefinitionId);
      await ctx.db.delete(owner.activityId);
      return await ctx.db.insert("dailyLogs", {
        challengeId: owner.challengeId,
        userId: owner.userId,
        dayNumber: 1,
        date: owner.date,
        outdoorWorkoutCompleted: true,
        dietFollowed: true,
        noAlcohol: true,
        waterIntakeOz: 128,
        readingMinutes: 20,
        allRequirementsMet: true,
      });
    });
    expect((await friendSees()).card).toMatchObject({ coStreak: 1 });
    await t.run((ctx) => ctx.db.patch(logId, { backfilled: true }));
    expect((await friendSees()).card).toMatchObject({ coStreak: 0, todayComplete: true });

    // If a date has several logs, the newest decides.
    await t.run(async (ctx) => {
      const log = await ctx.db.get(logId);
      if (!log) throw new Error("No log");
      const { _id, _creationTime, ...fields } = log;
      await ctx.db.insert("dailyLogs", { ...fields, backfilled: undefined, allRequirementsMet: false });
    });
    expect((await friendSees()).card).toMatchObject({ coStreak: 0, todayComplete: false });
  });

  test("saved settings that leave a choice out don't turn it back on", async () => {
    const { t, owner, turnOff, as } = await sharing();
    await turnOff(owner, "showStreak", "showHabits");
    const preferences = { timezone: TZ, waterUnit: "ml" as const };
    const saved = () =>
      t.run(async (ctx) => (await ctx.db.get(owner.userId))?.preferences);

    await as.owner.mutation(api.users.updateUser, { preferences });
    expect(await saved()).toMatchObject({
      waterUnit: "ml",
      sharing: { showStreak: false, showHabits: false },
    });
    // Versions from before "Show habits" send the other three.
    await as.owner.mutation(api.users.updateUser, {
      preferences: {
        ...preferences,
        sharing: { showStreak: true, showDayNumber: true, showCompletionStatus: true },
      },
    });
    expect(await saved()).toMatchObject({ sharing: { showStreak: true, showHabits: false } });
  });

  test("with completion off, no finished day reaches the feed, whatever the day choice", async () => {
    const { owner, lines, turnOff, friendSees } = await sharing();
    await turnOff(owner, "showCompletionStatus");
    const seen = await friendSees();
    expect(seen.types).not.toContain("day_completed");
    expect(seen.types).toHaveLength(4);
    expect(seen.reactions[lines.day_completed]).toEqual([]);
    expect(seen.card).toMatchObject({ coStreak: 0, todayComplete: null });
    expect(seen.pulse).toMatchObject({ friends: [], categories: [], totalFriendsWithChallenge: 0 });

    await turnOff(owner, "showCompletionStatus", "showDayNumber");
    expect((await friendSees()).feed).toEqual([]);
  });

  test("with the day number off, a feed line says only that a day was finished", async () => {
    const { t, owner, lines, turnOff, friendSees, as } = await sharing();
    const stored = () => t.run((ctx) => ctx.db.query("activityFeed").collect());
    const before = await stored();
    await turnOff(owner, "showDayNumber");
    const seen = await friendSees();
    // The whole line, so a field added later has to be decided on too.
    expect(seen.feed).toEqual([
      {
        _id: owner.activityId,
        userId: owner.userId,
        type: "day_completed",
        message: "Completed the day!",
        createdAt: before.find((line) => line._id === owner.activityId)?.createdAt,
        user: { displayName: "owner", avatarUrl: undefined },
      },
    ]);
    expect(Object.keys(seen.feed[0]).sort()).toEqual(
      ["_id", "createdAt", "message", "type", "user", "userId"],
    );
    expect(seen.row).toMatchObject({ currentDay: null, daysThisWeek: 1 });
    expect(seen.card?.challenge).toMatchObject({ currentDay: null, startDate: "" });
    // Days in a row together can equal the day number.
    expect(seen.card).toMatchObject({ coStreak: 0, todayComplete: true });

    // Reactions follow the feed: kept on the line shown, nothing for the rest.
    expect(seen.reactions[lines.day_completed]).toMatchObject([{ emoji: "🔥", count: 1 }]);
    for (const [type, activityId] of Object.entries(lines)) {
      if (type === "day_completed") continue;
      expect(seen.reactions[activityId], type).toEqual([]);
      await expect(
        as.friend.mutation(api.reactions.toggleReaction, { activityId, emoji: "👏" }),
        type,
      ).rejects.toThrow("Activity not found");
    }

    const own = await as.owner.query(api.leaderboard.getFriendsLeaderboard, {});
    expect(own.rows.find((row) => row.isSelf)).toMatchObject({ currentDay: 1 });

    // Nothing stored changes, and the owner still sees it all.
    expect(await stored()).toEqual(before);
    expect(await as.owner.query(api.feed.getPersonalFeed, {})).toHaveLength(5);
  });

  test("with the streak off, there are no days in a row together", async () => {
    const { owner, friend, turnOff, friendSees } = await sharing();
    await turnOff(friend, "showStreak", "showDayNumber", "showCompletionStatus");
    expect((await friendSees()).card, "the viewer's own choices don't matter").toMatchObject({ coStreak: 1 });
    await turnOff(owner, "showStreak");
    expect((await friendSees()).card).toMatchObject({ coStreak: 0, todayComplete: true });
  });

  test.each(["with habits", "without habits"])(
    "with habits off, a challenge %s adds to today's totals but no category",
    async (kind) => {
      const { t, owner, turnOff, friendSees } = await sharing();
      if (kind === "without habits") {
        await t.run(async (ctx) => {
          await ctx.db.delete(owner.habitDefinitionId);
          await ctx.db.insert("dailyLogs", {
            challengeId: owner.challengeId,
            userId: owner.userId,
            dayNumber: 1,
            date: owner.date,
            outdoorWorkoutCompleted: true,
            dietFollowed: true,
            noAlcohol: true,
            waterIntakeOz: 128,
            readingMinutes: 20,
            allRequirementsMet: true,
          });
        });
      }
      expect((await friendSees()).pulse.categories).not.toEqual([]);
      await turnOff(owner, "showHabits");
      const { pulse, card } = await friendSees();
      expect(pulse).toMatchObject({
        categories: [],
        totalFriendsWithChallenge: 1,
        friendsCompleteToday: 1,
        friends: [{ completedToday: true }],
      });
      expect(card?.habits).toBeNull();
    },
  );
});

describe("reactions", () => {
  const canReact = {
    private: ["owner"],
    friends: ["owner", "friend"],
    public: ["owner", "friend"],
  };

  test.each(VISIBILITIES)("on a %s challenge's activity follow who can see it", async (visibility) => {
    const { t, owner, as } = await cast(visibility);
    await t.run((ctx) =>
      ctx.db.insert("feedReactions", {
        activityId: owner.activityId,
        userId: owner.userId,
        emoji: "🔥",
        createdAt: owner.date,
      }),
    );
    for (const who of ["owner", ...EVERYONE_ELSE] as const) {
      const allowed = canReact[visibility].includes(who);
      const summary = await as[who].query(api.reactions.getReactionsForActivities, {
        activityIds: [owner.activityId],
      });
      expect(summary[owner.activityId] ?? [], who).toHaveLength(allowed ? 1 : 0);

      const react = as[who].mutation(api.reactions.toggleReaction, {
        activityId: owner.activityId,
        emoji: "👏",
      });
      if (allowed) {
        expect(await react, who).toEqual({ reacted: true });
        await as[who].mutation(api.reactions.toggleReaction, {
          activityId: owner.activityId,
          emoji: "👏",
        });
      } else {
        await expect(react, who).rejects.toThrow(
          who === "signed out" ? "Not authenticated" : "Activity not found",
        );
      }
    }
  });
});

describe("a block", () => {
  test("cannot be lifted by the person who is blocked", async () => {
    const { t, owner, friend, as } = await cast("public");
    await as.owner.mutation(api.friends.blockUser, { targetUserId: friend.userId });
    const blockId = await t.run(
      async (ctx) => (await ctx.db.query("friendships").collect())[0]._id,
    );

    await as.friend.mutation(api.friends.removeFriend, { friendId: owner.userId });
    await as.friend.mutation(api.friends.unblockUser, { targetUserId: owner.userId });
    await as.friend.mutation(api.friends.blockUser, { targetUserId: owner.userId });
    await as.friend.mutation(api.friends.unblockUser, { targetUserId: owner.userId });
    await expect(
      as.friend.mutation(api.friends.declineFriendRequest, { friendshipId: blockId }),
    ).rejects.toThrow("Friend request not found");

    expect(await as.friend.mutation(api.friends.sendFriendRequest, { toUserId: owner.userId })).toBeNull();
    expect(await as.friend.query(api.feed.getFriendProgress, {})).toEqual([]);

    await as.owner.mutation(api.friends.unblockUser, { targetUserId: friend.userId });
    expect(await as.friend.mutation(api.friends.sendFriendRequest, { toUserId: owner.userId })).not.toBeNull();
  });

  test("friends can still remove each other and decline requests", async () => {
    const { t, owner, as } = await cast("public");
    await as.friend.mutation(api.friends.removeFriend, { friendId: owner.userId });
    const requestId = await as.stranger.mutation(api.friends.sendFriendRequest, { toUserId: owner.userId });
    await expect(
      as.friend.mutation(api.friends.acceptFriendRequest, { friendshipId: requestId! }),
    ).rejects.toThrow("Friend request not found");
    await as.owner.mutation(api.friends.declineFriendRequest, { friendshipId: requestId! });
    expect(await t.run((ctx) => ctx.db.query("friendships").collect())).toEqual([]);
  });
});
