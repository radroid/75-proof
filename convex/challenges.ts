import { v, ConvexError } from "convex/values";
import { mutation, query, internalMutation, MutationCtx, QueryCtx } from "./_generated/server";
import { Id } from "./_generated/dataModel";
import {
  getTodayInTimezone,
  computeDayNumber,
  getDateForDay,
  getEditableDays,
  effectiveDaysTotal,
  getReconciliationWindow,
  getAutoFailUpperBound,
  lastExpiredDay,
  missedDayDeadline,
  savedTimezone,
} from "./lib/dayCalculation";
import { STANDARD_HABITS } from "./lib/standardHabits";
import { getAuthenticatedUser } from "./lib/auth";
import {
  ownChallenge,
  ownUser,
  refile,
  requireOwnChallenge,
} from "./lib/access";

// The default routine slug the quick-start modal commits (mirrors
// DEFAULT_TEMPLATE_SLUG in lib/routine-templates — its habit set is exactly
// STANDARD_HABITS). Kept as a local literal so this Convex module doesn't have
// to import the client-side routine catalog.
const DEFAULT_TEMPLATE_SLUG = "original-75-hard";

/**
 * Seed the standard 75-Hard habit set for a challenge. Every challenge the app
 * creates MUST have habit definitions — the Today dashboard renders the earned
 * hand-drawn checklist (and completion/streak math) off `habitDefinitions`, and
 * falls back to the plain legacy `DailyChecklist` when a challenge has none.
 */
async function seedStandardHabitDefinitions(
  ctx: MutationCtx,
  challengeId: Id<"challenges">,
  userId: Id<"users">,
): Promise<void> {
  for (const h of STANDARD_HABITS) {
    await ctx.db.insert("habitDefinitions", {
      challengeId,
      userId,
      name: h.name,
      blockType: h.blockType,
      target: h.target,
      unit: h.unit,
      isHard: h.isHard,
      isActive: true,
      sortOrder: h.sortOrder,
      category: h.category,
      icon: h.icon,
    });
  }
}

/**
 * Shared helper: check if a day is complete for a challenge.
 * Detects which system the challenge uses (legacy dailyLogs vs new habitEntries).
 *
 * Callers that already hold the challenge's habit definitions can pass them
 * in to skip the redundant read — useful when this is called inside a loop.
 */
async function isDayCompleteForChallenge(
  ctx: MutationCtx,
  challengeId: Id<"challenges">,
  dayNumber: number,
  preloadedHabitDefs?: Array<{ _id: Id<"habitDefinitions">; isActive: boolean; isHard: boolean }>
): Promise<boolean> {
  const habitDefs = preloadedHabitDefs ?? (await ctx.db
    .query("habitDefinitions")
    .withIndex("by_challenge", (q) => q.eq("challengeId", challengeId))
    .collect());

  if (habitDefs.length > 0) {
    // New system: check all active hard habits have completed entries
    const hardHabits = habitDefs.filter((h) => h.isActive && h.isHard);
    if (hardHabits.length === 0) return true;

    const entries = await ctx.db
      .query("habitEntries")
      .withIndex("by_challenge_day", (q) =>
        q.eq("challengeId", challengeId).eq("dayNumber", dayNumber)
      )
      .collect();
    const entryMap = new Map(entries.map((e) => [e.habitDefinitionId, e]));

    for (const habit of hardHabits) {
      const entry = entryMap.get(habit._id);
      if (!entry || !entry.completed) return false;
    }
    return true;
  }

  // Legacy system: check dailyLogs
  const log = await ctx.db
    .query("dailyLogs")
    .withIndex("by_challenge_day", (q) =>
      q.eq("challengeId", challengeId).eq("dayNumber", dayNumber)
    )
    .unique();

  return !!log?.allRequirementsMet;
}

export const getActiveChallenge = query({
  args: { userId: v.id("users") },
  handler: async (ctx, args) => {
    const user = await ownUser(ctx, args.userId);
    if (!user) return null;
    return await ctx.db
      .query("challenges")
      .withIndex("by_user", (q) => q.eq("userId", user._id))
      .filter((q) => q.eq(q.field("status"), "active"))
      .unique();
  },
});

export const getChallenge = query({
  args: { challengeId: v.id("challenges") },
  handler: async (ctx, args) => {
    return await ownChallenge(ctx, args.challengeId);
  },
});

export const getUserChallenges = query({
  args: { userId: v.id("users") },
  handler: async (ctx, args) => {
    const user = await ownUser(ctx, args.userId);
    if (!user) return [];
    return await ctx.db
      .query("challenges")
      .withIndex("by_user", (q) => q.eq("userId", user._id))
      .collect();
  },
});

