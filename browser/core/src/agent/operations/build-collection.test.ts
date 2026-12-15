import {
  DEFAULT_POLL,
  GalaxyValidationError,
  runWithEnvelope,
  type GalaxyContext,
} from "@galaxyproject/galaxy-ops/browser";
import { describe, expect, it } from "vitest";

import {
  BATCH,
  compressionLost,
  buildCollection,
  buildCollectionOp,
  summarize,
} from "./build-collection";

type Dataset = Record<string, any>;
interface Call {
  op: "contents" | "bulk" | "collection";
  body: Record<string, any>;
  query?: Record<string, any>;
}

/** What a history item is when it says nothing: shown, and not deleted. */
const ITEM_DEFAULTS: Record<string, unknown> = { visible: true, deleted: false };
const pyStr = (value: unknown) =>
  typeof value === "boolean" ? (value ? "True" : "False") : String(value);

/** Answers the three requests the op makes, filtering contents through q/qv as Galaxy does. */
function fakeContext(contents: Dataset[], busy: Set<string> = new Set()) {
  const calls: Call[] = [];
  const ok = (data: unknown) => ({ data, response: { status: 200 } });
  const client = {
    GET: async (path: string, init: any) => {
      expect(path).toBe("/api/histories/{history_id}/contents");
      expect(init.params.path.history_id).toBe("h1");
      const query = init.params.query;
      calls.push({ op: "contents", body: {}, query });
      const wanted = query.q.map((field: string, i: number) => [field, query.qv[i]] as const);
      return ok(
        contents.filter((d) =>
          wanted.every(
            ([f, v]: readonly [string, string]) => pyStr(d[f] ?? ITEM_DEFAULTS[f]) === v,
          ),
        ),
      );
    },
    POST: async (path: string, init: any) => {
      expect(path).toBe("/api/dataset_collections");
      calls.push({ op: "collection", body: init.body });
      return ok({ id: "hdca1", hid: 7, name: init.body.name });
    },
    PUT: async (path: string, init: any) => {
      expect(path).toBe("/api/histories/{history_id}/contents/bulk");
      expect(init.params.path.history_id).toBe("h1");
      calls.push({ op: "bulk", body: init.body });
      const items: { id: string }[] = init.body.items || [];
      const errors = items
        .filter((item) => busy.has(item.id))
        .map((item) => ({
          item,
          error: "This dataset is currently being used as input or output.",
        }));
      return ok({ success_count: items.length - errors.length, errors });
    },
  };
  return { ctx: { client, poll: DEFAULT_POLL } as unknown as GalaxyContext, calls };
}

const args = (inputs: Record<string, unknown>) =>
  ({
    historyId: "h1",
    name: "reads",
    collectionType: "auto",
    include: "*",
    tags: [],
    ...inputs,
  }) as Parameters<typeof buildCollection>[0];

async function run(contents: Dataset[], inputs: Record<string, unknown> = {}) {
  const { ctx, calls } = fakeContext(contents);
  const state = await buildCollection(args(inputs), ctx);
  return { calls, state };
}

/** A refusal and the requests made before it. */
async function refused(
  contents: Dataset[],
  inputs: Record<string, unknown> = {},
  busy: Set<string> = new Set(),
) {
  const { ctx, calls } = fakeContext(contents, busy);
  const error = await buildCollection(args(inputs), ctx).then(
    () => undefined,
    (err: unknown) => err as Error,
  );
  expect(error).toBeInstanceOf(GalaxyValidationError);
  return { calls, message: error!.message };
}

const ops = (calls: Call[]) => calls.map((c) => c.op);
const built = (calls: Call[]) => calls.filter((c) => c.op === "collection").map((c) => c.body);
const bulks = (calls: Call[], operation: string) =>
  calls.filter((c) => c.op === "bulk" && c.body.operation === operation).map((c) => c.body);

const SRA = [1, 2]
  .flatMap((n) => [1, 2].map((m) => [n, m]))
  .map(([n, m], i) => ({
    id: `ds${i}`,
    name: `SRR100${n}_${m}.fastq.gz`,
    history_content_type: "dataset",
  }));
/** Files as they arrive from an unzipped archive: no mate markers. */
const ZIPPED = [3, 4, 5, 6].map((i) => ({
  id: `z${i}`,
  name: `run_${i}.txt`,
  history_content_type: "dataset",
}));

describe("build_collection", () => {
  it("makes paired reads a list:paired collection", async () => {
    const body = built((await run(SRA)).calls)[0];
    expect(body.collection_type).toBe("list:paired");
    expect(body.element_identifiers.map((e: any) => e.name)).toEqual(["SRR1001", "SRR1002"]);
  });

  it("makes unzipped files a flat list", async () => {
    const body = built((await run(ZIPPED)).calls)[0];
    expect(body.collection_type).toBe("list");
    expect(body.element_identifiers).toHaveLength(4);
  });

  it("tags the new collection", async () => {
    const [body] = bulks((await run(SRA, { tags: ["sra", "paired"] })).calls, "add_tags");
    expect(body.items).toEqual([{ id: "hdca1", history_content_type: "dataset_collection" }]);
    expect(body.params).toEqual({ type: "add_tags", tags: ["sra", "paired"] });
  });

  it("makes no tag call without tags", async () => {
    expect(bulks((await run(SRA)).calls, "add_tags")).toEqual([]);
  });

  it("only reads the history, writes bulk changes and builds collections", async () => {
    const { calls } = await run(SRA, { tags: ["sra"], datatype: "fastqsanger.gz" });
    expect(new Set(ops(calls))).toEqual(new Set(["contents", "bulk", "collection"]));
    expect(calls[0].query).toEqual({ v: "dev", q: ["visible", "deleted"], qv: ["True", "False"] });
  });

  it("retypes every dataset in one call", async () => {
    const [body] = bulks((await run(SRA, { datatype: "fastqsanger.gz" })).calls, "change_datatype");
    expect(body.params).toEqual({ type: "change_datatype", datatype: "fastqsanger.gz" });
    expect(body.items.map((i: any) => i.id)).toEqual(SRA.map((d) => d.id));
  });

  it("writes nothing without a datatype", async () => {
    expect(ops((await run(SRA)).calls)).not.toContain("bulk");
  });

  it("sets the datatype before building the collection", async () => {
    const order = ops((await run(SRA, { datatype: "fastqsanger.gz" })).calls);
    expect(order.indexOf("bulk")).toBeLessThan(order.indexOf("collection"));
  });
});

const MESSY = [
  ...SRA,
  { id: "half", name: "SRR200099_1.fastq.gz", history_content_type: "dataset" },
  { id: "notes", name: "README.txt", history_content_type: "dataset" },
];

