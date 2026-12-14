// Olit's conversation lifecycle in a real Galaxy, through Galaxy's own UI: Galaxy AI (the
// olit-plugin element) and Visualize (the plugin frame). Galaxy keeps the conversations; this
// checks what a reviewer clicks through: new, save, reopen, reload, docking and navigation,
// deleting the shown chat and every chat, tabs, history switching, a deleted visualization saved
// again, each conversation's own notebook page across save, reopen and New, and a save reopened
// after its Galaxy job finished, which starts no model call.
// Opt-in: the Galaxy must serve the Olit build under test and set `ai_chat_plugin: olit`. The
// model is a scripted one this drive serves itself, so nothing reaches a provider. It signs in as
// a test account, registered if missing; GALAXY_KEY (an admin's) activates it where Galaxy asks.
//
//   GALAXY_ROOT=http://localhost:8080 LIVE_EMAIL=olit-lifecycle@example.org LIVE_PASSWORD=... \
//     [GALAXY_KEY=<admin key>] node olit/e2e/live-lifecycle-drive.cjs
const http = require("http");
const { chromium } = require("playwright");

const GALAXY = (process.env.GALAXY_ROOT || "http://localhost:8080").replace(/\/$/, "");
const EMAIL = process.env.LIVE_EMAIL || "olit-lifecycle@example.org";
const PASSWORD = process.env.LIVE_PASSWORD;
const ADMIN_KEY = process.env.GALAXY_KEY;

