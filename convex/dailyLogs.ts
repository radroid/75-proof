import { v, ConvexError } from "convex/values";
import { mutation, query, MutationCtx, QueryCtx } from "./_generated/server";
import { Doc, Id } from "./_generated/dataModel";
import { getAuthenticatedUser, getAuthenticatedUserOrNull } from "./lib/auth";
import {
  dailyLogOn,
  ownChallenge,
  ownUser,
  refile,
  requireOwnChallenge,
} from "./lib/access";
import {
  getTodayInTimezone,
  computeDayNumber,
  getDateForDay,
  isDayEditable,
} from "./lib/dayCalculation";

const workoutValidator = v.object({
  type: v.union(
    v.literal("strength"),
    v.literal("cardio"),
    v.literal("yoga"),
    v.literal("sports"),
    v.literal("other")
  ),
  name: v.string(),
  durationMinutes: v.number(),
  isOutdoor: v.boolean(),
  notes: v.optional(v.string()),
  sourceDevice: v.optional(
    v.union(
      v.literal("manual"),
      v.literal("apple_health"),
      v.literal("oura"),
      v.literal("whoop")
    )
  ),
  externalId: v.optional(v.string()),
});

/** Validate that the given day is still within the edit window. Throws ConvexError if not. */
function validateEditWindow(
  challenge: Doc<"challenges">,
  dayNumber: number,
  userTimezone: string
) {
  const todayStr = getTodayInTimezone(userTimezone);
  const todayDayNumber = computeDayNumber(challenge.startDate, todayStr);

  if (!isDayEditable(dayNumber, todayDayNumber)) {
    throw new ConvexError({
      code: "EDIT_WINDOW_CLOSED",
      message: `Day ${dayNumber} is no longer editable. Only today's entries can be edited — past days go through the reconciliation dialog.`,
    });
  }
}

const PHOTO_ATTACH_WINDOW_MS = 60 * 60 * 1000;

/** Every log with this photo, as the photo itself or its thumbnail. */
async function logsWithPhoto(
  ctx: QueryCtx,
  storageId: Id<"_storage">,
): Promise<Doc<"dailyLogs">[]> {
  const asPhoto = await ctx.db
    .query("dailyLogs")
    .withIndex("by_progress_photo", (q) => q.eq("progressPhotoId", storageId))
    .collect();
  const asThumb = await ctx.db
    .query("dailyLogs")
    .withIndex("by_progress_photo_thumb", (q) =>
      q.eq("progressPhotoThumbId", storageId),
    )
    .collect();
  return [...asPhoto, ...asThumb];
}

/** Whether every one of these logs is in a challenge of this user's. */
async function allOwnLogs(
  ctx: QueryCtx,
  user: Doc<"users">,
  logs: Doc<"dailyLogs">[],
): Promise<boolean> {
  const challenges = await Promise.all(
    logs.map((log) => ctx.db.get(log.challengeId)),
  );
  return challenges.every((challenge) => challenge?.userId === user._id);
}

/**
 * A link to the photo, if the user can be shown to have uploaded it. Knowing a
 * storage id proves nothing: older versions gave them out and let anyone put
 * one on their own log.
 */
async function ownPhotoUrl(
  ctx: QueryCtx,
  user: Doc<"users">,
  storageId: Id<"_storage">,
): Promise<string | null> {
  const logs = await logsWithPhoto(ctx, storageId);
  return logs.some((log) => log.photoAttachedFresh) &&
    (await allOwnLogs(ctx, user, logs))
    ? await ctx.storage.getUrl(storageId)
    : null;
}

/**
 * Refuses a photo that may be someone else's: one on another person's log, or
 * a file that wasn't uploaded just now, such as a photo its owner has replaced.
 * Clients attach a photo as soon as it has uploaded.
 */
async function requireFreshUpload(
  ctx: MutationCtx,
  user: Doc<"users">,
  storageId: Id<"_storage">,
) {
  const file = await ctx.db.system.get(storageId);
  if (
    !file ||
    file._creationTime < Date.now() - PHOTO_ATTACH_WINDOW_MS ||
    !(await allOwnLogs(ctx, user, await logsWithPhoto(ctx, storageId)))
  ) {
    throw new Error("Photo not found");
  }
}

export const getDailyLog = query({
  args: {
    challengeId: v.id("challenges"),
    dayNumber: v.number(),
  },
  handler: async (ctx, args) => {
    if (!(await ownChallenge(ctx, args.challengeId))) return null;
    return await ctx.db
      .query("dailyLogs")
      .withIndex("by_challenge_day", (q) =>
        q.eq("challengeId", args.challengeId).eq("dayNumber", args.dayNumber)
      )
      .unique();
  },
});

