import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Message } from "@earendil-works/pi-ai";
import { MemoryStorage, type Conversation, type Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import { chats, HELD_NOTE } from "../stores/chats";
import { title } from "../stores/visualizations";
import { Binding, json, text } from "@galaxyproject/orbit-browser/testing";
import { chatStore } from "./fake-chats";
import { olitFlavor } from "./flavor";
import { connectGalaxy } from "@galaxyproject/orbit-browser/testing";
import { artifactsOf, registerArtifactKinds } from "@galaxyproject/orbit-browser/artifacts";
import {
  artifactsIn,
  ChatView,
  context,
  Runtime,
  watchChat,
  type RuntimeConfig,
} from "@galaxyproject/orbit-browser/testing";
import type { SessionDocument } from "@galaxyproject/orbit-browser/agent";
import { usageTotals } from "@galaxyproject/orbit-browser/testing";
import { Headless } from "@galaxyproject/orbit-browser/node";
import type { Python } from "@galaxyproject/orbit-browser/agent";

const ROOT = "http://galaxy.test/";
const LLM = "http://llm.test/v1";
const KEY = "sk-test-secret-value";

/** In-memory Galaxy chats that a second session reads back, plus a model. */
function world() {
  const { rows, answer } = chatStore();
  const requests: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    if (request.url.startsWith(LLM)) {
      requests.push(JSON.parse(await request.text()));
      return text(`answer ${requests.length}`);
    }
    return (
      (await answer(request)) ??
      json(request.url.endsWith("api/version") ? { version_major: "26.1" } : {})
    );
  });
  return { rows, requests, saved: chats.connect(connectGalaxy({ root: ROOT })) };
}

const CHART = { kind: "vega-lite", title: "counts", spec: { mark: "bar" } };
const chart: Message = {
  role: "toolResult",
  toolCallId: "c1",
  toolName: "vega_dataset",
  content: [{ type: "text", text: "charted" }],
  details: { artifacts: [CHART] },
  isError: false,
  timestamp: 0,
};

const python: Python = { run: async () => "", write: async () => {}, read: async () => undefined };
const opened: Runtime[] = [];

const CONFIG = { galaxy_root: ROOT, ai_base_url: LLM, ai_model: "m", ai_api_key: KEY };

// The worker registers the flavor's artifact kinds; here, the test does.
registerArtifactKinds(olitFlavor.artifactKinds ?? []);

/** A browser's storage and conversations, without a brain: what a save keeps is all in them. */
async function machine(
  storage: Storage = new MemoryStorage(),
  config: Partial<RuntimeConfig> = {},
) {
  const runtime = await Runtime.open({
    storage,
    config: { ...CONFIG, ...config },
    brand: olitFlavor.brand,
    extensions: [],
  });
  opened.push(runtime);
  return runtime;
}

/** A turn as the log keeps it: the user's message and the agent's answer. */
async function say(_runtime: Runtime, conversation: Conversation, text: string) {
  await conversation.commit(async (tx) => {
    await tx.appendEntry(conversation.id, {
      kind: "pi.user",
      model: [{ role: "user", content: text, timestamp: 0 }],
    });
    await tx.appendEntry(conversation.id, {
      kind: "pi.assistant",
      model: [
        {
          role: "assistant",
          content: [{ type: "text", text: `answer to ${text}` }],
          provider: "openai",
          model: "m",
          stopReason: "stop",
          timestamp: 0,
        } as unknown as Message,
      ],
    });
  }, context);
}

const sessions: Headless[] = [];

/** A machine running Orbit's brain, for what only a real turn shows: usage and the prompt sent. */
async function running(saved?: { id: string; document: SessionDocument }) {
  const session = await Headless.open(CONFIG, { python, flavor: olitFlavor, saved });
  sessions.push(session);
  return session;
}

const said = (document: SessionDocument) =>
  document.entries.flatMap((e) =>
    (e.model ?? []).flatMap((m) =>
      m.role === "user" && typeof m.content === "string" ? [m.content] : [],
    ),
  );

afterEach(async () => {
  for (const runtime of opened.splice(0)) await runtime.close();
  for (const session of sessions.splice(0)) await session.close();
  vi.unstubAllGlobals();
});