// Per-day completion map for a challenge. Hard habits are required; soft habits
// are optional. Falls back to legacy `dailyLogs.allRequirementsMet` when the
// challenge has no habit definitions.
export const getDayCompletionMap = query({
  args: { challengeId: v.id("challenges") },
  handler: async (ctx, args) => {
    const challenge = await ownChallenge(ctx, args.challengeId);
    if (!challenge) return {} as Record<number, boolean>;

    const habitDefs = await ctx.db
      .query("habitDefinitions")
      .withIndex("by_challenge", (q) => q.eq("challengeId", args.challengeId))
      .collect();

    const result: Record<number, boolean> = {};

    if (habitDefs.length > 0) {
      const hardHabits = habitDefs.filter((h) => h.isActive && h.isHard);
      const entries = await ctx.db
        .query("habitEntries")
        .withIndex("by_challenge_day", (q) => q.eq("challengeId", args.challengeId))
        .collect();

      const entriesByDay = new Map<number, Map<string, typeof entries[number]>>();
      for (const e of entries) {
        let byHabit = entriesByDay.get(e.dayNumber);
        if (!byHabit) {
          byHabit = new Map();
          entriesByDay.set(e.dayNumber, byHabit);
        }
        byHabit.set(String(e.habitDefinitionId), e);
      }

      for (let day = 1; day <= challenge.currentDay; day++) {
        if (hardHabits.length === 0) {
          result[day] = false;
          continue;
        }
        const byHabit = entriesByDay.get(day);
        const complete = !!byHabit && hardHabits.every((h) => {
          const entry = byHabit.get(String(h._id));
          return !!entry?.completed;
        });
        result[day] = complete;
      }
      return result;
    }

    const logs = await ctx.db
      .query("dailyLogs")
      .withIndex("by_challenge_day", (q) => q.eq("challengeId", args.challengeId))
      .collect();
    for (const log of logs) {
      result[log.dayNumber] = !!log.allRequirementsMet;
    }
    return result;
  },
});

export const startChallenge = mutation({
  args: {
    userId: v.id("users"),
    startDate: v.string(),
    visibility: v.union(
      v.literal("private"),
      v.literal("friends"),
      v.literal("public")
    ),
    daysTotal: v.optional(v.number()),
    // Routine slug this quick-start commits. Defaults to the classic 75-Hard.
    templateSlug: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    // `userId` stays in the args because already-deployed clients (and the
    // service worker's cached bundles) send it. It is only accepted when it is
    // the signed-in user's own id.
    const user = await getAuthenticatedUser(ctx);
    if (user._id !== args.userId) {
      throw new Error("You can only start a challenge on your own account.");
    }

    // Check if user already has an active challenge
    const existingChallenge = await ctx.db
      .query("challenges")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .filter((q) => q.eq(q.field("status"), "active"))
      .unique();

    if (existingChallenge) {
      throw new Error("User already has an active challenge");
    }

    const daysTotal = args.daysTotal ?? 75;

    // Create new challenge
    const challengeId = await ctx.db.insert("challenges", {
      userId: args.userId,
      startDate: args.startDate,
      currentDay: 1,
      status: "active",
      visibility: args.visibility,
      restartCount: 0,
      daysTotal,
      templateSlug: args.templateSlug ?? DEFAULT_TEMPLATE_SLUG,
    });

    // Seed the standard habit definitions. Without this the challenge has zero
    // habit definitions and the Today dashboard falls back to the plain legacy
    // checklist instead of the earned hand-drawn one (see #legacy-checklist bug).
    await seedStandardHabitDefinitions(ctx, challengeId, args.userId);

    // Update user's current challenge
    await ctx.db.patch(args.userId, {
      currentChallengeId: challengeId,
    });

    const startMessage = `Started a ${daysTotal}-day challenge!`;
    await ctx.db.insert("activityFeed", {
      userId: args.userId,
      type: "challenge_started",
      challengeId,
      message: startMessage,
      createdAt: new Date().toISOString(),
    });

    return challengeId;
  },
});

/**
 * One-off repair: migrate a challenge that was created via the pre-fix
 * `startChallenge` (zero habit definitions) onto the new habit-definitions
 * system, so it renders the earned checklist instead of the legacy fallback.
 *
 * Seeds the standard habit set AND carries day-completion so no streak is lost:
 * `getDayCompletionMap` reads dailyLogs' `allRequirementsMet` for legacy
 * challenges but switches to habitEntries the moment habit definitions exist. To
 * keep the completion map identical, every dailyLog with `allRequirementsMet`
 * gets its hard habits marked complete via habitEntries. Partial (in-progress)
 * days aren't carried at the per-item level — only whole-day completion, which
 * is exactly what the streak and dashboard read. Idempotent (no-op once habit
 * definitions exist).
 */