export const getDailyLogByDate = query({
  args: {
    userId: v.id("users"),
    date: v.string(),
  },
  handler: async (ctx, args) => {
    const user = await ownUser(ctx, args.userId);
    return user ? await dailyLogOn(ctx, user._id, args.date) : null;
  },
});

export const getChallengeLogs = query({
  args: { challengeId: v.id("challenges") },
  handler: async (ctx, args) => {
    if (!(await ownChallenge(ctx, args.challengeId))) return [];
    return await ctx.db
      .query("dailyLogs")
      .withIndex("by_challenge", (q) => q.eq("challengeId", args.challengeId))
      .collect();
  },
});

export const createOrUpdateDailyLog = mutation({
  args: {
    challengeId: v.id("challenges"),
    userId: v.id("users"),
    dayNumber: v.number(),
    date: v.string(),
    userTimezone: v.optional(v.string()),
    workout1: v.optional(workoutValidator),
    workout2: v.optional(workoutValidator),
    dietFollowed: v.optional(v.boolean()),
    noAlcohol: v.optional(v.boolean()),
    waterIntakeOz: v.optional(v.number()),
    readingMinutes: v.optional(v.number()),
    progressPhotoId: v.optional(v.id("_storage")),
    progressPhotoThumbId: v.optional(v.id("_storage")),
  },
  handler: async (ctx, args) => {
    const { user, challenge } = await requireOwnChallenge(
      ctx,
      args.challengeId,
      args.userId,
    );
    if (args.userTimezone) {
      validateEditWindow(challenge, args.dayNumber, args.userTimezone);
    }

    const existingLog = await ctx.db
      .query("dailyLogs")
      .withIndex("by_challenge_day", (q) =>
        q.eq("challengeId", args.challengeId).eq("dayNumber", args.dayNumber)
      )
      .unique();

    const newPhotoId =
      args.progressPhotoId !== existingLog?.progressPhotoId
        ? args.progressPhotoId
        : undefined;
    const newThumbId =
      args.progressPhotoThumbId !== existingLog?.progressPhotoThumbId
        ? args.progressPhotoThumbId
        : undefined;
    if (newPhotoId) await requireFreshUpload(ctx, user, newPhotoId);
    if (newThumbId) await requireFreshUpload(ctx, user, newThumbId);

    // Calculate if outdoor workout is completed
    const workout1 = args.workout1 ?? existingLog?.workout1;
    const workout2 = args.workout2 ?? existingLog?.workout2;
    const outdoorWorkoutCompleted =
      (workout1?.isOutdoor ?? false) || (workout2?.isOutdoor ?? false);

    // Calculate if all requirements are met
    const dietFollowed = args.dietFollowed ?? existingLog?.dietFollowed ?? false;
    const noAlcohol = args.noAlcohol ?? existingLog?.noAlcohol ?? false;
    const waterIntakeOz = args.waterIntakeOz ?? existingLog?.waterIntakeOz ?? 0;
    const readingMinutes = args.readingMinutes ?? existingLog?.readingMinutes ?? 0;
    const progressPhotoId = newPhotoId ?? existingLog?.progressPhotoId;
    // A new photo never keeps the old one's thumbnail.
    const progressPhotoThumbId =
      newThumbId ?? (newPhotoId ? undefined : existingLog?.progressPhotoThumbId);
    const photoAttachedFresh = newPhotoId
      ? true
      : existingLog?.photoAttachedFresh;

    const workout1Complete =
      workout1 !== undefined && workout1.durationMinutes >= 45;
    const workout2Complete =
      workout2 !== undefined && workout2.durationMinutes >= 45;

    const allRequirementsMet =
      workout1Complete &&
      workout2Complete &&
      outdoorWorkoutCompleted &&
      dietFollowed &&
      noAlcohol &&
      waterIntakeOz >= 128 &&
      readingMinutes >= 20 &&
      progressPhotoId !== undefined;

    if (existingLog) {
      // Update existing log
      await ctx.db.patch(existingLog._id, {
        ...refile(existingLog, challenge, args.date),
        workout1: args.workout1 ?? existingLog.workout1,
        workout2: args.workout2 ?? existingLog.workout2,
        outdoorWorkoutCompleted,
        dietFollowed,
        noAlcohol,
        waterIntakeOz,
        readingMinutes,
        progressPhotoId,
        progressPhotoThumbId,
        photoAttachedFresh,
        allRequirementsMet,
        completedAt: allRequirementsMet ? new Date().toISOString() : undefined,
      });

      return existingLog._id;
    } else {
      // Create new log
      const logId = await ctx.db.insert("dailyLogs", {
        challengeId: args.challengeId,
        userId: challenge.userId,
        dayNumber: args.dayNumber,
        date: args.date,
        workout1: args.workout1,
        workout2: args.workout2,
        outdoorWorkoutCompleted,
        dietFollowed: args.dietFollowed ?? false,
        noAlcohol: args.noAlcohol ?? false,
        waterIntakeOz: args.waterIntakeOz ?? 0,
        readingMinutes: args.readingMinutes ?? 0,
        progressPhotoId,
        progressPhotoThumbId,
        photoAttachedFresh,
        allRequirementsMet,
        completedAt: allRequirementsMet ? new Date().toISOString() : undefined,
      });

      return logId;
    }
  },
});

