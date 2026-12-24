import { v } from "convex/values";
import { query, type QueryCtx } from "./_generated/server";
import { activityForFriends, sharingOf } from "./lib/access";
import { getAuthenticatedUserOrNull } from "./lib/auth";
import { nameForOthers } from "./lib/displayName";
import { Doc, Id } from "./_generated/dataModel";

// Helper: get accepted friend IDs for a user, excluding blocked
async function getFriendIds(ctx: any, userId: Id<"users">): Promise<Id<"users">[]> {
  const sentFriendships = await ctx.db
    .query("friendships")
    .withIndex("by_user_status", (q: any) =>
      q.eq("userId", userId).eq("status", "accepted")
    )
    .collect();

  const receivedFriendships = await ctx.db
    .query("friendships")
    .withIndex("by_friend", (q: any) => q.eq("friendId", userId))
    .filter((q: any) => q.eq(q.field("status"), "accepted"))
    .collect();

  return [
    ...sentFriendships.map((f: any) => f.friendId),
    ...receivedFriendships.map((f: any) => f.userId),
  ];
}

// Helper: get all user IDs blocked by or blocking this user
async function getBlockedUserIds(ctx: any, userId: Id<"users">): Promise<Set<string>> {
  const blockedByMe = await ctx.db
    .query("friendships")
    .withIndex("by_user_status", (q: any) =>
      q.eq("userId", userId).eq("status", "blocked")
    )
    .collect();

  const blockedMe = await ctx.db
    .query("friendships")
    .withIndex("by_friend", (q: any) => q.eq("friendId", userId))
    .filter((q: any) => q.eq(q.field("status"), "blocked"))
    .collect();

  const ids = new Set<string>();
  for (const b of blockedByMe) ids.add(b.friendId);
  for (const b of blockedMe) ids.add(b.userId);
  return ids;
}

export const getPersonalFeed = query({
  args: {},
  handler: async (ctx) => {
    const user = await getAuthenticatedUserOrNull(ctx);
    if (!user) return [];

    const activities = await ctx.db
      .query("activityFeed")
      .withIndex("by_user", (q) => q.eq("userId", user._id))
      .order("desc")
      .take(50);

    // Lines saved on someone else's challenge aren't this person's activity.
    const challenges = await Promise.all(
      activities.map((activity) => ctx.db.get(activity.challengeId)),
    );
    return activities.filter((_, i) => challenges[i]?.userId === user._id);
  },
});

export const getFriendsFeed = query({
  args: {},
  handler: async (ctx) => {
    const user = await getAuthenticatedUserOrNull(ctx);
    if (!user) return [];
    const friendIds = await getFriendIds(ctx, user._id);
    const blockedIds = await getBlockedUserIds(ctx, user._id);

    if (friendIds.length === 0) {
      return [];
    }

    // Filter out blocked friends
    const activeFriendIds = friendIds.filter((id) => !blockedIds.has(id));
    if (activeFriendIds.length === 0) {
      return [];
    }

    const friendIdSet = new Set(activeFriendIds.map(String));

    const allActivities = await ctx.db
      .query("activityFeed")
      .order("desc")
      .take(200);

    const friendActivities = [];
    for (const activity of allActivities) {
      if (!friendIdSet.has(String(activity.userId))) continue;
      const shared = await activityForFriends(ctx, activity);
      if (!shared) continue;
      const activityUser = await ctx.db.get(activity.userId);
      friendActivities.push({
        ...shared,
        user: activityUser
          ? {
              displayName: nameForOthers(activityUser),
              avatarUrl: activityUser.avatarUrl,
            }
          : null,
      });
    }

    return friendActivities.slice(0, 50);
  },
});

/**
 * Always empty. No screen asks for it, but it stays callable for installed
 * versions that might.
 */
export const getPublicFeed = query({
  args: {},
  handler: async () => [],
});

export const getFriendProgress = query({
  args: {},
  handler: async (ctx) => {
    const user = await getAuthenticatedUserOrNull(ctx);
    if (!user) return [];
    const friendIds = await getFriendIds(ctx, user._id);
    const blockedIds = await getBlockedUserIds(ctx, user._id);

    const myDays = await finishedDays(ctx, user._id);

    const friendProgress = await Promise.all(
      friendIds
        .filter((id) => !blockedIds.has(id))
        .map(async (friendId) => {
          const friend = await ctx.db.get(friendId);
          if (!friend) return null;

          const activeChallenge = await ctx.db
            .query("challenges")
            .withIndex("by_user", (q) => q.eq("userId", friendId))
            .filter((q) => q.eq(q.field("status"), "active"))
            .unique();

          if (!activeChallenge || activeChallenge.visibility === "private") {
            return null;
          }

          const {
            streak: showStreak,
            dayNumber: showDayNumber,
            completion: showCompletionStatus,
            habits: showHabits,
          } = sharingOf(friend);

          let todayComplete = false;
          let coStreak = 0;
          if (showCompletionStatus) {
            const friendDays = await finishedDays(ctx, friendId);
            const today = new Date().toISOString().split("T")[0];
            todayComplete = friendDays.all.has(today);
            // Days in a row together can equal the day number, so hiding
            // either one hides both.
            if (showStreak && showDayNumber) {
              coStreak = computeCoStreak(myDays.live, friendDays.live);
            }
          }

          let habits: Array<{
            _id: Id<"habitDefinitions">;
            name: string;
            icon?: string;
            category?: string;
            isHard: boolean;
            completedToday: boolean | null;
          }> | null = null;

          if (showHabits) {
            const habitDefs = await ctx.db
              .query("habitDefinitions")
              .withIndex("by_challenge", (q) =>
                q.eq("challengeId", activeChallenge._id)
              )
              .collect();

            const activeHabits = habitDefs
              .filter((h) => h.isActive)
              .sort((a, b) => a.sortOrder - b.sortOrder);

            if (activeHabits.length > 0) {
              let todayCompletionByHabit = new Map<string, boolean>();
              if (showCompletionStatus) {
                const entries = await ctx.db
                  .query("habitEntries")
                  .withIndex("by_challenge_day", (q) =>
                    q
                      .eq("challengeId", activeChallenge._id)
                      .eq("dayNumber", activeChallenge.currentDay)
                  )
                  .collect();
                todayCompletionByHabit = new Map(
                  entries.map((e) => [
                    String(e.habitDefinitionId),
                    e.completed,
                  ])
                );
              }

              habits = activeHabits.map((h) => ({
                _id: h._id,
                name: h.name,
                icon: h.icon,
                category: h.category,
                isHard: h.isHard,
                completedToday: showCompletionStatus
                  ? todayCompletionByHabit.get(String(h._id)) === true
                  : null,
              }));
            }
          }

          return {
            user: {
              _id: friend._id,
              displayName: nameForOthers(friend),
              avatarUrl: friend.avatarUrl,
            },
            challenge: {
              currentDay: showDayNumber ? activeChallenge.currentDay : null,
              // Blank because it gives the day number away. Installed versions
              // expect a string.
              startDate: showDayNumber ? activeChallenge.startDate : "",
              daysTotal: activeChallenge.daysTotal ?? 75,
              isHabitTracker: activeChallenge.isHabitTracker === true,
            },
            todayComplete: showCompletionStatus ? todayComplete : null,
            coStreak,
            habits,
          };
        })
    );

    return friendProgress.filter(Boolean);
  },
});

