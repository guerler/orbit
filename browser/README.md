# Orbit Lite (Olit): an AI co-scientist inside Galaxy

Orbit Lite (Olit) runs the agent directly in the browser and uses Galaxy as its execution
environment. It inspects histories and datasets, plans analyses, finds and runs Galaxy tools and
workflows, follows their jobs, reads the results, and keeps a record of the analysis as a Galaxy
page.

**The browser runs the agent; Galaxy runs the science.** Analyses are ordinary Galaxy jobs and
workflows with their usual provenance. Light Python runs in the browser through Pyodide. There is
no agent server and no per-user container: Olit uses your Galaxy session, and your model key stays
in your browser.

## Try it in Galaxy

**Requirements:** Galaxy 26.1 or newer; a model provider key (or a Galaxy whose admin configured
its chat proxy); a current Chrome or Firefox (Safari is untested).

1. Add Olit to your Galaxy's `client/visualizations.yml`, with the version on npm:

   ```yaml
   olit:
       package: "@galaxyproject/olit"
       version: <version>
   ```

2. Rebuild the client (`make client`, or `cd client && pnpm run plugins`) and restart Galaxy.
3. Select a csv, tabular or txt dataset, choose **Visualize**, and open **AI Research
   Assistant**. Olit works in that dataset's history.
4. Pick a provider and paste its key: Gemini, DeepSeek, OpenRouter, OpenAI, Anthropic, Groq,
   Mistral, xAI, Jetstream2, a local OpenAI-compatible server, or Galaxy's chat proxy. The key is
   kept in the tab's session storage for Galaxy's origin until the tab closes (a duplicated tab
   copies it), and Olit sends it only to the provider. Any script running on a Galaxy page in that
   tab, including other visualizations and Galaxy's own client, can read it.

Galaxy keeps Olit's conversations: **Save** stores one in Galaxy, as a chat in Galaxy AI or as a
visualization, and reopening it there continues it. A conversation that is not saved lasts as
long as the page that shows it. The analysis record is a page attached to the history.

## Architecture

```mermaid
flowchart LR
    Host["Galaxy AI panel or visualization"] -- "saved id, or none" --> UI
    UI["Chat UI (from Orbit)"] --> Agent["Agent (pi-durable, Web Worker)"]
    Agent --> State["Runtime state (memory, this page only)"]
    UI -- "Save: the whole conversation" --> Saves
    Saves -- "Reopen: rebuilt into new runtime state, held" --> State
    State -- "Watch: in-flight work" --> Record
    Agent --> Ops["galaxy-ops"] --> API
    Agent --> Record
    Agent --> Python["Pyodide (isolated worker)"]
    Agent --> Model["LLM provider"]
    subgraph Galaxy
        Saves["Saved conversations (chats, visualizations)"]
        Record["Record page"]
        API["Galaxy API"]
    end
```