export const markDayComplete = mutation({
  args: {
    challengeId: v.id("challenges"),
    dayNumber: v.number(),
  },
  handler: async (ctx, args) => {
    const { challenge } = await requireOwnChallenge(ctx, args.challengeId);

    const log = await ctx.db
      .query("dailyLogs")
      .withIndex("by_challenge_day", (q) =>
        q.eq("challengeId", args.challengeId).eq("dayNumber", args.dayNumber)
      )
      .unique();

    if (!log) {
      throw new Error("Daily log not found");
    }

    if (!log.allRequirementsMet) {
      throw new Error("Not all requirements are met for this day");
    }

    // Create activity feed entry describing the day, or just the day number
    // for endless habit trackers.
    const message = challenge.isHabitTracker
      ? `Completed Day ${args.dayNumber}!`
      : `Completed Day ${args.dayNumber} of ${challenge.daysTotal ?? 75}!`;
    await ctx.db.insert("activityFeed", {
      userId: challenge.userId,
      type: "day_completed",
      challengeId: args.challengeId,
      dayNumber: args.dayNumber,
      message,
      createdAt: new Date().toISOString(),
    });

    return log._id;
  },
});

export const updateWaterIntake = mutation({
  args: {
    challengeId: v.id("challenges"),
    userId: v.id("users"),
    dayNumber: v.number(),
    date: v.string(),
    waterIntakeOz: v.number(),
    userTimezone: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { challenge } = await requireOwnChallenge(
      ctx,
      args.challengeId,
      args.userId,
    );
    if (args.userTimezone) {
      validateEditWindow(challenge, args.dayNumber, args.userTimezone);
    }

    const existingLog = await ctx.db
      .query("dailyLogs")
      .withIndex("by_challenge_day", (q) =>
        q.eq("challengeId", args.challengeId).eq("dayNumber", args.dayNumber)
      )
      .unique();

    if (existingLog) {
      await ctx.db.patch(existingLog._id, {
        ...refile(existingLog, challenge, args.date),
        waterIntakeOz: args.waterIntakeOz,
      });
      return existingLog._id;
    } else {
      return await ctx.db.insert("dailyLogs", {
        challengeId: args.challengeId,
        userId: challenge.userId,
        dayNumber: args.dayNumber,
        date: args.date,
        waterIntakeOz: args.waterIntakeOz,
        outdoorWorkoutCompleted: false,
        dietFollowed: false,
        noAlcohol: false,
        readingMinutes: 0,
        allRequirementsMet: false,
      });
    }
  },
});

export const generateUploadUrl = mutation({
  args: {},
  handler: async (ctx) => {
    await getAuthenticatedUser(ctx);
    return await ctx.storage.generateUploadUrl();
  },
});

export const getProgressPhotoUrl = query({
  args: { storageId: v.id("_storage") },
  handler: async (ctx, args) => {
    const user = await getAuthenticatedUserOrNull(ctx);
    if (!user) return null;
    return await ownPhotoUrl(ctx, user, args.storageId);
  },
});

export const getProgressPhotos = query({
  args: { challengeId: v.id("challenges") },
  handler: async (ctx, args) => {
    const user = await getAuthenticatedUserOrNull(ctx);
    if (!user || !(await ownChallenge(ctx, args.challengeId))) return [];
    const logs = await ctx.db
      .query("dailyLogs")
      .withIndex("by_challenge", (q) => q.eq("challengeId", args.challengeId))
      .collect();

    const photosWithUrls = [];
    for (const log of logs) {
      if (log.progressPhotoId) {
        const url = await ownPhotoUrl(ctx, user, log.progressPhotoId);
        if (url) {
          const thumbUrl = log.progressPhotoThumbId
            ? await ownPhotoUrl(ctx, user, log.progressPhotoThumbId)
            : null;
          photosWithUrls.push({
            dayNumber: log.dayNumber,
            date: log.date,
            url,
            thumbUrl,
            storageId: log.progressPhotoId,
          });
        }
      }
    }
    return photosWithUrls.sort((a, b) => b.dayNumber - a.dayNumber);
  },
});

