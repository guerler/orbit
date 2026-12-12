import type { AnyOperation } from "@galaxyproject/galaxy-ops/browser";

import {
  getVisualizationDetailsOp,
  getVisualizationOp,
  getVisualizationOptionsOp,
  listVisualizationsOp,
} from "./catalog";
import { vegaDatasetOp } from "./chart";
import { saveVisualizationOp, showVisualizationOp } from "./visualization";

export const OLIT_OPERATIONS = [
  getVisualizationOptionsOp,
  getVisualizationOp,
  getVisualizationDetailsOp,
  showVisualizationOp,
  saveVisualizationOp,
  vegaDatasetOp,
  listVisualizationsOp,
] as AnyOperation[];
