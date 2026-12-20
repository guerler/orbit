import { quote, segment, tables } from "@galaxyproject/orbit-browser/agent";
import { parse, scheme } from "vega";
import { accessPathDepth, compile, removePathFromField } from "vega-lite";

import { isObject, type Json } from "./common";

/** The vega-lite major Olit renders with. */
export const SCHEMA = "https://vega.github.io/schema/vega-lite/v6.json";
export const SIZE_LIMIT = 25_000_000;

const displayUrl = (datasetId: string, root: string) =>
  `${root}api/datasets/${segment(datasetId)}/display`;

/** The one state in which a dataset's content is final. */
const READABLE = "ok";

/** Transforms whose output columns come from the data. */
const OPAQUE_TRANSFORMS = ["pivot", "flatten"];

const DATUM = /datum(?:\.([A-Za-z_]\w*)|\[\s*['"]([^'"]+)['"]\s*\])/g;

/** A column name as a Vega-Lite field, escaped as Vega-Lite itself escapes one. */
const asField = (name: string) => name.replace(/[.[\]'"]/g, "\\$&");

/** The column a Vega-Lite field names, or the field itself when Vega-Lite cannot read it as one. */
function columnOf(field: string): string {
  try {
    return removePathFromField(field);
  } catch {
    return field;
  }
}

/** Whether Vega-Lite reads `field` as a nested path, or cannot read it as a field at all. */
function readsAsPath(field: string): boolean {
  try {
    return accessPathDepth(field) > 1;
  } catch {
    return true;
  }
}

const isInt = (value: unknown): value is number => Number.isInteger(value);

/** Why Vega cannot read this dataset directly, or null when it can. */
export function unreferenceable(details: Json): string | null {
  const name = details.name || "this dataset";
  if (details.purged) {
    return `${name} is purged, so its content is gone and nothing can read it.`;
  }
  const state = details.state;
  if (state !== READABLE) {
    if (state === "error") {
      return `${name} is in state 'error', so the job producing it failed and it holds nothing to chart.`;
    }
    return (
      `${name} is in state ${quote(state)}, so it holds no readable content yet. A dataset reaches ` +
      "'ok' when the job producing it finishes; wait for it and chart it again rather than " +
      "converting it or changing its datatype."
    );
  }
  const size = details.file_size;
  if (isInt(size) && size > SIZE_LIMIT) {
    return (
      `this dataset is ${size} bytes and a referenced chart sends the whole file to every ` +
      `reader; ${SIZE_LIMIT} is the most one may carry. Summarise it with a Galaxy tool and ` +
      "chart the result."
    );
  }
  if (!isInt(details.metadata_data_lines)) {
    return "Galaxy has not measured this dataset's lines, so how Vega should read it is unknown.";
  }
  return tables.unreadable(details);
}

/**
 * Numeric columns a calculate converts instead of the reader's parse: those the data-row test reads
 * first, and those with a dot, bracket or quote, which parse cannot name for data from a url.
 */
function convertedLater(details: Json): string[] {
  const later = tables.dataRows(details)?.numericAfter ?? [];
  return tables
    .numericColumns(details)
    .filter((name) => later.includes(name) || asField(name) !== name);
}

/** The one data source a spec gets: this dataset's bytes, described from its metadata. */
export function dataBlock(datasetId: string, details: Json, root = "/"): Json {
  const delimiter = tables.delimiter(details);
  const format: Json = tables.isHeaded(details)
    ? delimiter === ","
      ? { type: "csv" }
      : { type: "dsv", delimiter }
    : { type: "dsv", delimiter, header: tables.columnNames(details) };
  const later = convertedLater(details);
  const parse = Object.fromEntries(
    tables
      .numericColumns(details)
      .filter((name) => !later.includes(name))
      .map((name) => [name, "number"]),
  );
  if (Object.keys(parse).length) {
    format.parse = parse;
  }
  return { url: displayUrl(datasetId, root), format };
}

/** Every place a spec names data of its own. */
export function dataPaths(node: unknown, path: string[] = []): string[] {
  const found: string[] = [];
  if (isObject(node)) {
    for (const [key, value] of Object.entries(node)) {
      if (key === "data" || key === "datasets") {
        found.push([...path, key].join("."));
      }
      found.push(...dataPaths(value, [...path, key]));
    }
  } else if (Array.isArray(node)) {
    node.forEach((item, index) => found.push(...dataPaths(item, [...path, String(index)])));
  }
  return found;
}

/** A top-level `data` that only names a source; with no `datasets`, nothing backs the name. */
function placeholder(data: unknown): boolean {
  return isObject(data) && Object.keys(data).length === 1 && typeof data.name === "string";
}

/** Every transform step anywhere in the spec, layers included. */
function steps(node: unknown): Json[] {
  const out: Json[] = [];
  if (isObject(node)) {
    for (const step of Array.isArray(node.transform) ? node.transform : []) {
      if (isObject(step)) {
        out.push(step);
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key !== "transform") {
        out.push(...steps(value));
      }
    }
  } else if (Array.isArray(node)) {
    for (const item of node) {
      out.push(...steps(item));
    }
  }
  return out;
}

const strings = (value: unknown): string[] =>
  (Array.isArray(value) ? value : [value]).filter((v): v is string => typeof v === "string");

/** The names `aggregate`, `joinaggregate` or `window` items take, `op_field` when not given. */
const opNames = (items: unknown): string[] =>
  (Array.isArray(items) ? items : [])
    .filter(isObject)
    .map((item) =>
      typeof item.as === "string"
        ? item.as
        : typeof item.field === "string"
          ? `${item.op}_${columnOf(item.field)}`
          : String(item.op),
    );

/** The names a transform's `as` gives by position, its defaults where `as` names fewer. */
const named = (step: Json, defaults: string[]): string[] =>
  defaults.map((name, i) => strings(step.as)[i] ?? name);

/** Both edges of a `bin` or `timeUnit`, `as` and `as_end` when `as` names one. */
const edges = (step: Json): string[] =>
  typeof step.as === "string" ? [step.as, `${step.as}_end`] : strings(step.as);

/** The names each transform leaves, and whether they replace the columns before it. */
const OUTPUTS: Record<string, (step: Json) => { names: string[]; replaces?: true }> = {
  density: (step) => ({
    names: [...strings(step.groupby), ...named(step, ["value", "density"])],
    replaces: true,
  }),
  quantile: (step) => ({
    names: [...strings(step.groupby), ...named(step, ["prob", "value"])],
    replaces: true,
  }),
  regression: (step) => ({
    names: step.params
      ? ["keys", "coef", "rSquared"]
      : [...strings(step.groupby), ...named(step, strings([step.on, step.regression]))],
    replaces: true,
  }),
  loess: (step) => ({
    names: [...strings(step.groupby), ...named(step, strings([step.on, step.loess]))],
    replaces: true,
  }),
  aggregate: (step) => ({
    names: [...strings(step.groupby), ...opNames(step.aggregate)],
    replaces: true,
  }),
  joinaggregate: (step) => ({ names: opNames(step.joinaggregate) }),
  window: (step) => ({ names: opNames(step.window) }),
  fold: (step) => ({ names: named(step, ["key", "value"]) }),
  bin: (step) => ({ names: edges(step) }),
  timeUnit: (step) => ({ names: edges(step) }),
};

type Unavailable = { field: string; dropped?: { by: string; left: string[] } };

/**
 * Fields read where the columns at that point do not hold them, following each view's transforms
 * in order from its parent's columns, and the names the view and its layers reach. A layered
 * view's own encoding is checked against what it or any of its layers reaches.
 */
function unavailable(
  node: unknown,
  columns: Set<string>,
  dropped = new Map<string, { by: string; left: string[] }>(),
): { found: Unavailable[]; reach: Set<string> } {
  const found: Unavailable[] = [];
  const here = new Set(columns);
  const lost = new Map(dropped);
  const check = (value: unknown, names: Set<string>) => {
    for (const field of readFields(value)) {
      const column = readsAsPath(field) ? field : columnOf(field);
      if (!names.has(column)) {
        found.push({ field, dropped: lost.get(column) });
      }
    }
  };
  const reach = new Set<string>();
  if (isObject(node)) {
    for (const step of Array.isArray(node.transform) ? node.transform.filter(isObject) : []) {
      check(step, here);
      const kind = Object.keys(OUTPUTS).find((k) => k in step);
      const { names, replaces } = kind ? OUTPUTS[kind](step) : { names: strings(step.as) };
      if (kind && replaces) {
        here.forEach((c) => !names.includes(c) && lost.set(c, { by: kind, left: names }));
        here.clear();
      }
      names.forEach((c) => {
        here.add(c);
        lost.delete(c);
      });
    }
    const { transform: _, encoding, layer, concat, hconcat, vconcat, spec, ...rest } = node;
    check(rest, here);
    here.forEach((c) => reach.add(c));
    for (const child of Array.isArray(layer) ? layer : []) {
      const inner = unavailable(child, here, lost);
      found.push(...inner.found);
      inner.reach.forEach((c) => reach.add(c));
    }
    check(encoding, reach);
    for (const child of [concat, hconcat, vconcat, [spec]].flatMap((v) =>
      Array.isArray(v) ? v : [],
    )) {
      found.push(...unavailable(child, here, lost).found);
    }
  }
  return { found, reach };
}

/** Whether a transform makes the readable field names unknowable. */
export function namesAreOpaque(spec: unknown): boolean {
  return steps(spec).some((step) => OPAQUE_TRANSFORMS.some((kind) => kind in step));
}

/**
 * Every field name a spec reads, from `field` entries, `fold` and `groupby` lists and filter
 * expressions; a transform's own operand, such as `density` or `on`, is not read here.
 */
export function readFields(node: unknown): Set<string> {
  const found = new Set<string>();
  if (isObject(node)) {
    if (typeof node.field === "string") {
      found.add(node.field);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "filter" && typeof value === "string") {
        for (const match of value.matchAll(DATUM)) {
          found.add(asField(match[1] || match[2]));
        }
      }
      if ((key === "fold" || key === "groupby") && Array.isArray(value)) {
        value.filter((name) => typeof name === "string").forEach((name) => found.add(name));
      }
      readFields(value).forEach((f) => found.add(f));
    }
  } else if (Array.isArray(node)) {
    node.forEach((item) => readFields(item).forEach((f) => found.add(f)));
  }
  return found;
}

/** Quantitative encodings on columns Galaxy typed as text, which plot nothing. */
export function unsatisfiableTypes(spec: Json, details: Json): string[] {
  const types = tables.columnTypes(details);
  const typed = new Map<string, unknown>();
  tables.columnNames(details).forEach((name, i) => {
    if (i < types.length) {
      typed.set(name, types[i]);
    }
  });
  const suspect = new Set<string>();
  for (const channel of Object.values(spec.encoding || {})) {
    for (const entry of Array.isArray(channel) ? channel : [channel]) {
      if (!isObject(entry) || entry.type !== "quantitative") {
        continue;
      }
      const field = typeof entry.field === "string" ? columnOf(entry.field) : undefined;
      if (field && typed.has(field) && !tables.NUMERIC.includes(typed.get(field) as string)) {
        suspect.add(field);
      }
    }
  }
  return [...suspect].sort();
}

/** The spec Olit will render, or a sentence saying why it will not. */
export function build(
  datasetId: string,
  given: unknown,
  details: Json,
  root = "/",
): { ready: Json | null; refusal: string | null } {
  if (!isObject(given) || !Object.keys(given).length) {
    return { ready: null, refusal: "`spec` has to be a Vega-Lite specification object." };
  }
  if ("transform" in given && !Array.isArray(given.transform)) {
    return { ready: null, refusal: "`transform` has to be a list of transform steps." };
  }
  const outdated = selections(given);
  if (outdated.length) {
    return {
      ready: null,
      refusal:
        `the spec uses \`selection\` at ${outdated.join(", ")}, which Vega-Lite 5 replaced and ` +
        "now ignores. Declare interactions as `params` with a `select` and refer to one with " +
        "`param`.",
    };
  }
  const { data, ...unnamed } = given;
  const spec = placeholder(data) ? unnamed : given;
  const owned = dataPaths(spec);
  if (owned.length) {
    return {
      ready: null,
      refusal:
        `the spec names its own data at ${owned.sort().join(", ")}. Leave \`data\` out ` +
        "entirely: this tool points the spec at the dataset, and a chart of anything else " +
        "has to become a Galaxy dataset first.",
    };
  }
  const refusal = unreferenceable(details);
  if (refusal) {
    return { ready: null, refusal };
  }
  const available = tables.columnNames(details);
  if (!namesAreOpaque(spec)) {
    const read = [...readFields(spec)].sort();
    const paths = read.filter(readsAsPath);
    const missing = unavailable(spec, new Set(available)).found;
    const unknown = [...new Set(missing.filter((m) => !m.dropped).map((m) => m.field))].sort();
    if (unknown.length) {
      return {
        ready: null,
        refusal:
          `the spec reads ${unknown.map(quote).join(", ")}, which this dataset does ` +
          `not hold. Its columns are ${available.map(quote).join(", ")}.`,
      };
    }
    const replaced = [
      ...new Set(
        missing.flatMap(({ field, dropped }) =>
          dropped
            ? [
                `the spec reads ${quote(field)} after the ${dropped.by} transform, which leaves ` +
                  `only ${dropped.left.map(quote).join(", ")}`,
              ]
            : [],
        ),
      ),
    ];
    if (replaced.length) {
      return { ready: null, refusal: `${replaced.join("; ")}. Read those names instead.` };
    }
    if (paths.length) {
      return {
        ready: null,
        refusal:
          `Vega-Lite reads a dot, bracket or quote in a field as a path, so name these columns ` +
          `as ${paths.map((f) => quote(asField(f))).join(", ")}, not ` +
          `${paths.map(quote).join(", ")}.`,
      };
    }
  }
  const { $schema: _, ...rest } = spec;
  // At the top, where every layer, facet and concatenated view reads the one source from.
  const rows = tables.dataRows(details);
  const kept = [
    ...(rows ? [{ filter: rows.test }] : []),
    ...convertedLater(details).map((name) => ({
      calculate: `toNumber(datum[${JSON.stringify(name)}])`,
      as: name,
    })),
  ];
  const transform = [...kept, ...((rest.transform as Json[] | undefined) ?? [])];
  return {
    ready: {
      $schema: SCHEMA,
      ...rest,
      data: dataBlock(datasetId, details, root),
      ...(transform.length ? { transform } : {}),
    },
    refusal: null,
  };
}

/** Where a spec still uses `selection`, which Vega-Lite 5 replaced with `params`. */
function selections(value: unknown, path = "spec"): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => selections(v, `${path}[${i}]`));
  if (!isObject(value)) return [];
  return Object.entries(value).flatMap(([key, v]) =>
    key === "selection"
      ? [`${path}.${key}`]
      : key === "data" || key === "config"
        ? []
        : selections(v, `${path}.${key}`),
  );
}