export const clearWorkout = mutation({
  args: {
    challengeId: v.id("challenges"),
    dayNumber: v.number(),
    workoutNumber: v.union(v.literal(1), v.literal(2)),
    userTimezone: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { challenge } = await requireOwnChallenge(ctx, args.challengeId);
    if (args.userTimezone) {
      validateEditWindow(challenge, args.dayNumber, args.userTimezone);
    }

    const existingLog = await ctx.db
      .query("dailyLogs")
      .withIndex("by_challenge_day", (q) =>
        q.eq("challengeId", args.challengeId).eq("dayNumber", args.dayNumber)
      )
      .unique();

    if (!existingLog) return;

    const workout1 = args.workoutNumber === 1 ? undefined : existingLog.workout1;
    const workout2 = args.workoutNumber === 2 ? undefined : existingLog.workout2;
    const outdoorWorkoutCompleted =
      (workout1?.isOutdoor ?? false) || (workout2?.isOutdoor ?? false);

    await ctx.db.patch(existingLog._id, {
      ...refile(
        existingLog,
        challenge,
        getDateForDay(challenge.startDate, args.dayNumber),
      ),
      ...(args.workoutNumber === 1 ? { workout1: undefined } : { workout2: undefined }),
      outdoorWorkoutCompleted,
      allRequirementsMet: false,
      completedAt: undefined,
    });

    return existingLog._id;
  },
});

export const quickLogWorkout = mutation({
  args: {
    challengeId: v.id("challenges"),
    userId: v.id("users"),
    dayNumber: v.number(),
    date: v.string(),
    workoutNumber: v.union(v.literal(1), v.literal(2)),
    userTimezone: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { challenge } = await requireOwnChallenge(
      ctx,
      args.challengeId,
      args.userId,
    );
    if (args.userTimezone) {
      validateEditWindow(challenge, args.dayNumber, args.userTimezone);
    }

    const existingLog = await ctx.db
      .query("dailyLogs")
      .withIndex("by_challenge_day", (q) =>
        q.eq("challengeId", args.challengeId).eq("dayNumber", args.dayNumber)
      )
      .unique();

    const workoutData = {
      type: "other" as const,
      name: args.workoutNumber === 2 ? "Outdoor Workout" : "Workout",
      durationMinutes: 45,
      isOutdoor: args.workoutNumber === 2,
    };

    const workoutField = args.workoutNumber === 1 ? "workout1" : "workout2";

    if (existingLog) {
      // Don't overwrite if workout already logged
      if (existingLog[workoutField]) {
        return existingLog._id;
      }

      const workout1 = workoutField === "workout1" ? workoutData : existingLog.workout1;
      const workout2 = workoutField === "workout2" ? workoutData : existingLog.workout2;
      const outdoorWorkoutCompleted =
        (workout1?.isOutdoor ?? false) || (workout2?.isOutdoor ?? false);

      const workout1Complete = workout1 !== undefined && workout1.durationMinutes >= 45;
      const workout2Complete = workout2 !== undefined && workout2.durationMinutes >= 45;

      const allRequirementsMet =
        workout1Complete &&
        workout2Complete &&
        outdoorWorkoutCompleted &&
        existingLog.dietFollowed &&
        existingLog.noAlcohol &&
        existingLog.waterIntakeOz >= 128 &&
        existingLog.readingMinutes >= 20 &&
        existingLog.progressPhotoId !== undefined;

      await ctx.db.patch(existingLog._id, {
        ...refile(existingLog, challenge, args.date),
        [workoutField]: workoutData,
        outdoorWorkoutCompleted,
        allRequirementsMet,
        completedAt: allRequirementsMet ? new Date().toISOString() : undefined,
      });
      return existingLog._id;
    } else {
      return await ctx.db.insert("dailyLogs", {
        challengeId: args.challengeId,
        userId: challenge.userId,
        dayNumber: args.dayNumber,
        date: args.date,
        [workoutField]: workoutData,
        outdoorWorkoutCompleted: workoutData.isOutdoor,
        dietFollowed: false,
        noAlcohol: false,
        waterIntakeOz: 0,
        readingMinutes: 0,
        allRequirementsMet: false,
      });
    }
  },
});
