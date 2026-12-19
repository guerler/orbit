import { describe, expect, it, vi } from "vitest";

import { createConfirm } from "./confirm-modal";

function modal(signal?: AbortSignal) {
  const container = document.createElement("div");
  container.innerHTML =
    '<div id="ext-overlay" class="hidden"><div id="ext-title"></div><div id="ext-message"></div>' +
    '<pre id="ext-detail" class="hidden"></pre>' +
    '<button id="ext-accept"></button><button id="ext-deny"></button></div>';
  const respond = vi.fn();
  const note = vi.fn();
  const confirm = createConfirm({ container, respond, note, signal });
  const $ = (id: string) => container.querySelector<HTMLElement>(id)!;
  const open = () => !$("#ext-overlay").classList.contains("hidden");
  return { confirm, respond, note, open, accept: () => $("#ext-accept").click(), $ };
}

describe("the confirmation modal", () => {
  it("is taken down with the page, and leaves Escape to the next one", async () => {
    const mounted = new AbortController();
    const { confirm, open, $ } = modal(mounted.signal);
    const asked = confirm.ask({ title: "Download", message: "Download it?" });
    mounted.abort();
    expect(open()).toBe(false);
    expect(await asked).toBe(false);
    const escape = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    $("#ext-accept").dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(false);
  });

  it("focuses the answer that declines, so a stray Enter does not confirm", () => {
    const { confirm, $ } = modal();
    document.body.appendChild($("#ext-overlay").parentElement!);
    confirm.show("1", { title: "Confirm", message: "Delete history h1" });
    expect(document.activeElement).toBe($("#ext-deny"));
  });

  it("shows a multi-line message as it is laid out, and notes the answer briefly", () => {
    const { confirm, note, accept, $ } = modal();
    confirm.show("1", {
      title: "Approve prop-ab12cd?",
      message: "Tool  volcanoplot\nInput  hda 1",
    });
    expect($("#ext-detail").textContent).toBe("Tool  volcanoplot\nInput  hda 1");
    expect($("#ext-detail").classList.contains("hidden")).toBe(false);
    expect($("#ext-message").classList.contains("hidden")).toBe(true);
    accept();
    expect(note).toHaveBeenCalledWith("Approved.");
  });

  it("takes down a confirmation the agent withdrew, without answering it", () => {
    const { confirm, respond, note, open, accept } = modal();
    confirm.show("1", { title: "Confirm", message: "Delete history h1" });
    confirm.dismiss("1");
    expect(open()).toBe(false);
    accept();
    expect(respond).not.toHaveBeenCalled();
    expect(note).not.toHaveBeenCalled();
  });

  it("keeps a newer confirmation when an older one is withdrawn late", () => {
    const { confirm, respond, open, accept, $ } = modal();
    confirm.show("1", { message: "Delete history h1" });
    accept();
    confirm.show("2", { message: "Delete history h2" });
    confirm.dismiss("1");
    expect(open()).toBe(true);
    expect($("#ext-message").textContent).toBe("Delete history h2");
    accept();
    expect(respond.mock.calls).toEqual([
      ["1", true],
      ["2", true],
    ]);
  });

  it("answers the page's own question, and yields it to the agent's", async () => {
    const { confirm, respond, note, open, accept } = modal();
    const agreed = confirm.ask({ title: "Dictation", message: "Use dictation?" });
    accept();
    expect(await agreed).toBe(true);
    expect(note).not.toHaveBeenCalled();

    const pending = confirm.ask({ title: "Dictation", message: "Use dictation?" });
    confirm.show("3", { message: "Delete history h3" });
    expect(await pending).toBe(false);
    expect(open()).toBe(true);
    accept();
    expect(respond).toHaveBeenCalledWith("3", true);
  });
});
