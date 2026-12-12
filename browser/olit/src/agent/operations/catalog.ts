import { z } from "zod";
import {
  GalaxyError,
  GalaxyValidationError,
  type GalaxyContext,
  type Operation,
} from "@galaxyproject/galaxy-ops/browser";
import { parametersSchema } from "galaxy-charts/runtime";
import { quote, tables } from "@galaxyproject/orbit-browser/agent";

import { MATCH_CAP, NOT_INSTALLED_HINT, NOT_OFFERED, TYPES, notViewable } from "./checks";
import { isObject, present, read, type Json } from "./common";
import { buildVisualizationTemplate, declaredPaths, identity, resolveParameter } from "./inputs";
import type { Lookup } from "./options";
import { installedPlugin, lookupFor } from "./visualization";

const ROW_CAP = 100;

function columnParameters(plugin: Json): string[] {
  return [...(plugin.tracks || []), ...(plugin.settings || [])]
    .filter((parameter: Json) => parameter.type === "data_column")
    .map((parameter: Json) => parameter.name);
}

function describePlugin(plugin: Json, preferred: Set<string>): Json {
  const columns = columnParameters(plugin);
  const described: Json = {
    name: plugin.name,
    description: plugin.description,
    tags: plugin.tags || [],
    parameters: (plugin.settings || []).length + (plugin.tracks || []).length,
  };
  if (preferred.has(plugin.name)) {
    described.preferred_for_datatype = true;
  }
  if (columns.length) {
    described.column_parameters = columns;
  }
  return described;
}

async function preferredVisualizations(
  ctx: GalaxyContext,
  extension: unknown,
): Promise<Set<string>> {
  if (!extension) {
    return new Set();
  }
  const mappings: unknown[] =
    (await read(ctx, "/api/datatypes/{datatype}/visualizations", {
      path: { datatype: String(extension) },
    })) || [];
  return new Set(mappings.filter(isObject).map((m) => m.visualization));
}

/** The datatypes a plugin renders: Galaxy matches only `ext` equality tests, subclasses included. */
function acceptedDatatypes(plugin: Json): string[] {
  const tests = ((plugin.data_sources as Json[]) || []).flatMap((s) => (s.tests as Json[]) || []);
  const datatypes = tests.filter((t) => t.attr === "ext" && t.type === "eq").map((t) => t.result);
  return [...new Set(datatypes)].sort();
}

/** Every visualization this server offers, with the datatypes each renders. */
async function installedVisualizations(ctx: GalaxyContext): Promise<Json> {
  const installed: Json[] = (await read(ctx, "/api/plugins", {})) || [];
  return {
    visualizations: installed
      .filter((p) => !NOT_OFFERED.has(p.name))
      .map((p) => ({ name: p.name, description: p.description, datatypes: acceptedDatatypes(p) }))
      .sort((p, q) => p.name.localeCompare(q.name)),
    hint:
      "Each renders datasets of its datatypes or ones derived from them. Pass a dataset_id to " +
      "see which can display that dataset.",
  };
}

export async function listVisualizations(ctx: GalaxyContext, a: Json): Promise<Json> {
  if (!present(a.dataset_id)) {
    return installedVisualizations(ctx);
  }
  const dataset: Json =
    (await read(ctx, "/api/datasets/{dataset_id}", { path: { dataset_id: a.dataset_id } })) || {};
  const extension = dataset.extension;
  const unready = notViewable(dataset);
  if (unready) {
    return { dataset_id: a.dataset_id, extension, state: dataset.state, ...unready };
  }
  const numeric = tables.numericColumns(dataset);

  let matching: Json[] =
    (await read(ctx, "/api/plugins", { query: { dataset_id: a.dataset_id } })) || [];
  matching = matching.filter((p) => !NOT_OFFERED.has(p.name));
  const preferred = await preferredVisualizations(ctx, extension);
  matching.sort((p, q) => Number(!preferred.has(p.name)) - Number(!preferred.has(q.name)));

  const result: Json = {
    dataset_id: a.dataset_id,
    extension,
    visualizations: matching.map((p) => describePlugin(p, preferred)),
  };
  if (!matching.length) {
    result.hint =
      `No installed visualization accepts the datatype ${quote(extension)}. ` +
      "Converting the dataset to a supported datatype is the usual route.";
  } else if (matching.some((p) => columnParameters(p).length) && !numeric.length) {
    result.hint =
      "Galaxy detected no numeric columns in this dataset, so visualizations that bind a " +
      "column cannot be filled. Either re-detect the dataset's metadata so the columns are " +
      "recognised, or use vega_dataset, which addresses the columns by name or position rather " +
      "than by detected type.";
  }
  return result;
}

