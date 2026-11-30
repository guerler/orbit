/**
 * What the agent registers with a Galaxy server as its plugin's inference: the prompt every session
 * shares and the tools as the agent sends them, which the server sends in place of the client's.
 * Node only.
 */
import { text } from "./fake-model";
import { Headless } from "./headless";
import { agentPrompt } from "./runtime";
import { flavoredSkills } from "./skills";
import type { AgentFlavor } from "./tools";

/** The file next to the plugin's XML that holds its tools. */
export const TOOLS_FILE = "ai_tools.json";

export interface Registration {
  prompt: string;
  tools: unknown[];
}

const ROOT = "http://galaxy.invalid/";
const LLM = "http://llm.invalid/v1";

/** The tools of one request a session sends with every capability granted. */
async function requestedTools(flavor: AgentFlavor): Promise<unknown[]> {
  const original = globalThis.fetch;
  let tools: unknown[] = [];
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    if (request.url.startsWith(LLM)) {
      tools = JSON.parse(await request.text()).tools ?? [];
      return text("done");
    }
    const body = new URL(request.url).pathname === "/api/version" ? { version_major: "26.1" } : {};
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  };
  try {
    const session = await Headless.open(
      { galaxy_root: ROOT, ai_base_url: LLM, ai_model: "m", ai_api_key: "registration" },
      {
        python: { run: async () => "", write: async () => {}, read: async () => undefined },
        flavor,
      },
    );
    try {
      await session.turn("hi");
    } finally {
      await session.close();
    }
  } finally {
    globalThis.fetch = original;
  }
  return tools;
}

export async function registration(flavor: AgentFlavor = {}): Promise<Registration> {
  return {
    prompt: [flavor.pluginPrompt, agentPrompt(flavor, flavoredSkills(flavor), {}, "registered")]
      .filter(Boolean)
      .join("\n\n"),
    tools: await requestedTools(flavor),
  };
}

/** A specs element holding `text`, replacing the one already there or added at the end of specs. */
function withSpec(xml: string, tag: string, text: string): string {
  const element = `<${tag}>${text}</${tag}>`;
  const existing = new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`);
  if (existing.test(xml)) {
    return xml.replace(existing, () => element);
  }
  const specsEnd = /\n([ \t]*)<\/specs>/;
  if (!specsEnd.test(xml)) {
    throw new Error("The plugin XML has no specs section.");
  }
  return xml.replace(specsEnd, (_, indent) => `\n${indent}    ${element}\n${indent}</specs>`);
}

const cdata = (text: string) => {
  if (text.includes("]]>")) {
    throw new Error("A registered text cannot contain ']]>'.");
  }
  return `<![CDATA[\n${text}\n        ]]>`;
};

/** The plugin XML with the registration's prompt and tools file in its specs. */
export function registeredXml(xml: string, registration: Registration): string {
  return [
    ["ai_prompt", cdata(registration.prompt)],
    ["ai_tools", TOOLS_FILE],
  ].reduce((out, [tag, value]) => withSpec(out, tag, value), xml);
}
