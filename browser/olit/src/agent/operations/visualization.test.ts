import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  allOperations,
  createGalaxyContext,
  runWithEnvelope,
} from "@galaxyproject/galaxy-ops/browser";

import { HttpError } from "@galaxyproject/orbit-browser/agent";

import { fakeGalaxyContext } from "../fake-galaxy-context";
import { getVisualizationDetailsOp } from "./catalog";
import { vegaDatasetOp } from "./chart";
import { OLIT_OPERATIONS } from "./index";
import { chartsClient } from "./options";
import { saveVisualizationOp, showVisualizationOp } from "./visualization";

type Json = Record<string, any>;

function galaxyAt(routes: Record<string, unknown>) {
  return fakeGalaxyContext((_method, path) => {
    if (!(`/${path}` in routes)) throw new HttpError(`no /${path}`, 404);
    return routes[`/${path}`];
  });
}

const DATASET = { id: "d1", name: "peptide.pdb", extension: "pdb", state: "ok" };

describe("the visualization operations", () => {
  it("import nothing of Olit's beyond each other, and of the core only its agent entry", () => {
    const here = __dirname;
    const imported = readdirSync(here)
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .flatMap((name) =>
        [...readFileSync(join(here, name), "utf8").matchAll(/from "([^"]+)"/g)].map((m) => m[1]),
      );
    const foreign = imported.filter(
      (specifier) =>
        !specifier.startsWith("./") &&
        !specifier.startsWith("@galaxyproject/galaxy-ops") &&
        !specifier.startsWith("galaxy-charts") &&
        !["zod", "vega", "vega-lite", "@galaxyproject/orbit-browser/agent"].includes(specifier),
    );
    expect(foreign).toEqual([]);
  });

  it("share no name with an operation galaxy-ops ships, and only save writes", () => {
    const shipped = new Set(allOperations.map((op) => op.name));
    expect(OLIT_OPERATIONS.map((op) => op.name)).toEqual([
      "get_visualization_options",
      "get_visualization",
      "get_visualization_details",
      "show_visualization",
      "save_visualization",
      "vega_dataset",
      "list_visualizations",
    ]);
    expect(OLIT_OPERATIONS.filter((op) => shipped.has(op.name))).toEqual([]);
    expect(OLIT_OPERATIONS.filter((op) => op.readOnly === false)).toEqual([saveVisualizationOp]);
  });

  it("answer an accepted config with its artifact as plain data", async () => {
    const ctx = galaxyAt({
      "/api/plugins": [{ name: "ngl" }],
      "/api/plugins?dataset_id=d1": [{ name: "ngl" }],
      "/api/plugins/ngl": { name: "ngl", settings: [], tracks: [] },
      "/api/datasets/d1": DATASET,
    });
    const envelope = await runWithEnvelope(
      showVisualizationOp,
      { datasetId: "d1", visualization: "ngl" },
      ctx,
    );
    expect(envelope).toEqual({
      data: {
        shown: true,
        title: "ngl of peptide.pdb",
        artifact: {
          kind: "visualization",
          title: "ngl of peptide.pdb",
          visualization: "ngl",
          dataset_id: "d1",
        },
      },
      success: true,
      count: null,
      pagination: null,
    });
  });

  it("word every part of a refusal into the message the model reads", async () => {
    const ctx = galaxyAt({
      "/api/plugins": [{ name: "ngl" }, { name: "igv" }],
      "/api/plugins?dataset_id=d1": [{ name: "ngl" }],
      "/api/datasets/d1": DATASET,
    });
    const envelope = (await runWithEnvelope(
      showVisualizationOp,
      { datasetId: "d1", visualization: "igv" },
      ctx,
    )) as Json;
    expect(envelope).toEqual({
      success: false,
      message:
        'Refused: "igv" cannot render the datatype "pdb". It can be shown with "ngl". ' +
        "Call list_visualizations for this dataset for the full picture.",
      errorKind: "validation",
    });
  });
});