describe("a saved Olit visualization is a restorable conversation", { timeout: 30_000 }, () => {
  it("comes back whole on another machine", async () => {
    const { saved } = world();
    const one = await machine();
    const conversation = await one.create({ historyId: "h1" });
    await say(one, conversation, "run fastqc");
    await conversation.commit(async (tx) => {
      await tx.appendEntry(conversation.id, { kind: "pi.tool-result", model: [chart] });
      (await tx.doc(Binding, conversation.id)).pageId = "abc123";
    }, context);
    const document = await one.export(conversation);
    const id = await saved.save(document);

    const two = await machine();
    const reopened = await two.open((await saved.load(id))!.document, id);
    const bound = await two.harness.snapshot(Binding, reopened.id, context);
    expect(bound).toMatchObject({
      sessionId: document.session.id,
      historyId: "h1",
      pageId: "abc123",
    });
    expect(artifactsOf((await reopened.context(context)).entries)).toEqual([CHART]);
    const messages = (await reopened.context(context)).messages;
    expect(messages.filter((m) => m.role === "user").map((m) => m.content)).toEqual(["run fastqc"]);
    expect(messages.filter((m) => m.role === "assistant")).toHaveLength(1);
  });

  it("comes back across a compaction: the same context, and the earlier chart still placeable", async () => {
    const { saved } = world();
    const one = await machine();
    const conversation = await one.create({ historyId: "h1" });
    await say(one, conversation, "run fastqc");
    await conversation.commit(async (tx) => {
      await tx.appendEntry(conversation.id, { kind: "pi.tool-result", model: [chart] });
    }, context);
    await say(one, conversation, "after the chart");
    // A compaction as pi-durable places one: a summary that starts the context at itself.
    await conversation.commit(async (tx) => {
      await tx.appendEntry(conversation.id, {
        kind: "pi.compaction",
        model: [
          { role: "user", content: "<summary>ran fastqc, charted it</summary>", timestamp: 0 },
        ],
        head: "self",
      });
    }, context);
    const before = await conversation.context(context);
    const id = await saved.save(await one.export(conversation));

    const two = await machine();
    const reopened = await two.open((await saved.load(id))!.document, id);
    const after = await reopened.context(context);
    const roles = (view: typeof before) =>
      view.messages.filter((m) => m.role !== "system").map((m) => m.role);
    expect(roles(after)).toEqual(roles(before));
    expect(after.entries[0].kind).toBe("pi.compaction");
    expect((await artifactsIn(reopened, context)).map((a) => a.title)).toEqual([CHART.title]);
  });

  it("keeps the usage it was saved with when it continues on another machine", async () => {
    const { saved } = world();
    const one = await running();
    await one.turn("first");
    const id = await saved.save(await one.export());
    await sessions.pop()!.close();

    const two = await running({ id, document: (await saved.load(id))!.document });
    await two.turn("second");
    const exported = await two.export();
    // Two real turns, one on each machine.
    expect(exported.session.turn).toBe(2);
    expect(exported.session.usage).toEqual({
      input: 20,
      output: 10,
      cost: null,
    });
  });

  it("continues on the second machine and saves back to the same chat", async () => {
    const { rows, saved } = world();
    const one = await machine();
    const first = await one.create({ historyId: "h1" });
    await say(one, first, "first");
    const id = await saved.save(await one.export(first));

    const two = await machine();
    const continued = await two.open((await saved.load(id))!.document, id);
    await say(two, continued, "second");
    await saved.save(await two.export(continued), id);

    expect(rows.size).toBe(1);
    const stored = (await saved.load(id))!.document;
    expect(stored.session.turn).toBe(2);
    expect(said(stored)).toEqual(["first", "second"]);
  });

  it("restores under the prompt the plugin ships today, not the one it started on", async () => {
    const { requests, saved } = world();
    const one = await running();
    await one.turn("hello");
    const document = await one.export();
    expect(document.entries.some((e) => e.kind === "pi.system")).toBe(false);
    await sessions.pop()!.close();

    const id = await saved.save(document);
    const two = await running({ id, document: (await saved.load(id))!.document });
    await two.turn("again");
    const sent = requests.at(-1)!.messages;
    expect(sent[0].role).toBe("system");
    expect(sent[0].content).toContain("You are an AI assistant helping users work with Galaxy.");
    expect(
      sent.filter(
        (m) =>
          m.role === "system" &&
          m.content.includes("You are an AI assistant helping users work with Galaxy."),
      ),
    ).toHaveLength(1);
  });

  it("carries no credential into Galaxy", async () => {
    world();
    const one = await machine();
    const conversation = await one.create({});
    await say(one, conversation, "a");
    expect(JSON.stringify(await one.export(conversation))).not.toMatch(/apiKey|baseUrl|Bearer|sk-/);
  });

  it("says which build saved it", async () => {
    world();
    const one = await machine();
    const { build } = (await one.export(await one.create({}))).session;
    expect(build?.commit).toBe(process.env.build_commit);
    expect(build?.commit).toMatch(/^[0-9a-f]{7,}(-dirty)?$/);
  });

  it("names a new conversation after itself, so two of them are told apart", async () => {
    world();
    const one = await machine();
    const a = title(await one.export(await one.create({})));
    const b = title(await one.export(await one.create({})));
    expect(a).toMatch(/^Conversation \([0-9a-f]{8}\)$/);
    expect(a).not.toEqual(b);
  });

  it("continues a chat without a session and saves it as a new chat", async () => {
    const { rows, requests, saved } = world();
    rows.set("g1", {
      agent_type: "tool_recommendation",
      messages: [{ query: "Which aligner for RNA-seq?", response: "HISAT2 or STAR." }],
      document: null,
    });
    const opened = (await saved.load("g1"))!;
    expect(opened.held).toEqual({ note: HELD_NOTE });

    const one = await running({ id: "g1", document: { ...opened.document, history_id: "h1" } });
    await one.turn("And for counting?");
    const sent = requests.at(-1)!.messages;
    const turns = sent.filter((m) => m.role !== "system" && typeof m.content === "string");
    expect(turns.map((m) => [m.role, m.content])).toEqual([
      ["user", "Which aligner for RNA-seq?"],
      ["assistant", "HISAT2 or STAR."],
      ["user", "And for counting?"],
    ]);

    const id = await saved.save(await one.export(), "g1");
    expect(id).not.toBe("g1");
    expect(rows.get("g1")!.document).toBeNull();
    expect(rows.get(id)!.messages.map((turn) => turn.query)).toEqual([
      "Which aligner for RNA-seq?",
      "And for counting?",
    ]);
  });
});

