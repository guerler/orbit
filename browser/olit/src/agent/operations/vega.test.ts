import { loader as vegaLoader, parse, View } from "vega";
import { compile, type TopLevelSpec } from "vega-lite";
import { describe, expect, it } from "vitest";

import { registerArtifactKinds, toPage } from "@galaxyproject/orbit-browser/artifacts";
import { OLIT_KINDS } from "../../artifacts/kinds";

import * as vega from "./vega";

registerArtifactKinds(OLIT_KINDS);

const TABULAR = {
  id: "d1",
  name: "prices.tabular",
  state: "ok",
  metadata_columns: 4,
  metadata_column_names: [],
  metadata_column_types: ["str", "str", "int", "str"],
  metadata_delimiter: "\t",
  metadata_comment_lines: 0,
  metadata_data_lines: 61,
  file_size: 2500,
};
const CSV = {
  ...TABULAR,
  name: "prices.csv",
  extension: "csv",
  metadata_column_names: ["Transaction_date", "Product", "Price", "Country"],
  metadata_delimiter: ",",
  metadata_comment_lines: 1,
  metadata_data_lines: 60,
};
const VCF = {
  ...TABULAR,
  name: "calls.vcf",
  metadata_columns: 8,
  metadata_comment_lines: 5,
  metadata_data_lines: 6,
};
const UNMEASURED = {
  ...TABULAR,
  name: "genes.gtf",
  metadata_data_lines: null,
  metadata_comment_lines: null,
};

const SCATTER = {
  mark: "point",
  encoding: {
    x: { field: "col:3", type: "quantitative" },
    y: { field: "col:1", type: "nominal" },
  },
};

const built = (spec: unknown, details: Record<string, unknown> = TABULAR) =>
  vega.build("abc123", spec, details);

describe("the data source", () => {
  it("reads a dataset without names by position", () => {
    const { ready, refusal } = built(SCATTER);
    expect(refusal).toBeNull();
    expect(ready!.data).toEqual({
      url: "/api/datasets/abc123/display",
      format: {
        type: "dsv",
        delimiter: "\t",
        header: ["col:1", "col:2", "col:3", "col:4"],
        parse: { "col:3": "number" },
      },
    });
  });

  it("lets a csv's own header name the columns", () => {
    const spec = { mark: "point", encoding: { x: { field: "Price", type: "quantitative" } } };
    const { ready, refusal } = vega.build("abc123", spec, CSV);
    expect(refusal).toBeNull();
    expect(ready!.data.format).toEqual({ type: "csv", parse: { Price: "number" } });
  });

  it("lets a tsv's own header name the columns, read with its delimiter", () => {
    const spec = { mark: "point", encoding: { x: { field: "Price", type: "quantitative" } } };
    const tsv = { ...CSV, extension: "tsv", metadata_delimiter: "\t" };
    const { ready, refusal } = vega.build("abc123", spec, tsv);
    expect(refusal).toBeNull();
    expect(ready!.data.format).toEqual({
      type: "dsv",
      delimiter: "\t",
      parse: { Price: "number" },
    });
  });

  it("uses the schema Olit renders with, whatever the caller names", () => {
    expect(built(SCATTER).ready!.$schema).toBe("https://vega.github.io/schema/vega-lite/v6.json");
    const { ready } = built({
      ...SCATTER,
      $schema: "https://vega.github.io/schema/vega-lite/v5.json",
    });
    expect(ready!.$schema.endsWith("v6.json")).toBe(true);
  });

  it("parses numeric columns as numbers and leaves text alone", () => {
    expect(built(SCATTER).ready!.data.format.parse).toEqual({ "col:3": "number" });
  });
});

