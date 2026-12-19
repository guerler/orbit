// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatPanel } from "../app/src/renderer/chat/chat-panel.js";

function scrollport() {
  const container = document.createElement("div");
  const box = { top: 0, height: 1000 };
  Object.defineProperty(container, "clientHeight", { get: () => 400 });
  Object.defineProperty(container, "scrollHeight", { get: () => box.height });
  Object.defineProperty(container, "scrollTop", {
    get: () => box.top,
    set: (v: number) => (box.top = Math.min(v, box.height - 400)),
  });
  document.body.appendChild(container);
  const panel = new ChatPanel(container);
  const scroll = () => container.dispatchEvent(new Event("scroll"));
  return { panel, box, scroll };
}

beforeEach(() => {
  document.body.innerHTML = "";
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    cb(0);
    return 0;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("chat autoscroll", () => {
  it("keeps following when its own scroll event arrives after more content landed", () => {
    const { panel, box, scroll } = scrollport();
    panel.addInfoMessage("first");
    expect(box.top).toBe(600);
    box.height = 1600;
    scroll();
    panel.addInfoMessage("second");
    expect(box.top).toBe(1200);
  });

  it("stops following once the user scrolls up, and follows again at the bottom", () => {
    const { panel, box, scroll } = scrollport();
    panel.addInfoMessage("first");
    box.top = 200;
    scroll();
    box.height = 1600;
    panel.addInfoMessage("second");
    expect(box.top).toBe(200);
    box.top = 1200;
    scroll();
    panel.addInfoMessage("third");
    box.height = 2000;
    panel.addInfoMessage("fourth");
    expect(box.top).toBe(1600);
  });
});