- The agent runs on [pi-durable](https://github.com/earendil-works/pi). In Galaxy its store is in
  memory: it holds the conversation, its runs and the Galaxy work it follows while the page shows
  it, and goes with the page.
- Galaxy operations come from `@galaxyproject/galaxy-ops`, the same operations galaxy-mcp serves,
  described to the model as galaxy-mcp describes them.
- Python runs in its own worker with an opaque origin: it has no Galaxy session, no page storage
  and no model key.

### Persistence

Galaxy is the only place a conversation is kept. Both ways Galaxy runs Olit follow the same rules:

| | Galaxy AI (chat) | Visualization |
| --- | --- | --- |
| Opened on | a saved chat (`exchange_id`) or nothing | a saved visualization (`visualization_id`) or a dataset |
| Without a save | a new conversation in the current history | a new conversation in the dataset's history |
| Saved as | a Galaxy AI chat | a Galaxy visualization |
| Lives while | Galaxy keeps the chat element: across navigation and docking, until a reload or a restart | the visualization is shown |
| Leaving with unsaved changes | Galaxy asks before opening another chat, reloading or closing | Galaxy asks before leaving or reloading |

- **Start.** Each launch has its own worker and an empty in-memory store: no browser files, no tab
  lock, nothing from an earlier launch. With a save, the conversation is rebuilt from it;
  otherwise it is new.
- **Save.** Only on **Save**, which writes the whole conversation to Galaxy. Saving again
  replaces that save; a save that is gone by then is stored as a new one.
- **Reopen.** The save holds the transcript (with compaction), the history, dataset and record
  page it is bound to, and its usage. Artifacts come from the transcript. Galaxy work the
  conversation submitted is followed from its record page, which lives in Galaxy and is updated
  when work is submitted, not when the conversation is saved. Reopening looks at that work again
  and updates the record, but starts nothing: results that arrived meanwhile wait for the user's
  next message, as after **Stop**.
- **Delete.** Deleting a save in Galaxy deletes the save. If it is the one this page shows, Galaxy
  AI starts a new conversation in its place. Other tabs keep running what they opened, in their
  own memory. If one of them saves it again, a deleted chat is stored as a new chat, and a deleted
  visualization takes the save as a new revision and stays deleted.
- **End.** Closing, reloading or leaving the page ends the worker, its Python worker and their
  memory. Unsaved changes are lost; Galaxy jobs keep running and stay in the record.
- **History.** A conversation stays in the history it started in, or the one its save names.
  Switching Galaxy's current history does not move it, and **New** starts the next conversation in
  that same history. A launch without a save, after a reload or a restart, starts in the history
  that is current then.
- **Tabs.** Each tab runs its own conversation. Two tabs can open the same save; the one that saves
  last replaces it, as for any Galaxy visualization.

Outside Galaxy (the core on its own, which the `bare` flavor tests), the browser still keeps the
conversation in its private file system and a reload continues it.

The code is two packages. `@galaxyproject/orbit-browser` (`core/`) is Orbit's shell for the
browser: the agent, its providers, the chat and artifact panes and the Galaxy transport. Olit
(`olit/`, published as `@galaxyproject/olit`) extends it with what makes it a Galaxy visualization:
the plugin manifest, the visualization and chart tools and their artifacts, launching on a dataset
and saving a conversation as a visualization. `LAYOUT.md` maps the tree and the seams between them.

## Orbit Lite and Orbit

[Orbit](https://github.com/galaxyproject/orbit) is Galaxy's AI environment and Olit's functional
reference; Olit reuses Orbit's chat interface.

| | Orbit | Orbit Lite (Olit) |
| --- | --- | --- |
| Agent runtime | Local or server (pi) | Browser worker (pi-durable) |
| Computation | Local environment and Galaxy | Galaxy, plus Pyodide |
| Shell | Yes | No |
| Galaxy access | In-process galaxy-ops, your API key | Your Galaxy session |
| Delivered as | Desktop app or web service | Galaxy visualization plugin |

For a shell, local software or unrestricted networking, use Orbit.

## Scope

`run_python` runs in Pyodide, in a worker without the Galaxy login, the page's storage or the model
key. Top-level `await` and `pyfetch` work. Its requests can reach any host, without credentials;
only hosts that send CORS headers let it read the response. Galaxy is reached through Olit's Galaxy
tools. Olit asks before deleting, cancelling or publishing; other Galaxy writes and Python's requests
run without asking. Stop ends a running Python call.

## Development

```bash
npm install        # the whole workspace, from browser/
npm run dev        # builds (fetching Pyodide on first run), then serves
npm test           # unit tests, linting, type checks, browser tests
npm run stale      # where the pinned upstreams stand
```

`core/src/agent/pi-host.ts` (Orbit's ExtensionAPI over pi-durable) has a type-only import of
`@earendil-works/pi-coding-agent`, and `pi-host.orbit.test.ts` boots `extensions/orbit` on it, so
`npm run typecheck` and `npm run test:unit` in `core/` also need the repo root installed (`npm ci`
at the top level; CI does both). Neither package is a dependency of this workspace.

The agent worker runs Orbit's brain (`extensions/orbit`), so every build needs the repo root
installed too. `npm run preflight:orbit` builds a worker that boots the brain through the
production config and loads it in a browser-worker realm; `e2e/orbit-preflight-drive.cjs` does the
same in a real browser, built and dev. The worker keeps its conversation store and submission
ledger in files of its own (`-orbit`), apart from what the browser's earlier brain kept, and the
e2e tiers check that each drive was answered by Orbit's brain (`e2e/brain.cjs`).

`npm run dev` against a local Galaxy and a model:

```bash
GALAXY_ROOT=http://127.0.0.1:8080 GALAXY_KEY=<galaxy-api-key> \
LLM_PROVIDER=google LLM_KEY="$GEMINI_API_KEY" LLM_MODEL=gemini-3.7-flash \
npm run dev
```

`GALAXY_KEY` is needed only because the dev server runs outside Galaxy. Leave `LLM_PROVIDER` unset
to get the provider picker, as in production. Providers are listed in `core/src/agent/providers.ts`.

The browser tests run against a stub Galaxy and model (`e2e/README.md`). The eval harness drives
a Node build of the agent: `npm run build:session`, and `node dist/session.mjs --describe --root .`
(from browser/, as before the split) prints the tools, guards and policies the agent is given.