describe("a new conversation", () => {
  it("starts afresh without touching one already saved, and the history continues it", async () => {
    const { rows, saved } = world();
    const one = await machine();
    const first = await one.create({ historyId: "h1" });
    await say(one, first, "first conversation");
    const document = await one.export(first);
    const id = await saved.save(document);

    const second = await one.create({ historyId: "h1" });
    const fresh = await one.export(second);
    expect(fresh.session.id).not.toBe(document.session.id);
    expect((await saved.load(id))!.document.session.id).toBe(document.session.id);
    expect(rows.size).toBe(1);
    expect((await one.continuing({ historyId: "h1" })).id).toBe(second.id);
  });
});

describe("local continuity", () => {
  it("continues the history's conversation after a reload, under the same identity", async () => {
    world();
    const file = join(mkdtempSync(join(tmpdir(), "olit-saved-")), "olit.sqlite3");
    const before = await machine(await openNodeSqliteStorage(file));
    const conversation = await before.create({ historyId: "h1" });
    await say(before, conversation, "a");
    const id = (await before.export(conversation)).session.id;
    await before.close();
    opened.splice(opened.indexOf(before), 1);

    const after = await machine(await openNodeSqliteStorage(file));
    const continued = await after.continuing({ historyId: "h1" });
    expect(continued.id).toBe(conversation.id);
    expect((await after.export(continued)).session.id).toBe(id);
  });

  it("continues a history's conversation on the dataset it is opened on this time", async () => {
    world();
    const one = await machine();
    const conversation = await one.create({ historyId: "h1", datasetId: "d1" });
    const continued = await one.continuing({ historyId: "h1", datasetId: "d2" });
    expect(continued.id).toBe(conversation.id);
    const bound = await one.harness.snapshot(Binding, continued.id, context);
    expect(bound).toMatchObject({ historyId: "h1", datasetId: "d2" });
  });

  it("opens a saved conversation as saved, not with turns the browser added since", async () => {
    const { saved } = world();
    const one = await machine();
    const conversation = await one.create({ historyId: "h1" });
    await say(one, conversation, "saved state");
    const document = await one.export(conversation);
    const id = await saved.save(document);
    await one.saved(conversation, id, document);
    await say(one, conversation, "unsaved local turn");

    const reopened = await one.open((await saved.load(id))!.document, id);
    expect(reopened.id).not.toBe(conversation.id);
    expect(said(await one.export(reopened))).toEqual(["saved state"]);
  });

  it("reopens the same conversation when nothing happened since the save", async () => {
    const { saved } = world();
    const one = await machine();
    const conversation = await one.create({ historyId: "h1" });
    await say(one, conversation, "saved state");
    const document = await one.export(conversation);
    const id = await saved.save(document);
    await one.saved(conversation, id, document);

    expect((await one.open((await saved.load(id))!.document, id)).id).toBe(conversation.id);
  });

  it("marks a save as the conversation stood when exported, not after a turn that came since", async () => {
    const { saved } = world();
    const one = await machine();
    const conversation = await one.create({ historyId: "h1" });
    await say(one, conversation, "saved state");
    const document = await one.export(conversation);
    await say(one, conversation, "turn during the save");
    const id = await saved.save(document);
    await one.saved(conversation, id, document);

    const reopened = await one.open((await saved.load(id))!.document, id);
    expect(reopened.id).not.toBe(conversation.id);
    expect(said(await one.export(reopened))).toEqual(["saved state"]);
  });

  it("says which save holds a conversation the browser kept", async () => {
    const { saved } = world();
    const one = await machine();
    const conversation = await one.create({ historyId: "h1" });
    expect(await one.savedAs(conversation)).toBeUndefined();
    await say(one, conversation, "saved state");
    const document = await one.export(conversation);
    const id = await saved.save(document);
    await one.saved(conversation, `chat/${id}`, document);
    const kept = (await one.kept({ historyId: "h1" }))!;
    expect(await one.savedAs(kept)).toBe(`chat/${id}`);
  });
});

