import { z } from "zod";
import {
  GalaxyError,
  GalaxyValidationError,
  httpError,
  type GalaxyContext,
  type InputOf,
  type Operation,
} from "@galaxyproject/galaxy-ops/browser";

import { normalizeGalaxyLinkServer, quote } from "@galaxyproject/orbit-browser/agent";
import { isObject, pathId, present, read, type Json } from "./common";
import {
  NOT_INSTALLED_HINT,
  NOT_OFFERED,
  notInstalled,
  notViewable,
  rejectIncomplete,
  rejectUndeclared,
  selectOffered,
} from "./checks";
import { resolveConfig } from "./inputs";
import { chartsClient, optionLookup, type Lookup } from "./options";

export interface VisualizationArtifact {
  kind: "visualization";
  title: string;
  visualization: string;
  dataset_id: string;
  settings?: Json;
  tracks?: Json[];
  visualization_id?: string;
}

export class VisualizationRefused extends GalaxyValidationError {
  constructor(readonly refusal: Json) {
    super(worded(refusal));
  }
}

function worded(refusal: Json): string {
  const parts = [refusal.error];
  if (Array.isArray(refusal.can_render_it)) {
    parts.push(
      refusal.can_render_it.length
        ? `It can be shown with ${refusal.can_render_it.map(quote).join(", ")}.`
        : "No installed visualization can show it.",
    );
  }
  if (refusal.hint) {
    parts.push(refusal.hint);
  }
  return parts.join(" ");
}

/** The definition of a visualization this server offers, or what to say when it offers none by that
 * name. Galaxy answers an unknown name with 404; any other failure is the server's and propagates. */
export async function installedPlugin(
  ctx: GalaxyContext,
  name: unknown,
): Promise<{ plugin?: Json; missing?: string }> {
  if (NOT_OFFERED.has(name as string)) {
    return { missing: notInstalled(name) };
  }
  const { data, error, response } = await ctx.client.GET("/api/plugins/{id}", {
    params: { path: { id: pathId(name) } },
  });
  if (response.status === 404) {
    return { missing: notInstalled(name) };
  }
  if (error !== undefined || !response.ok) throw httpError(response, error);
  const plugin: unknown = data;
  return isObject(plugin) && plugin.name ? { plugin } : { missing: notInstalled(name) };
}

/** The plugin and dataset, or a refusal naming what the server will actually render. */
async function resolveVisualization(ctx: GalaxyContext, a: Json): Promise<Json> {
  const name = a.visualization;
  const datasetId = a.dataset_id;
  const installed: Json[] = (await read(ctx, "/api/plugins", {})) || [];
  if (NOT_OFFERED.has(name) || !installed.some((p) => p.name === name)) {
    throw new VisualizationRefused({ error: notInstalled(name), hint: NOT_INSTALLED_HINT });
  }
  const dataset: Json =
    (await read(ctx, "/api/datasets/{dataset_id}", { path: { dataset_id: datasetId } })) || {};
  const unready = notViewable(dataset);
  if (unready) {
    throw new VisualizationRefused({ ...unready, error: `Refused: ${unready.error}` });
  }
  const compatible: Json[] =
    (await read(ctx, "/api/plugins", { query: { dataset_id: datasetId } })) || [];
  if (!compatible.some((p) => p.name === name)) {
    throw new VisualizationRefused({
      error: `Refused: ${quote(name)} cannot render the datatype ${quote(dataset.extension)}.`,
      can_render_it: compatible.map((p) => p.name).sort(),
      hint: "Call list_visualizations for this dataset for the full picture.",
    });
  }
  return dataset;
}

/**
 * The visualization both operations accept, as its artifact: a plugin that renders the dataset,
 * with settings and tracks that leave nothing for the viewer to choose. Saving only adds where it
 * is kept.
 */
async function checked(
  ctx: GalaxyContext,
  lookup: Lookup,
  a: Json,
): Promise<VisualizationArtifact> {
  const dataset = await resolveVisualization(ctx, a);
  const { plugin, missing } = await installedPlugin(ctx, a.visualization);
  if (!plugin) {
    throw new VisualizationRefused({ error: missing, hint: NOT_INSTALLED_HINT });
  }
  const chosen = { ...a, settings: structuredClone(a.settings), tracks: structuredClone(a.tracks) };
  // The values as sent are checked before galaxy-charts' coercion could hide a wrong one; from
  // then on, checks and the stored config are the one resolved config.
  let rejected = rejectUndeclared(plugin, chosen);
  if (!rejected) {
    Object.assign(chosen, resolveConfig(plugin, chosen));
    rejected = (await selectOffered(lookup, plugin, chosen)) ?? rejectIncomplete(plugin, chosen);
  }
  if (rejected) {
    throw new VisualizationRefused(rejected);
  }
  return {
    kind: "visualization",
    title: a.title || `${a.visualization} of ${dataset.name || a.dataset_id}`,
    visualization: a.visualization,
    dataset_id: a.dataset_id,
    ...(present(chosen.settings) ? { settings: chosen.settings } : {}),
    ...(present(chosen.tracks) ? { tracks: chosen.tracks } : {}),
  };
}

