import { z } from "zod";
import {
  GalaxyValidationError,
  httpError,
  OUTPUT_BUDGET_BYTES,
  runOperation,
  type GalaxyContext,
  type Operation,
} from "@galaxyproject/galaxy-ops/browser";
import { byCodePoint, listed, NAME_SAMPLE, placed } from "./collection-rows";
import { chunkItems, groupDatasets, groupRows, type Grouping } from "./dataset-grouping";

export const BATCH = 1000;
/** The preview rows' share of a Galaxy answer; the other fields are capped samples. */
const ROW_BYTES = OUTPUT_BUDGET_BYTES / 2;

type Dataset = Record<string, any>;

const value = z.union([z.string(), z.number(), z.boolean()]);

const input = {
  historyId: z.string(),
  name: z.string().default("Collection").describe("The new collection's name."),
  datasetIds: z
    .array(z.string())
    .optional()
    .describe("Build from these visible datasets only, in this order."),
  include: z
    .string()
    .default("*")
    .describe("A glob over dataset names that limits which datasets are used, e.g. '*.fastq.gz'."),
  collectionType: z
    .string()
    .default("auto")
    .describe(
      "Galaxy's collection type: list, list:paired, paired (one pair), " +
        "list:paired_or_unpaired, list:list, list:list:paired, or a sample_sheet type. " +
        '"auto" builds a list of pairs where the names mark mates, otherwise a list.',
    ),
  elements: z
    .array(
      z.object({
        dataset: z.string(),
        identifiers: z.array(z.string()),
        mate: z.enum(["forward", "reverse", "unpaired"]).optional(),
        tags: z.array(z.string()).optional(),
        columns: z.record(z.string(), z.union([value, z.null()])).optional(),
      }),
    )
    .optional()
    .describe(
      "The collection given row by row, one row per dataset, in element order. " +
        "`identifiers` holds the element's name, one per list level for nested lists " +
        "(['liver', 'L001']) and none for a single pair. `mate` is forward or reverse for " +
        "paired data, or unpaired for a single-end element beside pairs. `tags` tag that " +
        "element's dataset; `columns` gives its sample sheet values by column name. Every " +
        "dataset to collect needs a row. Replaces dataset_ids, include and sample_regex.",
    ),
  columns: z
    .array(
      z.object({
        name: z.string(),
        type: z.enum(["string", "int", "float", "boolean", "element_identifier"]),
        optional: z.boolean().optional(),
        description: z.string().optional(),
        restrictions: z.array(value).optional(),
      }),
    )
    .optional()
    .describe(
      "Sample sheet columns; makes the collection a sample sheet whose rows in `elements` " +
        "give the values. An element_identifier column names another element, such as a " +
        "sample's control.",
    ),
  sampleRegex: z
    .string()
    .optional()
    .describe(
      "A regex over dataset names for conventions the default naming misses: a `sample` " +
        "group names the element, an optional `mate` group (1/2, R1/R2) pairs, and an " +
        "optional `outer` group adds a list level, e.g. " +
        "'(?P<outer>[^_]+)_S\\d+_(?P<sample>L\\d+)_R(?P<mate>[12])' for lanes per tissue. " +
        "Datasets it does not match are left out when it has an `outer` group.",
    ),
  datatype: z
    .string()
    .optional()
    .describe(
      "Datatype to set on every element first, e.g. 'fastqsanger.gz'; keep the compression " +
        "in the name for compressed files.",
    ),
  tags: z.array(z.string()).optional().describe("Tags for the collection itself."),
  hideSourceItems: z
    .boolean()
    .default(true)
    .describe("Hide the collected datasets in the history; false keeps them visible."),
  preview: z
    .boolean()
    .default(false)
    .describe("Report what would be built, including its rows, and write nothing."),
};

/** The arguments as callers send them; run applies the defaults. */
type In = z.input<z.ZodObject<typeof input>>;

interface State {
  grouping: Grouping;
  preview: boolean;
  hide_source_items: boolean;
  datatype?: string;
  datatype_pending: number;
  datatypes: string[];
  processing: string[];
  unusable: string[];
  names: Record<string, string>;
  collection?: Dataset;
}

/** Names Galaxy already stores compressed that this datatype would relabel plain. */
export function compressionLost(
  datatype: string | null | undefined,
  datasets: Dataset[],
): string[] {
  const names = datasets
    .filter((d) => {
      const stored = compression(String(d.extension || "")) ?? compression(String(d.name || ""));
      return datatype && stored && compression(datatype) !== stored;
    })
    .map((d) => String(d.name || d.id));
  return [...new Set(names)].sort(byCodePoint);
}

/** The compression a datatype or file name carries; Galaxy's compressed datatypes end in these. */
const compression = (name: string) =>
  [".gz", ".bz2"].find((ext) => name.toLowerCase().endsWith(ext));

