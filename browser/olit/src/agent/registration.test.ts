import { readFileSync } from "node:fs";
import { join } from "node:path";
import { registeredXml, registration } from "@galaxyproject/orbit-browser/node";
import { expect, it } from "vitest";

import { olitFlavor } from "./flavor";

const PUBLIC = join(__dirname, "..", "..", "public");

it("registers with Galaxy what the session sends: npm run build:registration regenerates it", async () => {
  const registered = await registration(olitFlavor);
  const xml = readFileSync(join(PUBLIC, "olit.xml"), "utf8");
  expect(xml).toBe(registeredXml(xml, registered));
  expect(JSON.parse(readFileSync(join(PUBLIC, "ai_tools.json"), "utf8"))).toEqual(registered.tools);
});