export const backfillStandardHabitsIfEmpty = internalMutation({
  args: { challengeId: v.id("challenges") },
  handler: async (ctx, args) => {
    const challenge = await ctx.db.get(args.challengeId);
    if (!challenge) return { status: "not_found" as const };

    const existingDefs = await ctx.db
      .query("habitDefinitions")
      .withIndex("by_challenge", (q) => q.eq("challengeId", args.challengeId))
      .collect();
    if (existingDefs.length > 0) {
      return { status: "already_has_defs" as const, count: existingDefs.length };
    }

    await seedStandardHabitDefinitions(ctx, args.challengeId, challenge.userId);

    // Re-read the freshly-seeded definitions to get their ids. All STANDARD_HABITS
    // are hard, so the whole set defines day-completion.
    const seededDefs = await ctx.db
      .query("habitDefinitions")
      .withIndex("by_challenge", (q) => q.eq("challengeId", args.challengeId))
      .collect();

    // Carry whole-day completion from legacy dailyLogs so the streak is preserved.
    const logs = await ctx.db
      .query("dailyLogs")
      .withIndex("by_challenge_day", (q) => q.eq("challengeId", args.challengeId))
      .collect();
    let daysCarried = 0;
    for (const log of logs) {
      if (!log.allRequirementsMet) continue;
      for (const def of seededDefs) {
        await ctx.db.insert("habitEntries", {
          habitDefinitionId: def._id,
          challengeId: args.challengeId,
          userId: challenge.userId,
          dayNumber: log.dayNumber,
          date: log.date,
          completed: true,
        });
      }
      daysCarried++;
    }

    return {
      status: "migrated" as const,
      habits: seededDefs.length,
      daysCarried,
    };
  },
});

export const advanceDay = mutation({
  args: { challengeId: v.id("challenges") },
  handler: async (ctx, args) => {
    const { user, challenge } = await requireOwnChallenge(ctx, args.challengeId);

    if (challenge.status !== "active") {
      throw new Error("Challenge is not active");
    }

    const newDay = challenge.currentDay + 1;
    const daysTotal = effectiveDaysTotal(challenge); // null = habit-tracker mode

    if (daysTotal !== null && newDay > daysTotal) {
      // Challenge completed!
      await ctx.db.patch(args.challengeId, {
        currentDay: daysTotal,
        status: "completed",
      });

      // Update longest streak on user record
      const currentLongest = user.longestStreak ?? 0;
      if (daysTotal > currentLongest) {
        await ctx.db.patch(challenge.userId, { longestStreak: daysTotal });
      }

      const completionMessage = `Completed the ${daysTotal}-day challenge! 🎉`;
      await ctx.db.insert("activityFeed", {
        userId: challenge.userId,
        type: "challenge_completed",
        challengeId: args.challengeId,
        dayNumber: daysTotal,
        message: completionMessage,
        createdAt: new Date().toISOString(),
      });
    } else {
      await ctx.db.patch(args.challengeId, {
        currentDay: newDay,
      });

      // Check for milestones
      const milestones = [7, 14, 21, 30, 45, 60];
      if (milestones.includes(newDay - 1)) {
        const milestoneSuffix =
          daysTotal !== null ? `of ${daysTotal}` : "";
        await ctx.db.insert("activityFeed", {
          userId: challenge.userId,
          type: "milestone",
          challengeId: args.challengeId,
          dayNumber: newDay - 1,
          message: `Reached Day ${newDay - 1}${milestoneSuffix ? " " + milestoneSuffix : ""}!`,
          createdAt: new Date().toISOString(),
        });
      }
    }
  },
});

export const failChallenge = mutation({
  args: {
    challengeId: v.id("challenges"),
    failedOnDay: v.number(),
  },
  handler: async (ctx, args) => {
    await requireOwnChallenge(ctx, args.challengeId);
    await failChallengeInternal(ctx, args.challengeId, args.failedOnDay);
  },
});

/** Shared helper: fail a challenge and clean up. Used by both the public mutation and auto-reset. */
async function failChallengeInternal(
  ctx: MutationCtx,
  challengeId: Id<"challenges">,
  failedOnDay: number
) {
  const challenge = await ctx.db.get(challengeId);
  if (!challenge) {
    throw new Error("Challenge not found");
  }

  await ctx.db.patch(challengeId, {
    status: "failed",
    failedOnDay,
    restartCount: (challenge.restartCount ?? 0) + 1,
  });

  // Update lifetime stats on user record
  const user = await ctx.db.get(challenge.userId);
  const streakFromAttempt = Math.max(failedOnDay - 1, 0);
  const currentLongest = user?.longestStreak ?? 0;
  await ctx.db.patch(challenge.userId, {
    // With two active, the one they're on can be the other one.
    ...(user?.currentChallengeId === challengeId && { currentChallengeId: undefined }),
    lifetimeRestartCount: (user?.lifetimeRestartCount ?? 0) + 1,
    longestStreak: Math.max(currentLongest, streakFromAttempt),
  });

  await ctx.db.insert("activityFeed", {
    userId: challenge.userId,
    type: "challenge_failed",
    challengeId,
    dayNumber: failedOnDay,
    message: `Challenge ended on Day ${failedOnDay}. Ready to start again!`,
    createdAt: new Date().toISOString(),
  });
}

