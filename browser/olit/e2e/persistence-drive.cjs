// Galaxy is the only place Olit's conversations are kept: a save reopens as saved, deleting a save
// leaves nothing to come back, tabs run their own conversations, and a conversation keeps the
// history it started in. Galaxy AI's restart is mimicked as AiChatBrain does it: the element is
// removed and a new one is mounted with no chat id.
const playwright = require("playwright");
const storedProvider = require("./stored-provider.cjs");
const BROWSER = process.env.BROWSER || "chromium";
const STUB = "http://127.0.0.1:8099";
const HOST = `${STUB}/plugins/visualizations/olit`;
const SESSION = { Cookie: "galaxysession=e2e", "Content-Type": "application/json" };

const results = [];
function check(name, ok, detail) {
    results.push({ name, ok });
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const ready = (root) =>
    root
        .locator("text=/Ready\\./")
        .first()
        .waitFor({ timeout: 120000 })
        .then(() => true, () => false);

async function open(context, query) {
    const page = await context.newPage();
    await storedProvider(page, { provider: "openrouter", baseUrl: `${STUB}/v1`, apiKey: "sk-or-v1-stubkeystubkey", model: "stub-model" });
    await page.goto(`${HOST}?${query}`, { waitUntil: "domcontentloaded" });
    const root = query.includes("frame=1") ? page.frameLocator("#galaxy_visualization") : page.locator("olit-plugin");
    return { page, root, ready: await ready(root) };
}

async function say(root, text) {
    await root.locator("#input").fill(text);
    await root.locator("#send-btn").click();
    await root.locator("text=Noted.").last().waitFor({ timeout: 60000 });
    await root.locator("#send-btn:not(.hidden)").waitFor({ timeout: 60000 });
}

async function startNew(root, unsaved) {
    await root.locator("#reset-btn").click();
    if (unsaved) {
        await root.locator("#ext-accept", { hasText: "Start new" }).click({ timeout: 30000 });
    }
    await root.locator("text=/Started a new conversation/").last().waitFor({ timeout: 30000 });
    check(`New ${unsaved ? "asks before discarding unsaved changes" : "starts over without asking once saved"}`, unsaved || (await root.locator("#ext-overlay.hidden").count()) === 1);
}

const text = async (root) => (await root.locator("#messages").innerText()).replace(/\s+/g, " ");
const chats = async () => (await fetch(`${STUB}/__chats`)).json();
const visualizations = async () => (await fetch(`${STUB}/__visualizations`)).json();
const shown = async (page) =>
    (await page.evaluate(() => window.__galaxyAi)).reports.filter((r) => r.type === "active").at(-1)?.exchange_id ?? null;

async function save(root, stored) {
    const before = (await stored()).writes.length;
    await root.locator("#save-btn:not([disabled])").click({ timeout: 30000 });
    for (let i = 0; i < 40; i++) {
        const now = await stored();
        if (now.writes.length > before) return now;
        await new Promise((r) => setTimeout(r, 250));
    }
    return stored();
}

async function restart(page) {
    await page.evaluate(() => {
        document.querySelector("olit-plugin").remove();
        document.getElementById("slot-a").appendChild(window.__create({ view: "chat" }));
    });
    return ready(page.locator("olit-plugin"));
}

const deleteChats = (ids) =>
    fetch(`${STUB}/api/chat/exchanges/batch/delete`, { method: "PUT", headers: SESSION, body: JSON.stringify({ ids }) });

const notebookPages = async (history) =>
    (await (await fetch(`${STUB}/__pages`)).json()).pages.filter((p) => /^notebook-/.test(p.slug || "") && p.history_id === history);

async function write(root, text) {
    const before = await root.locator("text=/Notebook written/").count();
    await root.locator("#input").fill(text);
    await root.locator("#send-btn").click();
    await root.locator("text=/Notebook written/").nth(before).waitFor({ timeout: 60000 });
    await root.locator("#send-btn:not(.hidden)").waitFor({ timeout: 60000 });
}

async function notebooks(context, mode) {
    const chat = mode === "chat";
    const launch = (dataset) => (chat ? `element=1&view=chat&dataset_id=${dataset}` : `dataset_id=${dataset}&frame=1`);
    const reopen = (id) => (chat ? `element=1&view=chat&exchange_id=${id}` : `visualization_id=${id}&frame=1`);
    const saveOne = async (root) => {
        if (chat) return (await save(root, chats)).writes.at(-1)?.split(" ")[1];
        const known = new Set((await visualizations()).visualizations.map((x) => x.id));
        return (await save(root, visualizations)).visualizations.find((x) => !known.has(x.id))?.id;
    };
    const documentOf = async (id) =>
        chat ? (await chats()).chats[id]?.document : (await visualizations()).visualizations.find((x) => x.id === id)?.latest_revision?.config;
    const history = `h-nb${mode}`;

    await fetch(`${STUB}/__script?name=notebook`);
    const a = await open(context, launch(`nb${mode}`));
    await write(a.root, `first entry ${mode}`);
    const [page] = await notebookPages(history);
    check(`${mode}: the first notebook write makes the conversation's page`, (await notebookPages(history)).length === 1 && page?.content.includes(`first entry ${mode}`));
    const saved = await saveOne(a.root);
    check(`${mode}: the save names that page`, (await documentOf(saved))?.session?.recordPageId === page?.id, (await documentOf(saved))?.session?.recordPageId);

    const b = await open(context, reopen(saved));
    await write(b.root, `second entry ${mode}`);
    const after = await notebookPages(history);
    check(`${mode}: after reopening, a notebook entry updates the same page`, after.length === 1 && after[0].id === page.id && after[0].content.includes(`second entry ${mode}`), after.map((p) => p.id).join());

    await startNew(b.root, true);
    await write(b.root, `third entry ${mode}`);
    const both = await notebookPages(history);
    const other = both.find((p) => p.id !== page.id);
    check(`${mode}: a new conversation makes its own page on its first write`, both.length === 2 && other?.content.includes(`third entry ${mode}`) && !both.find((p) => p.id === page.id).content.includes("third entry"), both.map((p) => p.id).join());

    await fetch(`${STUB}/__script?name=plain`);
    const lateHistory = `h-nblate${mode}`;
    const c = await open(context, launch(`nblate${mode}`));
    await say(c.root, `no notebook yet ${mode}`);
    const plain = await saveOne(c.root);
    check(`${mode}: a conversation that never wrote has no page`, (await notebookPages(lateHistory)).length === 0 && !(await documentOf(plain))?.session?.recordPageId);
    const d = await open(context, reopen(plain));
    await d.page.waitForTimeout(1000);
    check(`${mode}: reopening it makes no page`, d.ready && (await notebookPages(lateHistory)).length === 0);
    await fetch(`${STUB}/__script?name=notebook`);
    await write(d.root, `late entry ${mode}`);
    const late = await notebookPages(lateHistory);
    const session = (await documentOf(plain))?.session?.id;
    check(`${mode}: its first write after reopening makes its page`, late.length === 1 && late[0].slug === `notebook-${session}` && late[0].content.includes(`late entry ${mode}`), late.map((p) => p.slug).join());
    await fetch(`${STUB}/__script?name=plain`);
}

(async () => {
    await fetch(`${STUB}/__script?name=plain`);
    const browser = await playwright[BROWSER].launch();
    const context = await browser.newContext();

    // Deleting the shown chat: Galaxy restarts the plugin, and nothing of the chat comes back.
    const a = await open(context, "element=1&view=chat");
    check("Galaxy AI starts a new conversation", a.ready && (await shown(a.page)) === null);
    await say(a.root, "the deleted chat marker");
    const first = (await save(a.root, chats)).writes.at(-1)?.split(" ")[1];
    check("save stores a chat and reports it", !!first && (await shown(a.page)) === first, String(first));
    await deleteChats([first]);
    check("the chat is deleted in Galaxy", !(first in (await chats()).chats));
    check("the restarted plugin is ready", await restart(a.page));
    const afterDelete = await text(a.root);
    check("it starts a new conversation", (await shown(a.page)) === null, afterDelete.slice(0, 160));
    check("without the deleted chat", !afterDelete.includes("the deleted chat marker") && !/Restored/.test(afterDelete));

    // Deleting every chat, the shown one among them.
    await say(a.root, "first of two");
    const one = (await save(a.root, chats)).writes.at(-1)?.split(" ")[1];
    await startNew(a.root, false);
    await say(a.root, "second of two");
    const two = (await save(a.root, chats)).writes.at(-1)?.split(" ")[1];
    await deleteChats([one, two]);
    check("deleting all removes every chat", Object.keys((await chats()).chats).length === 0, JSON.stringify((await chats()).writes.slice(-2)));
    await restart(a.page);
    const afterAll = await text(a.root);
    check("after deleting all, a new conversation", (await shown(a.page)) === null && !/of two/.test(afterAll), afterAll.slice(0, 160));

    // A save reopens as saved, and opening it starts no model call.
    await say(a.root, "the reopened chat marker");
    const kept = (await save(a.root, chats)).writes.at(-1)?.split(" ")[1];
    const calls = async () => (await (await fetch(`${STUB}/__seen`)).json()).calls;
    const before = await calls();
    const b = await open(context, `element=1&view=chat&exchange_id=${kept}`);
    const reopened = await text(b.root);
    check("a save reopens as saved", b.ready && reopened.includes("the reopened chat marker") && /Opened a saved conversation/.test(reopened), reopened.slice(0, 160));
    check("and is reported as that chat", (await shown(b.page)) === kept);
    await b.page.waitForTimeout(2000);
    check("reopening asks the model nothing", (await calls()) === before, `${before} -> ${await calls()}`);

    // Tabs: two tabs of one browser run their own conversations on the same save.
    check("a second tab opens the same save at once", !/open in another tab/.test(reopened));
    await say(b.root, "only in the second tab");
    check("the first tab is unaffected", !(await text(a.root)).includes("only in the second tab"));
    await deleteChats([kept]);
    await b.page.waitForTimeout(1000);
    check("a tab keeps running a chat deleted elsewhere", (await text(b.root)).includes("only in the second tab"));
    const resaved = await save(b.root, chats);
    const replacement = resaved.writes.at(-1)?.split(" ");
    check("saving it stores a new chat", replacement?.[0] === "POST" && replacement[1] !== kept && !(kept in resaved.chats), JSON.stringify(resaved.writes.slice(-2)));

    // History: a conversation keeps the history it started in; a new launch takes the current one.
    await fetch(`${STUB}/__history?id=h2`);
    await startNew(b.root, false);
    await say(b.root, "after the switch, from New");
    const fromNew = (await save(b.root, chats)).writes.at(-1)?.split(" ")[1];
    check("New keeps the conversation's history", (await chats()).chats[fromNew]?.document?.history_id === "h1", (await chats()).chats[fromNew]?.document?.history_id);
    await restart(b.page);
    await say(b.root, "after the switch, from a launch");
    const fromLaunch = (await save(b.root, chats)).writes.at(-1)?.split(" ")[1];
    check("a new launch takes the current history", (await chats()).chats[fromLaunch]?.document?.history_id === "h2", (await chats()).chats[fromLaunch]?.document?.history_id);
    await fetch(`${STUB}/__history?id=h1`);

    // A visualization deleted while a tab shows it takes that tab's next save as a revision, and
    // stays deleted, as Galaxy keeps it.
    const v = await open(context, "dataset_id=dsaved&frame=1");
    await say(v.root, "the deleted visualization marker");
    const known = new Set((await visualizations()).visualizations.map((x) => x.id));
    const vid = (await save(v.root, visualizations)).visualizations.find((x) => !known.has(x.id))?.id;
    const listed = async () => (await (await fetch(`${STUB}/api/visualizations`, { headers: SESSION })).json()).map((x) => x.id);
    check("a visualization is saved", !!vid && (await listed()).includes(vid), String(vid));
    await fetch(`${STUB}/api/visualizations/${vid}`, { method: "PUT", headers: SESSION, body: JSON.stringify({ deleted: true }) });
    check("deleting it hides it from the list", !(await listed()).includes(vid));
    await say(v.root, "saved after the delete");
    const after = await save(v.root, visualizations);
    const stored = after.visualizations.find((x) => x.id === vid);
    check("the next save revises the deleted visualization", after.writes.at(-1) === `PUT ${vid}` && JSON.stringify(stored?.latest_revision?.config || {}).includes("saved after the delete"));
    check("which stays deleted", stored?.deleted === true && !(await listed()).includes(vid));

    for (const mode of ["chat", "visualization"]) await notebooks(context, mode);

    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
    await browser.close();
    process.exit(failed.length ? 1 : 0);
})();
