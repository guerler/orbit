/**
 * What the browser shell adds on top of Orbit's brain, as tool_call handlers registered after
 * Orbit's own, so Orbit's guards decide first and these only see a call they let through:
 *
 * - `{{artifact}}` tokens in a Galaxy or shell tool's text arguments become the fenced block of
 *   the artifact they name, from what this conversation's results carried; a token inside a fence,
 *   or one naming nothing, refuses the call with the sentence the browser has always used.
 * - A page write that still holds an embed the model made up (an image link to a chart, say) is
 *   refused: Galaxy would render it as text.
 * - A Galaxy call aimed at one of the shell's own tools (run_tool with tool_id "build_collection",
 *   a catalog search for it) is sent back to that tool. Orbit has no rule for this: Galaxy just
 *   answers "not found", and the model goes looking for a Galaxy tool that was never there.
 *
 * Every other guard the browser's earlier agent had either has an Orbit equivalent or was dropped.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registeredGalaxyTools } from "../../../../../extensions/orbit/galaxy-tool-source";
import { inventedEmbed, resolveArtifacts } from "../artifacts";
import type { Annotate } from "../tools";
import type { Artifact, Context } from "../tool";
import type { AgentFlavor } from "../tools";
import { GALAXY_UNREACHABLE, type GalaxyStatus } from "../galaxy-status";
import { galaxyUnavailableBlock } from "../../../../../shared/prompt-blocks.js";

/**
 * What the model is told when Galaxy didn't answer as the session opened. Orbit can't tell on its
 * own: in the worker the page's cookie authenticates, so Orbit always has credentials.
 */
export const GALAXY_UNAVAILABLE = galaxyUnavailableBlock({
  cause: "Galaxy did not answer, so no Galaxy tool or workflow can run in this session.",
  remedy: "say so plainly and ask the user to check that the server is up and reload the page",
});

export interface LayerHost {
  /** Every tool that isn't a Galaxy one, by name: what a Galaxy call is sent back to. */
  shellTools: () => ReadonlySet<string>;
  /** The non-Galaxy tools whose text arguments take {{artifact}} tokens: the flavor's. */
  placing?: () => ReadonlySet<string>;
  /** The artifacts the bound conversation's results carried, newest last. */
  artifacts: () => Promise<Artifact[]>;
}