describe("unpaired datasets and scope", () => {
  it("leaves orphan mates and unrelated files out, as Galaxy's pair builder does", async () => {
    const { calls, state } = await run(MESSY);
    const collections = built(calls);
    expect(collections.map((b) => b.collection_type)).toEqual(["list:paired"]);
    expect(summarize(state).unpaired).toEqual({
      count: 2,
      names: ["README.txt", "SRR200099_1.fastq.gz"],
    });
  });

  it("hides only the collection's own sources, as Galaxy's builders do", async () => {
    const [body] = built((await run(MESSY)).calls);
    expect(body.hide_source_items).toBe(true);
    expect(body.copy_elements).toBeUndefined();
    const ids = body.element_identifiers.flatMap((e: any) =>
      e.element_identifiers.map((m: any) => m.id),
    );
    expect(ids).not.toContain("half");
    expect(ids).not.toContain("notes");
  });

  it("keeps the sources visible when asked, and says so before and after", async () => {
    const { calls, state } = await run(SRA, { hideSourceItems: false });
    expect(built(calls)[0].hide_source_items).toBe(false);
    expect(summarize(state).collection.sources).toBe("visible");
    const preview = await run(SRA, { hideSourceItems: false, preview: true });
    expect(preview.state.hide_source_items).toBe(false);
    expect(summarize(preview.state).collection.sources).toBe("visible");
    expect(summarize((await run(SRA)).state).collection.sources).toBe("hidden");
  });

  it("keeps unpaired datasets out of the datatype write", async () => {
    const [body] = bulks(
      (await run(MESSY, { datatype: "fastqsanger.gz" })).calls,
      "change_datatype",
    );
    expect(body.items.map((i: any) => i.id)).toEqual(SRA.map((d) => d.id));
  });

  it("writes nothing for an empty history", async () => {
    const { calls } = await refused([], { datatype: "fastqsanger.gz", tags: ["sra"] });
    expect(ops(calls)).toEqual(["contents", "contents"]);
  });

  it("points at hidden datasets that would form the collection", async () => {
    const hidden = SRA.map((d) => ({ ...d, visible: false }));
    const { calls, message } = await refused(hidden, { datatype: "fastqsanger.gz" });
    expect(calls.map((c) => c.query!.qv)).toEqual([
      ["True", "False"],
      ["False", "False"],
    ]);
    expect(message).toBe(
      "No collection was built: no visible datasets formed a list collection. " +
        `${SRA.length} hidden dataset(s) would form a list:paired collection; they are most ` +
        "likely inside a collection built earlier. Use that collection rather than building " +
        "it again.",
    );
  });

  it("leaves hidden datasets out of the error when they would not form the collection", async () => {
    const other = [{ id: "x", name: "notes.txt", extension: "txt", visible: false }];
    const { message } = await refused(other, { include: "*.fastq.gz" });
    expect(message).toBe("No collection was built: no visible datasets formed a list collection.");
  });

  it("reports building nothing as a failure, with what did not match", async () => {
    await refused([]);
    const lone = [{ id: "a", name: "sample_A.fastq.gz", extension: "fastqsanger.gz" }];
    const { message } = await refused(lone, { collectionType: "list:paired" });
    expect(message).toContain("Unpaired (1): sample_A.fastq.gz.");
  });

  it("batches the datatype write", async () => {
    const many = Array.from({ length: 2500 }, (_, i) => ({
      id: `d${i}`,
      name: `S${String(Math.floor(i / 2)).padStart(5, "0")}_${(i % 2) + 1}.fastq.gz`,
      history_content_type: "dataset",
    }));
    const writes = bulks(
      (await run(many, { datatype: "fastqsanger.gz" })).calls,
      "change_datatype",
    );
    expect(writes.map((w) => w.items.length)).toEqual([1000, 1000, 500]);
  });

  it("does not treat a collection already in the history as a file", async () => {
    const withCollection = [
      {
        id: "c1",
        name: "reads",
        history_content_type: "dataset_collection",
        collection_type: "list",
        element_count: 4,
      },
      ...SRA,
    ];
    const { calls } = await run(withCollection, { datatype: "fastqsanger.gz" });
    expect(bulks(calls, "change_datatype")[0].items.map((i: any) => i.id)).not.toContain("c1");
    for (const element of built(calls)[0].element_identifiers) {
      for (const inner of element.element_identifiers ?? [element]) {
        expect(inner.id).not.toBe("c1");
      }
    }
  });
});

describe("datatype", () => {
  it("does not retype datasets already at the datatype", async () => {
    const typed = SRA.map((d) => ({ ...d, extension: "fastqsanger.gz" }));
    const { calls, state } = await run(typed, { datatype: "fastqsanger.gz" });
    expect(bulks(calls, "change_datatype")).toEqual([]);
    expect(state.datatype_pending).toBe(0);
  });

  it("retypes only what needs it in a mixed history", async () => {
    const half = SRA.map((d, n) => (n < 2 ? { ...d, extension: "fastqsanger.gz" } : d));
    const [body] = bulks(
      (await run(half, { datatype: "fastqsanger.gz" })).calls,
      "change_datatype",
    );
    expect(body.items).toHaveLength(SRA.length - 2);
  });

  it("reports only the datasets it retyped as queued", async () => {
    const half = SRA.map((d, n) => (n < 2 ? { ...d, extension: "fastqsanger.gz" } : d));
    const { state } = await run(half, { datatype: "fastqsanger.gz" });
    expect(summarize(state).datatype.queued).toBe(SRA.length - 2);
  });

  it("refuses an uncompressed datatype for gzipped reads before writing", async () => {
    const { calls, message } = await refused(SRA, { datatype: "fastqsanger" });
    expect(message).toBe(
      'Refused: "fastqsanger" would relabel 4 compressed dataset(s) as uncompressed. ' +
        'Use "fastqsanger.gz". Compressed (4): SRR1001_1.fastq.gz, SRR1001_2.fastq.gz, ' +
        "SRR1002_1.fastq.gz, SRR1002_2.fastq.gz.",
    );
    expect(ops(calls)).toEqual(["contents"]);
  });

  it("refuses a datatype compressed differently from the files and names the right one", async () => {
    const bzipped = SRA.map((d) => ({ ...d, name: d.name.replace(".gz", ".bz2") }));
    const { calls, message } = await refused(bzipped, { datatype: "fastqsanger.gz" });
    expect(message).toContain('as differently compressed. Use "fastqsanger.bz2".');
    expect(ops(calls)).toEqual(["contents"]);
  });

  it("accepts the compressed datatype itself", async () => {
    expect(ops((await run(SRA, { datatype: "fastqsanger.gz" })).calls)).toContain("collection");
  });

  it("accepts an uncompressed datatype for uncompressed files", async () => {
    expect(ops((await run(ZIPPED, { datatype: "tabular" })).calls)).toContain("collection");
  });

  it("counts Galaxy's detected extension as compressed", () => {
    const detected = [{ id: "d1", name: "reads_1", extension: "fastqsanger.gz" }];
    expect(compressionLost("fastqsanger", detected)).toEqual(["reads_1"]);
    expect(compressionLost("fastqsanger.gz", detected)).toEqual([]);
    expect(compressionLost(undefined, detected)).toEqual([]);
    const bzipped = [{ id: "b", name: "reads_2.fastq.bz2", extension: "fastqsanger.bz2" }];
    expect(compressionLost("fastqsanger", bzipped)).toEqual(["reads_2.fastq.bz2"]);
    expect(compressionLost("fastqsanger.gz", bzipped)).toEqual(["reads_2.fastq.bz2"]);
    expect(compressionLost("fastqsanger.bz2", bzipped)).toEqual([]);
    const zipped = [{ id: "z", name: "corpus.zip", extension: "mfa_corpus.zip" }];
    expect(compressionLost("mfa_corpus.zip", zipped)).toEqual([]);
  });
});