export async function getVisualizationDetails(ctx: GalaxyContext, a: Json): Promise<Json> {
  const name = a.visualization;
  const { plugin, missing } = await installedPlugin(ctx, name);
  if (!plugin) {
    throw new GalaxyValidationError(`${missing} ${NOT_INSTALLED_HINT}`);
  }
  let parameters: Json;
  try {
    parameters = parametersSchema(plugin as Parameters<typeof parametersSchema>[0]);
  } catch (error) {
    throw new GalaxyValidationError(
      `Refused: ${quote(name)} cannot be configured here: ${(error as Error).message}`,
    );
  }
  return {
    name: plugin.name,
    description: plugin.description,
    config_template: buildVisualizationTemplate(plugin, TYPES),
    parameters_schema: parameters,
    hint:
      "`parameters_schema` is the JSON Schema `settings` and `tracks` are validated against. A " +
      "parameter's path is its property names joined by dots, such as `settings.source.genome` " +
      "or `tracks.<name>`. " +
      "For a property with `gx_source`, list its options with get_visualization_options, naming " +
      'the property by its path, and pass the chosen id: as {"id": ...} where it accepts an ' +
      "object, for which the server stores the whole entry, and as the id itself where it " +
      "accepts a string. An input left out, or null, takes its `default` where it declares one. " +
      "A conditional's `oneOf` has one branch per case, chosen by its test parameter; leaving " +
      "the test parameter out selects the case its `default` names. " +
      "Pass `settings` and `tracks` to show_visualization or save_visualization; both take the " +
      "same config.",
  };
}

function matches(entry: Json, search: string | undefined): boolean {
  if (!search) {
    return false;
  }
  const hay = `${entry.id ?? ""} ${entry.name ?? ""}`.toLowerCase();
  return hay.includes(search.toLowerCase());
}

export async function getVisualizationOptions(
  ctx: GalaxyContext,
  lookup: Lookup,
  a: Json,
): Promise<Json> {
  const name = a.visualization;
  const asked = a.parameter;
  const { plugin, missing } = await installedPlugin(ctx, name);
  if (!plugin) {
    throw new GalaxyValidationError(`${missing} ${NOT_INSTALLED_HINT}`);
  }

  const { hit, problem } = resolveParameter(plugin, asked, a.config);
  if (problem || !hit) {
    const leaf = String(asked).split(".").pop()!;
    const elsewhere = declaredPaths(plugin, leaf).filter((path) => path !== asked);
    const where = elsewhere.length ? ` ${quote(leaf)} is declared at ${elsewhere.join(", ")}.` : "";
    throw new GalaxyValidationError(`Refused: ${problem}${where}`);
  }
  const { declared, path: wanted, otherCases: siblings, case: when } = hit;
  const kind = TYPES[declared.type]?.options?.kind;
  const search = a.search;

  const envelope = await lookup(declared, { datasetId: a.dataset_id });
  if (!envelope.success) {
    throw new GalaxyError(
      `Could not resolve ${quote(wanted)}: ${envelope.message || "the lookup failed"}.`,
    );
  }
  const offered: Json[] = envelope.data || [];
  if (!kind) {
    return {
      parameter: wanted,
      source: declared.type,
      hint:
        "This parameter's options are not a list to browse; " +
        "get_visualization_details says what it accepts.",
    };
  }
  const entries = offered.map((o) => ({ id: identity(o.value), name: o.label }));

  const result: Json = { parameter: wanted, source: kind, total: entries.length };
  if (!entries.length && siblings.length) {
    result.other_cases = siblings;
    result.hint =
      `This server lists no ${quote(wanted)} for ${quote(when)}. The same parameter is ` +
      `declared for ${siblings.map(quote).join(", ")}; try one of those.`;
    return result;
  }
  if (search) {
    result.matches = entries.filter((e) => matches(e, search)).slice(0, MATCH_CAP);
  } else {
    result.options = entries.slice(0, ROW_CAP);
  }
  result.hint =
    'An option is chosen by its id: pass {"id": ...} for an input that stores an object, ' +
    "the id itself otherwise, and the server stores the entry it names." +
    (search ? "" : " `search` narrows a long list.");
  return result;
}

