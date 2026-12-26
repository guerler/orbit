import { describe, expect, it } from "vitest";

import {
  galaxyTerminology,
  operatingDiscipline,
  planConvention,
  recordWrites,
} from "../shared/prompt-blocks.js";
import {
  includedSections,
  LIVE_SECTIONS,
  PROMPT_SECTIONS,
  SYSTEM_SECTIONS,
  type PromptSection,
} from "../shared/prompt-sections.js";

const without =
  (...omit: PromptSection[]) =>
  (section: PromptSection) =>
    includedSections(omit).has(section);

describe("prompt sections", () => {
  it("names each section once, the system prompt's before the live context's", () => {
    expect(new Set(PROMPT_SECTIONS).size).toBe(PROMPT_SECTIONS.length);
    expect(PROMPT_SECTIONS).toEqual([...SYSTEM_SECTIONS, ...LIVE_SECTIONS]);
  });

  it("includes every section by default", () => {
    expect([...includedSections()]).toEqual([...PROMPT_SECTIONS]);
  });

  it("leaves out a section with one it requires", () => {
    expect(includedSections(["notebook"]).has("notebook-writes")).toBe(false);
    expect(includedSections(["plan-convention"]).has("parameter-review")).toBe(false);
    expect(includedSections(["notebook-writes"]).has("notebook")).toBe(true);
  });
});

describe("pointers between prompt sections", () => {
  it("render by default", () => {
    expect(operatingDiscipline()).toContain(
      "still owes the **Verification before\ncompletion** check",
    );
    expect(recordWrites()).toContain("for the bound history in this turn");
    expect(planConvention()).toContain('See the "Parameter review" block');
    expect(planConvention()).toContain('(see\n"Drafting a new plan")');
    expect(galaxyTerminology()).toContain("(see Skills repositories below)");
  });

  it("are dropped when the section they point to is absent", () => {
    const discipline = operatingDiscipline({ includes: without("verification") });
    expect(discipline).not.toContain("Verification before");
    expect(discipline).toContain(
      "Announce the save only once the\ntool confirms it, and if a write",
    );
    expect(recordWrites({ includes: without("history") })).toContain(
      "for the current history in this turn",
    );
    expect(planConvention({ includes: without("parameter-review") })).not.toContain(
      '"Parameter review" block',
    );
    expect(planConvention({ includes: without("galaxy-context") })).not.toContain(
      '"Drafting a new plan"',
    );
    expect(galaxyTerminology({ includes: without("skills") })).not.toContain("Skills repositories");
  });

  it("render the same as the defaults when every section is present", () => {
    const all = without();
    expect(operatingDiscipline({ includes: all })).toBe(operatingDiscipline());
    expect(recordWrites({ includes: all })).toBe(recordWrites());
    expect(planConvention({ includes: all })).toBe(planConvention());
    expect(galaxyTerminology({ includes: all })).toBe(galaxyTerminology());
  });
});