/** Galaxy keeps a hidden copy per element of a collection, under the dataset's own name. */
const WITH_HIDDEN = [
  { id: "v1", name: "contigs_A.fasta.gz", history_content_type: "dataset" },
  { id: "v2", name: "contigs_B.fasta.gz", history_content_type: "dataset" },
  { id: "h1", name: "contigs_A.fasta.gz", history_content_type: "dataset", visible: false },
  { id: "h2", name: "contigs_B.fasta.gz", history_content_type: "dataset", visible: false },
  { id: "d1", name: "contigs_C.fasta.gz", history_content_type: "dataset", deleted: true },
];

describe("hidden and deleted items", () => {
  it("does not collect a hidden copy beside the dataset it copies", async () => {
    const body = built((await run(WITH_HIDDEN, { collectionType: "list" })).calls)[0];
    expect(body.element_identifiers.map((e: any) => e.id)).toEqual(["v1", "v2"]);
  });

  it("leaves a deleted dataset out", async () => {
    const body = built((await run(WITH_HIDDEN, { collectionType: "list" })).calls)[0];
    expect(body.element_identifiers.map((e: any) => e.id)).not.toContain("d1");
  });

  it("retypes only what the user can see", async () => {
    const [body] = bulks(
      (await run(WITH_HIDDEN, { collectionType: "list", datatype: "fasta.gz" })).calls,
      "change_datatype",
    );
    expect(body.items.map((i: any) => i.id)).toEqual(["v1", "v2"]);
  });
});

/** `ext` is what Galaxy currently holds, which is not always what the user wants. */
const history = (pairs: number, ext = "fasta.gz") =>
  Array.from({ length: pairs }, (_, i) =>
    [1, 2].map((mate) => ({
      name: `SRR${String(i).padStart(6, "0")}_${mate}.fasta.gz`,
      id: `${i}_${mate}`,
      extension: ext,
      history_content_type: "dataset",
    })),
  ).flat();

const runScale = (pairs: number, inputs: Record<string, unknown>, ext = "fasta.gz") =>
  run(history(pairs, ext), { include: "*", collectionType: "auto", ...inputs });

describe("scale", () => {
  it("brings every pair to the collection exactly once", async () => {
    const elements = built((await runScale(5000, { datatype: "fasta.gz" })).calls)[0]
      .element_identifiers;
    expect(elements).toHaveLength(5000);
    expect(new Set(elements.map((e: any) => e.name)).size).toBe(5000);
  });

  it("does not rewrite a datatype that is already correct", async () => {
    expect(ops((await runScale(5000, { datatype: "fasta.gz" })).calls)).not.toContain("bulk");
  });

  it("batches datatype changes", async () => {
    const batches = bulks(
      (await runScale(5000, { datatype: "fasta.gz" }, "data")).calls,
      "change_datatype",
    );
    expect(batches).toHaveLength(10000 / BATCH);
    expect(batches.every((b) => b.items.length <= BATCH)).toBe(true);
    expect(batches.reduce((n, b) => n + b.items.length, 0)).toBe(10000);
  });

  it("reads the history once however large it is", async () => {
    expect(
      ops((await runScale(5000, { datatype: "fasta.gz" })).calls).filter((o) => o === "contents"),
    ).toHaveLength(1);
  });

  it("keeps what the model sees from growing with the history", async () => {
    const small = summarize((await runScale(10, { datatype: "fasta.gz" })).state);
    const large = summarize((await runScale(5000, { datatype: "fasta.gz" })).state);
    expect(large.collection.elements).toBe(5000);
    expect(Object.keys(large).sort()).toEqual(Object.keys(small).sort());
    expect(JSON.stringify(large).length).toBeLessThan(2 * JSON.stringify(small).length);
    expect(JSON.stringify(large).length).toBeLessThan(1000);
  });

  it("refuses a datatype that would drop compression before writing anything", async () => {
    const { calls, message } = await refused(history(5000), { datatype: "fasta" });
    expect(message).toContain("Compressed (10000): ");
    expect(message.length).toBeLessThan(1000);
    expect(ops(calls)).toEqual(["contents"]);
  });

  it("tags the collection rather than every dataset", async () => {
    const tagging = bulks(
      (await runScale(2000, { datatype: "fasta.gz", tags: ["sra"] })).calls,
      "add_tags",
    );
    expect(tagging).toHaveLength(1);
    expect(tagging[0].items).toHaveLength(1);
    expect(tagging[0].items[0].history_content_type).toBe("dataset_collection");
  });

  it("builds the collection in one request of bounded size per element", async () => {
    const posts = built((await runScale(5000, { datatype: "fasta.gz" })).calls);
    expect(posts).toHaveLength(1);
    expect(JSON.stringify(posts[0]).length / posts[0].element_identifiers.length).toBeLessThan(300);
  });

  it("grows requests with batches rather than with datasets", async () => {
    const small = (await runScale(500, { datatype: "fasta.gz" }, "data")).calls;
    const large = (await runScale(5000, { datatype: "fasta.gz" }, "data")).calls;
    expect(large.length - small.length).toBe((10000 - 1000) / BATCH);
  });
});

