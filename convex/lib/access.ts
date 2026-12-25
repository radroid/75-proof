import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { getAuthenticatedUser, getAuthenticatedUserOrNull } from "./auth";

/**
 * Who may see or change what.
 *
 * Clients send `userId` and `challengeId` and deployed ones always will, so the
 * ids are checked against the signed-in user, never trusted.
 *
 * Queries use the `own…` helpers and give the same answer as for a row that
 * doesn't exist: a thrown query error reaches React's error boundary, and open
 * screens re-run their queries signed out for a moment during sign-out.
 * Mutations use the `require…` helpers and refuse.
 *
 * A daily log or habit entry belongs to whoever owns its challenge or habit.
 * The `userId` saved on the row isn't proof: rows from before these checks
 * could be saved with anyone's.
 */

/** The caller, if `userId` is theirs. Otherwise null. */
export async function ownUser(
  ctx: QueryCtx | MutationCtx,
  userId: Id<"users">,
): Promise<Doc<"users"> | null> {
  const user = await getAuthenticatedUserOrNull(ctx);
  return user?._id === userId ? user : null;
}

/** The challenge, if it belongs to the caller. Otherwise null. */
export async function ownChallenge(
  ctx: QueryCtx | MutationCtx,
  challengeId: Id<"challenges">,
): Promise<Doc<"challenges"> | null> {
  const user = await getAuthenticatedUserOrNull(ctx);
  if (!user) return null;
  const challenge = await ctx.db.get(challengeId);
  return challenge?.userId === user._id ? challenge : null;
}

/**
 * The active challenge someone is on: the one linked to their account, or the
 * newest if none is. There can be more than one active, and this must never
 * throw for that: friends' screens and everyone's reminders read it.
 */
export async function activeChallengeOf(
  ctx: QueryCtx | MutationCtx,
  userId: Id<"users">,
): Promise<Doc<"challenges"> | null> {
  const linkedId = (await ctx.db.get(userId))?.currentChallengeId;
  const linked = linkedId && (await ctx.db.get(linkedId));
  if (linked && linked.userId === userId && linked.status === "active") return linked;

  return await ctx.db
    .query("challenges")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .order("desc")
    .filter((q) => q.eq(q.field("status"), "active"))
    .first();
}

/** The caller and their challenge. Throws unless both are theirs. */
export async function requireOwnChallenge(
  ctx: QueryCtx | MutationCtx,
  challengeId: Id<"challenges">,
  claimedUserId?: Id<"users">,
): Promise<{ user: Doc<"users">; challenge: Doc<"challenges"> }> {
  const user = await getAuthenticatedUser(ctx);
  const challenge = await ctx.db.get(challengeId);
  if (
    challenge?.userId !== user._id ||
    (claimedUserId !== undefined && claimedUserId !== user._id)
  ) {
    throw new Error("Challenge not found");
  }
  return { user, challenge };
}

/** The caller's habit. Throws unless it is theirs and part of `challengeId`, when given. */
export async function requireOwnHabit(
  ctx: QueryCtx | MutationCtx,
  user: Doc<"users">,
  habitDefinitionId: Id<"habitDefinitions">,
  challengeId?: Id<"challenges">,
): Promise<Doc<"habitDefinitions">> {
  const habit = await ctx.db.get(habitDefinitionId);
  if (
    habit?.userId !== user._id ||
    (challengeId !== undefined && habit.challengeId !== challengeId)
  ) {
    throw new Error("Habit not found");
  }
  return habit;
}

/**
 * What to correct on a row the caller is about to change in their own
 * challenge, if it was filed under another person or challenge. Usually nothing.
 */
export function refile(
  row: Doc<"dailyLogs"> | Doc<"habitEntries">,
  challenge: Doc<"challenges">,
  date: string,
) {
  const { _id: challengeId, userId } = challenge;
  return row.userId === userId && row.challengeId === challengeId
    ? {}
    : { userId, challengeId, date };
}

/** The user's daily log for a date, from `challengeId` or any challenge that is theirs. */
export async function dailyLogOn(
  ctx: QueryCtx | MutationCtx,
  userId: Id<"users">,
  date: string,
  challengeId?: Id<"challenges">,
): Promise<Doc<"dailyLogs"> | null> {
  const logs = await ctx.db
    .query("dailyLogs")
    .withIndex("by_date", (q) => q.eq("userId", userId).eq("date", date))
    .order("desc")
    .collect();
  for (const log of logs) {
    if (challengeId !== undefined && log.challengeId !== challengeId) continue;
    const challenge = await ctx.db.get(log.challengeId);
    if (challenge?.userId === userId) return log;
  }
  return null;
}

/** True when the two have accepted each other and neither has blocked the other. */
export async function areFriends(
  ctx: QueryCtx | MutationCtx,
  a: Id<"users">,
  b: Id<"users">,
): Promise<boolean> {
  const rows = await Promise.all(
    [
      { from: a, to: b },
      { from: b, to: a },
    ].map(({ from, to }) =>
      ctx.db
        .query("friendships")
        .withIndex("by_user_friend", (q) =>
          q.eq("userId", from).eq("friendId", to),
        )
        .unique(),
    ),
  );
  const statuses = rows.map((row) => row?.status);
  return statuses.includes("accepted") && !statuses.includes("blocked");
}

/** What this person lets their friends see. Everything, until they say otherwise. */
export function sharingOf(user: Doc<"users">) {
  const sharing = user.preferences.sharing;
  return {
    streak: sharing?.showStreak ?? true,
    dayNumber: sharing?.showDayNumber ?? true,
    completion: sharing?.showCompletionStatus ?? true,
    habits: sharing?.showHabits ?? true,
  };
}

type Activity = Doc<"activityFeed">;
type ActivityForFriends = Pick<
  Activity,
  "_id" | "userId" | "type" | "message" | "createdAt"
> &
  Partial<Activity>;

/**
 * The activity as its owner's friends may see it, or null if they may not.
 * Decided when it is read, so a choice made today covers older lines too.
 * Backfilled days are only ever shown to their owner.
 */
export async function activityForFriends(
  ctx: QueryCtx | MutationCtx,
  activity: Activity,
): Promise<ActivityForFriends | null> {
  if (activity.backfilled) return null;
  const challenge = await ctx.db.get(activity.challengeId);
  // A line saved on someone else's challenge says nothing true about either.
  if (challenge?.userId !== activity.userId) return null;
  if (challenge.visibility === "private") return null;
  const owner = await ctx.db.get(activity.userId);
  if (!owner) return null;

  const shares = sharingOf(owner);
  const { _id, userId, type, createdAt } = activity;
  if (type === "day_completed" && !shares.completion) return null;
  if (shares.dayNumber) return activity;
  // Every other kind names a day, or was added on the first one.
  if (type !== "day_completed") return null;
  return { _id, userId, type, createdAt, message: "Completed the day!" };
}

/** Whether `viewer` may see this activity: their own, or one a friend shares. */
export async function canSeeActivity(
  ctx: QueryCtx | MutationCtx,
  viewer: Doc<"users">,
  activity: Activity,
): Promise<boolean> {
  if (activity.userId === viewer._id) return true;
  return (
    (await activityForFriends(ctx, activity)) !== null &&
    (await areFriends(ctx, viewer._id, activity.userId))
  );
}