describe("the data invariant", () => {
  it.each([
    { data: { values: [{ a: 1 }] }, mark: "point" },
    { data: { url: "https://example.org/x.csv" }, mark: "point" },
    { layer: [{ data: { values: [] }, mark: "line" }], mark: "point" },
    { mark: "point", transform: [{ lookup: "a", from: { data: { values: [] }, key: "a" } }] },
    { hconcat: [{ data: { url: "/elsewhere" }, mark: "bar" }] },
    { facet: { field: "col:1" }, spec: { data: { values: [] }, mark: "bar" } },
    { data: { name: "rows" }, datasets: { rows: [{ a: 1 }] }, mark: "point" },
    { data: { name: "rows", values: [{ a: 1 }] }, mark: "point" },
    { layer: [{ data: { name: "rows" }, mark: "line" }], mark: "point" },
  ])("refuses a spec naming data of its own: %j", (spec) => {
    const { ready, refusal } = built(spec);
    expect(ready).toBeNull();
    expect(refusal).toContain("names its own data");
  });

  it("points a spec that only names its data source at the dataset", () => {
    const { ready, refusal } = built({ data: { name: "dataset" }, mark: "point" });
    expect(refusal).toBeNull();
    expect(ready!.data.url).toBe("/api/datasets/abc123/display");
  });

  it("names where the data was", () => {
    expect(built({ layer: [{ data: { values: [] }, mark: "line" }] }).refusal).toContain(
      "layer.0.data",
    );
  });

  it("leaves a transform naming no data alone", () => {
    const spec = {
      mark: "point",
      transform: [{ calculate: 'datum["col:3"] * 2', as: "doubled" }],
      encoding: { x: { field: "doubled", type: "quantitative" } },
    };
    const { ready, refusal } = built(spec);
    expect(refusal).toBeNull();
    expect(ready!.data.url).toBeDefined();
  });
});

describe("which datasets can be referenced", () => {
  it("charts a file with comments, leaving the rows Galaxy counts as comments out", () => {
    const { ready, refusal } = built(SCATTER, VCF);
    expect(refusal).toBeNull();
    expect((ready!.transform as any[])[0].filter).toContain("!test(/^#/");
  });

  it("accepts a csv header row, which is not a comment galaxy cannot skip", () => {
    expect(vega.unreferenceable(CSV)).toBeNull();
  });

  it("refuses a small dataset galaxy never measured for its lines", () => {
    const { refusal } = built(SCATTER, { ...UNMEASURED, file_size: vega.SIZE_LIMIT });
    expect(refusal).toContain("has not measured");
    expect(refusal).not.toContain("sends the whole file to every reader");
  });

  it("refuses a large dataset galaxy never measured for its size, not its lines", () => {
    const { refusal } = built(SCATTER, { ...UNMEASURED, file_size: vega.SIZE_LIMIT + 1 });
    expect(refusal).toContain("sends the whole file to every reader");
    expect(refusal).not.toContain("has not measured");
  });

  it("refuses a dataset too large to send to every reader", () => {
    const { refusal } = built(SCATTER, { ...TABULAR, file_size: vega.SIZE_LIMIT + 1 });
    expect(refusal).toContain("sends the whole file to every reader");
  });

  it("refuses a dataset with no column count", () => {
    expect(built(SCATTER, { ...TABULAR, metadata_columns: null }).refusal).toContain(
      "no column count",
    );
  });

  it.each([",", "\t"])(
    "refuses names a datatype sets without a header row vega can read (%j)",
    (delimiter) => {
      const named = { ...CSV, extension: "mzml.tabular", metadata_delimiter: delimiter };
      expect(built(SCATTER, named).refusal).toContain("not from a header row");
    },
  );
});