describe("preview", () => {
  it("reads the history and writes nothing", async () => {
    const { calls } = await run(SRA, { preview: true, datatype: "fastqsanger.gz", tags: ["sra"] });
    expect(ops(calls)).toEqual(["contents"]);
  });

  it("shows the collection type, its rows and what it would retype", async () => {
    const summary = summarize(
      (await run([...SRA, ...ZIPPED.slice(0, 1)], { preview: true, datatype: "fastqsanger.gz" }))
        .state,
    );
    expect(summary).toEqual({
      preview: true,
      written: "nothing; call again without preview to build",
      collection: { type: "list:paired", elements: 2, inferred: true, sources: "hidden" },
      rows: {
        count: 4,
        rows: [
          { dataset: "ds0", name: "SRR1001_1.fastq.gz", identifiers: ["SRR1001"], mate: "forward" },
          { dataset: "ds1", name: "SRR1001_2.fastq.gz", identifiers: ["SRR1001"], mate: "reverse" },
          { dataset: "ds2", name: "SRR1002_1.fastq.gz", identifiers: ["SRR1002"], mate: "forward" },
          { dataset: "ds3", name: "SRR1002_2.fastq.gz", identifiers: ["SRR1002"], mate: "reverse" },
        ],
      },
      unpaired: { count: 1, names: ["run_3.txt"] },
      out_of_scope: { count: 0, names: [] },
      datatype: { would_change: 4 },
    });
  });

  it("still refuses a datatype that would drop compression", async () => {
    const { calls } = await refused(SRA, { preview: true, datatype: "fastqsanger" });
    expect(ops(calls)).toEqual(["contents"]);
  });

  it("reports ambiguous pairs in a preview and after building", async () => {
    const extra = { id: "dup", name: "SRR1002_1.fq.gz", history_content_type: "dataset" };
    const preview = summarize((await run([...SRA, extra], { preview: true })).state);
    expect(preview.ambiguity).toEqual({
      duplicate_mates: { count: 1, names: ["SRR1002"] },
      mixed_markers: [],
    });
    const built = summarize((await run([...SRA, extra])).state);
    expect(built.ambiguity.duplicate_mates.names).toEqual(["SRR1002"]);
  });

  it("leaves ambiguity out when there is none", async () => {
    expect(summarize((await run(SRA)).state)).not.toHaveProperty("ambiguity");
  });
});

describe("as a galaxy-ops operation", () => {
  it("is a write op in the collections domain", () => {
    expect(buildCollectionOp.readOnly).toBe(false);
    expect(buildCollectionOp.domain).toBe("collections");
  });

  it("projects the summary into the envelope's data", async () => {
    const { ctx } = fakeContext(SRA);
    const envelope = await runWithEnvelope(buildCollectionOp, args({}) as never, ctx);
    expect(envelope.success).toBe(true);
    expect(envelope.data).toEqual({
      collection: {
        id: "hdca1",
        hid: 7,
        name: "reads",
        type: "list:paired",
        elements: 2,
        sources: "hidden",
      },
      unpaired: { count: 0, names: [] },
      out_of_scope: { count: 0, names: [] },
      datatype: null,
    });
  });

  it("carries a refusal's sentence as the envelope's message", async () => {
    const { ctx } = fakeContext(SRA);
    const envelope = await runWithEnvelope(
      buildCollectionOp,
      args({ datatype: "fastqsanger" }) as never,
      ctx,
    );
    expect(envelope.success).toBe(false);
    expect(envelope.message).toMatch(/^Refused: "fastqsanger" would relabel 4 compressed/);
  });

  it("applies its defaults when the caller leaves them out", async () => {
    const { ctx, calls } = fakeContext(SRA);
    await buildCollection({ historyId: "h1" } as Parameters<typeof buildCollection>[0], ctx);
    const [body] = calls.filter((c) => c.op === "collection").map((c) => c.body);
    expect(body.name).toBe("Collection");
    expect(body.collection_type).toBe("list:paired");
  });
});

describe("selection by dataset_ids", () => {
  it("builds from the selected datasets only", async () => {
    const { calls } = await run(MESSY, { datasetIds: ["ds0", "ds1"] });
    const [body] = built(calls);
    expect(body.element_identifiers.map((e: any) => e.name)).toEqual(["SRR1001"]);
  });

  it("ignores everything else in the history, as a builder's selection does", async () => {
    const { state } = await run(MESSY, { datasetIds: SRA.map((d) => d.id) });
    expect(summarize(state).unpaired.count).toBe(0);
    expect(summarize(state).out_of_scope.count).toBe(0);
  });

  it("refuses ids that are not visible datasets of the history, before writing", async () => {
    const { calls, message } = await refused(SRA, { datasetIds: ["ds0", "nope"] });
    expect(message).toBe(
      "dataset_ids holds ids that are not visible items of this history. Not found (1): nope.",
    );
    expect(ops(calls)).toEqual(["contents"]);
  });
});

describe("explicit elements", () => {
  const GFF = ["a", "b"].map((g) => ({
    id: `g${g}`,
    hid: g === "a" ? 1 : 2,
    name: `genome_${g}.gff3`,
    extension: "gff3",
    history_content_type: "dataset",
  }));
  const row = (dataset: string, name: string, mate?: string) => ({
    dataset,
    identifiers: [name],
    ...(mate ? { mate } : {}),
  });

  it("names elements as the rows say, extension included, in their order", async () => {
    const { calls } = await run(GFF, {
      elements: [row("gb", "genome_b.gff3"), row("ga", "genome_a.gff3")],
    });
    const [body] = built(calls);
    expect(body.collection_type).toBe("list");
    expect(body.element_identifiers).toEqual([
      { name: "genome_b.gff3", src: "hda", id: "gb" },
      { name: "genome_a.gff3", src: "hda", id: "ga" },
    ]);
  });

  it("builds pairs from rows with mates, as inferred pairs are built", async () => {
    const rows = [
      row("ds0", "liver", "forward"),
      row("ds1", "liver", "reverse"),
      row("ds2", "kidney", "forward"),
      row("ds3", "kidney", "reverse"),
    ];
    const explicit = built((await run(SRA, { elements: rows })).calls)[0];
    const inferred = built((await run(SRA)).calls)[0];
    expect(explicit.collection_type).toBe("list:paired");
    expect(explicit.element_identifiers.map((e: any) => e.name)).toEqual(["liver", "kidney"]);
    expect(explicit.element_identifiers.map((e: any) => e.element_identifiers)).toEqual(
      inferred.element_identifiers.map((e: any) => e.element_identifiers),
    );
  });

  it("previews rows in the form it takes them", async () => {
    const { state } = await run(SRA, { preview: true });
    const shown = summarize(state).rows.rows.map(({ name, ...kept }: any) => kept);
    const again = await run(SRA, { preview: true, elements: shown });
    expect(again.state.grouping.elements).toEqual(state.grouping.elements);
  });

  it("refuses rows that do not form a collection, before writing", async () => {
    const cases: [Record<string, unknown>[], string][] = [
      [[row("ga", "x"), row("gb", "x")], "Identifiers must be unique. Repeated (1): x."],
      [[row("ga", "x"), row("ga", "y")], "A dataset can be placed once."],
      [[row("ds0", "s", "forward"), row("ds1", "t")], "Either every row names its mate"],
      [[row("ds0", "s", "forward")], "Each element needs exactly one forward and one reverse row."],
      [[{ dataset: "ga", identifiers: [] }], "Rows without identifiers form a single pair"],
      [
        [row("ga", "x"), { dataset: "gb", identifiers: ["y", "z"] }],
        "Every row needs the same number",
      ],
      [[row("ga", " ")], "Identifiers cannot be empty."],
    ];
    for (const [elements, message] of cases) {
      const { calls, message: said } = await refused([...GFF, ...SRA], { elements });
      expect(said).toContain(message);
      expect(ops(calls)).toEqual(["contents"]);
    }
  });

  it("refuses a collection type the rows do not describe", async () => {
    const { message } = await refused(GFF, {
      elements: [row("ga", "a")],
      collectionType: "list:paired",
    });
    expect(message).toContain('collection_type is "list:paired", but the rows describe a list');
  });

  it("checks the datasets rows place as a selection is checked", async () => {
    const failed = [{ ...GFF[0], state: "error" }, GFF[1]];
    const unusable = await refused(failed, { elements: [row("ga", "a"), row("gb", "b")] });
    expect(unusable.message).toContain("elements holds datasets that hold no usable data");
    const missing = await refused(GFF, { elements: [row("nope", "a")] });
    expect(missing.message).toContain("elements holds ids that are not visible items");
  });

  it("tags each element's datasets in the request that builds it, apart from the collection", async () => {
    const tagged = (id: string, name: string, tag: string, mate?: string) => ({
      ...row(id, name, mate),
      tags: [tag],
    });
    const { calls } = await run([...GFF, ...SRA], {
      elements: [tagged("ga", "a", "group:ctrl"), tagged("gb", "b", "group:treat")],
      tags: ["counts"],
    });
    const [body] = built(calls);
    expect(body.element_identifiers).toEqual([
      { name: "a", src: "hda", id: "ga", tags: ["group:ctrl"] },
      { name: "b", src: "hda", id: "gb", tags: ["group:treat"] },
    ]);
    expect(bulks(calls, "add_tags").map((b) => b.params.tags)).toEqual([["counts"]]);
    const paired = built(
      (
        await run(SRA, {
          elements: [
            tagged("ds0", "liver", "group:liver", "forward"),
            tagged("ds1", "liver", "group:liver", "reverse"),
            row("ds2", "kidney", "forward"),
            row("ds3", "kidney", "reverse"),
          ],
        })
      ).calls,
    )[0];
    expect(paired.element_identifiers[0].element_identifiers).toEqual([
      { name: "forward", src: "hda", id: "ds0", tags: ["group:liver"] },
      { name: "reverse", src: "hda", id: "ds1", tags: ["group:liver"] },
    ]);
    expect(paired.element_identifiers[1].element_identifiers[0]).toEqual({
      name: "forward",
      src: "hda",
      id: "ds2",
    });
  });

  it("refuses an empty element tag", async () => {
    const { message } = await refused(GFF, { elements: [{ ...row("ga", "a"), tags: [" "] }] });
    expect(message).toContain("Tags cannot be empty.");
  });

  it("takes rows instead of the inference arguments, not beside them", async () => {
    const { message } = await refused(GFF, {
      elements: [row("ga", "a")],
      include: "*.gff3",
    });
    expect(message).toContain("leave out dataset_ids, include and sample_regex");
  });
});

