import { allOperations } from "@galaxyproject/galaxy-ops/browser";
import { describe, expect, it } from "vitest";

import {
  renderOperation,
  toolFromOperation,
} from "../../../../../extensions/orbit/galaxy-ops-tools";
import { LOCAL_OPERATIONS } from "./index";

describe("the operations developed here", () => {
  it.each(LOCAL_OPERATIONS.map((op) => [op.name, op]))(
    "%s registers through galaxy-ops' own path, as one of its operations would",
    (_name, op) => {
      const tool = toolFromOperation(op as never);
      expect(tool.name).toBe((op as { name: string }).name);
      expect(tool.parameters).toEqual(renderOperation(op as never).parameters);
    },
  );

  it("shares no name with an operation galaxy-ops already ships", () => {
    const shipped = new Set(allOperations.map((op) => op.name));
    expect(LOCAL_OPERATIONS.map((op) => op.name).filter((name) => shipped.has(name))).toEqual([]);
  });
});
