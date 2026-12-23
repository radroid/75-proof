/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

/**
 * Functions anyone may call without signing in, and why. Everything else that
 * is exported as a public `query`, `mutation` or `action` has to ask who is
 * calling before it touches any data, and has to treat another person's ids as
 * if they didn't exist. The tests below enforce both.
 */
const DELIBERATELY_PUBLIC: Record<string, string> = {
  "feed:getPublicFeed":
    "Activity from challenges whose owner chose Public (\"Anyone can see\").",
  "popularRoutines:listAll": "Catalog content. Holds no user data.",
  "popularRoutines:listByCategory": "Catalog content. Holds no user data.",
  "popularRoutines:getBySlug": "Catalog content. Holds no user data.",
  "popularRoutines:vectorSearch":
    "Catalog search for the coach, which guests can use. Holds no user data.",
  "routineTemplates:listAll": "Catalog content. Holds no user data.",
  "routineTemplates:getBySlug": "Catalog content. Holds no user data.",
};

/**
 * Functions whose job is to act on, or answer about, someone you aren't
 * friends with yet. They still need sign-in and must not change that person's
 * existing rows, but their answer may depend on whether the person exists.
 */
const REACHES_STRANGERS: Record<string, string> = {
  "friends:searchUsers": "Finds people by name, to send a friend request.",
  "friends:sendFriendRequest": "Creates a pending request to that person.",
  "friends:blockUser": "Records the caller's own block.",
  "pushSubscriptions:upsertSubscription":
    "Refuses a device address that is registered to someone else.",
  "pushSubscriptions:removeSubscription":
    "Refuses a device address that is registered to someone else.",
};

type ValidatorJson =
  | { type: "id"; tableName: string }
  | { type: "literal"; value: unknown }
  | { type: "array"; value: ValidatorJson }
  | { type: "union"; value: ValidatorJson[] }
  | {
      type: "object";
      value: Record<string, { fieldType: ValidatorJson; optional: boolean }>;
    }
  | { type: "string" | "number" | "boolean" | "null" | "any" };

type PublicFunction = {
  name: string;
  kind: "query" | "mutation" | "action";
  args: ValidatorJson;
  handler: (ctx: unknown, args: unknown) => unknown;
};

async function publicFunctions(): Promise<PublicFunction[]> {
  const found: PublicFunction[] = [];
  for (const [path, load] of Object.entries(modules)) {
    if (path.endsWith(".test.ts") || path.includes("/_generated/")) continue;
    const exported = (await load()) as Record<string, unknown>;
    for (const [exportName, value] of Object.entries(exported)) {
      const fn = value as {
        isPublic?: boolean;
        isQuery?: boolean;
        isMutation?: boolean;
        exportArgs?: () => string;
        _handler?: PublicFunction["handler"];
      } | null;
      if (!fn?.isPublic) continue;
      found.push({
        name: `${path.slice(2, -3)}:${exportName}`,
        kind: fn.isQuery ? "query" : fn.isMutation ? "mutation" : "action",
        args: JSON.parse(fn.exportArgs!()) as ValidatorJson,
        handler: fn._handler!,
      });
    }
  }
  return found;
}

const FIX =
  "Check the caller first with a helper from convex/lib/auth.ts or " +
  "convex/lib/access.ts, make it internal, or add it to DELIBERATELY_PUBLIC " +
  "with the reason.";

/** Fills every argument, using the target person's ids wherever one fits. */
function buildArgs(json: ValidatorJson, target: Target, field = ""): unknown {
  switch (json.type) {
    case "id": {
      const id = target.ids[json.tableName];
      if (!id) throw new Error(`Seed a ${json.tableName} row in seedTarget()`);
      return id;
    }
    case "object":
      return Object.fromEntries(
        Object.entries(json.value).map(([name, entry]) => [
          name,
          buildArgs(entry.fieldType, target, name),
        ]),
      );
    case "array":
      return [buildArgs(json.value, target, field)];
    case "union":
      return buildArgs(json.value[0], target, field);
    case "literal":
      return json.value;
    case "number":
      return 1;
    case "boolean":
      return true;
    case "null":
      return null;
    case "any":
      return {};
    case "string":
      return target.strings[field] ?? "value";
  }
}

type Target = { ids: Record<string, string>; strings: Record<string, string> };

const DAY = "2026-06-01";