const results = [];
function check(name, ok, detail) {
    results.push({ name, ok });
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const script = [];
const requests = [];
const chunk = (delta, finish = null) => ({ id: "c", object: "chat.completion.chunk", model: "fake", choices: [{ index: 0, delta, finish_reason: finish }] });
const model = http.createServer(async (req, res) => {
    const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
    if (req.method === "OPTIONS") return res.writeHead(204, cors).end();
    if (req.method === "GET") return res.writeHead(200, { ...cors, "Content-Type": "application/json" }).end(JSON.stringify({ data: [{ id: "fake" }] }));
    let raw = "";
    for await (const part of req) raw += part;
    requests.push(JSON.parse(raw || "{}"));
    const answer = script.shift() || { text: `ok ${requests.length}` };
    const events = answer.tool
        ? [chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${requests.length}`, type: "function", function: { name: answer.tool, arguments: JSON.stringify(answer.args) } }] }), chunk({}, "tool_calls")]
        : [chunk({ role: "assistant", content: answer.text }), chunk({}, "stop")];
    res.writeHead(200, { ...cors, "Content-Type": "text/event-stream" });
    for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
    res.end(`data: ${JSON.stringify({ ...chunk({}), choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`);
});

const until = async (fn, ms = 60000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (await fn().catch(() => false)) return true;
        await new Promise((r) => setTimeout(r, 500));
    }
    return false;
};

(async () => {
    if (!PASSWORD) {
        console.log("LIVE_PASSWORD is not set; see the header for what this drive needs.");
        process.exit(2);
    }
    await new Promise((r) => model.listen(0, "127.0.0.1", r));
    const credentials = { provider: "openrouter", baseUrl: `http://127.0.0.1:${model.address().port}/v1`, apiKey: "sk-or-v1-livelifecycle", model: "fake" };
    const browser = await chromium.launch();
    let context;
    let login;
    const api = {
        get: (...a) => context.request.get(...a),
        post: (...a) => context.request.post(...a),
        put: (...a) => context.request.put(...a),
        delete: (...a) => context.request.delete(...a),
    };
    const get = async (path) => (await api.get(`${GALAXY}${path}`)).json();
    const fresh = async () => {
        await context?.close();
        context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
        await context.addInitScript((c) => sessionStorage.setItem("olit.credentials", JSON.stringify(c)), credentials);
        login = await context.newPage();
    };
    await fresh();
    const signIn = async () => {
        await login.goto(`${GALAXY}/login/start`, { waitUntil: "domcontentloaded" });
        await login.locator("#login-form-name").fill(EMAIL);
        await login.locator("#login-form-password").fill(PASSWORD);
        await login.locator("form button[type=submit]").first().click();
        return until(async () => (await get("/api/users/current")).email === EMAIL, 10000);
    };
    if (!(await signIn())) {
        await login.goto(`${GALAXY}/login/start`, { waitUntil: "domcontentloaded" });
        await login.locator("#register-toggle").click();
        await login.locator("#register-form-email").fill(EMAIL);
        await login.locator("#register-form-password").fill(PASSWORD);
        await login.locator("#register-form-confirm").fill(PASSWORD);
        await login.locator("#register-form-username").fill(EMAIL.split("@")[0].replace(/[^a-z0-9-]/g, "-"));
        await login.locator("button[name=create]").click();
        await signIn();
    }
    const me = await get("/api/users/current");
    if (ADMIN_KEY && me.id) {
        await api.put(`${GALAXY}/api/users/${me.id}`, { headers: { "x-api-key": ADMIN_KEY }, data: { active: true } });
    }
    check("signed in as the test account", me.email === EMAIL, me.email);
    await login.close();

    const olit = (page) => page.locator("olit-plugin");
    const frame = (page) => page.frameLocator("#galaxy_visualization");
    const ready = (root, ms = 120000) => root.locator("text=/Ready\\./").first().waitFor({ timeout: ms }).then(() => true, () => false);
    const restarted = (page) =>
        until(async () => /Ready\./.test(await text(olit(page))) && (await olit(page).locator("#input:not([disabled])").count()) > 0, 120000);
    const text = async (root) => (await root.locator("#messages").innerText().catch(() => "")).replace(/\s+/g, " ");
    const say = async (root, words) => {
        const asked = requests.length;
        await root.locator("#input").fill(words);
        await root.locator("#send-btn").click();
        await until(async () => requests.length > asked && (await root.locator("#send-btn:not(.hidden)").count()) > 0);
    };
    const open = async (path, root = olit) => {
        const page = await context.newPage();
        page.on("dialog", (d) => d.accept());
        await page.goto(`${GALAXY}${path}`, { waitUntil: "domcontentloaded" });
        await ready(root(page));
        return page;
    };
    const chats = async () => (await get("/api/chat/history?limit=100")) || [];
    const saveChat = async (page) => {
        const before = new Set((await chats()).map((c) => c.id));
        await olit(page).locator("#save-btn:not([disabled])").click({ timeout: 30000 });
        let made;
        await until(async () => (made = (await chats()).find((c) => !before.has(c.id))), 15000);
        return made?.id;
    };
    const chatHistory = async (id) => (await get(`/api/chat/exchange/${id}/document`))?.document?.history_id;
    const deleteFromPanel = async (page, marker) => {
        if (!(await page.locator(".chat-history-item").first().isVisible().catch(() => false))) {
            const show = page.locator("[title='Show Chats Panel']").first();
            if (await show.isVisible().catch(() => false)) await show.click();
            else await page.locator("#activity-galaxyai").click();
        }
        await page.locator(".chat-history-item").first().waitFor({ timeout: 15000 });
        if (await page.locator("[title='Select chats to delete']").isVisible().catch(() => false)) {
            await page.locator("[title='Select chats to delete']").click();
        }
        if (marker) await page.locator(".chat-history-item", { hasText: marker }).first().click();
        else await page.locator(".select-all-toggle").click();
        await page.locator("[data-description='delete selected chats']").click();
        await page.locator("[data-description='confirm dialog ok']").click();
    };
    for (const chat of await chats()) await api.delete(`${GALAXY}/api/chat/exchange/${chat.id}`);

    const a = await open("/galaxyai");
    check("Galaxy AI opens a new conversation", !/marker/.test(await text(olit(a))));
    await say(olit(a), "alpha marker");
    const alpha = await saveChat(a);
    check("save creates a Galaxy AI chat at its address", !!alpha && (await until(async () => a.url().endsWith(`/galaxyai/${alpha}`), 5000)), a.url());
    await a.close();
    const b = await open(`/galaxyai/${alpha}`);
    const reopened = await text(olit(b));
    check("its address reopens the saved conversation", /alpha marker/.test(reopened) && /Opened a saved conversation/.test(reopened), reopened.slice(0, 160));
    await say(olit(b), "unsaved turn");
    await b.reload({ waitUntil: "domcontentloaded" });
    await ready(olit(b));
    const reloaded = await text(olit(b));
    check("a reload on its address reopens the save, without the unsaved turn", /alpha marker/.test(reloaded) && !/unsaved turn/.test(reloaded), reloaded.slice(0, 160));

    await b.locator("[title='Dock to side panel']").first().click();
    await b.locator("#activity-histories").click();
    await b.locator("#activity-tools").click();
    check("navigating Galaxy keeps the docked conversation", await until(async () => /alpha marker/.test(await text(olit(b))), 10000));
    await b.reload({ waitUntil: "domcontentloaded" });
    await ready(olit(b));
    check("a reload while docked starts a new conversation", !/alpha marker/.test(await text(olit(b))));
    await b.close();

    const viaAddress = await open("/galaxyai");
    await say(olit(viaAddress), "address marker");
    await saveChat(viaAddress);
    check("opened by address while docked, Olit stays shown after a save", await olit(viaAddress).isVisible().catch(() => false));
    await fresh();
    await signIn();
    await login.close();
    for (const chat of await chats()) if (chat.id !== alpha) await api.delete(`${GALAXY}/api/chat/exchange/${chat.id}`);

    const c = await open("/galaxyai");
    await say(olit(c), "beta marker");
    const beta = await saveChat(c);
    await until(async () => c.url().endsWith(`/galaxyai/${beta}`), 5000);
    await deleteFromPanel(c, "beta marker");
    await until(async () => !(await chats()).some((x) => x.id === beta), 15000);
    check("deleting the shown chat deletes only that chat", (await chats()).map((x) => x.id).join() === alpha);
    await c.waitForTimeout(2000);
    check("Olit restarts ready", await restarted(c));
    check("the deleted conversation does not come back", !/beta marker/.test(await text(olit(c))) && !c.url().includes(beta), c.url());
    await say(olit(c), "gamma marker");
    await saveChat(c);
    await deleteFromPanel(c);
    await until(async () => (await chats()).length === 0, 15000);
    check("deleting all deletes every chat", (await chats()).length === 0);
    await c.waitForTimeout(2000);
    await restarted(c);
    check("after deleting all, a new conversation", !/gamma marker/.test(await text(olit(c))) && !/Restored/.test(await text(olit(c))));
    await c.close();

    const d = await open("/galaxyai");
    await say(olit(d), "delta marker");
    const delta = await saveChat(d);
    const t1 = await open(`/galaxyai/${delta}`);
    const t2 = await open(`/galaxyai/${delta}`);
    check("a second tab opens the same save at once", /delta marker/.test(await text(olit(t2))) && !/another tab/.test(await text(olit(t2))));
    await say(olit(t2), "second tab marker");
    check("the first tab is unaffected", !/second tab marker/.test(await text(olit(t1))));
    await deleteFromPanel(t1, "delta marker");
    await until(async () => !(await chats()).some((x) => x.id === delta), 15000);
    await t2.waitForTimeout(2000);
    check("the other tab keeps running the deleted chat", /second tab marker/.test(await text(olit(t2))));
    const writes = [];
    t2.on("request", (r) => /\/api\/chat\/exchange(\/|$)/.test(r.url()) && r.method() !== "GET" && writes.push(r.method()));
    const resaved = await saveChat(t2);
    check("saving it again stores a new chat", writes.at(-1) === "POST" && !!resaved, writes.join(", "));
    for (const page of [d, t1, t2]) await page.close();

    const h0 = (await get("/history/current_history_json")).id;
    const e = await open("/galaxyai");
    await say(olit(e), "epsilon marker");
    const switched = await (await api.post(`${GALAXY}/api/histories`, { data: { name: "olit lifecycle switch" } })).json();
    await api.put(`${GALAXY}/history/set_as_current?id=${switched.id}`);
    check("the open conversation stays in its history", (await chatHistory(await saveChat(e))) === h0);
    await olit(e).locator("#reset-btn").click();
    await say(olit(e), "zeta marker");
    check("New keeps the conversation's history", (await chatHistory(await saveChat(e))) === h0);
    await e.goto(`${GALAXY}/galaxyai`, { waitUntil: "domcontentloaded" });
    await ready(olit(e));
    await say(olit(e), "eta marker");
    check("a new launch takes the current history", (await chatHistory(await saveChat(e))) === switched.id);
    await api.put(`${GALAXY}/history/set_as_current?id=${h0}`);
    await e.close();

    const fetched = await (await api.post(`${GALAXY}/api/tools/fetch`, {
        data: { history_id: h0, targets: [{ destination: { type: "hdas" }, elements: [{ src: "pasted", paste_content: "a\tb\n1\t2\n", ext: "tabular", name: "lifecycle.tsv" }] }] },
    })).json();
    const dataset = fetched.outputs?.[0]?.id;
    await until(async () => (await get(`/api/datasets/${dataset}`)).state === "ok", 120000);
    check("a dataset to work on", !!dataset, JSON.stringify(fetched).slice(0, 160));

    const listed = async () => (await get("/api/visualizations?type=olit&limit=200")).map((x) => x.id);
    const v = await open(`/visualizations/display?visualization=olit&dataset_id=${dataset}`, frame);
    await say(frame(v), "viz marker");
    const before = new Set(await listed());
    await frame(v).locator("#save-btn:not([disabled])").click({ timeout: 30000 });
    let vid;
    await until(async () => (vid = (await listed()).find((id) => !before.has(id))), 15000);
    check("save creates an Olit visualization", !!vid);
    const w = await open(`/visualizations/display?visualization=olit&visualization_id=${vid}`, frame);
    check("the visualization reopens as saved", /viz marker/.test(await text(frame(w))) && /Opened a saved conversation/.test(await text(frame(w))));
    await v.reload({ waitUntil: "domcontentloaded" });
    await ready(frame(v));
    check("a reload on the dataset starts a new conversation", !/viz marker/.test(await text(frame(v))));
    await api.put(`${GALAXY}/api/visualizations/${vid}`, { data: { deleted: true } });
    await say(frame(w), "after the delete");
    await frame(w).locator("#save-btn:not([disabled])").click({ timeout: 30000 });
    await w.waitForTimeout(3000);
    const revised = JSON.stringify((await get(`/api/visualizations/${vid}`)).latest_revision?.config || {});
    check("a deleted visualization takes the next save and stays deleted", revised.includes("after the delete") && !(await listed()).includes(vid));
    for (const page of [v, w]) await page.close();

    const newHistory = async (name) => (await (await api.post(`${GALAXY}/api/histories`, { data: { name } })).json()).id;
    const tableIn = async (history) => {
        const made = await (await api.post(`${GALAXY}/api/tools/fetch`, {
            data: { history_id: history, targets: [{ destination: { type: "hdas" }, elements: [{ src: "pasted", paste_content: "a\tb\n1\t2\n", ext: "tabular", name: "notebook.tsv" }] }] },
        })).json();
        const id = made.outputs?.[0]?.id;
        await until(async () => (await get(`/api/datasets/${id}`)).state === "ok", 120000);
        return id;
    };
    const notebookPages = async (history) => (await get(`/api/pages?history_id=${history}`)).filter((x) => /^notebook-/.test(x.slug || ""));
    const pageText = async (id) => JSON.stringify(await get(`/api/pages/${id}`));
    const entry = (words) => ({ tool: "update_page", args: { content: `# Notebook\n\n## Entry\n${words}\n` } });
    for (const mode of ["chat", "visualization"]) {
        const chat = mode === "chat";
        const root = chat ? olit : frame;
        const launch = async (history) => {
            if (chat) {
                await api.put(`${GALAXY}/history/set_as_current?id=${history}`);
                return open("/galaxyai");
            }
            return open(`/visualizations/display?visualization=olit&dataset_id=${await tableIn(history)}`, frame);
        };
        const reopen = (id) => (chat ? open(`/galaxyai/${id}`) : open(`/visualizations/display?visualization=olit&visualization_id=${id}`, frame));
        const saveOne = async (page) => {
            if (chat) return saveChat(page);
            const known = new Set(await listed());
            await frame(page).locator("#save-btn:not([disabled])").click({ timeout: 30000 });
            let id;
            await until(async () => (id = (await listed()).find((x) => !known.has(x))), 15000);
            return id;
        };
        const sessionOf = async (id) =>
            chat ? (await get(`/api/chat/exchange/${id}/document`))?.document?.session : (await get(`/api/visualizations/${id}`)).latest_revision?.config?.session;

        const history = await newHistory(`olit notebook ${mode}`);
        script.push(entry(`first entry ${mode}`), { text: "Notebook written" });
        const n1 = await launch(history);
        await say(root(n1), "add the first entry to the notebook");
        const [page] = await notebookPages(history);
        check(`${mode}: the first notebook write makes the conversation's page`, (await notebookPages(history)).length === 1 && (await pageText(page?.id)).includes(`first entry ${mode}`));
        const saved = await saveOne(n1);
        check(`${mode}: the save names that page`, (await sessionOf(saved))?.recordPageId === page?.id, (await sessionOf(saved))?.recordPageId);
        script.push(entry(`second entry ${mode}`), { text: "Notebook written" });
        const n2 = await reopen(saved);
        await say(root(n2), "add a second entry to the notebook");
        const again = await notebookPages(history);
        check(`${mode}: after reopening, a notebook entry updates the same page`, again.length === 1 && again[0].id === page?.id && (await pageText(page?.id)).includes(`second entry ${mode}`), again.map((x) => x.id).join());
        await root(n2).locator("#reset-btn").click();
        await root(n2).locator("#ext-accept").click();
        await root(n2).locator("text=/Started a new conversation/").waitFor({ timeout: 30000 });
        script.push(entry(`third entry ${mode}`), { text: "Notebook written" });
        await say(root(n2), "start the notebook of this new conversation");
        const both = await notebookPages(history);
        const other = both.find((x) => x.id !== page?.id);
        check(`${mode}: a new conversation makes its own page on its first write`, both.length === 2 && !!other && (await pageText(other.id)).includes(`third entry ${mode}`) && !(await pageText(page?.id)).includes("third entry"), both.map((x) => x.id).join());

        const lateHistory = await newHistory(`olit late notebook ${mode}`);
        const n3 = await launch(lateHistory);
        await say(root(n3), "no notebook yet");
        const plain = await saveOne(n3);
        check(`${mode}: a conversation that never wrote has no page`, (await notebookPages(lateHistory)).length === 0 && !(await sessionOf(plain))?.recordPageId);
        const n4 = await reopen(plain);
        await n4.waitForTimeout(2000);
        check(`${mode}: reopening it makes no page`, (await notebookPages(lateHistory)).length === 0);
        script.push(entry(`late entry ${mode}`), { text: "Notebook written" });
        await say(root(n4), "now add an entry to the notebook");
        const late = await notebookPages(lateHistory);
        check(`${mode}: its first write after reopening makes its page`, late.length === 1 && late[0].slug === `notebook-${(await sessionOf(plain))?.id}` && (await pageText(late[0].id)).includes(`late entry ${mode}`), late.map((x) => x.slug).join());
        for (const page of [n1, n2, n3, n4]) await page.close();
    }
    await api.put(`${GALAXY}/history/set_as_current?id=${h0}`);

    script.push({ tool: "run_tool", args: { history_id: h0, tool_id: "cat1", inputs: { input1: { src: "hda", id: dataset } } } }, { text: "submitted the job" });
    const j = await open("/galaxyai");
    await say(olit(j), "run cat on the table");
    await until(async () => /submitted the job/.test(await text(olit(j))));
    const job = await saveChat(j);
    await j.close();
    let state;
    await until(async () => ["ok", "error"].includes((state = (await get(`/api/jobs?history_id=${h0}&tool_id=cat1&order_by=create_time`)).at(-1)?.state)), 600000);
    check("the job finished while the chat was closed", state === "ok", state);
    const asked = requests.length;
    const r = await open(`/galaxyai/${job}`);
    await r.waitForTimeout(20000);
    check("reopening it starts no model call", requests.length === asked, `${asked} -> ${requests.length}`);
    check("its result waits for the user", /automatic follow-up is paused/i.test(await text(olit(r))), (await text(olit(r))).slice(-200));
    await say(olit(r), "continue");
    const users = requests.at(-1)?.messages?.filter((m) => m.role === "user").map((m) => JSON.stringify(m.content)) || [];
    check("the user's message delivers the follow-up", users.some((u) => u.includes("[Orbit automatic Galaxy follow-up]")));

    const failed = results.filter((x) => !x.ok);
    console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
    await browser.close();
    model.close();
    process.exit(failed.length ? 1 : 0);
})();
