// Stands in for the provider and Galaxy; scripted per scenario via /__script.
const http = require("http");
const fs = require("fs");
const path = require("path");
// What Galaxy refuses on a page, in its own words; the brain and the conformance test check the same.
const { pageContentProblem } = require("../../shared/galaxy-page-cells.js");

// The plugin package: its manifest and the static/ Galaxy serves.
const ROOT = path.join(__dirname, "..", "olit");
// Where Galaxy serves a visualization plugin from, and the host page it renders.
const PLUGIN_HREF = "/static/plugins/visualizations/olit/static";
// The history a dataset lives in, as Galaxy reports it on the dataset: drives choose a history
// by the dataset they launch on, `d1` and the dev default living in `h1`.
const historyOf = (datasetId) => (["d1", "__test__"].includes(datasetId) ? "h1" : `h-${datasetId}`);
// A plugin the artifact pane mounts, declaring its own entry point as Galaxy's plugin API does.
const NGL_HREF = "/static/plugins/visualizations/ngl/static";
const NGL = {
    name: "ngl",
    href: NGL_HREF,
    entry_point: { attr: { src: "dist/viewer.js", type: "module" } },
    settings: [{ name: "mode", type: "text" }],
    tracks: [],
};
// Shows what it was handed, so a drive can read the config the pane mounted it with.
const NGL_MODULE = [
    "const app = document.getElementById('app');",
    "const incoming = JSON.parse(app.dataset.incoming);",
    "app.textContent = 'ngl mounted ' + JSON.stringify(incoming.visualization_config);",
].join("\n");
const HOST_PAGE = "/plugins/visualizations/olit";
const TYPES = {
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".css": "text/css",
    ".html": "text/html",
    ".json": "application/json",
    ".wasm": "application/wasm",
    ".map": "application/json",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".md": "text/markdown",
};

let script = "confirm";     // confirm | slow | slow-once | compact | ratelimit | plan | plan-after-graph | notebook
// Saved visualizations as Galaxy keeps them: each a type, a title and its latest revision's config.
const visualizations = new Map();
const visualizationWrites = [];
// Saved chats: turns and the session document, or null for a chat saved without one.
const chats = new Map();
const chatWrites = [];
// One tool run's job, as Galaxy reports it; a drive finishes it through /__job.
let jobState = "queued";
// Pages as Galaxy keeps them: a page may be attached to a history (a history notebook) and listed by it.
const pages = new Map();
let bootDelay = 0;          // ms the agent's user lookup waits, so a drive can act while Olit boots
let galaxyUp = true;        // /api/version answers, which is what the agent probes for reachability
let rateLimited = 0;
let calls = 0;
let currentHistory = "h1";
let chatSerial = 1;
const MAX_CHAT_SIZE = 16 * 1024 * 1024;
const seen = [];            // every Galaxy request the agent actually made
const cookies = [];         // each Galaxy request's URL and the session cookie it carried
const prompts = [];         // what the agent sent us, so compaction can be checked

// A request's JSON body, or undefined when it is not JSON, which Galaxy refuses rather than reads.
const readJson = (req) =>
    new Promise((resolve) => {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
            try {
                resolve(raw ? JSON.parse(raw) : {});
            } catch {
                resolve(undefined);
            }
        });
    });

function json(res, code, body) {
    const text = JSON.stringify(body);
    res.writeHead(code, {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "*",
        "Access-Control-Allow-Methods": "*",
    });
    res.end(text);
}

