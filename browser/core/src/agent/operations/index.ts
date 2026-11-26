import type { AnyOperation } from "@galaxyproject/galaxy-ops/browser";

import { buildCollectionOp } from "./build-collection";

export const LOCAL_OPERATIONS: AnyOperation[] = [buildCollectionOp as AnyOperation];