function visualizationConfig(a: Json): Json {
  const config: Json = { dataset_id: a.dataset_id };
  if (present(a.settings)) {
    config.settings = a.settings;
  }
  if (present(a.tracks)) {
    config.tracks = a.tracks;
  }
  return config;
}

/** Where Galaxy shows a saved visualization: its plugin and id, as Galaxy's own client links it. */
export function displayUrl(root: unknown, plugin: string, id: string): string | null {
  const base = normalizeGalaxyLinkServer(root);
  return base
    ? `${base}/visualizations/display?visualization=${encodeURIComponent(plugin)}` +
        `&visualization_id=${encodeURIComponent(id)}`
    : null;
}

export async function showVisualization(ctx: GalaxyContext, lookup: Lookup, a: Json) {
  const artifact = await checked(ctx, lookup, a);
  return { shown: true, title: artifact.title, artifact };
}

export async function saveVisualization(ctx: GalaxyContext, lookup: Lookup, a: Json) {
  const artifact = await checked(ctx, lookup, a);
  const name = a.visualization;
  let title = artifact.title;
  let config = visualizationConfig(artifact);

  let visualizationId = a.visualization_id;
  if (visualizationId) {
    const existing: Json =
      (await read(ctx, "/api/visualizations/{id}", { path: { id: visualizationId } })) || {};
    if (existing.type !== name) {
      throw new GalaxyValidationError(
        `Refused: visualization ${quote(visualizationId)} is a ${quote(existing.type)}, not a ` +
          `${quote(name)}. Leave visualization_id out to save a new one.`,
      );
    }
    // Galaxy replaces a revision's config and title whole, so what the agent does not own -- the
    // plugin's own keys, such as galaxy-charts' transcripts -- and an unchanged title carry over.
    const {
      dataset_id: _d,
      settings: _s,
      tracks: _t,
      ...kept
    } = (existing.latest_revision?.config as Json | undefined) ?? {};
    config = { ...kept, ...config };
    title = a.title || existing.title || title;
    const { error, response } = await ctx.client.PUT("/api/visualizations/{id}", {
      params: { path: { id: pathId(visualizationId) } },
      body: { title, config } as never,
    });
    if (error !== undefined || !response.ok) throw httpError(response, error);
  } else {
    const { data, error, response } = await ctx.client.POST("/api/visualizations", {
      body: { type: name, title, config } as never,
    });
    if (error !== undefined || !response.ok) throw httpError(response, error);
    const created = data as Json | undefined;
    visualizationId = created?.id;
    if (!visualizationId) {
      throw new GalaxyError(
        "Galaxy accepted the visualization but returned no id, so there is nothing " +
          `to display or revise. It answered: ${JSON.stringify(created ?? null)}`,
      );
    }
  }
  const url = displayUrl(ctx.baseUrl, name, visualizationId);
  return {
    saved: true,
    visualization_id: visualizationId,
    ...(url ? { url } : {}),
    title,
    artifact: { ...artifact, title, visualization_id: visualizationId },
  };
}

const config = {
  title: z.string().optional(),
  settings: z.looseObject({}).optional(),
  tracks: z.array(z.looseObject({})).optional(),
};

const showInput = { datasetId: z.string(), visualization: z.string(), ...config };

const saveInput = { ...showInput, visualizationId: z.string().optional() };

const asConfig = (i: InputOf<typeof saveInput>): Json => ({
  dataset_id: i.datasetId,
  visualization: i.visualization,
  title: i.title,
  settings: i.settings,
  tracks: i.tracks,
  visualization_id: i.visualizationId,
});

export const lookupFor = (ctx: GalaxyContext) => optionLookup(chartsClient(ctx));

export const showVisualizationOp: Operation<typeof showInput, unknown> = {
  name: "show_visualization",
  domain: "datasets",
  summary:
    "Display a dataset with an installed visualization, with the settings and tracks it needs. " +
    "Renders only; saves nothing. Takes the same config as save_visualization.",
  input: showInput,
  run: (input, ctx) => showVisualization(ctx, lookupFor(ctx), asConfig(input)),
};

export const saveVisualizationOp: Operation<typeof saveInput, unknown> = {
  name: "save_visualization",
  domain: "datasets",
  summary:
    "Save a Galaxy visualization of a dataset, the durable kind the user keeps. Takes the " +
    "same config as show_visualization and displays it the same way. Pass " +
    "visualization_id to revise one already saved instead of adding another.",
  input: saveInput,
  readOnly: false,
  run: (input, ctx) => saveVisualization(ctx, lookupFor(ctx), asConfig(input)),
};
