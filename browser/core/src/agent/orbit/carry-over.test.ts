import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryStorage, type Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import { json } from "../fake-model";
import { context, Runtime } from "../runtime";
import { SCHEMA, type SessionDocument } from "../saved";
import { carryOver } from "./carry-over";

const CONFIG = {
  galaxy_root: "http://galaxy.test/",
  ai_base_url: "http://llm.test/v1",
  ai_model: "m",
  ai_api_key: "k",
};
const BRAND = { id: "olit", name: "Olit" };
const opened: Runtime[] = [];

const document = (historyId: string, question: string): SessionDocument =>
  ({
    olit_session: SCHEMA,
    history_id: historyId,
    session: {
      id: "7a1b2c3d-0000-4000-8000-000000000007",
      title: "",
      createdAt: "2026-11-28T00:00:00Z",
      updatedAt: "2026-11-28T00:00:00Z",
      turn: 1,
      models: [],
      usage: { input: 0, output: 0, cost: null },
    },
    entries: [
      { kind: "pi.user", model: [{ role: "user", content: question, timestamp: 0 }] },
      {
        kind: "pi.assistant",
        model: [{ role: "assistant", content: [{ type: "text", text: "an answer" }] }],
      },
    ],
  }) as unknown as SessionDocument;

async function machine(storage: Storage = new MemoryStorage()) {
  const runtime = await Runtime.open({ storage, config: CONFIG, brand: BRAND, extensions: [] });
  opened.push(runtime);
  return runtime;
}

async function keptEarlier(write: (runtime: Runtime) => Promise<unknown>) {
  const path = join(mkdtempSync(join(tmpdir(), "carry-over-")), "earlier.sqlite3");
  const before = await Runtime.open({
    storage: await openNodeSqliteStorage(path),
    config: CONFIG,
    brand: BRAND,
    extensions: [],
  });
  await write(before);
  await before.close();
  return openNodeSqliteStorage(path);
}

const questions = async (runtime: Runtime, historyId: string) => {
  const kept = await runtime.kept({ historyId });
  const entries = kept ? (await kept.context(context)).messages : [];
  return entries.filter((m) => m.role === "user").map((m) => m.content);
};

afterEach(async () => {
  for (const runtime of opened.splice(0)) await runtime.close();
  vi.unstubAllGlobals();
});

describe("a conversation the earlier browser agent kept", () => {
  vi.stubGlobal("fetch", async () => json({}));

  it("is brought over the first time its history opens, with the save it is linked to", async () => {
    const earlier = await keptEarlier((before) =>
      before.open(document("h1", "what is in this history?"), "chat/g1"),
    );

    const now = await machine();
    expect(await carryOver(earlier, now, { historyId: "h1" }, CONFIG, BRAND)).toBe(true);
    expect(await questions(now, "h1")).toEqual(["what is in this history?"]);
    expect(await now.savedAs((await now.kept({ historyId: "h1" }))!)).toBe("chat/g1");
  });

  it("leaves a history that already has a conversation here alone", async () => {
    const earlier = await keptEarlier((before) =>
      before.open(document("h1", "the earlier question"), "chat/g1"),
    );

    const now = await machine();
    await now.open(document("h1", "the newer question"));
    expect(await carryOver(earlier, now, { historyId: "h1" }, CONFIG, BRAND)).toBe(false);
    expect(await questions(now, "h1")).toEqual(["the newer question"]);
  });

  it("brings nothing for a history the earlier agent kept nothing for", async () => {
    const earlier = await keptEarlier((before) => before.open(document("h1", "elsewhere")));

    const now = await machine();
    expect(await carryOver(earlier, now, { historyId: "h2" }, CONFIG, BRAND)).toBe(false);
    expect(await now.kept({ historyId: "h2" })).toBeUndefined();
  });
});