/**
 * Lazy-eval challenge status check. Called on client visit.
 *
 * Returns one of:
 *   - `{ status: "active" }`
 *   - `{ status: "completed" }`
 *   - `{ status: "failed", failedOnDay }` — only when a day went >7 days
 *     without completion (cron usually beats us here, but this is a
 *     belt-and-suspenders path for stale clients).
 *   - `{ status: "needs_reconciliation", missedDays, usesNewSystem,
 *     hasSoftHabits }` — any past day within the last 7 is incomplete and
 *     must be reconciled via the dialog.
 *   - `{ status: "not_found" }`
 */
export const checkChallengeStatus = mutation({
  args: {
    challengeId: v.id("challenges"),
    userTimezone: v.string(),
  },
  handler: async (ctx, args) => {
    // Answers rather than throws for someone else's challenge: open screens
    // call this on load and already handle "not_found".
    const challenge = await ownChallenge(ctx, args.challengeId);
    if (!challenge || challenge.status !== "active") {
      return { status: challenge?.status ?? "not_found" } as const;
    }

    const todayStr = getTodayInTimezone(args.userTimezone);
    const todayDayNumber = computeDayNumber(challenge.startDate, todayStr);
    const daysTotal = effectiveDaysTotal(challenge); // null = habit-tracker mode
    // Cap currentDay at the configured total when bounded; let it grow
    // unbounded in habit-tracker mode.
    const cap = (n: number) => (daysTotal === null ? n : Math.min(n, daysTotal));

    // Pre-start (start date in the future): just sync and return active.
    if (todayDayNumber < 1) {
      const syncDay = 1;
      if (challenge.currentDay !== syncDay) {
        await ctx.db.patch(args.challengeId, { currentDay: syncDay });
      }
      return { status: "active" } as const;
    }

    // Hard-cap auto-fail: any day that's gone >7 days without completion
    // fails the challenge. Normally the cron has already handled this; we
    // re-check here so a stale client doesn't render a stale state.
    // Habit-tracker mode (daysTotal === null) has no upper cap.
    const hardCapUpperBound = getAutoFailUpperBound(todayDayNumber, daysTotal);
    for (let day = 1; day <= hardCapUpperBound; day++) {
      const complete = await isDayCompleteForChallenge(ctx, args.challengeId, day);
      if (!complete) {
        await failChallengeInternal(ctx, args.challengeId, day);
        return { status: "failed", failedOnDay: day } as const;
      }
    }

    // Reconciliation scan: check the last 7 days (excluding today) for
    // incomplete days. If any, the client shows the dialog.
    const reconWindow = getReconciliationWindow(todayDayNumber, daysTotal);
    const missedDays: number[] = [];
    for (const day of reconWindow) {
      const complete = await isDayCompleteForChallenge(ctx, args.challengeId, day);
      if (!complete) missedDays.push(day);
    }

    if (missedDays.length > 0) {
      const habitDefs = await ctx.db
        .query("habitDefinitions")
        .withIndex("by_challenge", (q) => q.eq("challengeId", args.challengeId))
        .collect();
      const usesNewSystem = habitDefs.length > 0;
      const hasSoftHabits = habitDefs.some((h) => h.isActive && !h.isHard);
      return {
        status: "needs_reconciliation",
        missedDays,
        usesNewSystem,
        hasSoftHabits,
      } as const;
    }

    // All past days within the window are complete — check for challenge
    // completion if today is past the configured length. Habit-tracker mode
    // (daysTotal === null) never completes; just sync forward.
    if (daysTotal !== null && todayDayNumber > daysTotal) {
      let allComplete = true;
      for (let day = hardCapUpperBound + 1; day <= daysTotal; day++) {
        const complete = await isDayCompleteForChallenge(ctx, args.challengeId, day);
        if (!complete) {
          allComplete = false;
          break;
        }
      }

      if (allComplete) {
        await ctx.db.patch(args.challengeId, {
          currentDay: daysTotal,
          status: "completed",
        });

        const user = await ctx.db.get(challenge.userId);
        const currentLongest = user?.longestStreak ?? 0;
        if (daysTotal > currentLongest) {
          await ctx.db.patch(challenge.userId, { longestStreak: daysTotal });
        }

        const completionMessage = `Completed the ${daysTotal}-day challenge!`;
        await ctx.db.insert("activityFeed", {
          userId: challenge.userId,
          type: "challenge_completed",
          challengeId: args.challengeId,
          dayNumber: daysTotal,
          message: completionMessage,
          createdAt: new Date().toISOString(),
        });
        return { status: "completed" } as const;
      }
    }

    // Sync currentDay.
    const syncDay = cap(Math.max(todayDayNumber, 1));
    if (challenge.currentDay !== syncDay) {
      await ctx.db.patch(args.challengeId, { currentDay: syncDay });
    }

    return { status: "active" } as const;
  },
});

/**
 * The 4-hourly check ends a challenge only if the missed day's deadline is this
 * moment or later. If the check had been failing, its first good run would
 * otherwise end everything that piled up. Opening the app still ends the one
 * someone is on. To undo this release, move it far ahead: the older check would
 * end the ones left alone.
 */