describe("datasets Galaxy's builders refuse", () => {
  const FAILED = SRA.map((d, i) => ({
    ...d,
    state: i === 1 ? "error" : i === 3 ? "paused" : "ok",
  }));

  it("leaves errored and paused datasets out and says so", async () => {
    const { state } = await run(FAILED, { preview: true });
    expect(state.grouping.rows.map((row) => row.dataset)).toEqual(["ds0", "ds2"]);
    expect(summarize(state).unusable).toEqual({
      count: 2,
      names: ["SRR1001_2.fastq.gz (error)", "SRR1002_2.fastq.gz (paused)"],
    });
  });

  it("keeps datasets still uploading or running", async () => {
    const running = SRA.map((d, i) => ({ ...d, state: i < 2 ? "running" : "queued" }));
    const { state } = await run(running, { preview: true });
    expect(state.grouping.elements.map((e: any) => e.name)).toEqual(["SRR1001", "SRR1002"]);
  });

  it("refuses a selection holding an unusable dataset, before writing", async () => {
    const { calls, message } = await refused(FAILED, { datasetIds: ["ds0", "ds1"] });
    expect(message).toContain("Unusable (1): SRR1001_2.fastq.gz (error).");
    expect(ops(calls)).toEqual(["contents"]);
  });
});

describe("element order", () => {
  const LISTED = [3, 1, 2].map((hid) => ({
    id: `d${hid}`,
    hid,
    name: `t${hid}.tabular`,
    history_content_type: "dataset",
  }));

  it("follows the history's order", async () => {
    const { state } = await run(LISTED, { preview: true });
    expect(state.grouping.elements.map((e: any) => e.name)).toEqual(["t1", "t2", "t3"]);
  });

  it("follows the order of dataset_ids where they are given", async () => {
    const { state } = await run(LISTED, { preview: true, datasetIds: ["d2", "d3", "d1"] });
    expect(state.grouping.elements.map((e: any) => e.name)).toEqual(["t2", "t3", "t1"]);
  });
});

describe("mixed datatypes", () => {
  const MIXED = [
    { id: "f", name: "genome.fasta", extension: "fasta", history_content_type: "dataset" },
    { id: "g", name: "genes.gff3", extension: "gff3", history_content_type: "dataset" },
  ];

  it("builds a list of mixed datatypes and says so, as Galaxy's list builder does", async () => {
    const { calls, state } = await run(MIXED, { collectionType: "list" });
    expect(built(calls)).toHaveLength(1);
    expect(summarize(state).note).toBe(
      "The collection mixes datatypes (fasta, gff3). Galaxy allows this, but a list generally " +
        "holds datasets of one datatype.",
    );
  });

  it("names the datatypes of the collection's members only", async () => {
    const reads = SRA.slice(0, 2).map((d) => ({ ...d, extension: "fastqsanger.gz" }));
    const genome = { ...MIXED[0], name: "genome.fasta" };
    const { state } = await run([...reads, genome], { preview: true });
    expect(state.datatypes).toEqual(["fastqsanger.gz"]);
    expect(state.grouping.unmatched).toEqual(["genome.fasta"]);
  });

  it("says nothing when the members share a datatype", async () => {
    const typed = SRA.map((d) => ({ ...d, extension: "fastqsanger.gz" }));
    expect(summarize((await run(typed)).state)).not.toHaveProperty("note");
  });
});