describe("the operations' requests to other hosts", () => {
  const sent: RequestInit[] = [];

  afterEach(() => {
    vi.unstubAllGlobals();
    sent.length = 0;
  });

  function hanging() {
    vi.stubGlobal("fetch", (_input: unknown, init: RequestInit) => {
      sent.push(init);
      return new Promise((_resolve, reject) => {
        if (init.signal!.aborted) reject(init.signal!.reason);
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      });
    });
  }

  const reading = (signal?: AbortSignal) =>
    chartsClient(createGalaxyContext({ baseUrl: "http://galaxy.test", apiKey: "k", signal })).url(
      "https://genomes.example/list.json",
    );

  it("carry no credentials", async () => {
    vi.stubGlobal("fetch", async (_input: unknown, init: RequestInit) => {
      sent.push(init);
      return new Response("{}");
    });
    await reading();
    expect(sent[0].credentials).toBe("omit");
  });

  it("end with the call", async () => {
    hanging();
    const call = new AbortController();
    const pending = reading(call.signal);
    call.abort(new Error("the call was stopped"));
    await expect(pending).rejects.toThrow("the call was stopped");
  });

  it("never start for a call already stopped", async () => {
    hanging();
    const call = new AbortController();
    call.abort(new Error("stopped before"));
    await expect(reading(call.signal)).rejects.toThrow("stopped before");
  });
});

describe("an id the operations are given", () => {
  const ROUTES: Record<string, unknown> = {
    "/api/plugins": [{ name: "ngl" }],
    "/api/plugins?dataset_id=d1": [{ name: "ngl" }],
    "/api/plugins/ngl": { name: "ngl", settings: [], tracks: [] },
    "/api/datasets/d1": DATASET,
  };
  const CALLS = [
    ["vega_dataset", vegaDatasetOp, (id: string) => ({ datasetId: id, spec: { mark: "point" } })],
    [
      "get_visualization_details",
      getVisualizationDetailsOp,
      (id: string) => ({ visualization: id }),
    ],
    [
      "save_visualization",
      saveVisualizationOp,
      (id: string) => ({ datasetId: "d1", visualization: "ngl", visualizationId: id }),
    ],
  ] as const;

  it.each(
    CALLS.flatMap(([name, op, input]) =>
      [".", "..", "%2e%2e"].map((id) => [name, id, op, input] as const),
    ),
  )(
    "is refused by %s as a validation error when a URL would read %s as a path step",
    async (_name, id, op, input) => {
      const requested: string[] = [];
      const ctx = fakeGalaxyContext((method, path) => {
        requested.push(`${method} /${path}`);
        if (!(`/${path}` in ROUTES)) throw new HttpError(`no /${path}`, 404);
        return ROUTES[`/${path}`];
      });
      const envelope = (await runWithEnvelope(op as never, input(id) as never, ctx)) as Json;
      expect(envelope.success).toBe(false);
      expect(envelope.errorKind).toBe("validation");
      expect(envelope.message).toContain("is not a Galaxy id");
      expect(requested.filter((r) => !(r.slice(r.indexOf(" ") + 1) in ROUTES))).toEqual([]);
    },
  );
});

describe("vega_dataset's data", () => {
  const DATASET = {
    id: "d1",
    name: "prices.tabular",
    state: "ok",
    metadata_columns: 2,
    metadata_column_types: ["str", "int"],
    metadata_delimiter: "\t",
    metadata_data_lines: 10,
    file_size: 100,
  };

  it.each([
    ["http://galaxy.test", "/api/datasets/d1/display"],
    ["http://galaxy.test/", "/api/datasets/d1/display"],
    ["http://galaxy.test/galaxy", "/galaxy/api/datasets/d1/display"],
    ["https://host.example/sub/galaxy/", "/sub/galaxy/api/datasets/d1/display"],
  ])("is read from Galaxy's path on %s, relative to the page", async (baseUrl, url) => {
    const ctx = createGalaxyContext({
      baseUrl,
      apiKey: "k",
      fetchImpl: (async () =>
        new Response(JSON.stringify(DATASET), {
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    });
    const envelope = (await runWithEnvelope(
      vegaDatasetOp,
      { datasetId: "d1", spec: { mark: "point" } },
      ctx,
    )) as Json;
    expect(envelope.data.artifact.spec.data.url).toBe(url);
  });
});
