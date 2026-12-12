import { describe, expect, it } from "vitest";

import { buildConfig, type Launched } from "./config";

const incoming: Launched = { root: "/", datasetId: "d1", galaxyChatUrl: "/api/plugins/olit" };

describe("buildConfig", () => {
  it("never hands the agent the API key", () => {
    const config = buildConfig(incoming, { provider: "openrouter", apiKey: "sk-secret" });
    expect(JSON.stringify(config)).not.toContain("sk-secret");
    expect("ai_api_key" in config).toBe(false);
  });

  it("defaults to the Galaxy proxy only where there is one", () => {
    expect(buildConfig(incoming).ai_provider).toBe("galaxy");
    expect(buildConfig(incoming).ai_base_url).toBe("/api/plugins/olit");
    const unhosted = buildConfig({ root: "/", datasetId: "d1" });
    expect(unhosted.ai_provider).toBeUndefined();
    expect(unhosted.ai_base_url).toBeUndefined();
  });

  // Launched has no field for it, but a launch that carries the plugin's specs along
  // anyway still mustn't pass it through.
  it("carries no Galaxy key from whatever launched it", () => {
    const launched = { ...incoming, galaxy_api_key: "fea4130124bb18ef" } as Launched;
    expect(JSON.stringify(buildConfig(launched))).not.toContain("fea4130124bb18ef");
  });

  it("carries the host's capability grant to the worker", () => {
    expect(buildConfig({ ...incoming, capabilities: ["llm", "read"] }).capabilities).toEqual([
      "llm",
      "read",
    ]);
    expect(buildConfig(incoming).capabilities).toBeUndefined();
  });
});