async function contents(ctx: GalaxyContext, historyId: string, visible: "True" | "False") {
  // This endpoint filters through q/qv; a plain `visible` or `deleted` is ignored.
  const { data, error, response } = await ctx.client.GET("/api/histories/{history_id}/contents", {
    params: {
      path: { history_id: historyId },
      query: { v: "dev", q: ["visible", "deleted"], qv: [visible, "False"] } as never,
    },
  });
  if (error || !data) throw httpError(response, error);
  return data as unknown as Dataset[];
}

async function bulk(
  ctx: GalaxyContext,
  historyId: string,
  operation: string,
  items: unknown[],
  params: unknown,
) {
  const { data, error, response } = await ctx.client.PUT(
    "/api/histories/{history_id}/contents/bulk",
    {
      params: { path: { history_id: historyId } },
      body: { operation, items, params } as never,
    },
  );
  if (error || !data) throw httpError(response, error);
  return data;
}

async function collection(
  ctx: GalaxyContext,
  historyId: string,
  name: string,
  collectionType: string,
  elements: unknown[],
  hide: boolean,
  sheet: Pick<Grouping, "column_definitions" | "sheet">,
) {
  const { data, error, response } = await ctx.client.POST("/api/dataset_collections", {
    body: {
      history_id: historyId,
      name,
      type: "dataset_collection",
      collection_type: collectionType,
      element_identifiers: elements,
      hide_source_items: hide,
      ...(sheet.column_definitions
        ? { column_definitions: sheet.column_definitions, rows: sheet.sheet }
        : {}),
    } as never,
  });
  if (error || !data) throw httpError(response, error);
  return data as unknown as Dataset;
}

/** States Galaxy's collection builders refuse: finished without usable data. */
const UNUSABLE = new Set([
  "discarded",
  "empty",
  "error",
  "failed_metadata",
  "not_viewable",
  "paused",
  "skipped",
  "stop",
  "stopping",
]);

/** States of a dataset a job may still be using, which Galaxy refuses to retype. */
const PROCESSING = new Set(["new", "upload", "queued", "running", "setting_metadata"]);

const unusable = (d: Dataset) => UNUSABLE.has(String(d.state));
const described = (d: Dataset) => `${String(d.name ?? d.id)} (${String(d.state)})`;

/** The selection's order where there is one, otherwise the history's. */
function ordered(datasets: Dataset[], ids: string[] | null): Dataset[] {
  const place = new Map((ids ?? []).map((id, index) => [id, index]));
  const key = (d: Dataset) => (ids ? (place.get(d.id) ?? 0) : Number(d.hid ?? 0));
  return [...datasets].sort((a, b) => key(a) - key(b));
}

