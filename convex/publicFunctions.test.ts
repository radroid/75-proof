/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Id } from "./_generated/dataModel";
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
    "Always empty. Stays callable for installed versions that might ask.",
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
  kind: "query" | "mutation" | "action" | "http";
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
        isHttp?: boolean;
        exportArgs?: () => string;
        _handler?: PublicFunction["handler"];
      } | null;
      if (!fn?.isPublic && !fn?.isHttp) continue;
      found.push({
        name: `${path.slice(2, -3)}:${exportName}`,
        kind: fn.isHttp
          ? "http"
          : fn.isQuery
            ? "query"
            : fn.isMutation
              ? "mutation"
              : "action",
        args: fn.exportArgs
          ? (JSON.parse(fn.exportArgs()) as ValidatorJson)
          : { type: "any" },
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

/**
 * One way to fill in a function's arguments. The plain one uses the target's
 * ids everywhere; the others look for a check that only covers some of them.
 */
type Shape = {
  label: string;
  /** Which member of each union to use. */
  branch?: number;
  /** Leave optional arguments out. */
  requiredOnly?: boolean;
  /** Use the target's id for this field only, and the caller's own elsewhere. */
  onlyTheirs?: string;
  /** Finish the target's challenge first. It is active otherwise. */
  challengeStatus?: "completed" | "failed";
};

/** Text arguments that are saved or displayed, never used to look someone up. */
const HARMLESS_TEXT = [
  "ageRange",
  "auth",
  "avatarUrl",
  "bio",
  "category",
  "content",
  "defaultEnd",
  "defaultStart",
  "emoji",
  "eveningTime",
  "goals",
  "healthConditions",
  "icon",
  "identityStatement",
  "morningTime",
  "notes",
  "p256dh",
  "reminderTime",
  "selectedTemplateSlug",
  "slug",
  "statement",
  "templateSlug",
  "title",
  "unit",
  "userAgent",
  "windDownAt",
  "workEnd",
  "workStart",
];

function buildArgs(
  json: ValidatorJson,
  target: Target,
  own: Target = target,
  shape: Shape = { label: "" },
  field = "",
): unknown {
  switch (json.type) {
    case "id": {
      const from =
        shape.onlyTheirs === undefined || shape.onlyTheirs === field
          ? target
          : own;
      const id = from.ids[json.tableName];
      if (!id) throw new Error(`Seed a ${json.tableName} row in seedPerson()`);
      return id;
    }
    case "object":
      return Object.fromEntries(
        Object.entries(json.value)
          .filter(([, entry]) => !(entry.optional && shape.requiredOnly))
          .map(([name, entry]) => [
            name,
            buildArgs(entry.fieldType, target, own, shape, name),
          ]),
      );
    case "array":
      return [buildArgs(json.value, target, own, shape, field)];
    case "union": {
      const member = Math.min(shape.branch ?? 0, json.value.length - 1);
      return buildArgs(json.value[member], target, own, shape, field);
    }
    case "literal":
      return json.value;
    case "number":
      return 1;
    case "boolean":
      return true;
    case "null":
      return null;
    case "any":
      throw new Error("Declare the arguments: these tests can't fill in v.any().");
    case "string":
      if (field in target.strings) return target.strings[field];
      if (HARMLESS_TEXT.includes(field)) return "value";
      throw new Error(
        `Can "${field}" find a person or a row? Then declare it with v.id(...) ` +
          "or add the target's own value to the strings in seedPerson(). If it " +
          "is only ever saved or displayed, add it to HARMLESS_TEXT.",
      );
    default:
      throw new Error(`Teach buildArgs() to fill in ${JSON.stringify(json)}.`);
  }
}

function shapesOf(args: ValidatorJson): Shape[] {
  const idFields = new Set<string>();
  let branches = 1;
  let hasOptional = false;
  const visit = (json: ValidatorJson, field: string) => {
    if (json.type === "id") idFields.add(field);
    if (json.type === "array") visit(json.value, field);
    if (json.type === "union") {
      branches = Math.max(branches, json.value.length);
      for (const member of json.value) visit(member, field);
    }
    if (json.type === "object") {
      for (const [name, entry] of Object.entries(json.value)) {
        hasOptional ||= entry.optional;
        visit(entry.fieldType, name);
      }
    }
  };
  visit(args, "");

  const shapes: Shape[] = [{ label: "their ids" }];
  for (let branch = 1; branch < branches; branch++) {
    shapes.push({ label: `their ids, union member ${branch}`, branch });
  }
  if (hasOptional) {
    shapes.push({ label: "their ids, required only", requiredOnly: true });
  }
  for (const challengeStatus of ["completed", "failed"] as const) {
    if (JSON.stringify(args).includes('"tableName":"challenges"')) {
      shapes.push({ label: `their ${challengeStatus} challenge`, challengeStatus });
    }
  }
  if (idFields.size > 1) {
    for (const onlyTheirs of idFields) {
      shapes.push({ label: `only ${onlyTheirs} theirs`, onlyTheirs });
    }
  }
  return shapes;
}

type Target = { ids: Record<string, string>; strings: Record<string, string> };

const DAY = "2026-06-01";

/**
 * One person with a row in every table that has an owner. `mark` goes in the
 * content nobody else may see.
 */
async function seedPerson(
  t: ReturnType<typeof convexTest>,
  name: "target" | "stranger",
  mark: string,
  visibility: "private" | "public" = "private",
): Promise<Target> {
  return await t.run(async (ctx) => {
    const users = await ctx.db.insert("users", {
      clerkId: `clerk_${name}`,
      // An address, so a function that sends the stored name as it is fails.
      displayName: `${name}.${mark}@${name}-mail.test`,
      onboardingComplete: true,
      hasSeenTutorial: false,
      longestStreak: 9,
      lifetimeRestartCount: 4,
      avatarUrl: `https://img.example/${name}`,
      identityStatement: `${mark} statement`,
      onboarding: {
        completedAt: DAY,
        ageRange: `${mark} age`,
        healthConditions: [`${mark} condition`],
        goals: [`${mark} goal`],
        healthAdvisoryAcknowledged: true,
        setupTier: "added",
      },
      coachMemory: {
        enabled: true,
        ttlDays: 90,
        ttlOptOut: false,
        bio: `${mark} bio`,
        facts: [`${mark} fact`],
        updatedAt: 1,
      },
      preferences: { timezone: "UTC", waterUnit: "oz" },
    });
    const challenges = await ctx.db.insert("challenges", {
      userId: users,
      startDate: DAY,
      currentDay: 1,
      status: "active",
      visibility,
      templateSlug: `${mark} template`,
      daysTotal: 75,
    });
    await ctx.db.patch(users, { currentChallengeId: challenges });
    const habitDefinitions = await ctx.db.insert("habitDefinitions", {
      challengeId: challenges,
      userId: users,
      name: `${mark} habit`,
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
    const _storage = await ctx.storage.store(new Blob([`${mark} photo`]));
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
      workout1: {
        type: "yoga",
        name: `${mark} workout`,
        durationMinutes: 45,
        isOutdoor: false,
      },
      progressPhotoId: _storage,
      progressPhotoThumbId: _storage,
      photoAttachedFresh: true,
      allRequirementsMet: true,
    });
    const activityFeed = await ctx.db.insert("activityFeed", {
      userId: users,
      type: "day_completed",
      challengeId: challenges,
      dayNumber: 1,
      message: `${mark} activity`,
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
      title: `${mark} block`,
      startMin: 600,
      durationMin: 30,
      reminderEnabled: false,
    });
    const coachThreads = await ctx.db.insert("coachThreads", {
      userId: users,
      title: `${mark} thread`,
      source: "coach",
      createdAt: 1,
      updatedAt: 1,
      messageCount: 1,
    });
    await ctx.db.insert("coachMessages", {
      threadId: coachThreads,
      userId: users,
      role: "user",
      content: `${mark} message`,
      createdAt: 1,
    });
    await ctx.db.insert("pushSubscriptions", {
      userId: users,
      endpoint: `https://push.example/${name}`,
      keys: { auth: `${mark} auth`, p256dh: `${mark} key` },
      platform: "ios",
      createdAt: 1,
      lastSeenAt: 1,
      enabled: true,
    });
    const other = await ctx.db.insert("users", {
      clerkId: `clerk_other_${name}`,
      displayName: "Other",
      preferences: { timezone: "UTC", waterUnit: "oz" },
    });
    const friendships = await ctx.db.insert("friendships", {
      userId: other,
      friendId: users,
      status: "pending",
      createdAt: DAY,
    });
    await ctx.db.insert("connectedDevices", {
      userId: users,
      provider: "oura",
      accessToken: `${mark} token`,
      isActive: true,
    });
    await ctx.db.insert("nudges", {
      fromUserId: other,
      toUserId: users,
      createdAt: new Date().toISOString(),
    });
    await ctx.db.insert("coachAuditLog", {
      userId: users,
      action: "export",
      detail: `${mark} audit`,
      createdAt: 1,
    });
    await ctx.db.insert("notificationDeliveries", {
      userId: users,
      slot: "morning",
      localDate: DAY,
      sentAt: 1,
    });
    await ctx.db.insert("blockReminderDeliveries", {
      userId: users,
      blockId: planBlocks,
      localDate: DAY,
      sentAt: 1,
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
        clerkId: `clerk_${name}`,
        externalId: "value",
        endpoint: `https://push.example/${name}`,
        searchTerm: name,
        query: name,
        displayName: name,
        name,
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

type Caller = "signed out" | "a stranger" | "a friend" | "someone they blocked";

/**
 * Calls the function with the target's ids. With `erased`, the target's rows
 * are deleted first, so the answer shows what the caller is told about ids
 * that lead nowhere.
 */
async function callAgainstTarget(
  fn: PublicFunction,
  caller: Caller,
  shape: Shape,
  { erased }: { erased: boolean },
) {
  const t = convexTest(schema, modules);
  const target = await seedPerson(
    t,
    "target",
    "SECRET",
    // Blocked people get nothing even from a public challenge; friends get
    // nothing from a private one.
    caller === "someone they blocked" ? "public" : "private",
  );
  const theirRows = [...(await allRows(t)).keys()];
  const own = await seedPerson(t, "stranger", "own");
  if (caller === "a friend" || caller === "someone they blocked") {
    await t.run((ctx) =>
      ctx.db.insert("friendships", {
        userId: target.ids.users as Id<"users">,
        friendId: own.ids.users as Id<"users">,
        status: caller === "a friend" ? "accepted" : "blocked",
        createdAt: DAY,
      }),
    );
  }
  if (shape.challengeStatus) {
    await t.run((ctx) =>
      ctx.db.patch(target.ids.challenges as Id<"challenges">, {
        status: shape.challengeStatus,
      }),
    );
  }
  if (erased) {
    await t.run(async (ctx) => {
      for (const id of theirRows) await ctx.db.delete(id as Id<"users">);
      await ctx.storage.delete(target.ids._storage as Id<"_storage">);
    });
  }
  const before = await allRows(t);
  const as =
    caller === "signed out" ? t : t.withIdentity({ subject: "clerk_stranger" });
  const args = buildArgs(fn.args, target, own, shape) as Record<string, never>;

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
  const damaged = theirRows.filter((id) => after.get(id) !== before.get(id));
  const targetIds = Object.values(target.ids);
  const namesTarget = (saved: string) => targetIds.some((id) => saved.includes(id));
  // Rows the caller added or changed, theirs included, that point at the target.
  const planted = [...after]
    .filter(([id, row]) => before.get(id) !== row && namesTarget(row))
    .map(([, row]) => row);
  // Work left to run later, such as a push notification to the target.
  const scheduled = await t.run(async (ctx) =>
    (await ctx.db.system.query("_scheduled_functions").collect())
      .map((job) => JSON.stringify([job.name, job.args]))
      .filter(namesTarget),
  );
  const sent = JSON.stringify(args);
  const text = JSON.stringify(answer) ?? "undefined";
  return {
    answer: text,
    // Friends and blocked people may be told who the target is, but nothing else.
    reveals: Object.entries(target.ids)
      .filter(([table]) => table !== "users" && table !== "friendships")
      .filter(([, id]) => text.includes(id) && !sent.includes(id))
      .map(([table]) => table),
    damaged,
    planted: [...planted, ...scheduled],
  };
}

const functions = await publicFunctions();

// The same call is compared across two databases, so nothing may vary between
// them except whether the target's rows exist.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${DAY}T12:00:00Z`) });
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  vi.stubGlobal("fetch", async () => {
    throw new Error("No network in tests");
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const listed = functions.filter((fn) => fn.name in DELIBERATELY_PUBLIC);
const checked = functions.filter((fn) => !(fn.name in DELIBERATELY_PUBLIC));

describe("every public function", () => {
  test("is found by these tests", () => {
    // Guards the guard: an empty scan would pass everything below.
    const names = functions.map((fn) => fn.name);
    expect(names).toContain("challenges:getChallenge");
    expect(names).toContain("friends:searchUsers");
    expect(names).toContain("personalize:chat");
    for (const name of [
      ...Object.keys(DELIBERATELY_PUBLIC),
      ...Object.keys(REACHES_STRANGERS),
    ]) {
      expect(names, `${name} is listed but no longer public`).toContain(name);
    }
  });

  test("is tried against a row in every table that has an owner", async () => {
    const t = convexTest(schema, modules);
    await seedPerson(t, "target", "SECRET");
    const rows = [...(await allRows(t)).keys()];
    for (const table of TABLES) {
      const { documentType } = (
        schema.tables[table] as unknown as {
          export: () => { documentType: ValidatorJson };
        }
      ).export();
      if (!JSON.stringify(documentType).includes('"tableName":"users"')) continue;
      expect(
        rows.some((id) => id.endsWith(table)),
        `Seed a ${table} row in seedPerson()`,
      ).toBe(true);
    }
  });

  test("is a query, mutation or action, because HTTP endpoints aren't tried here", () => {
    expect(functions.filter((fn) => fn.kind === "http").map((fn) => fn.name)).toEqual([]);
    expect(Object.keys(modules)).not.toContain("./http.ts");
  });

  test.each(listed)(
    "$name is listed as public, so it says nothing about anyone",
    async (fn) => {
      const shape = { label: "" };
      const real = await callAgainstTarget(fn, "signed out", shape, { erased: false });
      const gone = await callAgainstTarget(fn, "signed out", shape, { erased: true });
      expect(real.answer).toBe(gone.answer);
      expect(real.damaged).toEqual([]);
    },
  );

  test.each(checked)(
    "$name asks who is calling before it touches any data",
    async ({ name, handler, args }) => {
      const t = convexTest(schema, modules);
      const target = await seedPerson(t, "target", "SECRET");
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

      const filled = buildArgs(args, target);
      try {
        await handler(ctx, filled);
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

  const attempts = checked.flatMap((fn) =>
    shapesOf(fn.args).map((shape) => ({ name: fn.name, using: shape.label, fn, shape })),
  );

  describe.each<Caller>(["signed out", "a stranger"])("called by %s", (caller) => {
    test.each(attempts)("$name leaves others' rows alone, using $using", async ({ fn, shape }) => {
      const real = await callAgainstTarget(fn, caller, shape, { erased: false });
      expect(real.damaged, `${fn.name} changed someone else's rows`).toEqual([]);
      expect(real.answer).not.toContain("SECRET");
      if (caller === "a stranger" && fn.name in REACHES_STRANGERS) return;
      expect(real.planted, `${fn.name} saved a link to their data`).toEqual([]);

      const gone = await callAgainstTarget(fn, caller, shape, { erased: true });
      expect(
        real.answer,
        `${fn.name} answers differently when the ids are real. ${FIX}`,
      ).toBe(gone.answer);
    });
  });

  // Some accounts are named after an email address. People they share
  // everything with may be told a name, but only the one from nameForOthers().
  describe.each(["accepted", "pending"] as const)("with an %s friendship", (status) => {
    test.each(checked)("$name never passes on an email address as a name", async (fn) => {
      for (const asked of ["target", "caller"] as const) {
        const t = convexTest(schema, modules);
        const target = await seedPerson(t, "target", "SECRET", "public");
        const own = await seedPerson(t, "stranger", "own", "public");
        const [from, to] = asked === "target" ? [own, target] : [target, own];
        await t.run(async (ctx) => {
          await ctx.db.insert("friendships", {
            userId: from.ids.users as Id<"users">,
            friendId: to.ids.users as Id<"users">,
            status,
            createdAt: DAY,
          });
          await ctx.db.insert("nudges", {
            fromUserId: target.ids.users as Id<"users">,
            toUserId: own.ids.users as Id<"users">,
            createdAt: new Date().toISOString(),
          });
        });
        const as = t.withIdentity({ subject: "clerk_stranger" });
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
          answer = String(error);
        }
        expect(JSON.stringify(answer) ?? "", `${fn.name}: use nameForOthers()`).not.toMatch(
          /target-mail/i,
        );
        // What runs later, such as a notification, reaches the other person.
        const scheduled = await t.run(async (ctx) =>
          (await ctx.db.system.query("_scheduled_functions").collect()).map((job) => job.args),
        );
        expect(JSON.stringify(scheduled), `${fn.name}: use nameForOthers()`).not.toMatch(
          /stranger-mail|target-mail/i,
        );
      }
    });
  });

  // These two may be told the person exists, so only what they see and change
  // is checked.
  describe.each<Caller>(["a friend", "someone they blocked"])("called by %s", (caller) => {
    test.each(attempts)("$name keeps private things private, using $using", async ({ fn, shape }) => {
      const { answer, reveals, damaged } = await callAgainstTarget(fn, caller, shape, {
        erased: false,
      });
      expect(answer).not.toContain("SECRET");
      expect(reveals, `${fn.name} answered with these rows`).toEqual([]);
      expect(damaged, `${fn.name} changed someone else's rows`).toEqual([]);
    });
  });
});
