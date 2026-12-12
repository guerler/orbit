import type { AnyOperation } from "@galaxyproject/galaxy-ops/browser";

import type { AgentFlavor } from "../tools";
import { buildCollectionOp } from "./build-collection";

export const LOCAL_OPERATIONS: AnyOperation[] = [buildCollectionOp as AnyOperation];

export const galaxyOperations = (flavor: AgentFlavor): AnyOperation[] => [
  ...LOCAL_OPERATIONS,
  ...(flavor.operations?.() ?? []),
];