/** One person with a private challenge and a row in every table that has an owner. */
async function seedTarget(t: ReturnType<typeof convexTest>): Promise<Target> {
  return await t.run(async (ctx) => {
    const users = await ctx.db.insert("users", {
      clerkId: "clerk_target",
      displayName: "Target",
      onboardingComplete: true,
      hasSeenTutorial: false,
      longestStreak: 9,
      lifetimeRestartCount: 4,
      identityStatement: "SECRET statement",
      preferences: { timezone: "UTC", waterUnit: "oz" },
    });
    const challenges = await ctx.db.insert("challenges", {
      userId: users,
      startDate: DAY,
      currentDay: 1,
      status: "active",
      visibility: "private",
      daysTotal: 75,
    });
    await ctx.db.patch(users, { currentChallengeId: challenges });
    const habitDefinitions = await ctx.db.insert("habitDefinitions", {
      challengeId: challenges,
      userId: users,
      name: "SECRET habit",
      blockType: "task",
      isHard: true,
      isActive: true,
      sortOrder: 0,
    });
    const habitEntries = await ctx.db.insert("habitEntries", {
      habitDefinitionId: habitDefinitions,
      challengeId: challenges,
      userId: users,
      dayNumber: 1,
      date: DAY,
      completed: true,
    });
    const _storage = await ctx.storage.store(new Blob(["SECRET photo"]));
    await ctx.db.insert("dailyLogs", {
      challengeId: challenges,
      userId: users,
      dayNumber: 1,
      date: DAY,
      outdoorWorkoutCompleted: true,
      dietFollowed: true,
      noAlcohol: true,
      waterIntakeOz: 128,
      readingMinutes: 20,
      progressPhotoId: _storage,
      progressPhotoThumbId: _storage,
      allRequirementsMet: true,
    });
    const activityFeed = await ctx.db.insert("activityFeed", {
      userId: users,
      type: "day_completed",
      challengeId: challenges,
      dayNumber: 1,
      message: "SECRET activity",
      createdAt: new Date().toISOString(),
    });
    await ctx.db.insert("feedReactions", {
      activityId: activityFeed,
      userId: users,
      emoji: "fire",
      createdAt: new Date().toISOString(),
    });
    const dayPlans = await ctx.db.insert("dayPlans", {
      userId: users,
      challengeId: challenges,
      date: DAY,
      workStart: null,
      workEnd: null,
      windDownAt: "22:00",
    });
    const planBlocks = await ctx.db.insert("planBlocks", {
      userId: users,
      dayPlanId: dayPlans,
      date: DAY,
      kind: "custom",
      title: "SECRET block",
      startMin: 600,
      durationMin: 30,
      reminderEnabled: false,
    });
    const coachThreads = await ctx.db.insert("coachThreads", {
      userId: users,
      title: "SECRET thread",
      source: "coach",
      createdAt: 1,
      updatedAt: 1,
      messageCount: 1,
    });
    await ctx.db.insert("coachMessages", {
      threadId: coachThreads,
      userId: users,
      role: "user",
      content: "SECRET message",
      createdAt: 1,
    });
    await ctx.db.insert("pushSubscriptions", {
      userId: users,
      endpoint: "https://push.example/target",
      keys: { auth: "SECRET auth", p256dh: "SECRET key" },
      platform: "ios",
      createdAt: 1,
      lastSeenAt: 1,
      enabled: true,
    });
    const other = await ctx.db.insert("users", {
      clerkId: "clerk_other",
      displayName: "Other",
      preferences: { timezone: "UTC", waterUnit: "oz" },
    });
    const friendships = await ctx.db.insert("friendships", {
      userId: other,
      friendId: users,
      status: "pending",
      createdAt: DAY,
    });
    return {
      ids: {
        users,
        challenges,
        habitDefinitions,
        habitEntries,
        _storage,
        activityFeed,
        dayPlans,
        planBlocks,
        coachThreads,
        friendships,
      },
      strings: {
        clerkId: "clerk_target",
        endpoint: "https://push.example/target",
        searchTerm: "Target",
        date: DAY,
        startDate: DAY,
        userTimezone: "UTC",
        timezone: "UTC",
      },
    };
  });
}

const TABLES = Object.keys(schema.tables) as Array<keyof typeof schema.tables>;

async function allRows(t: ReturnType<typeof convexTest>) {
  const rows = await t.run(async (ctx) => {
    const found: Array<[string, string]> = [];
    for (const table of TABLES) {
      for (const row of await ctx.db.query(table).collect()) {
        found.push([row._id, JSON.stringify(row)]);
      }
    }
    return found;
  });
  return new Map(rows);
}

type Caller = "signed out" | "a signed-in stranger";

/**
 * Calls the function with the target's ids. With `erased`, the target's rows
 * are deleted first, so the answer shows what the caller is told about ids
 * that lead nowhere.
 */