describe("nested, paired and paired_or_unpaired collections", () => {
  const LANES = ["liver", "kidney"].flatMap((tissue) =>
    ["L001", "L002"].flatMap((lane) =>
      [1, 2].map((m) => ({
        id: `${tissue}-${lane}-${m}`,
        name: `${tissue}_${lane}_${m}.fastq.gz`,
        history_content_type: "dataset",
      })),
    ),
  );
  const MIXED = [
    ...SRA,
    { id: "single", name: "SRR1003.fastq.gz", history_content_type: "dataset" },
  ];
  const lane = (tissue: string, l: string, m: number, mate?: string) => ({
    dataset: `${tissue}-${l}-${m}`,
    identifiers: [tissue, l],
    ...(mate ? { mate } : {}),
  });

  it("builds a list:list from two identifiers per row, outer lists in row order", async () => {
    const elements = ["kidney", "liver"].flatMap((t) => ["L001", "L002"].map((l) => lane(t, l, 1)));
    const [body] = built((await run(LANES, { elements })).calls);
    expect(body.collection_type).toBe("list:list");
    expect(body.element_identifiers).toEqual(
      ["kidney", "liver"].map((t) => ({
        name: t,
        src: "new_collection",
        collection_type: "list",
        element_identifiers: ["L001", "L002"].map((l) => ({
          name: l,
          src: "hda",
          id: `${t}-${l}-1`,
        })),
      })),
    );
  });

  it("builds a list:list:paired with a pair inside each inner element", async () => {
    const elements = ["liver", "kidney"].flatMap((t) =>
      ["L001", "L002"].flatMap((l) => [lane(t, l, 1, "forward"), lane(t, l, 2, "reverse")]),
    );
    const { calls, state } = await run(LANES, { elements, collectionType: "list:list:paired" });
    const [body] = built(calls);
    expect(body.collection_type).toBe("list:list:paired");
    expect(body.element_identifiers[0].collection_type).toBe("list:paired");
    expect(body.element_identifiers[0].element_identifiers[1]).toEqual({
      name: "L002",
      src: "new_collection",
      collection_type: "paired",
      element_identifiers: [
        { name: "forward", src: "hda", id: "liver-L002-1" },
        { name: "reverse", src: "hda", id: "liver-L002-2" },
      ],
    });
    expect(state.grouping.rows.filter((row) => row.mate === "forward")).toHaveLength(4);
  });

  it("builds one pair from rows without identifiers, or from two datasets", async () => {
    const pair = [
      { dataset: "ds1", identifiers: [], mate: "reverse" },
      { dataset: "ds0", identifiers: [], mate: "forward" },
    ];
    const expected = [
      { name: "forward", src: "hda", id: "ds0" },
      { name: "reverse", src: "hda", id: "ds1" },
    ];
    const [fromRows] = built((await run(SRA, { elements: pair })).calls);
    expect(fromRows.collection_type).toBe("paired");
    expect(fromRows.element_identifiers).toEqual(expected);
    const [inferred] = built(
      (await run(SRA, { datasetIds: ["ds0", "ds1"], collectionType: "paired" })).calls,
    );
    expect(inferred.collection_type).toBe("paired");
    expect(inferred.element_identifiers).toEqual(expected);
  });

  it("refuses a paired collection over more than one pair", async () => {
    const { message } = await refused(SRA, { collectionType: "paired" });
    expect(message).toContain("form 2 pair(s)");
  });

  it("keeps single reads beside pairs in a list:paired_or_unpaired, inferred or given", async () => {
    const { calls, state } = await run(MIXED, { collectionType: "list:paired_or_unpaired" });
    const [body] = built(calls);
    expect(body.collection_type).toBe("list:paired_or_unpaired");
    expect(body.element_identifiers.map((e: any) => [e.name, e.collection_type])).toEqual([
      ["SRR1001", "paired_or_unpaired"],
      ["SRR1002", "paired_or_unpaired"],
      ["SRR1003", "paired_or_unpaired"],
    ]);
    expect(body.element_identifiers[2].element_identifiers).toEqual([
      { name: "unpaired", src: "hda", id: "single" },
    ]);
    const preview = await run(MIXED, { preview: true, collectionType: "list:paired_or_unpaired" });
    const shown = summarize(preview.state).rows.rows.map(({ name, ...kept }: any) => kept);
    const again = await run(MIXED, { preview: true, elements: shown });
    expect(again.state.grouping.elements).toEqual(state.grouping.elements);
  });

  it("points pairs beside single reads to list:paired_or_unpaired", async () => {
    const auto = summarize((await run(MIXED, { preview: true })).state);
    expect(auto.collection.type).toBe("list:paired");
    expect(auto.unpaired.names).toEqual(["SRR1003.fastq.gz"]);
    expect(auto.hint).toBe(
      'collection_type "list:paired_or_unpaired" would keep the 1 unpaired dataset(s) of the ' +
        "pairs' datatype as single elements beside the pairs.",
    );
    const kept = await run(MIXED, { preview: true, collectionType: "list:paired_or_unpaired" });
    expect(summarize(kept.state).hint).toBeUndefined();
    const reference = { id: "ref", name: "genome.fasta", history_content_type: "dataset" };
    expect(
      summarize((await run([...SRA, reference], { preview: true })).state).hint,
    ).toBeUndefined();
  });

  it("builds a list:paired_or_unpaired of pairs only when asked for that type", async () => {
    const elements = [
      { dataset: "ds0", identifiers: ["a"], mate: "forward" },
      { dataset: "ds1", identifiers: ["a"], mate: "reverse" },
    ];
    const [asked] = built(
      (await run(SRA, { elements, collectionType: "list:paired_or_unpaired" })).calls,
    );
    expect(asked.collection_type).toBe("list:paired_or_unpaired");
    expect(asked.element_identifiers[0].collection_type).toBe("paired_or_unpaired");
    const [plain] = built((await run(SRA, { elements })).calls);
    expect(plain.collection_type).toBe("list:paired");
  });

  it("refuses rows that do not fit their type", async () => {
    const cases: [Record<string, unknown>[], string | undefined, string][] = [
      [
        [
          { dataset: "single", identifiers: ["s"], mate: "unpaired" },
          { dataset: "ds0", identifiers: ["s"], mate: "forward" },
        ],
        undefined,
        "one forward and one reverse row, or one unpaired row",
      ],
      [
        [lane("liver", "L001", 1)],
        "list",
        'collection_type is "list", but the rows describe a list:list',
      ],
      [
        [lane("liver", "L001", 1), lane("liver", "L001", 2)],
        undefined,
        "Identifiers must be unique. Repeated (1): liver/L001.",
      ],
    ];
    for (const [elements, collectionType, message] of cases) {
      const { calls, message: said } = await refused([...LANES, ...MIXED], {
        elements,
        ...(collectionType ? { collectionType } : {}),
      });
      expect(said).toContain(message);
      expect(ops(calls)).toEqual(["contents"]);
    }
  });

  it("asks for rows for a nested type it cannot infer", async () => {
    const { message } = await refused(LANES, { collectionType: "list:list" });
    expect(message).toContain('collection_type "list:list" has 2 list level(s), but names give 1');
  });
});

