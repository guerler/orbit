import inputs from "galaxy-charts/galaxy-charts.inputs.json";
import { validateValues, type InputElementType, type ValueIssueType } from "galaxy-charts/runtime";

import { quote } from "@galaxyproject/orbit-browser/agent";
import { isObject, type Json } from "./common";
import {
  declaredPaths,
  identity,
  offeredValue,
  optionBearing,
  resolveParameter,
  unresolved,
  type Types,
} from "./inputs";
import type { Lookup } from "./options";

/** What each galaxy-charts input type stores, and where its options come from. */
export const TYPES: Types = (inputs as { types: Types }).types;

/** This agent, and a standalone plugin that defers its chart to its own LLM at view time. */
export const NOT_OFFERED = new Set(["olit", "vintent"]);

export const NOT_INSTALLED_HINT =
  "Call list_visualizations without a dataset_id to see what this server offers.";

export const notInstalled = (name: unknown) =>
  `Refused: ${quote(name)} is not an installed visualization.`;

/** The dataset states Galaxy tests a plugin's datatypes in; in any other, no plugin matches. */
const VIEWABLE = new Set(["ok", "deferred"]);
// Galaxy's Dataset.terminal_states: a dataset in one of these won't move on by itself.
const FINAL_DATASET_STATES = new Set([
  "ok",
  "empty",
  "error",
  "discarded",
  "failed_metadata",
  "deferred",
]);

export const MATCH_CAP = 5;

/** Why Galaxy offers no visualization for a dataset in its state, or nothing when it would. */
export function notViewable(dataset: Json): Json | undefined {
  const state = dataset.state;
  if (VIEWABLE.has(state)) {
    return undefined;
  }
  const final = FINAL_DATASET_STATES.has(state);
  return {
    error:
      `Dataset is in state ${quote(state)}, and Galaxy offers visualizations only for a ` +
      'dataset in state "ok", whatever its datatype.',
    hint: final
      ? "It will not reach that state, so no visualization can display it."
      : "Wait until it is ok, then call list_visualizations for it again.",
  };
}

/** A JSON value's type as Python names it. */
function pyType(value: unknown): string {
  if (value === null || value === undefined) {
    return "NoneType";
  }
  if (Array.isArray(value)) {
    return "list";
  }
  if (typeof value === "number") {
    return Number.isInteger(value) ? "int" : "float";
  }
  return { string: "str", boolean: "bool" }[typeof value as string] ?? "dict";
}

/** The value at a dotted path under `entry`, as `validateValues` names it. */
function valueAt(entry: unknown, path: string): unknown {
  return path
    .split(".")
    .filter(Boolean)
    .reduce((held: unknown, step) => (isObject(held) ? held[step] : undefined), entry);
}

/** The bounds a number has to fall within, in words. */
function range(min?: number, max?: number): string {
  if (min !== undefined && max !== undefined) {
    return `a number from ${min} to ${max}`;
  }
  return min !== undefined ? `a number of at least ${min}` : `a number of at most ${max}`;
}

/** One departure galaxy-charts reports, in the wording the model is refused with. */
function issueRefusal(
  issue: ValueIssueType,
  entry: unknown,
  declared: unknown,
  where: string,
): Json {
  const steps = issue.path.split(".").filter(Boolean);
  const value = valueAt(entry, issue.path);
  const name = steps.at(-1);
  // The object the issue sits in: the level itself, or the conditional it names.
  const level = (depth: number) => (depth > 0 ? steps[depth - 1] : where);
  switch (issue.code) {
    case "undeclared": {
      const owner = level(steps.length - 1);
      const elsewhere = declaredPaths({ settings: declared }, String(name)).map((path) =>
        path.replace(/^settings\./, ""),
      );
      let hint = "get_visualization_details lists the parameters it declares.";
      if (elsewhere.includes(issue.path)) {
        hint = `${quote(name)} belongs to another case of ${owner}; get_visualization_details shows which.`;
      } else if (elsewhere.length) {
        hint = `${quote(name)} is declared at ${elsewhere.map(quote).join(", ")}; get_visualization_details shows the nesting.`;
      } else if (steps.length === 1 && Array.isArray(declared) && !declared.length) {
        hint = `The visualization declares no parameters for ${where}; leave them out.`;
      }
      return { error: `Refused: ${owner} declares no parameter ${quote(name)}.`, hint };
    }
    case "no_case":
      return {
        error:
          `Refused: ${issue.path} selects the case, so it takes one of ` +
          `${issue.cases.map(quote).join(", ")}.`,
      };
    case "wrong_shape": {
      const input = steps.length
        ? resolveParameter({ settings: declared }, `settings.${issue.path}`, { settings: entry })
            .hit
        : null;
      if (issue.expected === "object" && !input) {
        return {
          error: `Refused: ${level(steps.length)} is an object keyed by parameter name; got ${pyType(value)}.`,
        };
      }
      const kind = input ? TYPES[input.declared.type]?.options?.kind : undefined;
      const option = Boolean(kind && kind !== "declared");
      let error = `Refused: ${quote(name)} does not take ${quote(value)}: ${issue.message}`;
      if (option && issue.expected === "object") {
        error = `Refused: ${quote(name)} takes an entry, {"id": ...}, not ${quote(value)}.`;
      } else if (option && isObject(value)) {
        error = `Refused: ${quote(name)} stores ${issue.expected}, the option's id, not an entry.`;
      } else if (isObject(value) && issue.expected) {
        error = `Refused: ${quote(name)} takes ${issue.expected}, not an object.`;
      }
      return option
        ? {
            error,
            hint:
              "Call get_visualization_options with `search` for the id to choose: pass it as " +
              '{"id": ...} for an input that takes an entry and bare for one that takes a string.',
          }
        : { error };
    }
    case "not_offered":
      return {
        error:
          `Refused: ${quote(name)} takes one of ${issue.offered.map(quote).join(", ")}, ` +
          `not ${quote(value)}.`,
        hint: "get_visualization_details lists the values a select declares.",
      };
    case "out_of_bounds":
      return {
        error: `Refused: ${quote(name)} takes ${range(issue.min, issue.max)}; got ${quote(value)}.`,
      };
  }
}

