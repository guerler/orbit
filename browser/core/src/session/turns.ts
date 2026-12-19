import type { Message } from "@earendil-works/pi-ai";
import { followUpMark, type Brand } from "../agent/brand";
import { EMPTY_COMPLETION_NUDGE, EMPTY_REPLY } from "../agent/markers";

/**
 * Orbit's brain marks its follow-ups with its own product name, not the flavor's; a conversation
 * saved before the rename carries the old one.
 */
export const ORBIT_FOLLOW_UP = /^\[(?:Orbit|Loom) automatic Galaxy follow-up\]/;

/** What `/approve` sends the agent once the user approved a proposal. */
export const ORBIT_APPROVAL = /^\[Orbit approval\]/;

/** What Orbit's brain sends after a reply it checked, such as a plan drafted without IWC. */
export const ORBIT_CHECK = /^\[(?:Orbit|Loom) check\]/;

/** A message's text: the typed string, or the text blocks of a reply or result. */
export function textOf(message: { content?: unknown }): string {
  let text = "";
  if (typeof message.content === "string") {
    text = message.content;
  } else if (Array.isArray(message.content)) {
    text = message.content
      .filter((block) => block?.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("");
  }
  return text;
}

/** The question a user message carries, or undefined for one the agent sent itself. */
export function questionOf(message: Message, brand: Brand): string | undefined {
  const text = message.role === "user" ? textOf(message).trim() : "";
  const own =
    text === EMPTY_REPLY ||
    text === EMPTY_COMPLETION_NUDGE ||
    text.startsWith(followUpMark(brand)) ||
    ORBIT_FOLLOW_UP.test(text) ||
    ORBIT_APPROVAL.test(text) ||
    ORBIT_CHECK.test(text);
  return text && !own ? text : undefined;
}

/** What a message answers: the assistant's words, or what it said through `finish`. */
export function answerOf(message: Message): string | undefined {
  const finished =
    message.role === "toolResult" && message.toolName === "finish" && !message.isError;
  const text = message.role === "assistant" || finished ? textOf(message).trim() : "";
  return text || undefined;
}
