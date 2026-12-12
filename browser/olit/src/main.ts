/** Olit: Orbit's browser shell as a Galaxy visualization plugin, or as Galaxy's AI chat. */
import { CHAT_VIEW, hostSearch, parseIncoming, VISUALIZATION_VIEW, type View } from "./incoming";
import { isDev } from "./launch";
import { chatMode } from "./modes/chat";
import type { OlitMode } from "./modes/mode";
import { visualizationMode } from "./modes/visualization";

const MODES: Record<View, OlitMode> = {
  [VISUALIZATION_VIEW]: visualizationMode,
  [CHAT_VIEW]: chatMode,
};

/** Dev-only: synthesize data-incoming from the plugin XML (no framework host). */
async function seedDevIncoming(container: HTMLElement): Promise<void> {
  const { parseXML } = await import("galaxy-charts-xml-parser");
  const pageUrl = new URL(window.location.href);
  container.dataset.incoming = JSON.stringify({
    root: "/",
    visualization_id: pageUrl.searchParams.get("visualization_id") || undefined,
    visualization_config: {
      dataset_id: pageUrl.searchParams.get("dataset_id") || undefined,
      settings: {},
    },
    visualization_plugin: await parseXML("olit.xml"),
  });
}

async function main() {
  const scriptUrl = new URL(import.meta.url);
  const containerId = scriptUrl.searchParams.get("container") || "app";
  const container = document.getElementById(containerId);
  // Mount only on an element that has data-incoming, as Galaxy provides for plugins.
  if (container && (isDev() || container.dataset.incoming !== undefined)) {
    // Spelled out so a build drops the seeding and the XML parser it loads.
    if (import.meta.env.DEV && isDev()) {
      await seedDevIncoming(container);
    }
    const incoming = parseIncoming(container, hostSearch());
    await MODES[incoming.view].mount(container, incoming);
  }
}

/** The hosting Galaxy page's query; its iframe has no src, so it shares Galaxy's origin. */
function hostSearch(): string {
  try {
    return window.parent === window ? "" : window.parent.location.search;
  } catch {
    return "";
  }

async function main() {
  const scriptUrl = new URL(import.meta.url);
  const containerId = scriptUrl.searchParams.get("container") || "app";
  const container = document.getElementById(containerId)!;

  // Spelled out so a build drops the seeding and the XML parser it loads.
  if (import.meta.env.DEV && isDev()) {
    await seedDevIncoming(container);
  }

  private end() {
    this.ended?.abort();
    this.ended = undefined;
    this.sized?.disconnect();
    this.shadowRoot?.replaceChildren();
    this.scrolled.clear();
    this.focused = undefined;
  }

  private restore() {
    this.sized?.disconnect();
    this.sized = new ResizeObserver(() => {
      if (this.offsetHeight > 0) {
        this.sized?.disconnect();
        for (const [element, top] of this.scrolled) {
          if (element.isConnected) element.scrollTop = top;
        }
        this.moving = false;
      }
    });
    this.sized.observe(this);
    const unfocused = document.activeElement === document.body || document.activeElement === null;
    if (unfocused && this.focused?.isConnected) this.focused.focus({ preventScroll: true });
  }
}

void main();