export const CHECK_ENDS_DEADLINES_FROM = Date.UTC(2026, 11, 26, 12);

/** Cron-callable: end the challenge someone is on once a missed day's deadline
 *  has passed (see `missedDayDeadline`). Until then, people resolve it via the
 *  reconciliation dialog on their next visit. An active challenge its owner
 *  isn't on never ends here, whatever its deadline: they can't see it, so they
 *  were never asked about its missed days. */
export const checkAllActiveChallenges = internalMutation({
  args: {},
  handler: async (ctx) => {
    const activeChallenges = await ctx.db
      .query("challenges")
      .withIndex("by_status", (q) => q.eq("status", "active"))
      .collect();

    let notOn = 0;
    for (const challenge of activeChallenges) {
      const user = await ctx.db.get(challenge.userId);
      if (!user) continue;
      const isOnIt = user.currentChallengeId === challenge._id;
      if (!isOnIt) notOn++;

      const daysTotal = effectiveDaysTotal(challenge);
      const cap = (n: number) => (daysTotal === null ? n : Math.min(n, daysTotal));

      let ended = false;
      const lastExpired = isOnIt ? cap(lastExpiredDay(challenge.startDate, Date.now())) : 0;
      for (let day = 1; day <= lastExpired; day++) {
        if (await isDayCompleteForChallenge(ctx, challenge._id, day)) continue;

        const deadline = missedDayDeadline(challenge.startDate, day);
        ended = deadline >= CHECK_ENDS_DEADLINES_FROM;
        console.log(
          `4-hourly check ${ended ? "ended a challenge" : "left an old challenge alone"}: ` +
            `missed ${getDateForDay(challenge.startDate, day)}, deadline ${new Date(deadline).toISOString()}`,
        );
        if (ended) await failChallengeInternal(ctx, challenge._id, day);
        break;
      }
      if (ended) continue;

      const today = getTodayInTimezone(savedTimezone(user) ?? "UTC");
      const syncDay = cap(Math.max(computeDayNumber(challenge.startDate, today), 1));
      if (challenge.currentDay !== syncDay) {
        await ctx.db.patch(challenge._id, { currentDay: syncDay });
      }
    }
    if (notOn > 0) {
      console.log(`4-hourly check never ends an active challenge its owner isn't on: ${notOn} now`);
    }
  },
});

/**
 * Self-attested backfill for missed days within the 7-day reconciliation
 * window. Writes completion state per-day in whichever habit system the
 * challenge uses, and emits `activityFeed` rows flagged `backfilled: true`
 * so friend/public feeds can filter them out.
 *
 * `mode === "hard"`: marks hard tasks/habits complete.
 * `mode === "all"`: also marks soft habits complete (new system only;
 * legacy `dailyLogs` challenges have no soft concept).
 *
 * Idempotent — re-running with the same args is a no-op beyond syncing.
 */
