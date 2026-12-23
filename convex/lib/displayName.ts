/** True for "sam@example.com", also inside other text. False for "@sam". */
export function isEmailLike(text: string): boolean {
  return /\S@\S/.test(text);
}

/**
 * The name to show anyone but the person themselves. Send this instead of
 * `displayName`: some accounts are named after the email they signed up with.
 */
export function nameForOthers(user: { displayName: string }): string {
  return usableName(user.displayName);
}

/** The name for an account that has none, from what the sign-in service says. */
export function nameFromSignIn(identity: { name?: string }): string {
  return usableName(identity.name);
}

function usableName(name: string | undefined): string {
  return name?.trim() && !isEmailLike(name) ? name : "User";
}

/**
 * Pull a usable first name out of the freeform displayName a user typed
 * (or that Clerk handed us). Used by the coach memory writer so facts
 * read like "Raj prefers morning workouts" instead of "User prefers...".
 *
 * Rules:
 *   - First whitespace-delimited token wins.
 *   - Strict allowlist: only Unicode letters, digits, hyphens, and
 *     apostrophes survive — covers "O'Brien" and "Mary-Anne" while
 *     stripping interior quotes/brackets/symbols that would otherwise
 *     escape the prompt's quoted "${firstName}" interpolation slot.
 *   - Edge hyphens and apostrophes are also trimmed.
 *   - Capped at 32 chars (defensive — we inject this into an LLM prompt).
 *   - Falls back to "They" when nothing usable is present, or when the name is
 *     an email address, which shouldn't reach the prompt.
 */
export function firstNameFrom(displayName: string | null | undefined): string {
  if (!displayName || isEmailLike(displayName)) return "They";
  const first = displayName.trim().split(/\s+/)[0] ?? "";
  const cleaned = first
    .replace(/[^\p{L}\p{N}\-']/gu, "")
    .replace(/^[\-']+|[\-']+$/g, "");
  if (!cleaned) return "They";
  return cleaned.slice(0, 32);
}
