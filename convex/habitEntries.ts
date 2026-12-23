import { v, ConvexError } from "convex/values";
import { mutation, query, QueryCtx } from "./_generated/server";
import { Doc, Id } from "./_generated/dataModel";
import {
  getTodayInTimezone,
  computeDayNumber,
  isDayEditable,
} from "./lib/dayCalculation";
import {
  ownChallenge,
  refile,
  requireOwnChallenge,
  requireOwnHabit,
} from "./lib/access";

/** Drops entries saved in this challenge for a habit that belongs to another. */
async function forOwnHabits(
  ctx: QueryCtx,
  challengeId: Id<"challenges">,
  entries: Doc<"habitEntries">[],
) {
  const habits = await ctx.db
    .query("habitDefinitions")
    .withIndex("by_challenge", (q) => q.eq("challengeId", challengeId))
    .collect();
  const habitIds = new Set(habits.map((habit) => habit._id));
  return entries.filter((entry) => habitIds.has(entry.habitDefinitionId));
}

export const getEntriesForDay = query({
  args: {
    challengeId: v.id("challenges"),
    dayNumber: v.number(),
  },
  handler: async (ctx, args) => {
    if (!(await ownChallenge(ctx, args.challengeId))) return [];
    const entries = await ctx.db
      .query("habitEntries")
      .withIndex("by_challenge_day", (q) =>
        q.eq("challengeId", args.challengeId).eq("dayNumber", args.dayNumber)
      )
      .collect();
    return await forOwnHabits(ctx, args.challengeId, entries);
  },
});

export const getAllEntriesForChallenge = query({
  args: { challengeId: v.id("challenges") },
  handler: async (ctx, args) => {
    if (!(await ownChallenge(ctx, args.challengeId))) return [];
    const entries = await ctx.db
      .query("habitEntries")
      .withIndex("by_challenge_day", (q) => q.eq("challengeId", args.challengeId))
      .collect();
    return await forOwnHabits(ctx, args.challengeId, entries);
  },
});

export const toggleTaskEntry = mutation({
  args: {
    habitDefinitionId: v.id("habitDefinitions"),
    challengeId: v.id("challenges"),
    userId: v.id("users"),
    dayNumber: v.number(),
    date: v.string(),
    userTimezone: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { user, challenge } = await requireOwnChallenge(
      ctx,
      args.challengeId,
      args.userId,
    );
    await requireOwnHabit(
      ctx,
      user,
      args.habitDefinitionId,
      args.challengeId,
    );

    // Validate edit window
    if (args.userTimezone) {
      const todayStr = getTodayInTimezone(args.userTimezone);
      const todayDay = computeDayNumber(challenge.startDate, todayStr);
      if (!isDayEditable(args.dayNumber, todayDay)) {
        throw new ConvexError({
          code: "EDIT_WINDOW_CLOSED",
          message: `Day ${args.dayNumber} is no longer editable — past days go through the reconciliation dialog.`,
        });
      }
    }

    // Find existing entry
    const existing = await ctx.db
      .query("habitEntries")
      .withIndex("by_habit_day", (q) =>
        q.eq("habitDefinitionId", args.habitDefinitionId).eq("dayNumber", args.dayNumber)
      )
      .unique();

    if (existing) {
      // Filed under another challenge, it showed as not done on this screen.
      const wasDone =
        existing.challengeId === args.challengeId && existing.completed;
      await ctx.db.patch(existing._id, {
        ...refile(existing, challenge, args.date),
        completed: !wasDone,
      });
      return existing._id;
    } else {
      return await ctx.db.insert("habitEntries", {
        habitDefinitionId: args.habitDefinitionId,
        challengeId: args.challengeId,
        userId: user._id,
        dayNumber: args.dayNumber,
        date: args.date,
        completed: true,
      });
    }
  },
});