describe("field names", () => {
  it("refuses a field the dataset does not hold", () => {
    const { refusal } = built({
      mark: "point",
      encoding: { x: { field: "Glucose", type: "quantitative" } },
    });
    expect(refusal).toContain("does not hold");
    expect(refusal).toContain('"col:1"');
  });

  it("accepts a field a transform produces", () => {
    const spec = {
      mark: "bar",
      transform: [{ aggregate: [{ op: "mean", field: "col:3", as: "avg" }], groupby: ["col:1"] }],
      encoding: {
        x: { field: "col:1", type: "nominal" },
        y: { field: "avg", type: "quantitative" },
      },
    };
    expect(built(spec).refusal).toBeNull();
  });

  it("accepts the default names of a transform", () => {
    const spec = {
      mark: "area",
      transform: [{ density: "col:3" }],
      encoding: {
        x: { field: "value", type: "quantitative" },
        y: { field: "density", type: "quantitative" },
      },
    };
    expect(built(spec).refusal).toBeNull();
  });

  it.each([
    [{ bin: true, field: "col:3", as: "b" }, ["b", "b_end", "col:3"], "col:3_start"],
    [{ timeUnit: "month", field: "col:1", as: "m" }, ["m", "m_end"], "m_start"],
    [{ bin: true, field: "col:3", as: ["lo", "hi"] }, ["lo", "hi"], "lo_end"],
  ])("names both edges of %j", (step, names, absent) => {
    const reading = (field: string) => ({
      mark: "bar",
      transform: [step],
      encoding: { x: { field, type: "quantitative" } },
    });
    names.forEach((field) => expect(built(reading(field)).refusal).toBeNull());
    expect(built(reading(absent)).refusal).toContain("does not hold");
  });

  it.each([
    [
      { aggregate: [{ op: "mean", field: "col:3" }, { op: "count" }], groupby: ["col:1"] },
      ["mean_col:3", "count"],
    ],
    [{ joinaggregate: [{ op: "max", field: "col:3" }] }, ["max_col:3", "col:2"]],
    [{ window: [{ op: "rank" }, { op: "sum", field: "col:3" }] }, ["rank", "sum_col:3", "col:2"]],
    [{ regression: "col:3", on: "col:4", params: true, groupby: ["col:1"] }, ["coef", "rSquared"]],
  ])("accepts the names %j leaves without an `as`", (step, names) => {
    for (const field of names) {
      const spec = {
        mark: "point",
        transform: [step],
        encoding: { x: { field, type: "quantitative" } },
      };
      expect(built(spec).refusal).toBeNull();
    }
  });

  it.each(["fold", "groupby"])("checks the fields a %s names", (kind) => {
    const spec = {
      mark: "bar",
      transform: [
        kind === "fold"
          ? { fold: ["col:3", "col:9"] }
          : { aggregate: [{ op: "count", as: "n" }], groupby: ["col:9"] },
      ],
      encoding: {},
    };
    expect(built(spec).refusal).toContain('"col:9"');
  });

  it("refuses a column a transform dropped and names what it left", () => {
    const spec = {
      mark: "area",
      transform: [{ density: "col:3", bandwidth: 5 }],
      encoding: {
        x: { field: "col:3", type: "quantitative" },
        y: { field: "density", type: "quantitative" },
      },
    };
    expect(built(spec).refusal).toBe(
      'the spec reads "col:3" after the density transform, which leaves only "value", ' +
        '"density". Read those names instead.',
    );
  });

  it.each([
    [{ density: "col:3", groupby: ["col:1"] }, ["col:1", "value", "density"]],
    [{ density: "col:3", as: ["v", "d"] }, ["v", "d"]],
    [{ quantile: "col:3", groupby: ["col:1"], as: ["p", "q"] }, ["col:1", "p", "q"]],
    [{ regression: "col:3", on: "col:4" }, ["col:4", "col:3"]],
    [{ regression: "col:3", on: "col:4", as: ["u", "w"] }, ["u", "w"]],
    [{ regression: "col:3", on: "col:4", params: true, groupby: ["col:1"] }, ["keys", "coef"]],
    [{ loess: "col:3", on: "col:4", groupby: ["col:1"] }, ["col:1", "col:4", "col:3"]],
    [{ loess: "col:3", on: "col:4", as: ["smooth"] }, ["smooth", "col:3"]],
    [
      { aggregate: [{ op: "mean", field: "col:3", as: "avg" }], groupby: ["col:1"] },
      ["col:1", "avg"],
    ],
  ])("accepts what %j leaves and refuses a column it drops", (step, left) => {
    const reading = (field: string) => ({
      mark: "point",
      transform: [step],
      encoding: { x: { field, type: "quantitative" } },
    });
    left.forEach((field) => expect(built(reading(field)).refusal).toBeNull());
    expect(built(reading("col:2")).refusal).toContain('reads "col:2" after the');
  });

  it("follows the transforms in order", () => {
    const reading = (transform: unknown[]) => ({
      mark: "point",
      transform,
      encoding: { x: { field: "col:3", type: "quantitative" } },
    });
    const aggregate = { aggregate: [{ op: "count", as: "n" }], groupby: ["col:1"] };
    expect(built(reading([aggregate, { calculate: "1", as: "col:3" }])).refusal).toBeNull();
    expect(built(reading([{ calculate: "1", as: "col:3" }, aggregate])).refusal).toContain(
      'reads "col:3" after the aggregate transform',
    );
    expect(
      built(reading([{ filter: "datum.r < 3" }, { window: [{ op: "rank", as: "r" }] }])).refusal,
    ).toContain('reads "r", which this dataset does not hold');
    expect(
      built(reading([{ density: "col:3" }, { filter: "datum['col:2'] > 1" }])).refusal,
    ).toContain('reads "col:2" after the density transform');
  });

  it("starts each layer and concatenated view from its parent's columns", () => {
    const view = (field: string, transform: unknown[] = []) => ({
      mark: "point",
      transform,
      encoding: { x: { field, type: "quantitative" } },
    });
    const top = [{ density: "col:3" }];
    expect(built({ transform: top, layer: [view("value")] }).refusal).toBeNull();
    expect(built({ transform: top, hconcat: [view("value")] }).refusal).toBeNull();
    expect(built({ transform: top, layer: [view("value"), view("col:1")] }).refusal).toContain(
      'reads "col:1" after the density transform',
    );
    expect(built({ layer: [view("value", top), view("col:1")] }).refusal).toBeNull();
    expect(built({ layer: [view("col:1", top), view("value")] }).refusal).toContain(
      'reads "value", which this dataset does not hold',
    );
  });

  it("checks a parent's encoding against the columns it or any of its layers reaches", () => {
    const spec = (field: string, transform: unknown[] = []) => ({
      transform,
      encoding: { x: { field, type: "quantitative" }, tooltip: [{ field: "col:2" }] },
      layer: [
        { mark: "area", transform: [{ density: "col:3" }] },
        {
          mark: "rule",
          transform: [{ aggregate: [{ op: "max", field: "col:3", as: "top" }] }],
          encoding: { x: { field: "top", type: "quantitative" } },
        },
      ],
    });
    expect(built(spec("value")).refusal).toBeNull();
    expect(built(spec("col:3")).refusal).toBeNull();
    expect(built(spec("nowhere")).refusal).toContain('reads "nowhere", which this dataset');
    expect(built(spec("value", [{ density: "col:3" }])).refusal).toContain(
      'reads "col:2" after the density transform',
    );
  });

  it("checks a field named only in a filter", () => {
    const spec = { mark: "point", transform: [{ filter: 'datum["nope"] > 1' }], encoding: {} };
    expect(built(spec).refusal).toContain('"nope"');
  });

  it("does not check names a pivot makes unknowable", () => {
    const spec = {
      mark: "bar",
      transform: [{ pivot: "col:1", value: "col:3" }],
      encoding: { x: { field: "whatever_the_data_said", type: "quantitative" } },
    };
    expect(built(spec).refusal).toBeNull();
  });
});