describe("nesting through sample_regex", () => {
  const ILLUMINA = ["liver", "kidney"].flatMap((tissue, s) =>
    ["L001", "L002"].flatMap((lane) =>
      [1, 2].map((m) => ({
        id: `${tissue}-${lane}-${m}`,
        name: `${tissue}_S${s + 1}_${lane}_R${m}_001.fastq.gz`,
        history_content_type: "dataset",
      })),
    ),
  );
  const LANES_REGEX = "(?P<outer>[^_/]+)_S\\d+_(?P<sample>L\\d+)_R(?P<mate>[12])";

  it("builds a list:list:paired of lanes per tissue from an outer group", async () => {
    const { calls } = await run(ILLUMINA, { sampleRegex: LANES_REGEX });
    const [body] = built(calls);
    expect(body.collection_type).toBe("list:list:paired");
    expect(body.element_identifiers.map((e: any) => e.name)).toEqual(["liver", "kidney"]);
    expect(body.element_identifiers[1].element_identifiers[0]).toEqual({
      name: "L001",
      src: "new_collection",
      collection_type: "paired",
      element_identifiers: [
        { name: "forward", src: "hda", id: "kidney-L001-1" },
        { name: "reverse", src: "hda", id: "kidney-L001-2" },
      ],
    });
  });

  it("gives the same elements as the rows a preview shows", async () => {
    const { state } = await run(ILLUMINA, { sampleRegex: LANES_REGEX, preview: true });
    const shown = summarize(state).rows.rows.map(({ name, ...kept }: any) => kept);
    expect(shown[0]).toEqual({
      dataset: "liver-L001-1",
      identifiers: ["liver", "L001"],
      mate: "forward",
    });
    const again = await run(ILLUMINA, { preview: true, elements: shown });
    expect(again.state.grouping.elements).toEqual(state.grouping.elements);
  });

  it("nests single files by the outer group, pairing mates it finds without a mate group", async () => {
    const counts = ["ctrl", "treat"].flatMap((c) =>
      [1, 2].map((r) => ({
        id: `${c}${r}`,
        name: `${c}_rep${r}.tabular`,
        history_content_type: "dataset",
      })),
    );
    const [flat] = built((await run(counts, { sampleRegex: "(?P<outer>ctrl|treat)_" })).calls);
    expect(flat.collection_type).toBe("list:list");
    expect(flat.element_identifiers[0].element_identifiers.map((e: any) => e.name)).toEqual([
      "ctrl_rep1",
      "ctrl_rep2",
    ]);
    const [pairs] = built((await run(ILLUMINA, { sampleRegex: "(?P<outer>[^_/]+)_S\\d+_" })).calls);
    expect(pairs.collection_type).toBe("list:list:paired");
    expect(pairs.element_identifiers[0].element_identifiers.map((e: any) => e.name)).toEqual([
      "liver_S1_L001_001",
      "liver_S1_L002_001",
    ]);
  });

  it("leaves datasets the pattern does not match out, and refuses unnested types", async () => {
    const extra = [...ILLUMINA, { id: "ref", name: "genome.fa", history_content_type: "dataset" }];
    const { state } = await run(extra, { sampleRegex: LANES_REGEX });
    expect(state.grouping.out_of_scope).toEqual(["genome.fa"]);
    const { message } = await refused(ILLUMINA, {
      sampleRegex: LANES_REGEX,
      collectionType: "list:paired",
    });
    expect(message).toContain(
      'collection_type "list:paired" has 1 list level(s), but names give 2',
    );
  });
});

describe("sample sheets", () => {
  const COLUMNS = [
    { name: "condition", type: "string", restrictions: ["control", "treated"] },
    { name: "replicate", type: "int" },
    { name: "control", type: "element_identifier", optional: true },
  ];
  const sheetRow = (
    dataset: string,
    name: string,
    mate: string,
    columns?: Record<string, unknown>,
  ) => ({
    dataset,
    identifiers: [name],
    mate,
    ...(columns ? { columns } : {}),
  });
  const ROWS = [
    sheetRow("ds0", "ctrl", "forward", { condition: "control", replicate: 1 }),
    sheetRow("ds1", "ctrl", "reverse"),
    sheetRow("ds2", "treat", "forward", { condition: "treated", replicate: 1, control: "ctrl" }),
    sheetRow("ds3", "treat", "reverse"),
  ];

  it("builds a sample_sheet:paired with Galaxy's column definitions and rows", async () => {
    const [body] = built((await run(SRA, { elements: ROWS, columns: COLUMNS })).calls);
    expect(body.collection_type).toBe("sample_sheet:paired");
    expect(body.column_definitions).toEqual([
      { name: "condition", type: "string", restrictions: ["control", "treated"], optional: false },
      { name: "replicate", type: "int", optional: false },
      { name: "control", type: "element_identifier", optional: true },
    ]);
    expect(body.rows).toEqual({ ctrl: ["control", 1, null], treat: ["treated", 1, "ctrl"] });
    expect(body.element_identifiers[0].collection_type).toBe("paired");
  });

  it("builds a flat sample_sheet, and previews rows that build it again", async () => {
    const elements = [
      { dataset: "ds0", identifiers: ["a"], columns: { condition: "control", replicate: 1 } },
      { dataset: "ds2", identifiers: ["b"], columns: { condition: "treated", replicate: 2 } },
    ];
    const columns = COLUMNS.slice(0, 2);
    const { calls } = await run(SRA, { elements, columns });
    expect(built(calls)[0].collection_type).toBe("sample_sheet");
    const { state } = await run(SRA, { elements, columns, preview: true });
    const summary = summarize(state);
    expect(summary.columns.map((c: any) => c.name)).toEqual(["condition", "replicate"]);
    const shown = summary.rows.rows.map(({ name, ...kept }: any) => kept);
    const again = await run(SRA, { elements: shown, columns, preview: true });
    expect(again.state.grouping.sheet).toEqual(state.grouping.sheet);
  });

  it("refuses values Galaxy would refuse, before writing", async () => {
    const cases: [Record<string, unknown>[], Record<string, unknown>[], string][] = [
      [
        [
          sheetRow("ds0", "ctrl", "forward", { condition: "other", replicate: 1 }),
          sheetRow("ds1", "ctrl", "reverse"),
        ],
        COLUMNS,
        'Column "condition" takes one of "control", "treated".',
      ],
      [
        [
          sheetRow("ds0", "ctrl", "forward", { condition: "control", replicate: 1.5 }),
          sheetRow("ds1", "ctrl", "reverse"),
        ],
        COLUMNS,
        'Column "replicate" takes int values.',
      ],
      [
        [
          sheetRow("ds0", "ctrl", "forward", { condition: "control" }),
          sheetRow("ds1", "ctrl", "reverse"),
        ],
        COLUMNS,
        'Column "replicate" needs a value.',
      ],
      [
        [
          sheetRow("ds0", "ctrl", "forward", {
            condition: "control",
            replicate: 1,
            control: "none",
          }),
          sheetRow("ds1", "ctrl", "reverse"),
        ],
        COLUMNS,
        'Column "control" names an element of this sheet.',
      ],
      [
        [
          sheetRow("ds0", "ctrl", "forward", { condition: "control", replicate: 1, batch: 2 }),
          sheetRow("ds1", "ctrl", "reverse"),
        ],
        COLUMNS,
        'No column is named "batch".',
      ],
      [
        [
          sheetRow("ds0", "ctrl", "forward", { condition: "control", replicate: 1 }),
          sheetRow("ds1", "ctrl", "reverse", { replicate: 2 }),
        ],
        COLUMNS,
        'The rows of one element give "replicate" different values.',
      ],
      [
        [{ dataset: "ds0", identifiers: ["a"] }],
        [{ name: "bad/name", type: "string", optional: true }],
        "Column names take letters",
      ],
      [
        [{ dataset: "ds0", identifiers: ["a"], columns: { condition: "control" } }],
        [],
        "Rows fill columns only in a sample sheet",
      ],
    ];
    for (const [elements, columns, message] of cases) {
      const { calls, message: said } = await refused(SRA, { elements, columns });
      expect(said).toContain(message);
      expect(ops(calls)).toEqual(["contents"]);
    }
  });

  it("asks for rows when columns come without elements", async () => {
    const { message } = await refused(SRA, { columns: COLUMNS });
    expect(message).toContain("A sample sheet takes its column values from elements");
  });
});