async function callAgainstTarget(
  fn: PublicFunction,
  caller: Caller,
  { erased }: { erased: boolean },
) {
  const t = convexTest(schema, modules);
  const target = await seedTarget(t);
  const own = await t.run(async (ctx) => {
    const stranger = await ctx.db.insert("users", {
      clerkId: "clerk_stranger",
      displayName: "Stranger",
      preferences: { timezone: "UTC", waterUnit: "oz" },
    });
    const challenge = await ctx.db.insert("challenges", {
      userId: stranger,
      startDate: DAY,
      currentDay: 1,
      status: "active",
      visibility: "private",
    });
    await ctx.db.patch(stranger, { currentChallengeId: challenge });
    return { stranger, challenge };
  });
  if (erased) {
    await t.run(async (ctx) => {
      for (const table of TABLES) {
        for (const row of await ctx.db.query(table).collect()) {
          if (row._id === own.stranger || row._id === own.challenge) continue;
          await ctx.db.delete(row._id);
        }
      }
      await ctx.storage.delete(target.ids._storage as never);
    });
  }
  const before = await allRows(t);
  const as =
    caller === "signed out" ? t : t.withIdentity({ subject: "clerk_stranger" });
  const args = buildArgs(fn.args, target) as Record<string, never>;

  let answer: unknown;
  try {
    if (fn.kind === "query") {
      answer = await as.query(makeFunctionReference<"query">(fn.name), args);
    } else if (fn.kind === "mutation") {
      answer = await as.mutation(makeFunctionReference<"mutation">(fn.name), args);
    } else {
      answer = await as.action(makeFunctionReference<"action">(fn.name), args);
    }
  } catch (error) {
    answer = { threw: error instanceof Error ? error.message : String(error) };
  }

  const after = await allRows(t);
  const damaged = [...before]
    .filter(([id, row]) => after.get(id) !== row)
    .filter(([id]) => id !== own.stranger && id !== own.challenge)
    .map(([id]) => id);
  const targetIds = Object.values(target.ids);
  // Rows the caller added or changed, theirs included, that point at the target.
  const planted = [...after]
    .filter(([id, row]) => before.get(id) !== row)
    .filter(([, row]) => targetIds.some((id) => row.includes(id)))
    .map(([, row]) => row);
  return { answer: JSON.stringify(answer) ?? "undefined", damaged, planted };
}

const functions = await publicFunctions();

// The same call is compared across two databases, so nothing may vary between
// them except whether the target's rows exist.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${DAY}T12:00:00Z`) });
  vi.spyOn(Math, "random").mockReturnValue(0.5);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const checked = functions.filter((fn) => !(fn.name in DELIBERATELY_PUBLIC));

describe("every public function", () => {
  test("is found by these tests", () => {
    // Guards the guard: an empty scan would pass everything below.
    const names = functions.map((fn) => fn.name);
    expect(names).toContain("challenges:getChallenge");
    expect(names).toContain("friends:searchUsers");
    expect(names).toContain("personalize:chat");
    for (const listed of [
      ...Object.keys(DELIBERATELY_PUBLIC),
      ...Object.keys(REACHES_STRANGERS),
    ]) {
      expect(names, `${listed} is listed but no longer public`).toContain(listed);
    }
  });

  test.each(checked)(
    "$name asks who is calling before it touches any data",
    async ({ name, handler, args }) => {
      const t = convexTest(schema, modules);
      const target = await seedTarget(t);
      const getUserIdentity = vi.fn(async () => null);
      const touched: string[] = [];
      const ctx = new Proxy(
        { auth: { getUserIdentity } },
        {
          get(real, property) {
            if (property in real) return Reflect.get(real, property);
            touched.push(String(property));
            throw new Error(`used ctx.${String(property)}`);
          },
        },
      );

      try {
        await handler(ctx, buildArgs(args, target));
      } catch {
        // Refusing is fine. What matters is what it did before refusing.
      }

      expect(touched, `${name} served a signed-out caller. ${FIX}`).toEqual([]);
      expect(
        getUserIdentity,
        `${name} never asked who is calling. ${FIX}`,
      ).toHaveBeenCalled();
    },
  );

  describe.each<Caller>(["signed out", "a signed-in stranger"])(
    "called by %s with someone else's ids",
    (caller) => {
      test.each(checked)("$name leaves their rows alone", async (fn) => {
        const real = await callAgainstTarget(fn, caller, { erased: false });
        expect(real.damaged, `${fn.name} changed someone else's rows`).toEqual([]);
        expect(real.answer).not.toContain("SECRET");
        if (caller === "a signed-in stranger" && fn.name in REACHES_STRANGERS) {
          return;
        }
        expect(real.planted, `${fn.name} saved a link to their data`).toEqual([]);

        const gone = await callAgainstTarget(fn, caller, { erased: true });
        expect(
          real.answer,
          `${fn.name} answers differently when the ids are real. ${FIX}`,
        ).toBe(gone.answer);
      });
    },
  );
});