function unknownSchemes(view: Json): string[] {
  const own = (Array.isArray(view.scales) ? view.scales : [])
    .map((scale: Json) => scale?.range?.scheme)
    .filter((name: unknown) => typeof name === "string" && !scheme(name));
  const groups = (Array.isArray(view.marks) ? view.marks : []).filter(
    (mark: Json) => mark?.type === "group",
  );
  return [...own, ...groups.flatMap(unknownSchemes)];
}

/** vega-lite's verdict on a spec, with every error it logs, and vega's on the expressions and
 * colour schemes in it. */
export function compiled(spec: Json): { compiles: boolean; problems: string[] } {
  const problems: string[] = [];
  const logger: any = {
    level: () => logger,
    error: (...parts: unknown[]) => problems.push(parts.join(" ")),
    warn: () => logger,
    info: () => logger,
    debug: () => logger,
  };
  try {
    const runnable = compile(spec as any, { logger }).spec;
    new Set(unknownSchemes(runnable)).forEach((name) =>
      problems.push(`Unrecognized scheme name: ${name}`),
    );
    parse(runnable, undefined, { ast: true });
  } catch (err) {
    const message = String((err as Error)?.message ?? err);
    problems.push(
      err instanceof TypeError
        ? `it is not valid Vega-Lite (${SCHEMA}); Vega-Lite failed on it with an internal error: ${message}`
        : message,
    );
  }
  return { compiles: problems.length === 0, problems };
}
