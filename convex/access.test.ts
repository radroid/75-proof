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
    // Only the planted line could count; the owner's own is on a private challenge.
    await t.run((ctx) => ctx.db.delete(owner.activityId));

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