describe("a column a transform dropped, as Vega draws it", () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({
    Transaction_date: `2020-01-${(i % 28) + 1}`,
    Product: i % 2 ? "a" : "b",
    Price: (i * 7) % 31,
    Country: i % 3 ? "x" : "y",
  }));
  const placesX = async (spec: Record<string, unknown>) => {
    const full = { ...spec, data: { values: rows } } as TopLevelSpec;
    const view = new View(parse(compile(full).spec), { renderer: "none" });
    try {
      await view.runAsync();
      type Node = { role?: string; marktype?: string; items?: Node[]; x?: number };
      const placed = (node: Node): boolean =>
        (node.items ?? []).some(
          (item) =>
            (node.role === "mark" && node.marktype !== "group" && Number.isFinite(item.x)) ||
            placed(item),
        );
      return placed((view.scenegraph() as unknown as { root: Node }).root);
    } finally {
      view.finalize();
    }
  };
  const view = (transform: unknown[], field: string) => ({
    mark: "point",
    transform,
    encoding: { x: { field, type: "quantitative" }, y: { value: 0 } },
  });

  it.each([
    [[{ density: "Price" }], "Price", "value"],
    [[{ quantile: "Price", groupby: ["Product"] }], "Price", "prob"],
    [[{ regression: "Price", on: "Price", as: ["u", "w"] }], "Price", "u"],
    [[{ regression: "Price", on: "Price", params: true }], "Price", "rSquared"],
    [[{ loess: "Price", on: "Price" }], "Country", "Price"],
    [
      [{ aggregate: [{ op: "mean", field: "Price" }], groupby: ["Product"] }],
      "Price",
      "mean_Price",
    ],
  ])(
    "after %j, refuses what draws nothing and accepts what draws",
    async (transform, gone, left) => {
      expect(built(view(transform, gone), CSV).refusal).toContain(`reads "${gone}" after the`);
      expect(await placesX(view(transform, gone))).toBe(false);
      expect(built(view(transform, left), CSV).refusal).toBeNull();
      expect(await placesX(view(transform, left))).toBe(true);
    },
  );
});