/** The first way one object departs from what galaxy-charts' form writes for `declared`. */
export function checkLevel(entry: unknown, declared: unknown, where: string): Json | null {
  const [issue] = validateValues(declared as InputElementType[] | null | undefined, entry);
  return issue ? issueRefusal(issue, entry, declared, where) : null;
}

/** Refuse a config the plugin would not produce, naming what it declares. */
export function rejectUndeclared(plugin: unknown, a: Json): Json | null {
  if (!isObject(plugin)) {
    return null;
  }
  const settings = a.settings ?? null;
  const tracks = a.tracks ?? null;
  if (settings !== null && !isObject(settings)) {
    return {
      error: "Refused: settings is one object keyed by parameter name.",
      hint: 'Send {"locus": "chr1:1-100"}, not a list.',
    };
  }
  if (tracks !== null && !Array.isArray(tracks)) {
    return {
      error: "Refused: tracks is a list, one object per track.",
      hint: "Send [{...}], one entry for each track.",
    };
  }
  const declarative = Array.isArray(plugin.settings) || Array.isArray(plugin.tracks);
  if (settings !== null && declarative) {
    const bad = checkLevel(settings, plugin.settings ?? [], "settings");
    if (bad) {
      return bad;
    }
  }
  for (const track of declarative ? tracks || [] : []) {
    const bad = checkLevel(track, plugin.tracks ?? [], "a track");
    if (bad) {
      return bad;
    }
  }
  return null;
}

/** Refuse a config that leaves an input only the dataset can fill, which the viewer would pick. */
export function rejectIncomplete(plugin: Json, a: Json): Json | null {
  const missing = isObject(plugin) ? unresolved(plugin, a, TYPES) : [];
  if (!missing.length) {
    return null;
  }
  return {
    error:
      `Refused: ${quote(a.visualization)} needs ${missing.join(", ")}, which only the ` +
      "dataset can supply, so the config is not complete without it.",
    hint:
      "Call get_visualization_options for each and pass the chosen option's id in " +
      "settings or tracks, the same config for showing or saving.",
  };
}

/** Write the offered entry each option-bearing value names, or refuse one naming none. */
export async function selectOffered(lookup: Lookup, plugin: Json, a: Json): Promise<Json | null> {
  const levels: [unknown, unknown][] = [
    [a.settings, plugin.settings],
    ...((a.tracks as unknown[]) || []).map((track): [unknown, unknown] => [track, plugin.tracks]),
  ];
  for (const [entry, declared] of levels) {
    for (const { path, param, value, branch } of optionBearing(entry, declared, TYPES)) {
      const envelope = await lookup(param, { datasetId: a.dataset_id });
      // A value nobody could check is not stored: an option is kept as the whole entry offered.
      if (!envelope.success) {
        return {
          error:
            `Refused: ${path} could not be checked, because this server's options for it ` +
            `could not be read (${envelope.message}).`,
          hint:
            "The options are unavailable, not the value wrong: try again, or use a case whose " +
            "options can be read.",
        };
      }
      const offered: Json[] = envelope.data || [];
      const stored = offeredValue(value, offered, param);
      if (stored !== undefined) {
        const steps = path.split(".");
        const parent = steps.slice(0, -1).reduce((held: Json, step) => held[step], entry as Json);
        parent[steps.at(-1)!] = stored;
        continue;
      }
      if (!offered.length && branch) {
        return {
          error: `Refused: this server lists no ${path} for ${branch.test}=${quote(branch.value)}.`,
          other_cases: branch.siblings,
          hint:
            "The same parameter is declared for " +
            branch.siblings.map(quote).join(", ") +
            "; a value resolved under one of those does not become valid by " +
            `leaving ${branch.test} as ${quote(branch.value)}.`,
        };
      }
      const names = offered
        .slice(0, MATCH_CAP)
        .map((o) => quote(identity(o.value)))
        .join(", ");
      return {
        error: `Refused: ${path} names ${quote(identity(value))}, which this server does not offer.`,
        hint:
          `${offered.length} value(s) are offered` +
          (names ? `, including ${names}` : " for this case") +
          ". These were resolved with " +
          (a.dataset_id ? `dataset_id=${quote(a.dataset_id)}` : "no dataset") +
          "; call get_visualization_options the same way and choose one by its id.",
      };
    }
  }
  return null;
}
