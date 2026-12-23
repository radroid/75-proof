import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  // User Profile (extends Clerk user)
  users: defineTable({
    clerkId: v.string(),
    displayName: v.string(),
    avatarUrl: v.optional(v.string()),
    currentChallengeId: v.optional(v.id("challenges")),
    lifetimeRestartCount: v.optional(v.number()),
    longestStreak: v.optional(v.number()),
    preferences: v.object({
      timezone: v.string(),
      reminderTime: v.optional(v.string()),
      waterUnit: v.union(v.literal("oz"), v.literal("ml")),
      sharing: v.optional(v.object({
        showStreak: v.boolean(),
        showDayNumber: v.boolean(),
        showCompletionStatus: v.boolean(),
        showHabits: v.optional(v.boolean()),
      })),
      notifications: v.optional(v.object({
        enabled: v.boolean(),
        morningReminder: v.boolean(),
        eveningReminder: v.boolean(),
        morningTime: v.string(), // "HH:mm" local
        eveningTime: v.string(), // "HH:mm" local
        // Social push opt-outs. Optional — absent means "on" (existing
        // users predate these toggles and shouldn't go silent).
        nudges: v.optional(v.boolean()),
        reactions: v.optional(v.boolean()),
      })),
      // After-work Plan: the user's saved "usual" work schedule used to
      // pre-fill each day's plan. Optional — absent means the Plan page
      // prompts the user to set hours on first run.
      workSchedule: v.optional(v.object({
        defaultStart: v.string(), // "HH:mm" local
        defaultEnd: v.string(), // "HH:mm" local
        windDownAt: v.string(), // "HH:mm" — end of the usable evening window
        workdays: v.array(v.number()), // 0=Sun … 6=Sat
      })),
    }),
    onboardingComplete: v.optional(v.boolean()),
    hasSeenTutorial: v.optional(v.boolean()),
    onboarding: v.optional(v.object({
      completedAt: v.string(),
      ageRange: v.optional(v.string()),
      healthConditions: v.optional(v.array(v.string())),
      goals: v.optional(v.array(v.string())),
      healthAdvisoryAcknowledged: v.boolean(),
      setupTier: v.union(v.literal("original"), v.literal("customized"), v.literal("added")),
      // Routine catalog slug the user picked during onboarding (e.g.
      // "original-75-hard", "30-day-yoga"). Optional for legacy users.
      templateSlug: v.optional(v.string()),
    })),
    // PD-8: User-authored identity statement, harvested in onboarding and
    // editable later. The Progress identity card prefers this over the
    // generated formation-stage copy when present. Capped at 140 chars.
    identityStatement: v.optional(v.string()),
    // C-1: Persistent coach memory. Opt-in (default off).
    // The active surface is `bio` — a short, friendly third-person
    // paragraph (≤ 600 chars) about the user, written in their first
    // name. The writer prompt is responsible for redacting display
    // name, email, and other free-text identifiers before it lands.
    // `facts` is the legacy bullet-list shape kept around for graceful
    // migration; the writer folds any remaining entries into the new
    // bio on its next run and clears the array.
    coachMemory: v.optional(v.object({
      enabled: v.boolean(),
      // Days before TTL purge. 90 = default; ttlOptOut bypasses purge.
      ttlDays: v.number(),
      ttlOptOut: v.boolean(),
      // Active memory surface — single paragraph, ≤ 600 chars.
      bio: v.optional(v.string()),
      // Legacy: distilled facts from the bullet-list memory model.
      // Read once during migration, then cleared.
      facts: v.array(v.string()),
      // ms since epoch — used by the TTL cron and surfaced in the UI
      // as "last updated".
      updatedAt: v.number(),
    })),
  })
    .index("by_clerk_id", ["clerkId"])
    .searchIndex("search_displayName", { searchField: "displayName" }),

  // C-2: Coach chat threads. One row per conversation. The first AI
  // onboarding chat is auto-promoted into a thread on first dashboard
  // visit so its context isn't lost.
  coachThreads: defineTable({
    userId: v.id("users"),
    title: v.string(),
    // Where this thread originated. "onboarding" = auto-promoted from
    // the personalize chat; "coach" = started in /dashboard/coach;
    // "imported" = reserved for future import flows.
    source: v.union(
      v.literal("onboarding"),
      v.literal("coach"),
      v.literal("imported"),
    ),
    createdAt: v.number(),
    updatedAt: v.number(),
    // Number of messages in this thread (denormalized for cheap list
    // queries — incremented in appendMessages).
    messageCount: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_user_updated", ["userId", "updatedAt"]),

  // C-2: Individual coach turns. Stored separately from threads so a
  // long thread doesn't bloat the parent doc and so we can paginate.
  coachMessages: defineTable({
    threadId: v.id("coachThreads"),
    userId: v.id("users"),
    role: v.union(v.literal("user"), v.literal("assistant")),
    content: v.string(),
    createdAt: v.number(),
  })
    .index("by_thread", ["threadId"])
    .index("by_thread_created", ["threadId", "createdAt"])
    .index("by_user", ["userId"]),

  // C-1/C-2/C-5: Append-only audit log. Captures every memory write,
  // memory purge, thread delete, forget-me, and export so users can
  // see exactly what was stored and when. The export bundle includes
  // this log verbatim.
  coachAuditLog: defineTable({
    userId: v.id("users"),
    action: v.union(
      v.literal("memory_write"),
      v.literal("memory_edit_manual"),
      v.literal("memory_purge_manual"),
      v.literal("memory_purge_ttl"),
      v.literal("memory_settings_changed"),
      v.literal("thread_delete"),
      v.literal("thread_create"),
      v.literal("forget_me"),
      v.literal("export"),
    ),
    // Free-text detail for human-readable display. Kept short. Avoid
    // PII — the action name + counts are usually enough.
    detail: v.string(),
    createdAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_user_created", ["userId", "createdAt"]),

  // Challenge Instance (one per attempt)
  challenges: defineTable({
    userId: v.id("users"),
    startDate: v.string(), // ISO date
    currentDay: v.number(), // 1..daysTotal (or unbounded in habit-tracker mode)
    status: v.union(
      v.literal("active"),
      v.literal("completed"),
      v.literal("failed")
    ),
    failedOnDay: v.optional(v.number()),
    restartCount: v.optional(v.number()),
    visibility: v.union(
      v.literal("private"),
      v.literal("friends"),
      v.literal("public")
    ),
    setupTier: v.optional(v.union(v.literal("original"), v.literal("customized"), v.literal("added"))),
    // Target challenge length. Absent on legacy rows — read sites treat
    // missing as the original 75-day default via effectiveDaysTotal().
    daysTotal: v.optional(v.number()),
    // When true the challenge has no end date (habit-tracker mode); the
    // daysTotal field is ignored for completion logic.
    isHabitTracker: v.optional(v.boolean()),
    // Routine catalog slug. Absent on legacy rows.
    templateSlug: v.optional(v.string()),
  })
    .index("by_user", ["userId"])
    .index("by_status", ["status"]),

  // Daily Log (one per day per challenge)
  dailyLogs: defineTable({
    challengeId: v.id("challenges"),
    userId: v.id("users"),
    dayNumber: v.number(),
    date: v.string(), // ISO date

    // Daily habit fields (legacy schema — kept for back-compat with the
    // pre-`habitDefinitions` system).
    workout1: v.optional(
      v.object({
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
      })
    ),
    workout2: v.optional(
      v.object({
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
      })
    ),
    outdoorWorkoutCompleted: v.boolean(),
    dietFollowed: v.boolean(),
    noAlcohol: v.boolean(),
    waterIntakeOz: v.number(), // in oz (goal: 128oz / 1 gallon)
    readingMinutes: v.number(), // goal: 10 pages ~= 20 min
    progressPhotoId: v.optional(v.id("_storage")),
    progressPhotoThumbId: v.optional(v.id("_storage")),
    // Set when the photo was attached right after its upload, which shows the
    // log's owner uploaded it. Unset on logs from before that was checked.
    photoAttachedFresh: v.optional(v.boolean()),

    // Computed
    allRequirementsMet: v.boolean(),
    completedAt: v.optional(v.string()), // ISO timestamp

    // Set on rows produced by the reconciliation dialog's self-attest path.
    // Consumers that aggregate real activity (lifetime stats, social feeds)
    // should ignore backfilled rows; the fields below are synthetic markers,
    // not logged workouts.
    backfilled: v.optional(v.boolean()),
  })
    .index("by_challenge", ["challengeId"])
    .index("by_user", ["userId"])
    .index("by_challenge_day", ["challengeId", "dayNumber"])
    .index("by_date", ["userId", "date"])
    .index("by_progress_photo", ["progressPhotoId"])
    .index("by_progress_photo_thumb", ["progressPhotoThumbId"]),

  // Friend relationships
  friendships: defineTable({
    userId: v.id("users"),
    friendId: v.id("users"),
    status: v.union(
      v.literal("pending"),
      v.literal("accepted"),
      v.literal("declined"),
      v.literal("blocked")
    ),
    createdAt: v.string(),
  })
    .index("by_user", ["userId"])
    .index("by_friend", ["friendId"])
    .index("by_user_status", ["userId", "status"])
    .index("by_user_friend", ["userId", "friendId"]),

  // Activity Feed Item
  activityFeed: defineTable({
    userId: v.id("users"),
    type: v.union(
      v.literal("day_completed"),
      v.literal("challenge_started"),
      v.literal("challenge_completed"),
      v.literal("challenge_failed"),
      v.literal("milestone")
    ),
    challengeId: v.id("challenges"),
    dayNumber: v.optional(v.number()),
    message: v.string(),
    createdAt: v.string(),
    // Set on rows produced by the reconciliation dialog's "mark complete"
    // path. Friend and public feeds filter these out so self-attested
    // backfills don't fan out socially; the user still sees them in their
    // own personal feed.
    backfilled: v.optional(v.boolean()),
  })
    .index("by_user", ["userId"])
    .index("by_created", ["createdAt"])
    .index("by_user_created", ["userId", "createdAt"]),

  // Nudges — lightweight friendly pings between friends
  nudges: defineTable({
    fromUserId: v.id("users"),
    toUserId: v.id("users"),
    createdAt: v.string(),
    seenAt: v.optional(v.string()),
  })
    .index("by_to", ["toUserId"])
    .index("by_to_created", ["toUserId", "createdAt"])
    .index("by_from_to_created", ["fromUserId", "toUserId", "createdAt"]),

  // Reactions on activity feed items (emoji cheers)
  // emoji stores either a legacy key ("fire"|"muscle"|"clap"|"heart") or a
  // raw unicode emoji sequence; UI maps legacy keys to glyphs for display.
  feedReactions: defineTable({
    activityId: v.id("activityFeed"),
    userId: v.id("users"),
    emoji: v.string(),
    createdAt: v.string(),
  })
    .index("by_activity", ["activityId"])
    .index("by_activity_user", ["activityId", "userId"])
    .index("by_activity_user_emoji", ["activityId", "userId", "emoji"]),

  // Habit Definitions — what habits a challenge tracks (new onboarding system)
  habitDefinitions: defineTable({
    challengeId: v.id("challenges"),
    userId: v.id("users"),
    name: v.string(),
    blockType: v.union(v.literal("task"), v.literal("counter")),
    target: v.optional(v.number()),
    unit: v.optional(v.string()),
    isHard: v.boolean(),
    isActive: v.boolean(),
    sortOrder: v.number(),
    category: v.optional(v.string()),
    icon: v.optional(v.string()),
    // After-work Plan: editable estimated block length (minutes) and whether
    // the habit lands on the timeline or in the "anytime" tray. Both optional
    // — heuristics fill the gap when absent (no migration needed).
    estimatedMinutes: v.optional(v.number()),
    defaultPlacement: v.optional(
      v.union(v.literal("timeline"), v.literal("anytime")),
    ),
  })
    .index("by_challenge", ["challengeId"])
    .index("by_user", ["userId"]),

  // Habit Entries — daily completion per habit (new onboarding system)
  habitEntries: defineTable({
    habitDefinitionId: v.id("habitDefinitions"),
    challengeId: v.id("challenges"),
    userId: v.id("users"),
    dayNumber: v.number(),
    date: v.string(),
    completed: v.boolean(),
    value: v.optional(v.number()),
  })
    .index("by_challenge_day", ["challengeId", "dayNumber"])
    .index("by_habit_day", ["habitDefinitionId", "dayNumber"]),

  // Web Push subscriptions — one row per registered browser/device.
  // We look up by endpoint because that's what the browser uniquely
  // issues per subscription; a single user may have many devices.
  pushSubscriptions: defineTable({
    userId: v.id("users"),
    endpoint: v.string(),
    keys: v.object({ auth: v.string(), p256dh: v.string() }),
    userAgent: v.optional(v.string()),
    platform: v.union(v.literal("ios"), v.literal("android"), v.literal("desktop")),
    createdAt: v.number(),
    lastSeenAt: v.number(),
    enabled: v.boolean(),
  })
    .index("by_user", ["userId"])
    .index("by_endpoint", ["endpoint"]),

  // Push notification delivery log — one row per (user, slot, localDate) once
  // a reminder has been enqueued. Prevents duplicate sends when the cron
  // fires multiple times within a user's reminder window.
  notificationDeliveries: defineTable({
    userId: v.id("users"),
    slot: v.union(v.literal("morning"), v.literal("evening")),
    localDate: v.string(), // YYYY-MM-DD in user's timezone
    sentAt: v.number(),
  }).index("by_user_slot_date", ["userId", "slot", "localDate"]),

  // Curated routine templates browsable during onboarding. v1 reads from a
  // static seed in lib/routine-templates.ts when this table is empty; the
  // table + vectorIndex are registered now so deep-research-driven catalog
  // ingestion in v2 doesn't need a schema migration.
  routineTemplates: defineTable({
    slug: v.string(),
    title: v.string(),
    summary: v.string(),
    description: v.string(),
    category: v.union(
      v.literal("discipline"),
      v.literal("wellness"),
      v.literal("fitness"),
      v.literal("mind"),
      v.literal("custom")
    ),
    daysTotal: v.number(),
    lockedDuration: v.boolean(),
    isHabitTracker: v.boolean(),
    strictMode: v.boolean(),
    difficulty: v.union(
      v.literal("beginner"),
      v.literal("intermediate"),
      v.literal("advanced")
    ),
    recommendedGoals: v.array(v.string()),
    source: v.object({
      kind: v.union(
        v.literal("official"),
        v.literal("influencer"),
        v.literal("community"),
        v.literal("ai-generated")
      ),
      attribution: v.optional(v.string()),
      sourceUrl: v.optional(v.string()),
    }),
    habits: v.array(
      v.object({
        name: v.string(),
        blockType: v.union(v.literal("task"), v.literal("counter")),
        target: v.optional(v.number()),
        unit: v.optional(v.string()),
        isHard: v.boolean(),
        category: v.string(),
        icon: v.string(),
        sortOrder: v.number(),
      })
    ),
    heroIcon: v.string(),
    popularity: v.optional(v.number()),
    version: v.number(),
    // Embedding vector for similarity search. Sized to OpenAI
    // text-embedding-3-small. Stays undefined in v1 — the vectorIndex
    // is registered now so future backfills don't require a schema change.
    embedding: v.optional(v.array(v.float64())),
  })
    .index("by_slug", ["slug"])
    .vectorIndex("by_embedding", {
      vectorField: "embedding",
      dimensions: 1536,
      filterFields: ["category"],
    }),

  // Catalog of 80+ widely-followed routines from the deep-research report
  // (POPULAR_ROUTINES.md), embedded for the AI Coach's RAG over user
  // intents. Distinct from `routineTemplates` — those are instantiable
  // habit definitions; these are descriptive entries for chat retrieval.
  popularRoutines: defineTable({
    slug: v.string(),
    title: v.string(),
    category: v.union(
      v.literal("fitness"),
      v.literal("skill-building"),
      v.literal("productivity"),
      v.literal("personal-development")
    ),
    summary: v.string(),
    whatItIs: v.string(),
    duration: v.string(),
    trackingChecklist: v.array(v.string()),
    whyItMatters: v.string(),
    caveat: v.optional(v.string()),
    tags: v.array(v.string()),
    sourceUrl: v.optional(v.string()),
    // Concatenated text used to build the embedding — stored so we can
    // detect drift and re-embed only when the source content changes.
    embeddingText: v.optional(v.string()),
    embedding: v.optional(v.array(v.float64())),
  })
    .index("by_slug", ["slug"])
    .index("by_category", ["category"])
    .vectorIndex("by_embedding", {
      vectorField: "embedding",
      dimensions: 1536,
      filterFields: ["category"],
    }),

  // Connected health devices
  connectedDevices: defineTable({
    userId: v.id("users"),
    provider: v.union(
      v.literal("apple_health"),
      v.literal("oura"),
      v.literal("whoop")
    ),
    accessToken: v.optional(v.string()),
    refreshToken: v.optional(v.string()),
    expiresAt: v.optional(v.string()),
    lastSyncAt: v.optional(v.string()),
    isActive: v.boolean(),
  })
    .index("by_user", ["userId"])
    .index("by_user_provider", ["userId", "provider"]),

  // ===== After-work Plan timeline =====
  // One row per user per day: the work window + wind-down bound.
  dayPlans: defineTable({
    userId: v.id("users"),
    challengeId: v.id("challenges"),
    date: v.string(), // YYYY-MM-DD in user's timezone
    workStart: v.union(v.string(), v.null()), // "HH:mm" | null (day off / unset)
    workEnd: v.union(v.string(), v.null()),
    windDownAt: v.string(), // "HH:mm"
    arrangedAt: v.optional(v.number()),
  })
    .index("by_user_date", ["userId", "date"])
    .index("by_user", ["userId"]),

  // One row per scheduled block. A separate table (not an embedded array) so a
  // drag/resize patches a single row and each block has a stable id used for
  // reminder dedupe.
  planBlocks: defineTable({
    userId: v.id("users"),
    dayPlanId: v.id("dayPlans"),
    date: v.string(), // denormalized for cheap by-day + cron scans
    habitDefinitionId: v.optional(v.id("habitDefinitions")),
    kind: v.union(
      v.literal("habit"),
      v.literal("break"),
      v.literal("custom"),
      v.literal("busy"),
    ),
    title: v.optional(v.string()), // for break/custom/busy; habit blocks read the habit name
    startMin: v.number(), // minutes from local midnight
    durationMin: v.number(),
    reminderEnabled: v.boolean(),
    reminderSentAt: v.optional(v.number()), // ms epoch once a push has been sent
    source: v.optional(v.string()), // reserved for future calendar sync ("google" etc.)
  })
    .index("by_dayPlan", ["dayPlanId"])
    .index("by_user_date", ["userId", "date"])
    .index("by_date", ["date"]),

  // Dedupe log for per-block push reminders (mirrors notificationDeliveries).
  blockReminderDeliveries: defineTable({
    userId: v.id("users"),
    blockId: v.id("planBlocks"),
    localDate: v.string(), // YYYY-MM-DD in user's timezone
    sentAt: v.number(),
  })
    .index("by_block", ["blockId"])
    .index("by_user_date", ["userId", "localDate"]),
});