export const reconcileMissedDays = mutation({
  args: {
    challengeId: v.id("challenges"),
    missedDays: v.array(v.number()),
    mode: v.union(v.literal("hard"), v.literal("all")),
    userTimezone: v.string(),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({ code: "UNAUTHENTICATED", message: "Not authenticated" });
    }
    const user = await ctx.db
      .query("users")
      .withIndex("by_clerk_id", (q) => q.eq("clerkId", identity.subject))
      .unique();
    if (!user) {
      throw new ConvexError({ code: "NOT_FOUND", message: "User not found" });
    }

    const challenge = await ctx.db.get(args.challengeId);
    if (!challenge || challenge.userId !== user._id) {
      throw new ConvexError({ code: "NOT_FOUND", message: "Challenge not found" });
    }
    if (challenge.status !== "active") {
      throw new ConvexError({
        code: "NOT_ACTIVE",
        message: "Challenge is not active",
      });
    }

    const todayStr = getTodayInTimezone(args.userTimezone);
    const todayDayNumber = computeDayNumber(challenge.startDate, todayStr);
    const daysTotal = effectiveDaysTotal(challenge);
    const validDays = new Set(getReconciliationWindow(todayDayNumber, daysTotal));

    for (const day of args.missedDays) {
      if (!validDays.has(day)) {
        throw new ConvexError({
          code: "OUT_OF_WINDOW",
          message: `Day ${day} is outside the reconciliation window.`,
        });
      }
    }

    const habitDefs = await ctx.db
      .query("habitDefinitions")
      .withIndex("by_challenge", (q) => q.eq("challengeId", args.challengeId))
      .collect();
    const usesNewSystem = habitDefs.length > 0;

    const nowIso = new Date().toISOString();
    const backfilled: number[] = [];

    for (const dayNumber of args.missedDays) {
      // Re-verify the day is actually incomplete. The client echoes back the
      // missed-day list from `checkChallengeStatus`, but we don't want to
      // fabricate feed rows or clobber real entries for already-complete days.
      const alreadyComplete = await isDayCompleteForChallenge(
        ctx,
        args.challengeId,
        dayNumber,
        habitDefs
      );
      if (alreadyComplete) continue;

      const dateStr = getDateForDay(challenge.startDate, dayNumber);

      if (usesNewSystem) {
        for (const habit of habitDefs) {
          if (!habit.isActive) continue;
          if (!habit.isHard && args.mode !== "all") continue;

          const existing = await ctx.db
            .query("habitEntries")
            .withIndex("by_habit_day", (q) =>
              q.eq("habitDefinitionId", habit._id).eq("dayNumber", dayNumber)
            )
            .unique();

          const completionValue =
            habit.blockType === "counter" && habit.target ? habit.target : undefined;

          if (existing) {
            await ctx.db.patch(existing._id, {
              ...refile(existing, challenge, dateStr),
              completed: true,
              ...(completionValue !== undefined ? { value: completionValue } : {}),
            });
          } else {
            await ctx.db.insert("habitEntries", {
              habitDefinitionId: habit._id,
              challengeId: args.challengeId,
              userId: challenge.userId,
              dayNumber,
              date: dateStr,
              completed: true,
              ...(completionValue !== undefined ? { value: completionValue } : {}),
            });
          }
        }
      } else {
        // Legacy `dailyLogs`: flip only the completion markers and flag the
        // row `backfilled: true`. We deliberately do NOT invent workout
        // durations, water intake, or reading minutes — those would pollute
        // lifetime stats with synthetic data the user never entered.
        const existing = await ctx.db
          .query("dailyLogs")
          .withIndex("by_challenge_day", (q) =>
            q.eq("challengeId", args.challengeId).eq("dayNumber", dayNumber)
          )
          .unique();

        if (existing) {
          await ctx.db.patch(existing._id, {
            ...refile(existing, challenge, dateStr),
            allRequirementsMet: true,
            completedAt: existing.completedAt ?? nowIso,
            backfilled: true,
          });
        } else {
          await ctx.db.insert("dailyLogs", {
            challengeId: args.challengeId,
            userId: challenge.userId,
            dayNumber,
            date: dateStr,
            outdoorWorkoutCompleted: false,
            dietFollowed: false,
            noAlcohol: false,
            waterIntakeOz: 0,
            readingMinutes: 0,
            allRequirementsMet: true,
            completedAt: nowIso,
            backfilled: true,
          });
        }
      }

      // Emit a backfilled day_completed feed row, deduped per (user, challenge, day).
      const existingFeed = await ctx.db
        .query("activityFeed")
        .withIndex("by_user", (q) => q.eq("userId", challenge.userId))
        .filter((q) =>
          q.and(
            q.eq(q.field("type"), "day_completed"),
            q.eq(q.field("challengeId"), args.challengeId),
            q.eq(q.field("dayNumber"), dayNumber)
          )
        )
        .first();

      if (!existingFeed) {
        await ctx.db.insert("activityFeed", {
          userId: challenge.userId,
          type: "day_completed",
          challengeId: args.challengeId,
          dayNumber,
          message: `Backfilled Day ${dayNumber}.`,
          createdAt: nowIso,
          backfilled: true,
        });
      }

      backfilled.push(dayNumber);
    }

    // Sync currentDay forward.
    const syncDay =
      daysTotal === null
        ? Math.max(todayDayNumber, 1)
        : Math.min(Math.max(todayDayNumber, 1), daysTotal);
    if (challenge.currentDay !== syncDay) {
      await ctx.db.patch(args.challengeId, { currentDay: syncDay });
    }

    return { backfilledDays: backfilled };
  },
});

/** Query: return editable day numbers for the client's current day. */
export const getEditableWindow = query({
  args: {
    challengeId: v.id("challenges"),
    userTimezone: v.string(),
  },
  handler: async (ctx, args) => {
    const challenge = await ownChallenge(ctx, args.challengeId);
    if (!challenge) return [];

    const todayStr = getTodayInTimezone(args.userTimezone);
    const todayDayNumber = computeDayNumber(challenge.startDate, todayStr);
    return getEditableDays(todayDayNumber, effectiveDaysTotal(challenge));
  },
});

