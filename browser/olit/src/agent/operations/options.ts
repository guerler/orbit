import type { GalaxyContext } from "@galaxyproject/galaxy-ops/browser";
import { connectWeb } from "@galaxyproject/orbit-browser/agent";
import { getOptions, type InputElementType } from "galaxy-charts/runtime";

import { read, type Json } from "./common";

export type Envelope = { success: true; data: any } | { success: false; message: string };

/** galaxy-charts' option resolution for one tool call, asked per input. */
export type Lookup = (input: Json, context: { datasetId?: string }) => Promise<Envelope>;

export interface ChartsClient {
  api(path: string): Promise<unknown>;
  url(target: string): Promise<unknown>;
}

export function jsonFrom(web: typeof fetch): ChartsClient["url"] {
  return async (target) => {
    const response = await web(target);
    if (!response.ok) {
      throw new Error(`${response.status} ${response.statusText}`);
    }
    return await response.json();
  };
}

export function chartsClient(
  ctx: GalaxyContext,
  web: typeof fetch = connectWeb(ctx.signal).fetch,
): ChartsClient {
  return {
    api: (path) => read(ctx, `/${path.replace(/^\//, "")}`, {}),
    url: jsonFrom(web),
  };
}

/**
 * galaxy-charts `getOptions` through one client. galaxy-charts caches what a client fetched for as
 * long as that client lives, so one client per tool call shares a dataset between the inputs of
 * one save and never carries it into the next call.
 */
export function optionLookup(client: ChartsClient): Lookup {
  return async (input, context) => {
    try {
      return {
        success: true,
        data: await getOptions((input || {}) as InputElementType, { ...context, client }),
      };
    } catch (err) {
      return { success: false, message: String((err as Error)?.message ?? err) };
    }
  };
}
