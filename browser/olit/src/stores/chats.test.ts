import { afterEach, describe, expect, it, vi } from "vitest";
import { chatStore } from "../agent/fake-chats";
import { connectGalaxy, EMPTY_REPLY, followUpMark } from "@galaxyproject/orbit-browser/testing";
import { SCHEMA, type SessionDocument } from "@galaxyproject/orbit-browser/agent";
import { OLIT_BRAND } from "../brand";
import { AGENT_TYPE, chats, HELD_NOTE, heldSession, OTHER_VERSION_NOTE, turnsOf } from "./chats";

const document = (): SessionDocument => ({
  olit_session: SCHEMA,
  session: {
    id: "0123abcd-0000-0000-0000-000000000000",
    title: "",
    createdAt: "2026-10-06T00:00:00Z",
    updatedAt: "2026-10-06T00:00:00Z",
    turn: 1,
    models: [],
    usage: { input: 0, output: 0, cost: null },
  },
  entries: [
    { kind: "pi.user", model: [{ role: "user", content: "a", timestamp: 0 }] },
    {
      kind: "pi.assistant",
      model: [{ role: "assistant", content: [{ type: "text", text: "b" }] }],
    } as unknown as SessionDocument["entries"][number],
  ],
});

/** Fake Galaxy with in-memory chats. */
function fakeGalaxy() {
  const { rows, answer } = chatStore();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (request: Request) => (await answer(request))!),
  );
  return { rows, saved: chats.connect(connectGalaxy({ root: "http://galaxy/" })) };
}

describe("a saved Olit chat", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is saved with Olit's agent type, its turns and the whole session", async () => {
    const { rows, saved } = fakeGalaxy();
    const id = await saved.save(document());
    expect(rows.get(id)).toEqual({
      agent_type: AGENT_TYPE,
      messages: [{ query: "a", response: "b" }],
      document: document(),
    });
  });

  it("reads back what was saved", async () => {
    const { saved } = fakeGalaxy();
    const id = await saved.save(document());
    expect(await saved.load(id)).toEqual({ document: document() });
  });

  it("replaces the chat it was opened from", async () => {
    const { rows, saved } = fakeGalaxy();
    const id = await saved.save(document());
    expect(await saved.save(document(), id)).toBe(id);
    expect(rows.size).toBe(1);
  });

  it("is saved as a new chat when it has no session or is gone", async () => {
    const { rows, saved } = fakeGalaxy();
    rows.set("g1", {
      agent_type: "router",
      messages: [{ query: "q", response: "r" }],
      document: null,
    });
    const added = await saved.save(document(), "g1");
    expect(added).not.toBe("g1");
    expect(rows.get("g1")!.document).toBeNull();
    expect(await saved.save(document(), "gone")).not.toBe("gone");
  });

  it("is not saved as a new chat once the page that saves it has ended", async () => {
    const { rows, saved } = fakeGalaxy();
    const ended = new AbortController();
    ended.abort();
    await expect(saved.save(document(), "gone", ended.signal)).rejects.toThrow();
    expect(rows.size).toBe(0);
  });

  it("opens a chat without a session from its questions and answers", async () => {
    const { rows, saved } = fakeGalaxy();
    rows.set("g1", {
      agent_type: "router",
      messages: [{ query: "q", response: "r" }],
      document: null,
    });
    const opened = (await saved.load("g1"))!;
    expect(opened.held).toEqual({ note: HELD_NOTE });
    expect(turnsOf(opened.document.entries)).toEqual([{ query: "q", response: "r" }]);
  });

  it("opens a chat saved by another version from its questions and answers", async () => {
    const { rows, saved } = fakeGalaxy();
    rows.set("o1", {
      agent_type: AGENT_TYPE,
      messages: [{ query: "q", response: "r" }],
      document: { ...document(), olit_session: SCHEMA + 1 },
    });
    const opened = (await saved.load("o1"))!;
    expect(opened.held).toEqual({ note: OTHER_VERSION_NOTE });
    expect(turnsOf(opened.document.entries)).toEqual([{ query: "q", response: "r" }]);
    const added = await saved.save(opened.document, "o1");
    expect(added).not.toBe("o1");
    expect((rows.get("o1")!.document as SessionDocument).olit_session).toBe(SCHEMA + 1);
  });

  it("opens a malformed session from its questions and answers, and keeps it", async () => {
    const { rows, saved } = fakeGalaxy();
    for (const broken of [
      { ...document(), entries: [{ kind: "pi.user", model: [null] }] },
      { ...document(), session: { ...document().session, usage: undefined } },
      { ...document(), history_id: 7 },
    ]) {
      rows.set("m1", {
        agent_type: AGENT_TYPE,
        messages: [{ query: "q", response: "r" }],
        document: broken,
      });
      const opened = (await saved.load("m1"))!;
      expect(opened.held).toEqual({ note: OTHER_VERSION_NOTE });
      expect(await saved.save(opened.document, "m1")).not.toBe("m1");
    }
  });

  it("returns null for a document that is not a session", async () => {
    const { rows, saved } = fakeGalaxy();
    rows.set("x1", { agent_type: "other", messages: [], document: { settings: {} } });
    expect(await saved.load("x1")).toBeNull();
  });

  it("refuses to save before the first question", async () => {
    const { saved } = fakeGalaxy();
    await expect(saved.save({ ...document(), entries: [] })).rejects.toThrow(/nothing to save/);
  });

  it("surfaces a failed save instead of pretending it worked", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("boom", { status: 500 })),
    );
    await expect(
      chats.connect(connectGalaxy({ root: "http://galaxy/" })).save(document()),
    ).rejects.toThrow(/500/);
  });
});