export const getLifetimeStats = query({
  args: { userId: v.id("users") },
  handler: async (ctx, args) => {
    const user = await ownUser(ctx, args.userId);
    if (!user) {
      return { lifetimeRestartCount: 0, longestStreak: 0, currentStreak: 0, attemptNumber: 1 };
    }

    const lifetimeRestartCount = user.lifetimeRestartCount ?? 0;
    const longestStreak = user.longestStreak ?? 0;
    const attemptNumber = lifetimeRestartCount + 1;

    // Compute current streak from active challenge
    let currentStreak = 0;
    if (user.currentChallengeId) {
      const challenge = await ownChallenge(ctx, user.currentChallengeId);
      if (challenge && challenge.status === "active") {
        // Check if challenge uses the new habit system
        const habitDefs = await ctx.db
          .query("habitDefinitions")
          .withIndex("by_challenge", (q) => q.eq("challengeId", challenge._id))
          .collect();

        if (habitDefs.length > 0) {
          // New system: check habitEntries
          const hardHabits = habitDefs.filter((h) => h.isActive && h.isHard);
          for (let day = 1; day <= challenge.currentDay; day++) {
            const entries = await ctx.db
              .query("habitEntries")
              .withIndex("by_challenge_day", (q) =>
                q.eq("challengeId", challenge._id).eq("dayNumber", day)
              )
              .collect();
            const entryMap = new Map(entries.map((e) => [e.habitDefinitionId, e]));
            const dayComplete = hardHabits.every((h) => {
              const entry = entryMap.get(h._id);
              return entry?.completed;
            });
            if (dayComplete) {
              currentStreak = day;
            } else {
              break;
            }
          }
        } else {
          // Legacy system: check dailyLogs
          const logs = await ctx.db
            .query("dailyLogs")
            .withIndex("by_challenge", (q) => q.eq("challengeId", challenge._id))
            .collect();
          const completedDays = new Set(
            logs.filter((l) => l.allRequirementsMet).map((l) => l.dayNumber)
          );
          for (let day = 1; day <= challenge.currentDay; day++) {
            if (completedDays.has(day)) {
              currentStreak = day;
            } else {
              break;
            }
          }
        }
      }
    }

    return { lifetimeRestartCount, longestStreak, currentStreak, attemptNumber };
  },
});

export const resetAndReOnboard = mutation({
  args: {
    challengeId: v.id("challenges"),
    failedOnDay: v.number(),
  },
  handler: async (ctx, args) => {
    const { challenge } = await requireOwnChallenge(ctx, args.challengeId);

    // Fail the current challenge (preserves lifetimeRestartCount, longestStreak, history)
    await failChallengeInternal(ctx, args.challengeId, args.failedOnDay);

    // Set onboardingComplete = false so they're routed back to /onboarding
    // Keep hasSeenTutorial = true so the tutorial auto-skips
    await ctx.db.patch(challenge.userId, {
      onboardingComplete: false,
    });
  },
});

/**
 * Reset progress while keeping the existing habit setup. Fails the current
 * challenge, then starts a fresh one from day 1 with the same visibility,
 * setupTier, and habit definitions copied over. Leaves `onboardingComplete`
 * as true so the user lands directly on the dashboard — no onboarding walk.
 */
export const resetKeepingSetup = mutation({
  args: {
    challengeId: v.id("challenges"),
    failedOnDay: v.number(),
    startDate: v.string(),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({ code: "UNAUTHENTICATED", message: "Not authenticated" });
    }
    const user = await ctx.db
      .query("users")
      .withIndex("by_clerk_id", (q) => q.eq("clerkId", identity.subject))
      .unique();
    if (!user) {
      throw new ConvexError({ code: "NOT_FOUND", message: "User not found" });
    }

    const oldChallenge = await ctx.db.get(args.challengeId);
    if (!oldChallenge || oldChallenge.userId !== user._id) {
      throw new ConvexError({ code: "NOT_FOUND", message: "Challenge not found" });
    }

    // Snapshot habit definitions before failing (fail doesn't touch them,
    // but doing the read first keeps the data flow linear and obvious).
    const oldHabits = await ctx.db
      .query("habitDefinitions")
      .withIndex("by_challenge", (q) => q.eq("challengeId", args.challengeId))
      .collect();

    await failChallengeInternal(ctx, args.challengeId, args.failedOnDay);

    const carriedDaysTotal = oldChallenge.daysTotal ?? 75;
    const carriedIsHabitTracker = oldChallenge.isHabitTracker;

    const newChallengeId = await ctx.db.insert("challenges", {
      userId: oldChallenge.userId,
      startDate: args.startDate,
      currentDay: 1,
      status: "active",
      visibility: oldChallenge.visibility,
      restartCount: 0,
      setupTier: oldChallenge.setupTier,
      daysTotal: carriedDaysTotal,
      isHabitTracker: carriedIsHabitTracker,
    });

    for (const h of oldHabits) {
      await ctx.db.insert("habitDefinitions", {
        challengeId: newChallengeId,
        userId: h.userId,
        name: h.name,
        blockType: h.blockType,
        target: h.target,
        unit: h.unit,
        isHard: h.isHard,
        isActive: h.isActive,
        sortOrder: h.sortOrder,
        category: h.category,
        icon: h.icon,
      });
    }

    await ctx.db.patch(oldChallenge.userId, {
      currentChallengeId: newChallengeId,
    });

    const startMessage = carriedIsHabitTracker
      ? "Started a fresh habit tracker!"
      : `Started a ${carriedDaysTotal}-day challenge!`;
    await ctx.db.insert("activityFeed", {
      userId: oldChallenge.userId,
      type: "challenge_started",
      challengeId: newChallengeId,
      message: startMessage,
      createdAt: new Date().toISOString(),
    });

    return newChallengeId;
  },
});

