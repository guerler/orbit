import { z } from "zod";
import {
  GalaxyValidationError,
  type GalaxyContext,
  type Operation,
} from "@galaxyproject/galaxy-ops/browser";
import { quote, tables } from "@galaxyproject/orbit-browser/agent";

import { read, type Json } from "./common";
import * as vega from "./vega";

const rootPath = (ctx: GalaxyContext) =>
  new URL(`${(ctx.baseUrl ?? "").replace(/\/+$/, "")}/`, "http://localhost").pathname;

export async function vegaDataset(ctx: GalaxyContext, a: Json): Promise<Json> {
  const datasetId = a.dataset_id;
  const details: Json =
    (await read(ctx, "/api/datasets/{dataset_id}", { path: { dataset_id: datasetId } })) || {};
  if (!details.id) {
    throw new GalaxyValidationError(`No dataset ${quote(datasetId)} is readable.`);
  }
  const { ready, refusal } = vega.build(datasetId, a.spec, details, rootPath(ctx));
  if (refusal || !ready) {
    throw new GalaxyValidationError(`Refused: ${refusal}`);
  }
  const { problems } = vega.compiled(ready);
  if (problems.length) {
    throw new GalaxyValidationError(
      "Refused: vega-lite rejects this spec: " + problems.slice(0, 3).join("; "),
    );
  }
  const title = a.title || details.name || "Chart";
  const result: Json = {
    charted: true,
    title,
    columns: tables.columnNames(details),
    artifact: { kind: "vega-lite", title, spec: ready },
  };
  const suspect = vega.unsatisfiableTypes(ready, details);
  if (suspect.length) {
    result.note =
      `Galaxy types ${suspect.map(quote).join(", ")} as text, so a quantitative ` +
      "encoding on it plots only the rows that parse as numbers, and none if it holds no " +
      "numbers at all. Check the chart says what you meant.";
  }
  return result;
}

const vegaInput = {
  datasetId: z.string(),
  spec: z.looseObject({}),
  title: z.string().optional(),
};

export const vegaDatasetOp: Operation<typeof vegaInput, unknown> = {
  name: "vega_dataset",
  domain: "datasets",
  summary:
    "Chart one tabular Galaxy dataset with a Vega-Lite specification you write, rendered " +
    "inline and placeable in the record with {{artifact}}. Leave `data` out of the spec: it " +
    "is pointed at the dataset here, so the chart reads the file rather than carrying a copy " +
    "of it. A csv or tsv dataset's columns go by its header names, as `metadata_column_names` " +
    "lists them; any other table's go by position, `col:1`, `col:2` and so on, even where its " +
    "first line looks like a header. Vega-Lite computes aggregates, bins and filters itself, " +
    "so an average, sum or count per group charts straight from the dataset, with `aggregate` " +
    "in an encoding or a transform. Make a derived dataset with a Galaxy tool only for what " +
    "Vega-Lite cannot compute from this one dataset, such as a join with another. Where an " +
    "installed visualization fits, save_visualization keeps a Galaxy object instead.",
  input: vegaInput,
  run: (input, ctx) =>
    vegaDataset(ctx, { dataset_id: input.datasetId, spec: input.spec, title: input.title }),
};