describe("turnsOf", () => {
  it("pairs each question with the last answer before the next question", () => {
    const entries = [
      { kind: "pi.user", model: [{ role: "user", content: "plot it" }] },
      {
        kind: "pi.assistant",
        model: [{ role: "assistant", content: [{ type: "text", text: "On it." }] }],
      },
      {
        kind: "pi.tool-result",
        model: [{ role: "toolResult", content: [{ type: "text", text: "ok" }] }],
      },
      {
        kind: "pi.assistant",
        model: [{ role: "assistant", content: [{ type: "text", text: "Done." }] }],
      },
      { kind: "pi.user", model: [{ role: "user", content: "thanks" }] },
    ] as unknown as SessionDocument["entries"];
    expect(turnsOf(entries)).toEqual([
      { query: "plot it", response: "Done." },
      { query: "thanks", response: "" },
    ]);
  });

  it("takes the answer given through finish, and leaves out the agent's own prompts", () => {
    const entries = [
      { kind: "pi.user", model: [{ role: "user", content: "How many reads?" }] },
      {
        kind: "pi.assistant",
        model: [{ role: "assistant", content: [{ type: "text", text: "Let me check." }] }],
      },
      {
        kind: "pi.tool-result",
        model: [
          {
            role: "toolResult",
            toolName: "finish",
            isError: false,
            content: [{ type: "text", text: "There are 42 reads." }],
          },
        ],
      },
      {
        kind: "pi.user",
        model: [{ role: "user", content: `${followUpMark(OLIT_BRAND)} {"jobs": []}` }],
      },
      { kind: "pi.user", model: [{ role: "user", content: EMPTY_REPLY }] },
    ] as unknown as SessionDocument["entries"];
    expect(turnsOf(entries)).toEqual([
      { query: "How many reads?", response: "There are 42 reads." },
    ]);
  });
});

describe("heldSession", () => {
  it("creates a session Olit can open from the questions and answers", () => {
    const held = heldSession([
      { role: "user", content: "q", timestamp: "2026-10-01T10:00:00" },
      { role: "assistant", content: "r", agent_type: "router", timestamp: "2026-10-01T10:00:00" },
    ]);
    expect(held.olit_session).toBe(SCHEMA);
    expect(held.session.turn).toBe(1);
    expect(held.entries.map((e) => e.kind)).toEqual(["pi.user", "pi.assistant"]);
    expect(held.entries[1]!.model![0]).toMatchObject({ provider: "galaxy-ai", model: "router" });
  });
});