const PAGE_WRITES = new Set(["create_page", "update_page"]);
/** Where a token may start: the browser's pattern allows space after the braces. */
const MAYBE_TOKEN = /\{\{\s*artifact/;
const PAGE_TEXT = ["content", "section_content"];

/** The refusal for a Galaxy call aimed at one of the shell's own tools, or undefined. */
export function misrouted(
  input: Record<string, unknown>,
  own: ReadonlySet<string>,
): string | undefined {
  const wanted = [input.tool_id, input.query].find(
    (v): v is string => typeof v === "string" && own.has(v.trim()),
  );
  if (!wanted) return undefined;
  if (wanted === input.tool_id) {
    return `'${wanted}' is a built-in tool, not a Galaxy tool. Call ${wanted} directly.`;
  }
  return (
    `'${wanted}' is a built-in tool rather than a Galaxy tool, so the tool catalog does not ` +
    "hold it. It is already in your tool list if you need it."
  );
}

export function registerBrowserLayers(api: ExtensionAPI, host: LayerHost): void {
  api.on("tool_call", async (event) => {
    const galaxy = new Set(registeredGalaxyTools().map((t) => t.name));
    const own = host.shellTools();
    const placing = galaxy.has(event.toolName) || (host.placing?.().has(event.toolName) ?? false);
    if (!galaxy.has(event.toolName) && !placing) return undefined;
    const input = event.input as Record<string, unknown>;

    if (galaxy.has(event.toolName)) {
      const sentBack = misrouted(input, own);
      if (sentBack) return { block: true, reason: sentBack };
    }

    // Read only when a token is there to place: most calls carry none.
    const tokened = Object.entries(input).filter(
      ([, value]) => typeof value === "string" && MAYBE_TOKEN.test(value),
    );
    if (tokened.length) {
      const known = await host.artifacts();
      for (const [key, value] of tokened) {
        const { text, refusal } = resolveArtifacts(value, known);
        if (refusal) return { block: true, reason: `Refused: ${refusal}` };
        input[key] = text;
      }
    }

    if (PAGE_WRITES.has(event.toolName)) {
      for (const key of PAGE_TEXT) {
        const value = input[key];
        const invented = typeof value === "string" ? inventedEmbed(value) : null;
        if (invented) return { block: true, reason: `Refused: ${invented}` };
      }
    }
    return undefined;
  });
}

export const IDENTITY = "You are an AI assistant helping users work with Galaxy.";

export function publishHeadline(input: Record<string, unknown>): string | undefined {
  let headline: string | undefined;
  if (input.published === true) {
    const suffix = typeof input.history_id === "string" ? ` (${input.history_id})` : "";
    const deleting =
      `Mark the entire history${suffix} as deleted — not just specific datasets. ` +
      "Recoverable via Undelete on most Galaxy servers, but it affects the whole history.";
    const publishing = `Publish the entire history${suffix}: anyone can then see it and every dataset in it.`;
    headline = [input.deleted === true && deleting, publishing].filter(Boolean).join(" ");
  }
  return headline;
}

export function registerPublishGate(api: ExtensionAPI): void {
  api.on("tool_call", async (event, ctx) => {
    let decision: { block: true; reason: string } | undefined;
    const headline =
      event.toolName === "update_history"
        ? publishHeadline(event.input as Record<string, unknown>)
        : undefined;
    if (headline && !ctx.hasUI) {
      decision = { block: true, reason: `${headline} (denied: no interactive session to approve)` };
    } else if (headline) {
      const proceed = await ctx.ui.confirm(
        "Confirm publishing a Galaxy history",
        `${ctx.model?.id ?? "The model"} wants to: ${headline}\n\nContinue?`,
        { signal: ctx.signal },
      );
      if (ctx.signal?.aborted) {
        decision = { block: true, reason: "History not published: the turn was interrupted." };
      } else if (!proceed) {
        decision = { block: true, reason: "Publishing the history cancelled by user." };
      }
    }
    return decision;
  });
}

export interface FlavorLayerHost {
  annotators?: readonly Annotate[];
  promptSections?: AgentFlavor["promptSections"];
  /** The dataset the bound conversation was opened on. */
  datasetId: () => Promise<string | undefined>;
  /** A tool call's context, for an annotator that asks Galaxy something. */
  context: () => Promise<Context>;
  /** Whether Galaxy answered when the session opened, once the runtime knows. */
  galaxyStatus?: () => GalaxyStatus | undefined;
}

/** A Galaxy result's payload: the envelope's `data`, when the text is the envelope. */
function payloadOf(content: ReadonlyArray<{ type: string; text?: string }>): unknown {
  const text = content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("");
  try {
    return (JSON.parse(text) as { data?: unknown }).data;
  } catch {
    return undefined;
  }
}

/**
 * What a flavor adds to the brain: who the agent is and its prompt sections, around Orbit's system
 * prompt, and its notes on Galaxy results (Olit's "that's a visualization, not a tool" after a
 * catalog search), appended to what the model reads. Both after Orbit's own handlers.
 */
export function registerFlavorLayers(api: ExtensionAPI, host: FlavorLayerHost): void {
  api.on("before_agent_start", async (event, ctx) => {
    const sections = host.promptSections?.({
      model: ctx.model?.id,
      provider: ctx.model?.provider,
      datasetId: await host.datasetId(),
    });
    // Orbit's prompt names no product: the shell's identity leads, as in the browser brain, and
    // stays a stable prefix ahead of Orbit's cached prompt.
    const unreachable = host.galaxyStatus?.() === GALAXY_UNREACHABLE;
    const before = [
      IDENTITY,
      ...(unreachable ? [GALAXY_UNAVAILABLE] : []),
      ...(sections?.afterIdentity ?? []),
    ];
    const after = [
      ...(sections?.terminology?.length ? [`## Terms\n\n${sections.terminology.join("\n")}`] : []),
      ...(sections?.afterRouter ?? []),
    ];
    return {
      systemPrompt: [...before, event.systemPrompt, ...after].filter(Boolean).join("\n\n"),
    };
  });
  const annotators = host.annotators ?? [];
  if (annotators.length) {
    api.on("tool_result", async (event) => {
      if (event.isError) return undefined;
      if (!registeredGalaxyTools().some((t) => t.name === event.toolName)) return undefined;
      const data = payloadOf(event.content as Array<{ type: string; text?: string }>);
      if (data === undefined) return undefined;
      const ctx = await host.context();
      for (const annotate of annotators) {
        const note = await annotate(
          event.toolName,
          event.input as Record<string, unknown>,
          data,
          ctx,
        );
        if (note)
          return { content: [...event.content, { type: "text" as const, text: `\n\n${note}` }] };
      }
      return undefined;
    });
  }
}