describe("one plan from inferred and explicit rows", () => {
  const files = (names: string[]) =>
    names.map((name, i) => ({ id: `d${i}`, name, history_content_type: "dataset" }));
  const CASES: [string, Record<string, unknown>[], Record<string, unknown>][] = [
    ["a list", files(["a.gff3", "b.gff3", "c.gff3"]), {}],
    ["a list of pairs", files(["S1_R1.fq.gz", "S1_R2.fq.gz", "S2_R1.fq.gz", "S2_R2.fq.gz"]), {}],
    ["one pair", files(["HG002_R1.fq.gz", "HG002_R2.fq.gz"]), { collectionType: "paired" }],
    [
      "pairs beside single reads",
      files(["S1_1.fq.gz", "S1_2.fq.gz", "S3.fq.gz"]),
      { collectionType: "list:paired_or_unpaired" },
    ],
    [
      "lanes per tissue",
      files(["liver_L001_1.fq", "liver_L001_2.fq", "kidney_L001_1.fq", "kidney_L001_2.fq"]),
      { sampleRegex: "(?P<outer>[^_]+)_(?P<sample>L\\d+)_(?P<mate>[12])" },
    ],
    [
      "replicates per condition",
      files(["ctrl_rep1.tsv", "ctrl_rep2.tsv", "treat_rep1.tsv"]),
      { sampleRegex: "(?P<outer>ctrl|treat)_(?P<sample>rep\\d)" },
    ],
  ];

  for (const [label, datasets, given] of CASES) {
    it(`plans ${label} the same either way`, async () => {
      const inferred = (await run(datasets, { ...given, preview: true })).state.grouping;
      const explicit = (await run(datasets, { elements: inferred.rows, preview: true })).state
        .grouping;
      expect(explicit.structure).toBe(inferred.structure);
      expect(explicit.elements).toEqual(inferred.elements);
      expect(explicit.rows).toEqual(inferred.rows);
    });
  }
});

describe("datatype changes Galaxy refuses", () => {
  const BUSY = "This dataset is currently being used as input or output.";

  it("stops before the collection and names what changed and what was refused", async () => {
    const { calls, message } = await refused(SRA, { datatype: "fastqsanger.gz" }, new Set(["ds1"]));
    expect(ops(calls)).toEqual(["contents", "bulk"]);
    expect(message).toContain(
      'No collection was built: Galaxy refused to change 1 dataset(s) to "fastqsanger.gz". ' +
        "It accepted the change for 3 other dataset(s) and applies it in the background; " +
        "those keep it.",
    );
    expect(message).toContain(`SRR1001_2.fastq.gz: ${BUSY}`);
    expect(message).toContain("SRR1001_1.fastq.gz");
    expect(message).not.toContain("were not sent");
    expect(message).not.toContain("..");
  });

  it("says nothing changed when Galaxy refuses every dataset", async () => {
    const all = new Set(SRA.map((d) => d.id));
    const { calls, message } = await refused(SRA, { datatype: "fastqsanger.gz" }, all);
    expect(built(calls)).toHaveLength(0);
    expect(message).toContain("Galaxy refused to change 4 dataset(s)");
    expect(message).toContain("No dataset's datatype was changed.");
  });

  it("sends no later batch once one is refused", async () => {
    const many = history(BATCH, "fasta");
    const { calls, message } = await refused(
      many,
      { datatype: "fasta.gz", collectionType: "list:paired" },
      new Set(["0_1"]),
    );
    expect(ops(calls).filter((op) => op === "bulk")).toHaveLength(1);
    expect(message).toContain(`It accepted the change for ${BATCH - 1} other dataset(s)`);
    expect(message).toContain(`${BATCH} dataset(s) were not sent.`);
  });

  it("warns in the preview of datasets still processing that would be retyped", async () => {
    const queued = SRA.map((d, n) => ({ ...d, state: n < 2 ? "queued" : "ok" }));
    const preview = summarize(
      (await run(queued, { preview: true, datatype: "fastqsanger.gz" })).state,
    );
    expect(preview.datatype.processing.names).toEqual(["SRR1001_1.fastq.gz", "SRR1001_2.fastq.gz"]);
    expect(preview.datatype.warning).toContain("Galaxy refuses a datatype change while a job uses");
    const settled = SRA.map((d) => ({ ...d, state: "ok" }));
    const quiet = summarize(
      (await run(settled, { preview: true, datatype: "fastqsanger.gz" })).state,
    );
    expect(quiet.datatype.processing).toBeUndefined();
    const untouched = queued.map((d) => ({ ...d, extension: "fastqsanger.gz" }));
    const none = summarize(
      (await run(untouched, { preview: true, datatype: "fastqsanger.gz" })).state,
    );
    expect(none.datatype.processing).toBeUndefined();
  });
});

describe("a preview with more rows than it shows", () => {
  const many = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `m${i}`,
      name: `sample${i}.gff3`,
      history_content_type: "dataset",
    }));

  it("shows every row of a plan that fits half the output budget", async () => {
    const rows = summarize((await run(many(200), { preview: true })).state).rows;
    expect(rows.rows).toHaveLength(200);
    expect(rows.truncated).toBeUndefined();
  });

  it("says the rows shown are incomplete and points to the inference arguments", async () => {
    const rows = summarize((await run(many(1000), { preview: true })).state).rows;
    const shown = rows.rows.length;
    expect(rows.count).toBe(1000);
    expect(shown).toBeLessThan(1000);
    expect(JSON.stringify(rows.rows).length).toBeLessThanOrEqual(25_000);
    expect(JSON.stringify(rows.rows.concat(rows.rows[0])).length).toBeGreaterThan(25_000);
    expect(rows.truncated).toBe(true);
    expect(rows.note).toContain(`Only the first ${shown} of 1000 rows are shown`);
    expect(rows.note).toContain("these alone would build a smaller collection");
  });
});