// A completion as the server-sent events a streaming request reads.
function sse(res, completion) {
    const { message: m, finish_reason } = completion.choices[0];
    const chunks = [];
    if (m.content) chunks.push({ choices: [{ index: 0, delta: { content: m.content } }] });
    (m.tool_calls || []).forEach((call, index) => chunks.push({ choices: [{ index: 0, delta: { tool_calls: [{ index, ...call }] } }] }));
    chunks.push({ choices: [{ index: 0, delta: {}, finish_reason }], usage: completion.usage });
    res.writeHead(200, { "Content-Type": "text/event-stream", "Access-Control-Allow-Origin": "*" });
    res.end(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n");
}

// A realistic `usage` is what lets the compaction scenario trigger.
const message = (content, tool_calls, promptTokens = 50000) => ({
    choices: [{ finish_reason: tool_calls ? "tool_calls" : "stop", message: { role: "assistant", content, tool_calls } }],
    usage: { prompt_tokens: promptTokens, completion_tokens: 20, total_tokens: promptTokens + 20 },
});

const deleteHistory = [{
    id: "call_1",
    type: "function",
    function: { name: "update_history", arguments: JSON.stringify({ history_id: "h1", deleted: true }) },
}];

// Top-level await plus a cross-origin pyfetch: the two things a sync exec could not do.
const RUN_PYTHON_CODE = [
    "import asyncio",
    "await asyncio.sleep(0)",
    "r = await pyfetch('http://127.0.0.1:8099/__seen')",
    "body = await r.string()",
    "f\"awaited:{r.status}:{'calls' in body}\"",
].join("\n");

// What run_python can reach from its realm. Every request it makes is tagged, so the stub can
// say whether Galaxy's session cookie came with it.
const ISOLATION_PROBE = [
    "import js, json",
    "out = {'origin': str(js.self.origin)}",
    "r = await pyfetch('http://127.0.0.1:8099/__public?from=python')",
    "out['cors'] = r.status",
    "for creds in ('same-origin', 'include'):",
    "    try:",
    "        r = await pyfetch(f'http://127.0.0.1:8099/api/users/current?from=python&credentials={creds}', credentials=creds)",
    "        out[creds] = await r.string()",
    "    except Exception:",
    "        out[creds] = 'unreadable'",
    "try:",
    "    await pyfetch('http://127.0.0.1:8099/api/histories?from=python&credentials=post', method='POST', credentials='include', body='{}', headers={'content-type': 'text/plain'})",
    "except Exception:",
    "    pass",
    "try:",
    "    js.EventSource.new('http://127.0.0.1:8099/api/users/current?from=python&credentials=eventsource')",
    "    out['eventsource'] = 'open'",
    "except Exception:",
    "    out['eventsource'] = 'refused'",
    "try:",
    "    js.indexedDB.open('olit')",
    "    out['storage'] = 'open'",
    "except Exception:",
    "    out['storage'] = 'blocked'",
    "out['canary'] = bool(getattr(js.self, '__olitCanary', False))",
    "names = js.Object.getOwnPropertyNames(js.self).to_py()",
    "out['key'] = any('sk-e2e-canary' in str(getattr(js.self, n, '')) for n in names if n != 'out')",
    "'probe:' + json.dumps(out)",
].join("\n");

const runIsolationProbe = [{
    id: "call_1",
    type: "function",
    function: { name: "run_python", arguments: JSON.stringify({ code: ISOLATION_PROBE }) },
}];

const runForever = [{
    id: "call_1",
    type: "function",
    function: { name: "run_python", arguments: JSON.stringify({ code: "while True: pass" }) },
}];

const runPython = [{
    id: "call_1",
    type: "function",
    function: { name: "run_python", arguments: JSON.stringify({ code: RUN_PYTHON_CODE }) },
}];

// A spread of the operations galaxy-ops runs instead of a handler here: a paginated read, two
// that shape their answer from a tool's schema, one that pages a list Galaxy will not page,
// and a write. Kept small enough that the turn fits the drive's context budget uncompacted.
const delegatedOps = [
    { id: "call_1", type: "function", function: { name: "get_histories", arguments: JSON.stringify({ limit: 2 }) } },
    { id: "call_2", type: "function", function: { name: "get_tool_run_examples", arguments: JSON.stringify({ tool_id: "cat1" }) } },
    { id: "call_3", type: "function", function: { name: "get_tool_input_template", arguments: JSON.stringify({ tool_id: "cat1" }) } },
    { id: "call_4", type: "function", function: { name: "get_tool_panel", arguments: JSON.stringify({ limit: 3 }) } },
    { id: "call_5", type: "function", function: { name: "create_history", arguments: JSON.stringify({ history_name: "olit e2e ops" }) } },
];

// An operation that fails here: the stub answers history contents with a history, not a list.
const runAnOperation = [{
    id: "call_1",
    type: "function",
    function: { name: "build_collection", arguments: JSON.stringify({ history_id: "__test__" }) },
}];

const createVisualization = [{
    id: "call_1",
    type: "function",
    function: {
        name: "show_visualization",
        arguments: JSON.stringify({ dataset_id: "d1", visualization: "ngl", settings: { mode: "cartoon" } }),
    },
}];

// Two turns, two differently titled artifacts, so a drive can tell which one the pane shows.
const showTitled = (title) => [{
    id: "call_1",
    type: "function",
    function: {
        name: "show_visualization",
        arguments: JSON.stringify({ dataset_id: "d1", visualization: "ngl", title }),
    },
}];

// Galaxy parses olit.xml server-side and hands the specs back through data-incoming;
// reading the file keeps the harness on the same prompt the deployment would serve.
function pluginSpecs() {
    const xml = fs.readFileSync(path.join(ROOT, "public", "olit.xml"), "utf8");
    const found = xml.match(/<ai_prompt>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/ai_prompt>/);
    return { ai_prompt: found ? found[1].trim() : "" };
}

// The shape VisualizationFrame reads from /api/plugins/<name> to build data-incoming.
/** The `<entry_point>` attributes olit.xml declares, as Galaxy's plugin API returns them. */
function entryPoint() {
    const xml = fs.readFileSync(path.join(ROOT, "public", "olit.xml"), "utf8");
    const tag = xml.match(/<entry_point\b([^>]*)\/?>/)[1];
    return Object.fromEntries([...tag.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
}

function pluginDict() {
    return {
        name: "olit",
        html: "Orbit Lite",
        embeddable: true,
        href: PLUGIN_HREF,
        entry_point: { attr: entryPoint() },
        specs: pluginSpecs(),
        settings: [],
    };
}

function serveStatic(res, rel) {
    const file = path.join(ROOT, "static", rel);
    if (!file.startsWith(path.join(ROOT, "static")) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        return res.end("not found");
    }
    // No CORS headers: Galaxy sends none on static files.
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
    return res.end(fs.readFileSync(file));
}

const escapeAttr = (text) =>
    text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// What VisualizationFrame.vue builds in the browser, rendered here instead: the same
// data-incoming, the same plugin href, so a built app resolves Pyodide the way it does
// in a deployment rather than from the dev server. VisualizationDisplay.vue hands a plugin
// opened on a dataset `{ dataset_id }` and nothing else: no history, and a title only for a
// saved visualization. With `view=chat`, the plugin is mounted as the chat with `{ view: "chat" }`
// plus `exchange_id` or `question`.
function hostPage(url) {
    const params = new URL(url, "http://127.0.0.1:8099").searchParams;
    const datasetId = params.get("dataset_id");
    const exchangeId = params.get("exchange_id");
    const question = params.get("question");
    const asChat = params.get("view") === "chat";
    // A saved one opens on its latest revision's config, with its id for the owner (u1).
    const saved = asChat ? undefined : visualizations.get(params.get("visualization_id"));
    const incoming = {
        root: "http://127.0.0.1:8099/",
        visualization_config: asChat
            ? {
                  ...(datasetId ? { dataset_id: datasetId } : {}),
                  view: "chat",
                  ...(exchangeId ? { exchange_id: exchangeId } : {}),
                  ...(question ? { question } : {}),
              }
            : saved
              ? saved.latest_revision.config
              : datasetId
                ? { dataset_id: datasetId }
                : {},
        visualization_plugin: pluginDict(),
        // With `incoming_id=0` the id is only in the page's own query.
        ...(saved && params.get("incoming_id") !== "0"
            ? { visualization_id: saved.id, visualization_title: saved.title }
            : {}),
    };
    if (params.get("element")) {
        const mount = [
            "(async () => {",
            "  const plugin = await (await fetch('/api/plugins/olit')).json();",
            "  const attr = plugin.entry_point.attr;",
            "  const record = (window.__element = { reports: [], workers: 0, terminated: 0 });",
            "  const NativeWorker = window.Worker;",
            "  window.Worker = function (...args) {",
            "    const worker = new NativeWorker(...args);",
            "    const terminate = worker.terminate.bind(worker);",
            "    record.workers++;",
            "    worker.terminate = () => { record.terminated++; terminate(); };",
            "    return worker;",
            "  };",
            "  await import(`${plugin.href}/${attr.src}`);",
            // As Galaxy's AiChatBrain does: commands wait for the first report, then each goes at
            // once, inside the report that made the chat ready.
            `  const galaxyAi = (window.__galaxyAi = { mounts: [${JSON.stringify(incoming.visualization_config)}], reports: [], get workers() { return record.workers; } });`,
            "  const queue = [];",
            "  let ready = false, active, unsaved;",
            "  const deliver = () => { const element = document.querySelector(attr.webcomponent); while (ready && element && queue.length) element.dispatchEvent(new CustomEvent('galaxy', { detail: { from: 'galaxy', ...queue.shift() } })); };",
            "  const report = (m) => {",
            "    record.reports.push(m);",
            "    if (!ready) { ready = true; galaxyAi.reports.push({ type: 'ready' }); }",
            "    if (typeof m.visualization_saved === 'boolean' && !m.visualization_saved !== unsaved) { unsaved = !m.visualization_saved; galaxyAi.reports.push({ type: 'unsaved', value: unsaved }); }",
            "    const id = m.visualization_config?.exchange_id;",
            "    if (id !== undefined && id !== active) { active = id; galaxyAi.reports.push({ type: 'active', exchange_id: id }); }",
            "    deliver();",
            "  };",
            "  window.__create = (config) => {",
            "    const element = document.createElement(attr.webcomponent);",
            "    element.style.cssText = 'display:block;height:100%';",
            "    element.setAttribute('data-incoming', JSON.stringify({ root: window.location.origin + '/', visualization_config: config, visualization_plugin: plugin }));",
            "    element.addEventListener('galaxy-visualization', (event) => report(event.detail));",
            "    return element;",
            "  };",
            "  window.__command = (command) => { queue.push(command); deliver(); };",
            // A command posted to the page by another frame, which the element does not take.
            "  window.__foreign = (command) => {",
            "    const other = document.body.appendChild(document.createElement('iframe'));",
            "    other.style.display = 'none';",
            "    other.contentWindow.Function('target', 'message', \"target.postMessage(message, '*');\")(window, { from: 'galaxy', ...command });",
            "    other.remove();",
            "  };",
            "  window.__page = 'first';",
            `  document.getElementById('slot-a').appendChild(window.__create(${JSON.stringify(incoming.visualization_config)}));`,
            "})();",
        ].join("\n");
        return [
            "<!doctype html>",
            '<html lang="en"><head><meta charset="UTF-8" /></head><body style="margin:0">',
            '<div id="app">Galaxy\'s own app</div>',
            '<div style="display:flex;height:90vh"><div id="slot-a" style="flex:1"></div><div id="slot-b" style="flex:1"></div></div>',
            `<script>${mount}<\/script>`,
            "</body></html>",
        ].join("\n");
    }
    if (params.get("frame")) {
        // As Galaxy's VisualizationFrame.vue mounts a plugin: it asks the plugin API for the
        // entry point, then fills an iframe without a src, whose location stays about:blank.
        const mount = [
            "(async () => {",
            "  const plugin = await (await fetch('/api/plugins/olit')).json();",
            "  const fill = (doc, config) => {",
            "    const app = doc.createElement('div');",
            "    app.id = 'app';",
            `    app.setAttribute('data-incoming', JSON.stringify({ ...${JSON.stringify(incoming)}, visualization_config: config, root: window.location.origin + '/', visualization_plugin: plugin }));`,
            "    doc.body.appendChild(app);",
            "    const attr = plugin.entry_point.attr;",
            "    const script = doc.createElement('script');",
            "    script.type = attr.type || 'module';",
            "    script.src = `${plugin.href}/${attr.src}`;",
            "    doc.body.appendChild(script);",
            "    if (attr.css) {",
            "      const link = doc.createElement('link');",
            "      link.rel = 'stylesheet';",
            "      link.href = `${plugin.href}/${attr.css}`;",
            "      doc.head.appendChild(link);",
            "    }",
            "  };",
            `  fill(document.getElementById('galaxy_visualization').contentDocument, ${JSON.stringify(incoming.visualization_config)});`,
            "})();",
        ].join("\n");
        return [
            "<!doctype html>",
            '<html lang="en"><head><meta charset="UTF-8" /></head><body style="margin:0">',
            '<iframe id="galaxy_visualization" title="visualization" style="width:100vw;height:100vh;border:0"></iframe>',
            `<script>${mount}<\/script>`,
            "</body></html>",
        ].join("\n");
    }
    return [
        "<!doctype html>",
        '<html lang="en"><head><meta charset="UTF-8" />',
        `<link rel="stylesheet" href="${PLUGIN_HREF}/index.css" />`,
        "</head><body>",
        `<div id="app" data-incoming="${escapeAttr(JSON.stringify(incoming))}"></div>`,
        `<script type="module" src="${PLUGIN_HREF}/index.js"><\/script>`,
        "</body></html>",
    ].join("\n");
}

const server = http.createServer(async (req, res) => {
    const url = req.url || "";
    if (req.method === "OPTIONS") return json(res, 204, {});

    // Every drive starts from a fresh Galaxy, whatever the one before it left behind.
    if (url.startsWith("/__reset")) {
        script = "confirm";
        galaxyUp = true;
        bootDelay = 0;
        jobState = "queued";
        rateLimited = 0;
        calls = 0;
        currentHistory = "h1";
        chatSerial = 1;
        for (const list of [seen, cookies, prompts, visualizationWrites, chatWrites]) list.length = 0;
        pages.clear();
        visualizations.clear();
        chats.clear();
        return json(res, 200, { reset: true });
    }
    if (url.startsWith("/__script")) {
        script = new URL(url, "http://x").searchParams.get("name") || "confirm";
        calls = 0;
        rateLimited = 0;
        seen.length = 0;
        cookies.length = 0;
        return json(res, 200, { script });
    }
    // Drives that assert on what the model was sent need the record to start empty;
    // `/__script` deliberately keeps it, because a drive may switch scripts mid-turn.
    // The agent probes /api/version once per session; a drive needs Galaxy down before it boots.
    if (url.startsWith("/__slow")) {
        bootDelay = Number(new URL(url, "http://x").searchParams.get("ms")) || 0;
        return json(res, 200, { bootDelay });
    }
    if (url.startsWith("/__galaxy")) {
        galaxyUp = new URL(url, "http://x").searchParams.get("up") !== "0";
        return json(res, 200, { galaxyUp });
    }
    if (url.startsWith("/__forget")) {
        prompts.length = 0;
        return json(res, 200, { prompts: 0 });
    }
    if (url.startsWith("/__history")) {
        currentHistory = new URL(url, "http://x").searchParams.get("id") || "h1";
        return json(res, 200, { current: currentHistory });
    }
    if (url.startsWith("/__seen")) return json(res, 200, { seen, calls, prompts, cookies });
    if (url.startsWith("/__job")) {
        jobState = new URL(url, "http://x").searchParams.get("state") || jobState;
        return json(res, 200, { jobState });
    }
    if (url.startsWith("/__pages")) return json(res, 200, { pages: [...pages.values()] });
    if (url.startsWith("/__visualizations")) return json(res, 200, { visualizations: [...visualizations.values()], writes: visualizationWrites });
    if (url.startsWith("/__chats")) return json(res, 200, { chats: Object.fromEntries(chats), writes: chatWrites });
    // Hand a saved visualization to another owner, or to none, as sharing it with this user leaves it.
    if (url.startsWith("/__owner")) {
        const params = new URL(url, "http://x").searchParams;
        const found = visualizations.get(params.get("id"));
        if (found) found.user_id = params.get("user_id") || undefined;
        return json(res, 200, { owner: found?.user_id ?? null });
    }
    // Adds a chat saved without a session: turns, no document.
    if (url.startsWith("/__held")) {
        const params = new URL(url, "http://x").searchParams;
        const turns = JSON.parse(params.get("turns") || "[]");
        chats.set(params.get("id"), { agent_type: "router", messages: turns, document: null });
        return json(res, 200, { held: params.get("id") });
    }
    if (url.startsWith("/__public")) return json(res, 200, { public: true });

    if (url.startsWith(`${NGL_HREF}/${NGL.entry_point.attr.src}`)) {
        res.writeHead(200, { "Content-Type": "text/javascript" });
        return res.end(NGL_MODULE);
    }
    if (url.startsWith(PLUGIN_HREF)) return serveStatic(res, url.slice(PLUGIN_HREF.length).split("?")[0]);
    if (url === "/" || url.startsWith(HOST_PAGE)) {
        // Galaxy's session cookie, with no SameSite, as Galaxy sets it.
        res.writeHead(200, { "Content-Type": "text/html", "Set-Cookie": "galaxysession=e2e-session; Path=/; HttpOnly" });
        return res.end(hostPage(url));
    }

    if (url.includes("/chat/completions")) {
        calls += 1;
        const body = await new Promise((resolve) => {
            let raw = "";
            req.on("data", (c) => (raw += c));
            req.on("end", () => {
                try {
                    resolve(JSON.parse(raw));
                } catch {
                    resolve({});
                }
            });
        });
        prompts.push({
            hasTools: Array.isArray(body.tools) && body.tools.length > 0,
            // The tools declared on this request, by name: which brain is answering (brain.cjs).
            tools: (Array.isArray(body.tools) ? body.tools : []).map((t) => t?.function?.name ?? t?.name).filter(Boolean),
            roles: (body.messages || []).map((m) => m.role),
            toolResults: (body.messages || []).filter((m) => m.role === "tool").map((m) => String(m.content)),
            text: JSON.stringify(body.messages || []).slice(0, 4000),
            // The record excerpt rides just before the last user message, past where `text` stops.
            tail: JSON.stringify(body.messages || []).slice(-6000),
            authorization: req.headers.authorization || null,
        });
        const answer = (completion) => (body.stream ? sse(res, completion) : json(res, 200, completion));
        // A summarization request is the one with no tools, whatever the scenario.
        const isSummarization = !prompts[prompts.length - 1].hasTools;
        if (isSummarization) {
            return answer(message("## Goal\nthe summarized goal"));
        }
        if (script === "ratelimit") {
            // First call 429s with a stated delay, as Gemini does; then succeed.
            if (rateLimited === 0) {
                rateLimited = 1;
                res.writeHead(429, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
                return res.end(JSON.stringify([{
                    error: {
                        code: 429,
                        message: "You exceeded your current quota",
                        details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "6s" }],
                    },
                }]));
            }
            return answer(message("recovered after the wait"));
        }
        if (script === "slow-once") {
            // The first answer is slow enough that a reload lands while it is in flight.
            if (calls === 1) {
                await new Promise((r) => setTimeout(r, 15000));
                return answer(message("the abandoned answer"));
            }
            return answer(message("The answer after the reload."));
        }
        if (script === "slow") {
            // Long enough that Stop lands while the request is in flight.
            await new Promise((r) => setTimeout(r, 60000));
            return answer(message("too late"));
        }
        if (script === "plan" || script === "plan-after-operation") {
            // A drive that needs an operation to have failed takes it before asking for a plan.
            const msgs = body.messages || [];
            const asked = msgs.some((m) => m.role === "tool");
            if (script === "plan-after-operation" && !asked) {
                return answer(message("", runAnOperation));
            }
            // A plan card, so the driver has an Approve button to click.
            return answer(message(
                "```plan\n## Plan A: Stub Plan [remote]\n\n" +
                "Draft used only to render an approvable card.\n\n### Steps\n\n" +
                "- [ ] 1. **Concatenate the inputs** -- join the two datasets\n" +
                "  - Routing: galaxy\n  - Tool: cat\n" +
                "  - Verification: confirm the output exists and is non-empty\n```",
            ));
        }
        if (script === "compact") {
            return answer(message("ok"));
        }
        if (script === "ops-bridge") {
            const msgs = body.messages || [];
            const tail = msgs[msgs.length - 1] || {};
            return answer(tail.role === "tool"
                ? message("operations answered")
                : message("", delegatedOps));
        }
        if (script === "python-isolation") {
            const msgs = body.messages || [];
            const tail = msgs[msgs.length - 1] || {};
            return answer(tail.role === "tool"
                ? message(`python returned ${tail.content}`)
                : message("", runIsolationProbe));
        }
        if (script === "python-forever") {
            const tail = (body.messages || []).slice(-1)[0] || {};
            return answer(tail.role === "tool" ? message(`python returned ${tail.content}`) : message("", runForever));
        }
        if (script === "python") {
            const msgs = body.messages || [];
            const tail = msgs[msgs.length - 1] || {};
            return answer(tail.role === "tool"
                ? message(`python returned ${tail.content}`)
                : message("", runPython));
        }
        // Keyed on the last message; by turn two the transcript always has a tool result.
        const messages = body.messages || [];
        const last = messages[messages.length - 1] || {};
        if (script === "two-artifacts") {
            // A turn is a run of user messages: Orbit's brain puts its notebook context just before
            // the user's own message, and pi sends that as a user message too.
            const turns = messages.filter((m, i) => m.role === "user" && messages[i + 1]?.role !== "user").length;
            return answer(last.role === "tool"
                ? message(`Chart ${turns} is open.`)
                : message("", showTitled(turns < 2 ? "First Chart" : "Second Chart")));
        }
        if (script === "chart") {
            const spec = { mark: "bar", encoding: { x: { field: "col:1", type: "nominal" }, y: { field: "col:2", type: "quantitative" } } };
            return answer(last.role === "tool"
                ? message("The chart is open.")
                : message("", [{ id: "call_1", type: "function", function: { name: "vega_dataset", arguments: JSON.stringify({ dataset_id: "dchart", spec, title: "Counts" }) } }]));
        }
        if (script === "visualization") {
            return answer(last.role === "tool"
                ? message("The structure is open in the viewer.")
                : message("", createVisualization));
        }
        if (script === "plain") return answer(message("Noted."));
        if (script === "echo") return answer(message(String(last.role === "user" ? last.content : "")));
        if (script === "linked") return answer(message("Dataset 0123456789abcdef is ready."));
        if (script === "reset-watch") {
            // Run a tool, then say so; anything asked after that is a follow-up. There is no record
            // to open first: the brain's capture writes the run into the record.
            const tools = (body.messages || []).filter((m) => m.role === "tool").length;
            if (tools === 0) {
                const args = { history_id: "h-dreset", tool_id: "cat1", inputs: {} };
                return answer(message("", [{ id: "call_0", type: "function", function: { name: "run_tool", arguments: JSON.stringify(args) } }]));
            }
            return answer(message("Submitted."));
        }
        if (script === "notebook") {
            // The conversation's first notebook write leaves page_id out; the call makes the page.
            const asked = [...messages].reverse().find((m) => m.role === "user");
            const entry = typeof asked?.content === "string" ? asked.content : "";
            const call = { name: "update_page", arguments: JSON.stringify({ content: `# Notebook\n\n## Plan\nthe stub's plan\n\n## Entry\n${entry}\n` }) };
            return answer(last.role === "tool"
                ? message(`Notebook written: ${String(last.content).slice(0, 200)}`)
                : message("", [{ id: "call_1", type: "function", function: call }]));
        }
        if (script === "record") {
            // The record is made on the first thing written there: a run's block.
            const call = { name: "run_tool", arguments: JSON.stringify({ history_id: "h-drecover", tool_id: "cat1", inputs: {} }) };
            return answer(last.role === "tool"
                ? message("Noted in the record.")
                : message("", [{ id: "call_1", type: "function", function: call }]));
        }
        return answer(last.role === "tool" ? message("Done.") : message("", deleteHistory));
    }

    // Everything else is Galaxy; record it so tests can assert on the PUT.
    seen.push(`${req.method} ${url}`);
    cookies.push({ url: `${req.method} ${url}`, cookie: req.headers.cookie || null });
    if (!galaxyUp && (url.includes("/api/") || url.startsWith("/history/"))) {
        return json(res, 503, { err_msg: "galaxy is down" });
    }
    if (url.includes("/api/plugins/olit")) return json(res, 200, pluginDict());
    if (url.includes("/api/plugins/ngl")) return json(res, 200, NGL);
    if (url.includes("/api/plugins")) return json(res, 200, [{ name: "ngl", settings: [], tracks: [] }]);
    if (url.includes("/api/datatypes/")) return json(res, 200, [{ visualization: "ngl" }]);
    if (url.includes("/api/users/current") && !url.includes("from=python") && bootDelay) {
        await new Promise((resolve) => setTimeout(resolve, bootDelay));
    }
    if (url.includes("/api/users/current")) {
        // Galaxy answers a signed-in user with its id; an anonymous one has none.
        return json(res, 200, /galaxysession=/.test(req.headers.cookie || "") ? { id: "u1", username: "e2e-user" } : {});
    }
    if (url.includes("/api/datasets/")) {
        const id = decodeURIComponent(url.split("/api/datasets/")[1].split(/[/?]/)[0]);
        // A small table the chart drive plots, read through its display route as a chart reads it.
        if (id === "dchart") {
            if (/\/display(\?|$)/.test(url)) {
                res.writeHead(200, { "Content-Type": "text/plain" });
                return res.end("A\t28\nB\t55\nC\t43\n");
            }
            return json(res, 200, {
                id, name: "counts.tabular", extension: "tabular", state: "ok", history_id: historyOf(id),
                metadata_columns: 2, metadata_column_names: [], metadata_column_types: ["str", "int"],
                metadata_delimiter: "\t", metadata_comment_lines: 0, metadata_data_lines: 3, file_size: 15,
            });
        }
        return json(res, 200, { id, name: "peptide.pdb", extension: "pdb", state: "ok", history_id: historyOf(id) });
    }
    // A tool run as Galaxy's POST /api/tools answers it: the queued job and the output it will write.
    if (url.startsWith("/api/tools") && req.method === "POST") {
        req.resume();
        return json(res, 200, {
            outputs: [{ id: "oreset1", name: "out_file1", state: "queued" }],
            jobs: [{ id: "jreset1", state: "queued", tool_id: "cat1" }],
        });
    }
    if (url.startsWith("/api/jobs/jreset1")) return json(res, 200, { id: "jreset1", state: jobState });
    if (url.startsWith("/api/pages")) {
        const [path, search] = url.split("?");
        const id = path.split("/")[3];
        if (req.method === "GET" && !id) {
            const history = new URLSearchParams(search || "").get("history_id");
            const listed = [...pages.values()].filter((p) => !history || p.history_id === history);
            return json(res, 200, listed.map(({ content, content_editor, ...summary }) => summary));
        }
        if (req.method === "GET") {
            const found = pages.get(id);
            return found ? json(res, 200, found) : json(res, 404, { err_msg: "Page not found" });
        }
        const body = await readJson(req);
        if (!body) return json(res, 400, { err_msg: "The request body is not JSON." });
        const problem = pageContentProblem(String(body.content || ""));
        if (problem) return json(res, 400, { err_msg: problem });
        const now = new Date().toISOString().replace("Z", ""); // Galaxy writes UTC without a zone
        if (req.method === "POST") {
            // An encoded-id shape, as Galaxy's are: a saved session refuses a record page id that isn't one.
            const created = `fa9e${String(pages.size + 1).padStart(12, "0")}`;
            pages.set(created, {
                id: created,
                slug: body.slug,
                title: body.title,
                history_id: body.history_id ?? null,
                content: body.content,
                content_editor: body.content,
                create_time: now,
                update_time: now,
                deleted: false,
            });
            return json(res, 200, pages.get(created));
        }
        const found = pages.get(id);
        if (!found) return json(res, 404, { err_msg: "Page not found" });
        // As Galaxy's update_page: a title only when given, a new revision only when content is.
        if (body.title) found.title = body.title;
        if (body.content != null) Object.assign(found, { content: body.content, content_editor: body.content });
        found.update_time = now;
        return json(res, 200, found);
    }
    // Chat API: only the signed-in user's chats; only chats with a document can be replaced.
    if (req.method === "PUT" && url.split("?")[0] === "/api/chat/exchanges/batch/delete") {
        const deleted = ((await readJson(req))?.ids || []).filter((id) => chats.delete(id));
        chatWrites.push(...deleted.map((id) => `DELETE ${id}`));
        return json(res, 200, { message: `Deleted ${deleted.length} exchanges` });
    }
    if (url.startsWith("/api/chat/exchange")) {
        const [, , , , id, part] = url.split("?")[0].split("/");
        if (req.method === "POST" && url.split("?")[0] === "/api/chat/exchange") {
            const body = await readJson(req);
            if (JSON.stringify(body).length > MAX_CHAT_SIZE) return json(res, 400, { err_msg: "This conversation is too large to save." });
            const created = `c${chatSerial++}`;
            chats.set(created, body);
            chatWrites.push(`POST ${created}`);
            return json(res, 200, { id: created });
        }
        const found = chats.get(id);
        if (!found) return json(res, 404, { err_msg: "No accessible chat exchange found with the ID provided." });
        if (req.method === "DELETE") {
            chats.delete(id);
            chatWrites.push(`DELETE ${id}`);
            return json(res, 200, { message: "Deleted" });
        }
        if (req.method === "PUT") {
            const body = await readJson(req);
            if (JSON.stringify(body).length > MAX_CHAT_SIZE) return json(res, 400, { err_msg: "This conversation is too large to save." });
            if (found.document === null || found.agent_type !== body?.agent_type) {
                return json(res, 404, { err_msg: "This chat was not saved by this chat plugin." });
            }
            chats.set(id, body);
            chatWrites.push(`PUT ${id}`);
            return json(res, 200, { id });
        }
        if (part === "document") return json(res, 200, { id, agent_type: found.agent_type, document: found.document });
        if (part === "messages") {
            const at = "2026-10-01T10:00:00";
            return json(
                res,
                200,
                found.messages.flatMap((turn) => [
                    { role: "user", content: turn.query, timestamp: at },
                    { role: "assistant", content: turn.response, agent_type: found.agent_type, timestamp: at },
                ]),
            );
        }
    }
    if (url.startsWith("/api/visualizations")) {
        const id = url.split("?")[0].split("/")[3];
        if (req.method === "GET") {
            if (!id) return json(res, 200, [...visualizations.values()].filter((v) => !v.deleted));
            const found = visualizations.get(id);
            return found ? json(res, 200, found) : json(res, 404, { err_msg: "Visualization not found" });
        }
        const body = await readJson(req);
        if (!body) return json(res, 400, { err_msg: "The request body is not JSON." });
        visualizationWrites.push(`${req.method} ${id || ""}`.trim());
        if (req.method === "POST") {
            const created = `v${visualizations.size + 1}`;
            visualizations.set(created, {
                id: created,
                type: body.type,
                title: body.title,
                user_id: "u1",
                latest_revision: { config: body.config, title: body.title },
            });
            return json(res, 200, { id: created });
        }
        const found = visualizations.get(id);
        if (!found) return json(res, 404, { err_msg: "Visualization not found" });
        const user = /galaxysession=/.test(req.headers.cookie || "") ? "u1" : undefined;
        if (!user || found.user_id !== user) return json(res, 403, { err_msg: "Visualization is not owned by user." });
        found.deleted = Boolean(body.deleted || found.deleted);
        found.title = body.title || found.title;
        found.latest_revision = { config: body.config || found.latest_revision.config, title: found.title };
        return json(res, 200, { id });
    }
    // A history's contents are a list, as Galaxy answers them; h1 holds the dataset drives open on.
    // Asked for with stats (galaxy-ops' get_history_contents), Galaxy wraps the list with a count.
    if (/^\/api\/histories\/[^/?]+\/contents/.test(url)) {
        const contents = url.startsWith("/api/histories/h1/")
            ? [{ id: "d1", hid: 1, name: "peptide.pdb", extension: "pdb", state: "ok", history_content_type: "dataset" }]
            : [];
        if (String(req.headers.accept || "").includes("history.contents.stats")) {
            return json(res, 200, { contents, stats: { total_matches: contents.length } });
        }
        return json(res, 200, contents);
    }
    if (url.includes("/api/histories")) return json(res, 200, { id: "h1", name: "stub" });
    if (url.startsWith("/history/current_history_json")) return json(res, 200, { id: currentHistory, name: "stub" });
    return json(res, 200, {});
});

server.listen(8099, () => console.log("stub on 8099"));