describe("artifacts across a compaction", () => {
  const made = (id: number, title: string) =>
    ({
      id,
      kind: "pi.tool-result",
      model: [
        {
          role: "toolResult",
          details: { artifacts: [{ kind: "vega-lite", title, spec: {} }] },
        },
      ],
    }) as unknown as import("@earendil-works/pi-durable").EntryRecord;

  it("keeps a chart placeable after the turns that made it were summarized", async () => {
    // Newest first, two pages, as pi-durable hands a conversation's whole history back.
    const pages = [
      { items: [made(4, "After")], next: { page: 2 } },
      { items: [made(2, "Before")] },
    ];
    const conversation = {
      entries: async (_q: unknown, _limit: number, cursor: unknown) => pages[cursor ? 1 : 0],
    };
    const titles = (await artifactsIn(conversation as never, context)).map((a) => a.title);
    expect(titles).toEqual(["Before", "After"]);
  });
});

describe("a compacted conversation, as the page draws it", () => {
  /** What the page shows, in order: the user's messages, the replies and the notices. */
  function page() {
    const shown: string[] = [];
    const charts: string[][] = [];
    const ignore = () => {};
    const chat = {
      addUserMessage: (text: string) => shown.push(`user: ${text}`),
      appendDelta: (text: string) => shown.push(`reply: ${text}`),
      addToolCard: ignore,
      updateToolCard: ignore,
      startAssistantMessage: ignore,
      finishAssistantMessage: ignore,
      hideThinking: ignore,
      showThinking: ignore,
      clear: () => shown.splice(0),
    };
    const hooks = {
      info: (text: string) => shown.push(`info: ${text}`),
      artifacts: (made: Array<{ title: string }>, all: boolean) =>
        charts.push(...(all ? [made.map((a) => a.title)] : [])),
      busy: ignore,
      ended: ignore,
      usage: ignore,
      retry: ignore,
      retried: ignore,
      failed: ignore,
      wrote: ignore,
    };
    return { shown, charts, view: new ChatView(chat, hooks) };
  }

  const NOTICE = "info: Summarized the earlier conversation to make room.";

  /** Three turns, a chart in the first, and a compaction that lands before the third. */
  async function compacted(runtime: Runtime) {
    const conversation = await runtime.create({ historyId: "h1" });
    await say(runtime, conversation, "first");
    await conversation.commit(async (tx) => {
      await tx.appendEntry(conversation.id, { kind: "pi.tool-result", model: [chart] });
    }, context);
    await say(runtime, conversation, "second");
    await runtime.harness.waitForTask(await conversation.compact(undefined, context), context);
    await say(runtime, conversation, "third");
    const view = await conversation.context(context);
    expect(view.entries[0].kind).toBe("pi.compaction");
    expect(artifactsOf(view.entries)).toEqual([]);
    return conversation;
  }

  /** The page as an attach draws it: the snapshot a watch opens with. */
  async function attached(runtime: Runtime, conversation: Conversation) {
    const stream = await watchChat(runtime.harness, conversation, context);
    stream.stop();
    const drawn = page();
    drawn.view.apply([stream.snapshot]);
    return drawn;
  }

  // `say` writes each turn into the log; only the compaction's summary comes from the model.
  const WHOLE = [
    "user: first",
    "reply: answer to first",
    "user: second",
    "reply: answer to second",
    NOTICE,
    "user: third",
    "reply: answer to third",
  ];

  it("shows every turn after a reload, the summary notice where the compaction landed", async () => {
    world();
    const file = join(mkdtempSync(join(tmpdir(), "olit-compacted-")), "olit.sqlite3");
    const one = await machine(await openNodeSqliteStorage(file), { ai_keep_recent_tokens: 1 });
    const conversation = await compacted(one);
    await one.close();
    opened.splice(opened.indexOf(one), 1);

    const two = await machine(await openNodeSqliteStorage(file), { ai_keep_recent_tokens: 1 });
    const reopened = (await two.harness.conversation(conversation.id, context))!;
    const { shown, charts } = await attached(two, reopened);
    expect(shown).toEqual(WHOLE);
    expect(charts).toEqual([[CHART.title]]);
  });

  it("shows every turn of a saved session opened on another machine", async () => {
    const { saved } = world();
    const one = await machine(new MemoryStorage(), { ai_keep_recent_tokens: 1 });
    const id = await saved.save(await one.export(await compacted(one)));

    const two = await machine();
    const reopened = await two.open((await saved.load(id))!.document, id);
    const { shown, charts } = await attached(two, reopened);
    expect(shown).toEqual(WHOLE);
    expect(charts).toEqual([[CHART.title]]);
  });

  it("redraws every turn when the page attaches again", async () => {
    world();
    const runtime = await machine(new MemoryStorage(), { ai_keep_recent_tokens: 1 });
    const conversation = await compacted(runtime);
    const drawn = await attached(runtime, conversation);
    const stream = await watchChat(runtime.harness, conversation, context);
    stream.stop();
    drawn.view.apply([stream.snapshot]);
    expect(drawn.shown).toEqual(WHOLE);
    expect(drawn.charts.at(-1)).toEqual([CHART.title]);
  });

  it("draws no entry committed after the snapshot, which the next batches bring", async () => {
    world();
    const runtime = await machine(new MemoryStorage(), { ai_keep_recent_tokens: 1 });
    const conversation = await compacted(runtime);
    const stream = await watchChat(runtime.harness, conversation, context);
    stream.stop();
    await say(runtime, conversation, "fourth");
    const drawn = page();
    drawn.view.apply([stream.snapshot]);
    expect(drawn.shown).toEqual(WHOLE);
  });
});

describe("usage, as the page shows it and a saved session keeps it", () => {
  it("reports no cost, rather than zero, when no model reported one", () => {
    expect(usageTotals([{ input: 10, output: 2 }])).toEqual({ input: 10, output: 2, cost: null });
    expect(usageTotals([{ input: 1, output: 1, cost: { total: 0.5 } }]).cost).toBe(0.5);
  });
});