export const updateVisibility = mutation({
  args: {
    challengeId: v.id("challenges"),
    visibility: v.union(
      v.literal("private"),
      v.literal("friends"),
      v.literal("public")
    ),
  },
  handler: async (ctx, args) => {
    await requireOwnChallenge(ctx, args.challengeId);
    await ctx.db.patch(args.challengeId, {
      visibility: args.visibility,
    });
  },
});

/**
 * Extend the active challenge length. Length can only increase — shrinking
 * past completed days would invalidate already-finished work, so we reject it.
 */
export const updateChallengeDuration = mutation({
  args: {
    challengeId: v.id("challenges"),
    newDaysTotal: v.number(),
  },
  handler: async (ctx, args) => {
    const { user, challenge } = await requireOwnChallenge(ctx, args.challengeId);

    if (challenge.isHabitTracker) {
      throw new Error("Habit-tracker mode has no duration to extend");
    }
    if (challenge.status === "failed") {
      throw new Error("Cannot extend a failed challenge");
    }
    if (args.newDaysTotal > 365) {
      throw new Error("Challenge length cannot exceed 365 days");
    }
    const currentTotal = challenge.daysTotal ?? 75;
    if (args.newDaysTotal <= currentTotal) {
      throw new Error("Challenge length can only be increased");
    }
    if (args.newDaysTotal < challenge.currentDay) {
      throw new Error("New length must be at least the current day");
    }

    await ctx.db.patch(args.challengeId, { daysTotal: args.newDaysTotal });

    // If the challenge was previously completed (e.g. user finished the
    // original target and now wants more days), reactivate it. Refuse when
    // the user has already started a different active challenge — silently
    // pointing currentChallengeId at this one would orphan the other.
    if (challenge.status === "completed") {
      if (
        user.currentChallengeId &&
        user.currentChallengeId !== args.challengeId
      ) {
        const other = await ownChallenge(ctx, user.currentChallengeId);
        if (other && other.status === "active") {
          throw new Error(
            "Another active challenge is already in progress; finish it first"
          );
        }
      }
      await ctx.db.patch(args.challengeId, { status: "active" });
      await ctx.db.patch(challenge.userId, { currentChallengeId: args.challengeId });
    }

    await ctx.db.insert("activityFeed", {
      userId: challenge.userId,
      type: "milestone",
      challengeId: args.challengeId,
      dayNumber: challenge.currentDay,
      message: `Extended challenge to ${args.newDaysTotal} days`,
      createdAt: new Date().toISOString(),
    });
  },
});

/**
 * Begin re-onboarding after a completed challenge. Unlike resetAndReOnboard
 * (which is for failures and marks the challenge as "failed"), this preserves
 * the "completed" status — the user actually finished — and only clears the
 * onboarding flag so the page lets them through.
 */
export const startNewChallengeAfterCompletion = mutation({
  args: { challengeId: v.id("challenges") },
  handler: async (ctx, args) => {
    const { challenge } = await requireOwnChallenge(ctx, args.challengeId);
    if (challenge.status !== "completed") {
      throw new Error("Challenge is not completed");
    }

    await ctx.db.patch(challenge.userId, {
      onboardingComplete: false,
      currentChallengeId: undefined,
    });
  },
});

/**
 * Convert the active (or just-completed) challenge into an endless habit
 * tracker. The challenge keeps its existing currentDay and habit definitions
 * but no longer has an end date — completion logic stops firing entirely.
 * One-way: there's no UI to convert back in v1.
 */
export const convertToHabitTracker = mutation({
  args: {
    challengeId: v.id("challenges"),
  },
  handler: async (ctx, args) => {
    const { user, challenge } = await requireOwnChallenge(ctx, args.challengeId);

    if (challenge.isHabitTracker) {
      // Already a habit tracker — no-op.
      return;
    }
    // Allow converting active or completed challenges; reject failed ones —
    // a failed challenge is a closed history record, not a candidate for
    // resurrection via this path.
    if (challenge.status !== "active" && challenge.status !== "completed") {
      throw new Error("Cannot convert a failed challenge to a habit tracker");
    }

    // Refuse if reactivating would orphan a different active challenge.
    if (
      challenge.status === "completed" &&
      user.currentChallengeId &&
      user.currentChallengeId !== args.challengeId
    ) {
      const other = await ownChallenge(ctx, user.currentChallengeId);
      if (other && other.status === "active") {
        throw new Error(
          "Another active challenge is already in progress; finish it first"
        );
      }
    }

    await ctx.db.patch(args.challengeId, {
      isHabitTracker: true,
      status: "active",
    });

    // Make sure the user's pointer reflects this challenge as the active one
    // (it might have been cleared when the challenge previously completed).
    if (user.currentChallengeId !== args.challengeId) {
      await ctx.db.patch(challenge.userId, { currentChallengeId: args.challengeId });
    }

    await ctx.db.insert("activityFeed", {
      userId: challenge.userId,
      type: "milestone",
      challengeId: args.challengeId,
      dayNumber: challenge.currentDay,
      message: "Converted to habit tracker — no end date",
      createdAt: new Date().toISOString(),
    });
  },
});
