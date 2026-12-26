export const SYSTEM_SECTIONS: readonly [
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
  "user-instructions",
];
export const LIVE_SECTIONS: readonly ["history", "notebook", "page-binding"];
export type SystemSection = (typeof SYSTEM_SECTIONS)[number];
export type LiveSection = (typeof LIVE_SECTIONS)[number];
export type PromptSection = SystemSection | LiveSection;
export const PROMPT_SECTIONS: readonly PromptSection[];
export const REQUIRES: {
  readonly "notebook-writes": readonly ["notebook"];
  readonly "parameter-review": readonly ["plan-convention"];
};
export function includedSections(omit?: readonly PromptSection[]): Set<PromptSection>;