async function run(i: In, ctx: GalaxyContext): Promise<State> {
  const { historyId } = i;
  const include = i.include ?? "*";
  const sampleRegex = i.sampleRegex ?? undefined;
  const datatype = i.datatype ?? undefined;
  const structure = i.collectionType ?? "auto";
  const hide = i.hideSourceItems ?? true;
  const rows = i.elements?.length ? i.elements : null;
  if (i.columns?.length && !rows) {
    throw new GalaxyValidationError(
      "A sample sheet takes its column values from elements; give each element's row.",
    );
  }
  if (rows && (i.datasetIds?.length || include !== "*" || sampleRegex)) {
    throw new GalaxyValidationError(
      "elements place every dataset themselves; leave out dataset_ids, include and sample_regex.",
    );
  }
  const selection = rows ? "elements" : "dataset_ids";
  const ids = rows
    ? new Set(rows.map((row) => row.dataset))
    : i.datasetIds?.length
      ? new Set(i.datasetIds)
      : null;
  const selected = (datasets: Dataset[]) =>
    ordered(ids ? datasets.filter((d) => ids.has(d.id)) : datasets, ids ? [...ids] : null);

  const listing = selected(await contents(ctx, historyId, "True"));
  if (ids) {
    const found = new Set(listing.map((d) => d.id));
    const missing = [...ids].filter((id) => !found.has(id));
    if (missing.length) {
      throw new GalaxyValidationError(
        `${selection} holds ids that are not visible items of this history.` +
          listed("Not found", missing),
      );
    }
    const refused = listing.filter(unusable).map(described);
    if (refused.length) {
      throw new GalaxyValidationError(
        `${selection} holds datasets that hold no usable data, which Galaxy's collection ` +
          "builders refuse." +
          listed("Unusable", refused),
      );
    }
  }
  // As Galaxy's builders do, datasets that errored, were paused or hold no data stay out.
  const visible = listing.filter((d) => !unusable(d));
  const left = listing.filter(unusable).map(described);
  const grouping = rows
    ? groupRows(rows, structure, visible, i.columns)
    : groupDatasets({ datasets: visible, structure, include, sampleRegex });
  if (!grouping.rows.length) {
    const hidden = groupDatasets({
      datasets: selected(await contents(ctx, historyId, "False")),
      structure,
      include,
      sampleRegex,
    });
    const elsewhere = hidden.rows.length
      ? ` ${hidden.rows.length} hidden dataset(s) would form a ${hidden.structure} ` +
        "collection; they are most likely inside a collection built earlier. Use that " +
        "collection rather than building it again."
      : "";
    throw new GalaxyValidationError(
      `No collection was built: no visible datasets formed a ${grouping.structure} collection.` +
        elsewhere +
        listed("Unpaired", grouping.unmatched) +
        listed("Out of scope", grouping.out_of_scope) +
        listed("Unusable", left),
    );
  }

  const members = placed(grouping.elements);
  const wanted = new Set(members);
  const compressed = compressionLost(
    datatype,
    visible.filter((d) => wanted.has(d.id)),
  );
  if (compressed.length) {
    const plain = datatype!.slice(0, datatype!.length - (compression(datatype!)?.length ?? 0));
    const suffixes = [...new Set(compressed.map((name) => compression(name)).filter(Boolean))];
    throw new GalaxyValidationError(
      `Refused: ${JSON.stringify(datatype)} would relabel ${compressed.length} compressed ` +
        `dataset(s) as ${compression(datatype!) ? "differently compressed" : "uncompressed"}.` +
        (suffixes.length === 1 ? ` Use ${JSON.stringify(`${plain}${suffixes[0]}`)}.` : "") +
        listed("Compressed", compressed),
    );
  }

  // Galaxy detects the datatype on upload, so most of these are usually already right.
  const already = new Set(visible.filter((d) => d.extension === datatype).map((d) => d.id));
  const pending = datatype ? members.filter((id) => !already.has(id)) : [];
  const state: State = {
    grouping,
    preview: Boolean(i.preview),
    hide_source_items: hide,
    datatype,
    datatype_pending: pending.length,
    datatypes: [
      ...new Set(visible.filter((d) => wanted.has(d.id)).map((d) => String(d.extension ?? ""))),
    ]
      .filter(Boolean)
      .sort(byCodePoint),
    processing: visible
      .filter((d) => PROCESSING.has(String(d.state)) && pending.includes(d.id))
      .map((d) => String(d.name ?? d.id)),
    unusable: left,
    names: Object.fromEntries(
      visible.filter((d) => wanted.has(d.id)).map((d) => [d.id, String(d.name ?? d.id)]),
    ),
  };
  if (i.preview) {
    return state;
  }
  const items = pending.map((id) => ({ id, history_content_type: "dataset" }));
  const batches = chunkItems(items, BATCH);
  const changed: string[] = [];
  const refused: string[] = [];
  for (let n = 0; n < batches.length && !refused.length; n++) {
    const result = await bulk(ctx, historyId, "change_datatype", batches[n], {
      type: "change_datatype",
      datatype,
    });
    const errors = new Map(
      ((result.errors ?? []) as { item: { id: string }; error: string }[]).map((e) => [
        e.item.id,
        e.error,
      ]),
    );
    const name = (id: string) => state.names[id] ?? id;
    changed.push(...batches[n].filter(({ id }) => !errors.has(id)).map(({ id }) => name(id)));
    refused.push(...[...errors].map(([id, error]) => `${name(id)}: ${error.replace(/\.$/, "")}`));
  }
  if (refused.length) {
    const unsent = items.length - changed.length - refused.length;
    throw new GalaxyValidationError(
      `No collection was built: Galaxy refused to change ${refused.length} dataset(s) to ` +
        `${JSON.stringify(datatype)}. ` +
        (changed.length
          ? `It accepted the change for ${changed.length} other dataset(s) and applies it in ` +
            "the background; those keep it. "
          : "No dataset's datatype was changed. ") +
        (unsent ? `${unsent} dataset(s) were not sent. ` : "") +
        "Calling again once the refusals are resolved retries the rest; datasets that " +
        "already have the datatype are skipped." +
        listed("Refused", refused) +
        listed("Changed", changed),
    );
  }

  // Datasets left out of the collection stay where they are. The collection holds the datasets
  // themselves, so element tags land on them.
  const built = await collection(
    ctx,
    historyId,
    i.name ?? "Collection",
    grouping.structure,
    grouping.elements,
    hide,
    grouping,
  );

  // Tags belong to the collection, which the per-dataset route cannot address.
  if (i.tags?.length) {
    await bulk(
      ctx,
      historyId,
      "add_tags",
      [{ id: built.id, history_content_type: "dataset_collection" }],
      { type: "add_tags", tags: [...i.tags] },
    );
  }
  return { ...state, collection: built };
}

