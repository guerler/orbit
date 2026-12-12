import { describe, expect, it } from "vitest";
import { DEFAULT_BRAND, followUpMark } from "../agent/brand";
import { EMPTY_REPLY } from "../agent/markers";
import { SCHEMA, type SessionDocument } from "../agent/saved";
import { conversationMarkdown, markdownName } from "./markdown";

const document = (title: string): SessionDocument =>
  ({
    olit_session: SCHEMA,
    session: {
      id: "0123abcd-0000-0000-0000-000000000000",
      title,
      createdAt: "2026-11-27T20:00:00Z",
      updatedAt: "2026-11-27T20:00:00Z",
      turn: 1,
      models: [],
      usage: { input: 0, output: 0, cost: null },
    },
    entries: [
      { kind: "pi.user", model: [{ role: "user", content: "Draw the flow", timestamp: 0 }] },
      {
        kind: "pi.user",
        model: [{ role: "user", content: `${followUpMark(DEFAULT_BRAND)} {"jobs": []}` }],
      },
      { kind: "pi.user", model: [{ role: "user", content: EMPTY_REPLY }] },
      {
        kind: "pi.assistant",
        model: [{ role: "assistant", content: [{ type: "text", text: "Here it is." }] }],
      },
      {
        kind: "pi.tool",
        model: [
          {
            role: "toolResult",
            toolName: "make_artifact",
            content: [{ type: "text", text: "made" }],
            details: {
              artifacts: [{ kind: "mermaid", title: "Flow", diagram: "graph LR; a-->b" }],
            },
          },
        ],
      },
      {
        kind: "pi.tool",
        model: [
          {
            role: "toolResult",
            toolName: "finish",
            isError: false,
            content: [{ type: "text", text: "Done." }],
          },
        ],
      },
      { kind: "pi.user", model: [{ role: "user", content: "And the counts?", timestamp: 0 }] },
      {
        kind: "pi.assistant",
        model: [{ role: "assistant", content: [{ type: "text", text: "Two." }] }],
      },
    ],
  }) as unknown as SessionDocument;

describe("a conversation as Markdown", () => {
  it("has each question and its response in order, and none of the agent's own prompts", () => {
    expect(conversationMarkdown(document("Read counts"), DEFAULT_BRAND)).toBe(
      [
        "# Read counts",
        "## Question\n\nDraw the flow",
        "## Response",
        "Here it is.",
        "### Flow\n\n```json\n" +
          JSON.stringify({ kind: "mermaid", title: "Flow", diagram: "graph LR; a-->b" }, null, 2) +
          "\n```",
        "Done.",
        "## Question\n\nAnd the counts?",
        "## Response",
        "Two.",
      ].join("\n\n") + "\n",
    );
  });

  it("is named after the conversation", () => {
    expect(markdownName(document("Read counts: run 2"))).toBe("read-counts-run-2.md");
    expect(markdownName(document(""))).toBe("conversation-0123abcd.md");
  });
});
