import { describe, expect, it } from "vitest";

import { IDENTITY, systemText } from "./prompt";
import { registeredXml, registration, TOOLS_FILE } from "./registration";
import { agentPrompt, GALAXY_PROVIDER } from "./runtime";
import { flavoredSkills } from "./skills";

const XML = `<visualization>
    <specs>
        <ai_prompt><![CDATA[old]]></ai_prompt>
    </specs>
</visualization>
`;

describe("the registered prompt and the session's context", () => {
  const input = { model: "m", provider: "p", galaxyRoot: "http://galaxy.test/" };

  it("leaves the parts that change with the session to the context", () => {
    const registered = systemText(input, "registered");
    const context = systemText(input, "context");
    expect(registered).toContain(IDENTITY);
    expect(context).not.toContain(IDENTITY);
    expect(context).toContain("## Active LLM");
    expect(context).toContain("http://galaxy.test");
    expect(registered).not.toContain("http://galaxy.test");
    expect(registered).not.toContain("## Active LLM");
    expect(systemText(input)).toContain(registered.split("\n\n")[0]);
  });

  it("writes every block into one of the two parts", () => {
    const blocks = (text: string) => new Set(text.split("\n\n"));
    const all = blocks(systemText(input));
    const parts = new Set([
      ...blocks(systemText(input, "registered")),
      ...blocks(systemText(input, "context")),
    ]);
    expect([...all].filter((block) => !parts.has(block))).toEqual([]);
  });

  it("keeps only the server base and today's date of the shared blocks in the context", () => {
    const registered = systemText(input, "registered");
    const context = systemText(input, "context");
    expect(context).toMatch(/server base is \*\*http:\/\/galaxy\.test\*\*/);
    expect(context).toMatch(
      /Today's date, from the host system clock, is \*\*\d{4}-\d{2}-\d{2}\*\*\./,
    );
    expect(context).not.toContain("Prefer a returned browser URL");
    expect(context).not.toContain("When you stamp");
    expect(registered).toContain("Prefer a returned browser URL");
    expect(registered).toContain("When you stamp");
    expect(registered).not.toMatch(/\*\*\d{4}-\d{2}-\d{2}\*\*/);
  });

  it("sends only the context through Galaxy's proxy", () => {
    const skills = flavoredSkills();
    const through = agentPrompt({}, skills, {
      provider: GALAXY_PROVIDER,
      galaxyRoot: "http://galaxy.test/",
    });
    expect(through).toBe(
      systemText({ provider: GALAXY_PROVIDER, galaxyRoot: "http://galaxy.test/" }, "context"),
    );
    const direct = agentPrompt({}, skills, { provider: "openrouter" });
    expect(direct).toContain(IDENTITY);
    expect(direct).toContain(skills.routerText());
  });
});

describe("the plugin XML", () => {
  const registered = { prompt: "prompt", tools: [] };

  it("holds the prompt and tools file in its specs", () => {
    const xml = registeredXml(XML, registered);
    expect(xml).toContain("<ai_prompt><![CDATA[\nprompt\n");
    expect(xml).toContain(`<ai_tools>${TOOLS_FILE}</ai_tools>\n    </specs>`);
    expect(xml).not.toContain("old");
    expect(registeredXml(xml, registered)).toBe(xml);
  });

  it("refuses text that would end its CDATA section", () => {
    expect(() => registeredXml(XML, { ...registered, prompt: "a]]>b" })).toThrow("]]>");
  });
});

it("registers the tools a session sends, every one of them", async () => {
  const { prompt, tools } = await registration();
  expect(prompt).toContain(IDENTITY);
  const names = (tools as Array<{ type: string; function: { name: string } }>).map((t) => {
    expect(t.type).toBe("function");
    return t.function.name;
  });
  expect(names).toEqual(
    expect.arrayContaining(["finish", "run_python", "get_histories", "skills_fetch"]),
  );
  expect(new Set(names).size).toBe(names.length);
});