export async function getVisualization(ctx: GalaxyContext, a: Json): Promise<Json> {
  const saved: Json =
    (await read(ctx, "/api/visualizations/{id}", { path: { id: a.visualization_id } })) || {};
  if (!saved.id) {
    throw new GalaxyValidationError(
      `No saved visualization ${quote(a.visualization_id)}. Pass the visualization_id ` +
        "that save_visualization returned.",
    );
  }
  const config: Json = saved.latest_revision?.config || {};
  return {
    visualization_id: saved.id,
    visualization: saved.type,
    title: saved.title,
    dataset_id: config.dataset_id,
    settings: config.settings || {},
    tracks: config.tracks || [],
    hint:
      "Change what needs changing and pass it all back to save_visualization with this " +
      "visualization_id. Anything left out is dropped, so send the settings and tracks " +
      "you want to keep, not only the new ones.",
  };
}

const listInput = { datasetId: z.string().optional() };

const detailsInput = { visualization: z.string() };

const optionsInput = {
  visualization: z.string(),
  parameter: z.string(),
  search: z.string().optional(),
  config: z.looseObject({}).optional(),
  datasetId: z.string().optional(),
};

const getInput = { visualizationId: z.string() };

export const getVisualizationOptionsOp: Operation<typeof optionsInput, unknown> = {
  name: "get_visualization_options",
  domain: "datasets",
  summary:
    "Resolve a visualization parameter's selectable options from wherever the plugin says " +
    "they live. `parameter` is the path of a property marked `gx_source` in " +
    "get_visualization_details' `parameters_schema`, such as `settings.source.genome`, not " +
    "the `gx_source` itself. Where a name is " +
    "declared in several cases of a conditional, pass `config` in the shape save_visualization " +
    "takes, so the test parameter in it says which case. Use `search` to find the id to choose.",
  input: optionsInput,
  run: (input, ctx) =>
    getVisualizationOptions(ctx, lookupFor(ctx), {
      visualization: input.visualization,
      parameter: input.parameter,
      search: input.search,
      config: input.config,
      dataset_id: input.datasetId,
    }),
};

export const getVisualizationOp: Operation<typeof getInput, unknown> = {
  name: "get_visualization",
  domain: "datasets",
  summary:
    "Get a saved visualization's current settings and tracks. Read before revising it: " +
    "save_visualization replaces the config rather than merging into it.",
  input: getInput,
  run: (input, ctx) => getVisualization(ctx, { visualization_id: input.visualizationId }),
};

export const getVisualizationDetailsOp: Operation<typeof detailsInput, unknown> = {
  name: "get_visualization_details",
  domain: "datasets",
  summary:
    "Get one visualization's parameters, including the schema its settings and tracks must " +
    "match. Call before binding settings or tracks.",
  input: detailsInput,
  run: (input, ctx) => getVisualizationDetails(ctx, { visualization: input.visualization }),
};

export const listVisualizationsOp: Operation<typeof listInput, unknown> = {
  name: "list_visualizations",
  domain: "datasets",
  summary:
    "List the Galaxy visualizations that can display a dataset, such as genome browsers and " +
    "structure viewers. Start here when the user wants to open or view a dataset in a viewer, " +
    "whether or not they name one. Without a dataset_id, list every visualization this " +
    "server has and the datatypes each renders. Visualizations are not tools, so no tool " +
    "search lists them.",
  input: listInput,
  run: (input, ctx) => listVisualizations(ctx, { dataset_id: input.datasetId }),
};