describe("column names with dots, brackets and quotes", () => {
  type Drawn = {
    root: {
      items: {
        items: {
          marktype: string;
          items: { datum: Record<string, unknown>; x: number; y: number }[];
        }[];
      }[];
    };
  };
  const DOTTED = {
    ...CSV,
    metadata_columns: 3,
    metadata_column_names: ["gene", "P.Value", "Volume [mm3]"],
    metadata_column_types: ["str", "float", "float"],
  };
  const plotting = (x: string, y: string) => ({
    mark: "point",
    encoding: {
      x: { field: x, type: "quantitative" },
      y: { field: y, type: "quantitative" },
    },
  });
  const ranked = (x: string, y: string) => ({
    ...plotting(x, y),
    transform: [
      { window: [{ op: "rank", as: "rank" }], sort: [{ field: x, order: "descending" }] },
      { filter: "datum.rank <= 2" },
    ],
  });
  const drawn = async (ready: unknown, csv: string) => {
    const loader = vegaLoader();
    loader.load = async () => csv;
    const view = new View(parse(compile(ready as TopLevelSpec).spec), { renderer: "none", loader });
    try {
      await view.runAsync();
      return (view.scenegraph() as unknown as Drawn).root.items[0].items.find(
        (group) => group.marktype === "symbol",
      )!.items;
    } finally {
      view.finalize();
    }
  };

  it("refuses a dot or bracket left unescaped and names the escaped field", () => {
    const { refusal } = built(plotting("P.Value", "Volume [mm3]"), DOTTED);
    expect(refusal).toContain(
      'as "P\\\\.Value", "Volume \\\\[mm3\\\\]", not "P.Value", "Volume [mm3]".',
    );
  });

  it("still names a nested path that is no column as unknown", () => {
    expect(built(plotting("P.Val", "Volume \\[mm3\\]"), DOTTED).refusal).toContain(
      'reads "P.Val", which this dataset does not hold',
    );
  });

  it("draws escaped fields from the columns it converts to numbers", async () => {
    const { ready, refusal } = built(ranked("P\\.Value", "Volume \\[mm3\\]"), DOTTED);
    expect(refusal).toBeNull();
    expect(ready!.data.format.parse).toBeUndefined();
    const marks = await drawn(
      ready,
      "gene,P.Value,Volume [mm3]\na,9.5,1.5\nb,10.5,2.5\nc,100,3.5\n",
    );
    expect(marks.map((mark) => mark.datum["P.Value"]).sort()).toEqual([10.5, 100]);
    expect(marks.every((mark) => Number.isFinite(mark.x) && Number.isFinite(mark.y))).toBe(true);
  });

  it("reads a column a filter expression names whole", () => {
    const spec = {
      ...plotting("P\\.Value", "Volume \\[mm3\\]"),
      transform: [{ filter: "datum['P.Value'] < 50" }],
    };
    expect(built(spec, DOTTED).refusal).toBeNull();
  });

  it("draws a dataset with a quote in a numeric column's name", async () => {
    const QUOTED = { ...DOTTED, metadata_column_names: ["gene", "5' UTR", "Volume [mm3]"] };
    const { ready, refusal } = built(ranked("5\\' UTR", "Volume \\[mm3\\]"), QUOTED);
    expect(refusal).toBeNull();
    expect(vega.compiled(ready!).problems).toEqual([]);
    const marks = await drawn(
      ready,
      "gene,5' UTR,Volume [mm3]\na,9.5,1.5\nb,10.5,2.5\nc,100,3.5\n",
    );
    expect(marks.map((mark) => mark.datum["5' UTR"]).sort()).toEqual([10.5, 100]);
  });

  it("refuses an unescaped quote and names the escaped field", () => {
    const QUOTED = { ...DOTTED, metadata_column_names: ["gene", "5' UTR", "Volume [mm3]"] };
    const binned = {
      ...plotting("5' UTR", "Volume \\[mm3\\]"),
      transform: [{ bin: true, field: "5' UTR", as: "binned" }],
    };
    for (const spec of [plotting("5' UTR", "Volume \\[mm3\\]"), binned]) {
      const { refusal } = built(spec, QUOTED);
      expect(refusal).toContain(`as "5\\\\' UTR", not "5' UTR".`);
    }
  });

  it("types an escaped field by the column it names", () => {
    const named = { ...DOTTED, metadata_column_types: ["str", "str", "float"] };
    expect(vega.unsatisfiableTypes(plotting("P\\.Value", "gene"), named)).toEqual([
      "P.Value",
      "gene",
    ]);
  });
});

