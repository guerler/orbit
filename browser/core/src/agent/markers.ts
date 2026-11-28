export { EMPTY_COMPLETION_NUDGE } from "../../../../extensions/orbit/empty-completion";

/** What the browser's earlier agent followed an empty answer with; saved conversations still hold it. */
export const EMPTY_REPLY = "Your last reply was empty. Answer my previous message.";

/** What to call each kind of watched work in the record and the chat. */
export const WHAT = {
  job: "Galaxy job",
  invocation: "Workflow invocation",
  dataset: "Galaxy dataset",
} as const;
