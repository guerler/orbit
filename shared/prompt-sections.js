// The named sections of Orbit's prompt, in the order they are sent: the system prompt's, then
// each turn's live context, and which sections depend on which.

export const SYSTEM_SECTIONS = /** @type {const} */ ([
  "active-model",
  "tester-id",
  "current-date",
  "operating-discipline",
  "verification",
  "plan-convention",
  "parameter-review",
  "chat-formatting",
  "notebook-writes",
  "execution-mode",
  "read-only-galaxy",
  "galaxy-context",
  "galaxy-recovery",
  "galaxy-polling",
  "skills",
  "local-environment",
  "no-local-shell",
  "team-dispatch",
  "session-index",
  // Last on purpose: the user's OWN preferences read inside the frame of
  // everything above, and last position in the cached prefix earns the most
  // attention. Only the global file gets this slot -- a workspace LOOM.md
  // travels with the directory and rides the lower-authority context
  // channel instead.
  "user-instructions",
]);

export const LIVE_SECTIONS = /** @type {const} */ (["history", "notebook", "page-binding"]);

export const PROMPT_SECTIONS = [...SYSTEM_SECTIONS, ...LIVE_SECTIONS];

/**
 * Sections that only work beside others. The notebook-write rules take the page's id and the
 * notebook's contents from the notebook excerpt; parameter review is a stage of the plan
 * lifecycle the plan convention sets out.
 */
export const REQUIRES = /** @type {const} */ ({
  "notebook-writes": ["notebook"],
  "parameter-review": ["plan-convention"],
});

/**
 * The sections that remain once those in `omit`, and every section requiring one of them, are
 * left out.
 * @param {readonly string[]} [omit]
 * @returns {Set<string>}
 */
export function includedSections(omit = []) {
  const left = new Set(omit);
  const requires = /** @type {Record<string, readonly string[]>} */ (REQUIRES);
  return new Set(
    PROMPT_SECTIONS.filter(
      (name) => !left.has(name) && !(requires[name] ?? []).some((other) => left.has(other)),
    ),
  );
}
