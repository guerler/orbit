import { loader as vegaLoader } from "vega";
import embed from "vega-embed";
import { formatValue } from "vega-tooltip";

/** The one thing a chart may load: a dataset's display route, under Galaxy's root on this origin. */
export function loadable(uri: string, root = "/"): boolean {
  try {
    const url = new URL(uri, document.baseURI);
    return (
      url.origin === new URL(document.baseURI).origin &&
      url.pathname.startsWith(root) &&
      /^api\/datasets\/[^/]+\/display$/.test(url.pathname.slice(root.length))
    );
  } catch {
    return false;
  }
}

/**
 * A spec comes from the model or from a restored session, and neither is trusted: data, images
 * and links are confined to dataset displays, so a chart cannot read another Galaxy API with the
 * user's session or carry values to another host.
 */
function confinedLoader(root: string) {
  // Over http, against the page's base, whichever build of vega is running. Galaxy mounts the page
  // in a frame whose location is about:blank; its base is still Galaxy's.
  const base = vegaLoader({ mode: "http", baseURL: new URL(document.baseURI).origin });
  return {
    ...base,
    async sanitize(uri: string, options: Parameters<typeof base.sanitize>[1]) {
      if (!loadable(uri, root)) {
        throw new Error(`a chart may only load a dataset's display, not ${uri}`);
      }
      return base.sanitize(uri, options);
    },
  };
}

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHtml(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (c) => ESCAPES[c]);
}

function formatTooltip(value: unknown, _sanitize: unknown, maxDepth: number): string {
  let shown = value;
  if (value && typeof value === "object" && !Array.isArray(value) && "image" in value) {
    const { image: _, ...rest } = value as Record<string, unknown>;
    shown = rest;
  }
  return formatValue(shown, escapeHtml, maxDepth, "");
}

/** Render a Vega or Vega-Lite spec into a container element. */
export async function renderVega(container: HTMLElement, spec: unknown, root = "/"): Promise<void> {
  const { usermeta: _, ...confined } = spec as Record<string, unknown>;
  try {
    await embed(container, { ...confined, width: "container", height: "container" } as any, {
      renderer: "svg",
      // View Source and View Compiled write the spec unescaped into a window on this origin; Open in
      // Vega Editor would post it, and the dataset url in it, to another host.
      actions: { export: true, source: false, compiled: false, editor: false },
      loader: confinedLoader(root) as any,
      tooltip: { formatTooltip },
      // Expressions are interpreted rather than compiled into functions.
      ast: true,
    });
  } catch (e) {
    container.textContent = `Could not render chart: ${e}`;
  }
}