/**
 * The dates on which someone finished a day of their active challenge. `live`
 * leaves out the days they backfilled, which don't count with friends.
 */
async function finishedDays(
  ctx: QueryCtx,
  userId: Id<"users">
): Promise<{ all: Set<string>; live: Set<string> }> {
  const all = new Set<string>();
  const live = new Set<string>();

  const activeChallenge = await ctx.db
    .query("challenges")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .filter((q) => q.eq(q.field("status"), "active"))
    .unique();
  if (!activeChallenge) return { all, live };

  const habitDefs = await ctx.db
    .query("habitDefinitions")
    .withIndex("by_challenge", (q) => q.eq("challengeId", activeChallenge._id))
    .collect();
  const hardHabits = habitDefs.filter((h) => h.isActive && h.isHard);

  if (hardHabits.length > 0) {
    const entries = await ctx.db
      .query("habitEntries")
      .withIndex("by_challenge_day", (q) =>
        q.eq("challengeId", activeChallenge._id)
      )
      .collect();
    // Entries don't say whether they were backfilled. The day's feed line does:
    // every backfill leaves a marked one, unless the day was finished before.
    const lines = await ctx.db
      .query("activityFeed")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .filter((q) =>
        q.and(
          q.eq(q.field("type"), "day_completed"),
          q.eq(q.field("challengeId"), activeChallenge._id)
        )
      )
      .collect();
    const backfilledDays = new Set(
      lines.filter((line) => line.backfilled).map((line) => line.dayNumber)
    );
    for (const line of lines) {
      if (!line.backfilled) backfilledDays.delete(line.dayNumber);
    }

    const byDate = new Map<string, Map<string, Doc<"habitEntries">>>();
    for (const entry of entries) {
      if (!byDate.has(entry.date)) byDate.set(entry.date, new Map());
      byDate.get(entry.date)!.set(String(entry.habitDefinitionId), entry);
    }
    for (const [date, byHabit] of byDate) {
      const done = hardHabits.map((h) => byHabit.get(String(h._id)));
      if (!done.every((entry) => entry?.completed === true)) continue;
      all.add(date);
      if (!done.some((entry) => backfilledDays.has(entry?.dayNumber))) {
        live.add(date);
      }
    }
  } else {
    const logs = await ctx.db
      .query("dailyLogs")
      .withIndex("by_challenge", (q) =>
        q.eq("challengeId", activeChallenge._id)
      )
      .collect();
    for (const log of logs) {
      // With several logs for a date, the newest counts.
      all.delete(log.date);
      live.delete(log.date);
      if (!log.allRequirementsMet) continue;
      all.add(log.date);
      if (!log.backfilled) live.add(log.date);
    }
  }

  return { all, live };
}

function computeCoStreak(mine: Set<string>, theirs: Set<string>): number {
  if (mine.size === 0 || theirs.size === 0) return 0;

  // Cap how far back we'll walk to compute a co-streak. 365 covers the longest
  // configurable challenge length (and is forgiving for habit-tracker mode).
  const MAX_LOOKBACK = 365;
  let streak = 0;
  const cursor = new Date();
  cursor.setUTCHours(0, 0, 0, 0);

  // Allow today to not yet be complete: if either isn't complete today,
  // start counting from yesterday instead.
  const date = new Date(cursor);
  const todayStr = date.toISOString().split("T")[0];
  const bothToday = mine.has(todayStr) && theirs.has(todayStr);
  if (!bothToday) {
    date.setUTCDate(date.getUTCDate() - 1);
  }

  for (let i = 0; i < MAX_LOOKBACK; i++) {
    const dateStr = date.toISOString().split("T")[0];
    if (mine.has(dateStr) && theirs.has(dateStr)) {
      streak += 1;
      date.setUTCDate(date.getUTCDate() - 1);
    } else {
      break;
    }
  }

  return streak;
}
