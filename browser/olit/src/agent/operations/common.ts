import {
  GalaxyValidationError,
  httpError,
  isPlainObject,
  type GalaxyContext,
} from "@galaxyproject/galaxy-ops/browser";
import { segment } from "@galaxyproject/orbit-browser/agent";

export type Json = Record<string, any>;

export const isObject = isPlainObject as (value: unknown) => value is Json;

/** Python truthiness for a JSON value. */
export function present(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  return isObject(value) ? Object.keys(value).length > 0 : Boolean(value);
}

export function pathId(value: unknown): string {
  try {
    segment(value);
  } catch (error) {
    throw new GalaxyValidationError((error as Error).message);
  }
  return String(value);
}

export async function read(ctx: GalaxyContext, path: string, params: Json): Promise<any> {
  const ids = Object.entries((params.path as Json | undefined) ?? {});
  const checked = ids.length
    ? { ...params, path: Object.fromEntries(ids.map(([key, value]) => [key, pathId(value)])) }
    : params;
  const { data, error, response } = await ctx.client.GET(
    path as never,
    {
      params: checked,
    } as never,
  );
  if (error !== undefined || !response.ok) throw httpError(response, error);
  return data;
}