export const updateCounterEntry = mutation({
  args: {
    habitDefinitionId: v.id("habitDefinitions"),
    challengeId: v.id("challenges"),
    userId: v.id("users"),
    dayNumber: v.number(),
    date: v.string(),
    value: v.number(),
    userTimezone: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { user, challenge } = await requireOwnChallenge(
      ctx,
      args.challengeId,
      args.userId,
    );
    const habitDef = await requireOwnHabit(
      ctx,
      user,
      args.habitDefinitionId,
      args.challengeId,
    );

    // Validate edit window
    if (args.userTimezone) {
      const todayStr = getTodayInTimezone(args.userTimezone);
      const todayDay = computeDayNumber(challenge.startDate, todayStr);
      if (!isDayEditable(args.dayNumber, todayDay)) {
        throw new ConvexError({
          code: "EDIT_WINDOW_CLOSED",
          message: `Day ${args.dayNumber} is no longer editable — past days go through the reconciliation dialog.`,
        });
      }
    }

    const completed = habitDef.target ? args.value >= habitDef.target : false;

    const existing = await ctx.db
      .query("habitEntries")
      .withIndex("by_habit_day", (q) =>
        q.eq("habitDefinitionId", args.habitDefinitionId).eq("dayNumber", args.dayNumber)
      )
      .unique();

    if (existing) {
      await ctx.db.patch(existing._id, {
        ...refile(existing, challenge, args.date),
        value: args.value,
        completed,
      });
      return existing._id;
    } else {
      return await ctx.db.insert("habitEntries", {
        habitDefinitionId: args.habitDefinitionId,
        challengeId: args.challengeId,
        userId: user._id,
        dayNumber: args.dayNumber,
        date: args.date,
        value: args.value,
        completed,
      });
    }
  },
});

export const markDayComplete = mutation({
  args: {
    challengeId: v.id("challenges"),
    dayNumber: v.number(),
  },
  handler: async (ctx, args) => {
    const { user, challenge } = await requireOwnChallenge(ctx, args.challengeId);

    // Verify all hard habits are complete
    const habits = await ctx.db
      .query("habitDefinitions")
      .withIndex("by_challenge", (q) => q.eq("challengeId", args.challengeId))
      .collect();
    const hardHabits = habits.filter((h) => h.isActive && h.isHard);

    const entries = await ctx.db
      .query("habitEntries")
      .withIndex("by_challenge_day", (q) =>
        q.eq("challengeId", args.challengeId).eq("dayNumber", args.dayNumber)
      )
      .collect();

    const entryMap = new Map(entries.map((e) => [String(e.habitDefinitionId), e]));

    for (const habit of hardHabits) {
      const entry = entryMap.get(String(habit._id));
      if (!entry || !entry.completed) {
        throw new Error("Not all hard habits are complete");
      }
    }

    // Deduplication: check if we already posted a day_completed for this day
    const existingFeedItems = await ctx.db
      .query("activityFeed")
      .withIndex("by_user", (q) => q.eq("userId", user._id))
      .filter((q) =>
        q.and(
          q.eq(q.field("type"), "day_completed"),
          q.eq(q.field("challengeId"), args.challengeId),
          q.eq(q.field("dayNumber"), args.dayNumber)
        )
      )
      .unique();

    if (existingFeedItems) {
      return existingFeedItems._id;
    }

    // Insert activity feed item — phrasing depends on whether the user is
    // running a fixed-length challenge or an endless habit tracker.
    const message = challenge.isHabitTracker
      ? `Completed Day ${args.dayNumber}!`
      : `Completed Day ${args.dayNumber} of ${challenge.daysTotal ?? 75}!`;
    return await ctx.db.insert("activityFeed", {
      userId: user._id,
      type: "day_completed",
      challengeId: args.challengeId,
      dayNumber: args.dayNumber,
      message,
      createdAt: new Date().toISOString(),
    });
  },
});

export const checkDayComplete = query({
  args: {
    challengeId: v.id("challenges"),
    dayNumber: v.number(),
  },
  handler: async (ctx, args) => {
    if (!(await ownChallenge(ctx, args.challengeId))) return false;

    // Get all active hard habit definitions
    const habits = await ctx.db
      .query("habitDefinitions")
      .withIndex("by_challenge", (q) => q.eq("challengeId", args.challengeId))
      .collect();
    const hardHabits = habits.filter((h) => h.isActive && h.isHard);

    if (hardHabits.length === 0) return true;

    // Get entries for this day
    const entries = await ctx.db
      .query("habitEntries")
      .withIndex("by_challenge_day", (q) =>
        q.eq("challengeId", args.challengeId).eq("dayNumber", args.dayNumber)
      )
      .collect();

    const entryMap = new Map(entries.map((e) => [e.habitDefinitionId, e]));

    for (const habit of hardHabits) {
      const entry = entryMap.get(habit._id);
      if (!entry || !entry.completed) return false;
    }
    return true;
  },
});