function sample(names: string[] = []) {
  return {
    count: names.length,
    names: names.slice(0, NAME_SAMPLE),
    ...(names.length > NAME_SAMPLE ? { truncated: true } : {}),
  };
}

/** The rows a preview would build, in the form `elements` takes, with each dataset's name. */
function shownRows(state: State) {
  const all = state.grouping.rows.map((row) => ({
    dataset: row.dataset,
    name: state.names[row.dataset] ?? row.dataset,
    identifiers: row.identifiers,
    ...(row.mate ? { mate: row.mate } : {}),
    ...(row.tags?.length ? { tags: row.tags } : {}),
    ...(row.columns && Object.keys(row.columns).length ? { columns: row.columns } : {}),
  }));
  const encoder = new TextEncoder();
  let bytes = 0;
  const rows = all.filter((row) => {
    bytes += encoder.encode(JSON.stringify(row)).length + 1;
    return bytes <= ROW_BYTES;
  });
  return {
    count: all.length,
    rows,
    ...(rows.length < all.length
      ? {
          truncated: true,
          note:
            `Only the first ${rows.length} of ${all.length} rows are shown. elements must hold ` +
            "every row, so these alone would build a smaller collection; correct the plan " +
            "through dataset_ids, include, sample_regex or collection_type instead.",
        }
      : {}),
  };
}

/** What the preview and the result both report besides the collection itself. */
function findings(state: State) {
  const { unmatched, out_of_scope, ambiguity } = state.grouping;
  const { duplicate_mates, mixed_markers } = ambiguity;
  return {
    unpaired: sample(unmatched),
    ...(state.grouping.unpaired_peers
      ? {
          hint:
            `collection_type ${JSON.stringify(state.grouping.structure.replace(/paired$/, "paired_or_unpaired"))} ` +
            `would keep the ${state.grouping.unpaired_peers} unpaired dataset(s) of the pairs' ` +
            "datatype as single elements beside the pairs.",
        }
      : {}),
    ...(state.unusable.length ? { unusable: sample(state.unusable) } : {}),
    out_of_scope: sample(out_of_scope),
    ...(duplicate_mates.length || mixed_markers.length
      ? { ambiguity: { duplicate_mates: sample(duplicate_mates), mixed_markers } }
      : {}),
    // Galaxy's list builder warns of mixed formats and still builds; so does this.
    ...(!state.datatype && state.datatypes.length > 1
      ? {
          note:
            `The collection mixes datatypes (${state.datatypes.join(", ")}). Galaxy allows ` +
            "this, but a list generally holds datasets of one datatype.",
        }
      : {}),
  };
}

/** Counts and a sample of names. The payload itself must never reach the model. */
export function summarize(state: State): Record<string, any> {
  const { grouping } = state;
  const sources = state.hide_source_items ? "hidden" : "visible";
  if (state.preview) {
    return {
      preview: true,
      written: "nothing; call again without preview to build",
      collection: {
        type: grouping.structure,
        elements: grouping.elements.length,
        inferred: grouping.inferred,
        sources,
      },
      rows: shownRows(state),
      ...(grouping.column_definitions ? { columns: grouping.column_definitions } : {}),
      ...findings(state),
      datatype: state.datatype
        ? {
            would_change: state.datatype_pending,
            ...(state.processing.length
              ? {
                  processing: sample(state.processing),
                  warning:
                    "These datasets are still being processed. Galaxy refuses a datatype " +
                    "change while a job uses a dataset, so the build stops before creating " +
                    "the collection unless they have finished by then.",
                }
              : {}),
          }
        : null,
    };
  }
  const built = state.collection ?? {};
  return {
    collection: {
      id: built.id ?? null,
      hid: built.hid ?? null,
      name: built.name ?? null,
      type: grouping.structure,
      elements: grouping.elements.length,
      sources,
    },
    ...findings(state),
    datatype: state.datatype
      ? {
          queued: state.datatype_pending,
          state: "Galaxy applies these in the background; they are not converted yet",
        }
      : null,
  };
}

export const buildCollectionOp: Operation<typeof input, State> = {
  name: "build_collection",
  domain: "collections",
  summary:
    "Build a collection from datasets in a history: a list, a list of pairs, a single pair, " +
    "pairs beside single reads, nested lists or a sample sheet. Without `elements` it pairs " +
    "mates and names elements from the file names; with `elements` it places each dataset " +
    "exactly as given. Call it with preview first: the preview lists the rows it would build " +
    "in the form `elements` takes, so a wrong name, pair or order can be fixed by sending the " +
    "complete rows back corrected. For organizing datasets into a new collection, not for " +
    "changing an existing collection, which Galaxy's collection tools do.",
  input,
  readOnly: false,
  run,
  project: (state) => ({ data: summarize(state) }),
};

export const buildCollection = (i: In, ctx: GalaxyContext) =>
  runOperation(buildCollectionOp, i as never, ctx);