describe("what reaches the page", () => {
  it("renders the artifact as the fence galaxy parses", () => {
    const text = toPage({ kind: "vega-lite", title: "Chart", spec: built(SCATTER).ready! })!;
    expect(text.startsWith("```vega\n") && text.endsWith("\n```")).toBe(true);
    expect(text).toContain('"url": "/api/datasets/abc123/display"');
  });

  it("refuses an empty spec", () => {
    for (const spec of [{}, null, [], "mark: point"]) {
      const { ready, refusal } = built(spec);
      expect(ready).toBeNull();
      expect(refusal).toContain("Vega-Lite specification");
    }
  });

  it("compiles a built spec with vega-lite and reports a broken one", () => {
    expect(vega.compiled(built(SCATTER).ready!)).toEqual({ compiles: true, problems: [] });
    const broken = vega.compiled({ mark: "nonsense", encoding: {} });
    expect(broken.compiles).toBe(false);
    expect(broken.problems.length).toBeGreaterThan(0);
  });

  it("refuses a transform that is not a list", () => {
    expect(built({ ...SCATTER, transform: { window: [] } }).refusal).toBe(
      "`transform` has to be a list of transform steps.",
    );
  });

  it("leaves a nested step that is not a list to vega-lite to reject", () => {
    const window = { transform: [{ window: { op: "rank" } }] };
    for (const spec of [
      { ...SCATTER, ...window },
      { layer: [{ ...SCATTER, transform: window }] },
    ]) {
      const { ready, refusal } = built(spec);
      expect(refusal).toBeNull();
      expect(vega.compiled(ready!).compiles).toBe(false);
    }
  });

  it("says a spec vega-lite fails on internally is not valid Vega-Lite", () => {
    const layered = { layer: [{ ...SCATTER, mark: { opacity: 0.5, point: true } }, SCATTER] };
    expect(vega.compiled(built(layered).ready!).problems).toEqual([
      `it is not valid Vega-Lite (${vega.SCHEMA}); Vega-Lite failed on it with an internal ` +
        "error: Cannot read properties of undefined (reading 'filled')",
    ]);
  });

  it("reports an expression the renderer cannot parse", () => {
    const spec = (calculate: string) =>
      built({ ...SCATTER, transform: [{ calculate, as: "p" }] }).ready!;
    expect(vega.compiled(spec("-log(datum['col:3']) / LN10")).compiles).toBe(true);
    expect(vega.compiled(spec("-log10(datum['col:3'])")).problems).toEqual([
      "Unrecognized function: log10",
    ]);
  });

  it("reports a colour scheme Vega's registry does not hold, in any view", () => {
    const colored = (name: unknown) => ({
      ...SCATTER,
      encoding: {
        ...SCATTER.encoding,
        color: { field: "col:1", type: "nominal", scale: { scheme: name } },
      },
    });
    expect(vega.compiled(built(colored("category10")).ready!).compiles).toBe(true);
    expect(vega.compiled(built(colored({ name: "viridis", extent: [0, 1] })).ready!).compiles).toBe(
      true,
    );
    expect(vega.compiled(built(colored("ocean")).ready!).problems).toEqual([
      "Unrecognized scheme name: ocean",
    ]);
    const layered = { layer: [colored("RdBu"), colored("RdBu")] };
    expect(vega.compiled(built(layered).ready!).problems).toEqual([
      "Unrecognized scheme name: RdBu",
    ]);
    const panels = {
      hconcat: [colored("viridis"), colored("ocean")],
      resolve: { scale: { color: "independent" } },
    };
    expect(vega.compiled(built(panels).ready!).problems).toEqual([
      "Unrecognized scheme name: ocean",
    ]);
  });

  it("reads schemes from the scales Vega declares, not from inline data", () => {
    const values = [{ name: "a", scales: [{ name: "s", range: { scheme: "nonsense" } }] }];
    const spec = { data: { values }, mark: "point", encoding: { x: { field: "name" } } };
    expect(vega.compiled(spec)).toEqual({ compiles: true, problems: [] });
  });

  it("refuses the selection Vega-Lite 5 replaced with params", () => {
    const zoom = { grid: { type: "interval", bind: "scales" } };
    const { ready, refusal } = built({ ...SCATTER, selection: zoom });
    expect(ready).toBeNull();
    expect(refusal).toContain("`selection` at spec.selection");
    expect(refusal).toContain("`params` with a `select`");
    const params = [{ name: "zoom", select: "interval", bind: "scales" }];
    expect(vega.compiled(built({ ...SCATTER, params }).ready!).compiles).toBe(true);
  });

  it("accepts the selection defaults Vega-Lite 5 still reads from config", () => {
    const params = [{ name: "brush", select: "interval" }];
    const config = { selection: { interval: { clear: "dblclick" } } };
    const { ready, refusal } = built({ ...SCATTER, params, config });
    expect(refusal).toBeNull();
    expect(vega.compiled(ready!).compiles).toBe(true);
  });
});

describe("the dataset has to be readable", () => {
  it("names an unfinished job rather than blaming the datatype", () => {
    const { refusal } = built(SCATTER, { ...TABULAR, state: "running", metadata_data_lines: null });
    expect(refusal).toContain('state "running"');
    expect(refusal).toContain("wait for it and chart it again");
    expect(refusal).not.toContain("column count");
  });

  it("does not ask to wait for a failed dataset", () => {
    const { refusal } = built(SCATTER, { ...TABULAR, state: "error", metadata_data_lines: null });
    expect(refusal).toContain("the job producing it failed");
    expect(refusal).not.toContain("wait for it");
  });

  it("refuses a purged dataset before anything else", () => {
    expect(built(SCATTER, { ...TABULAR, purged: true, state: "ok" }).refusal).toContain("purged");
  });

  it("names the state before questioning the metadata", () => {
    const queued = {
      ...TABULAR,
      state: "queued",
      metadata_columns: null,
      metadata_data_lines: null,
    };
    expect(built(SCATTER, queued).refusal).toContain('state "queued"');
  });
});

describe("an encoding the column cannot satisfy", () => {
  it("reports a quantitative encoding on a text column without refusing", () => {
    const { ready, refusal } = built({
      mark: "point",
      encoding: { x: { field: "col:1", type: "quantitative" } },
    });
    expect(refusal).toBeNull();
    expect(vega.unsatisfiableTypes(ready!, TABULAR)).toEqual(["col:1"]);
  });

  it("does not report a quantitative encoding on a numeric column", () => {
    const { ready } = built({
      mark: "point",
      encoding: { x: { field: "col:3", type: "quantitative" } },
    });
    expect(vega.unsatisfiableTypes(ready!, TABULAR)).toEqual([]);
  });

  it("does not report a nominal encoding on a text column", () => {
    const { ready } = built({ mark: "bar", encoding: { x: { field: "col:1", type: "nominal" } } });
    expect(vega.unsatisfiableTypes(ready!, TABULAR)).toEqual([]);
  });
});

describe("the data block for Galaxy's tabular, csv and tsv", () => {
  const base = { ...TABULAR, metadata_columns: 2, metadata_column_types: ["str", "int"] };
  const tabular = { ...base, extension: "tabular", metadata_delimiter: "\t" };
  const csv = {
    ...base,
    extension: "csv",
    metadata_delimiter: ",",
    metadata_column_names: ["Product", "Price"],
    metadata_comment_lines: 1,
  };
  const tsv = { ...csv, extension: "tsv", metadata_delimiter: "\t" };

  it("hands vega tabular's columns by position, its first row as data", () => {
    expect(vega.dataBlock("d", tabular).format).toEqual({
      type: "dsv",
      delimiter: "\t",
      header: ["col:1", "col:2"],
      parse: { "col:2": "number" },
    });
  });

  it("lets vega read a csv or tsv header itself, with the dataset's delimiter", () => {
    expect(vega.dataBlock("d", csv).format).toEqual({ type: "csv", parse: { Price: "number" } });
    expect(vega.dataBlock("d", tsv).format).toEqual({
      type: "dsv",
      delimiter: "\t",
      parse: { Price: "number" },
    });
  });
});
