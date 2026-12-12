// Tests Olit as Galaxy AI's olit-plugin element: a reload starts anew, a saved chat reopens on another
// machine, where saving again must replace that chat. Also covers chats saved without a session,
// `question`, switching chats without a page reload, and the reported chat id.
const playwright = require("playwright");
const storedProvider = require("./stored-provider.cjs");
const BROWSER = process.env.BROWSER || "chromium";
const STUB = "http://127.0.0.1:8099";
const HOST = `${STUB}/plugins/visualizations/olit`;

const results = [];
function check(name, ok, detail) {
    results.push({ name, ok });
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

/** A fresh browser profile, so nothing of an earlier session is stored: another machine. */
async function machine(browser, url, booting = true) {
    const page = await (await browser.newContext()).newPage();
    await storedProvider(page, { provider: "openrouter", baseUrl: `${STUB}/v1`, apiKey: "sk-or-v1-stubkeystubkey", model: "stub-model" });
    await page.goto(url, { waitUntil: "domcontentloaded" });
    // The olit-plugin element, as Galaxy AI mounts it; locators reach into its shadow root.
    const frame = page.locator("olit-plugin");
    if (!booting) return { page, frame, ready: false };
    const ready = await frame
        .locator("text=/Ready\\./")
        .first()
        .waitFor({ timeout: 120000 })
        .then(() => true)
        .catch(() => false);
    return { page, frame, ready };
}

async function say(frame, text) {
    await frame.locator("#input").fill(text);
    await frame.locator("#send-btn").click();
    await frame.locator("text=Noted.").last().waitFor({ timeout: 60000 });
}

const stored = async () => (await fetch(`${STUB}/__chats`)).json();
const hosted = (page) => page.evaluate(() => window.__galaxyAi);
/** Returns the chat id the plugin last reported. */
const shown = async (page) =>
    (await hosted(page)).reports.filter((report) => report.type === "active").at(-1)?.exchange_id ?? null;

/** Save once the turn has ended, and wait for the write it makes; the stub serves every drive. */
async function save(frame) {
    const before = (await stored()).writes.length;
    await frame.locator("#save-btn:not([disabled])").click({ timeout: 30000 });
    for (let i = 0; i < 40; i++) {
        const now = await stored();
        if (now.writes.length > before) return now;
        await new Promise((r) => setTimeout(r, 250));
    }
    return stored();
}

(async () => {
    await fetch(`${STUB}/__script?name=plain`);
    const browser = await playwright[BROWSER].launch();

    const first = await machine(browser, `${HOST}?dataset_id=dsaved&element=1&view=chat`);
    check("the first machine boots", first.ready);
    await say(first.frame, "remember the saved session marker");
    const known = new Set(Object.keys((await stored()).chats));
    const saved = await save(first.frame);
    const made = Object.keys(saved.chats).filter((id) => !known.has(id));
    const id = made[0];
    const chat = saved.chats[id];
    check(
        "saving creates one Olit chat, with its turns and its session",
        made.length === 1 &&
            chat?.agent_type === "olit" &&
            chat.messages[0]?.query === "remember the saved session marker" &&
            chat.document?.olit_session !== undefined,
        JSON.stringify(saved.writes.slice(-2)),
    );

    check("saving reports the new chat id", (await shown(first.page)) === id, JSON.stringify((await hosted(first.page)).reports));

    // Galaxy keeps the chat: a reload without its id starts a new conversation and keeps nothing.
    await first.page.reload({ waitUntil: "domcontentloaded" });
    const reloaded = await first.page
        .locator("olit-plugin")
        .locator("text=/Ready\\./")
        .first()
        .waitFor({ timeout: 120000 })
        .then(() => true, () => false);
    const reloadedText = await first.frame.locator("#messages").innerText();
    check("Olit is ready after the reload", reloaded, reloadedText.replace(/\s+/g, " ").slice(0, 200));
    check("a reload starts a new conversation", (await shown(first.page)) === null,
        JSON.stringify((await hosted(first.page)).reports));
    check("without the earlier turns", !reloadedText.includes("remember the saved session marker"),
        reloadedText.replace(/\s+/g, " ").slice(0, 200));
    const afterReload = await stored();
    check("and leaves the saved chat as it was", afterReload.writes.at(-1) === `POST ${id}`,
        JSON.stringify(afterReload.writes.slice(-2)));

    const second = await machine(browser, `${HOST}?exchange_id=${id}&element=1&view=chat`);
    check("the second machine boots on the saved chat", second.ready);
    const text = await second.frame.locator("#messages").innerText();
    check(
        "the conversation comes back as saved",
        text.includes("remember the saved session marker"),
        text.replace(/\s+/g, " ").slice(0, 300),
    );
    check("it is said to be the saved session", /Opened a saved conversation/.test(text));
    check("nothing claims the load failed", !/Could not open saved conversation/.test(text));
    check("it reports the shown chat id", (await shown(second.page)) === id, JSON.stringify(await hosted(second.page)));

    await say(second.frame, "and one more turn");
    const after = await save(second.frame);
    check(
        "saving again replaces that chat rather than adding one",
        Object.keys(after.chats).length === Object.keys(saved.chats).length && after.writes.at(-1) === `PUT ${id}`,
        JSON.stringify(after.writes.slice(-2)),
    );

    // A chat saved without a session: turns only.
    const turns = [{ query: "Which aligner for RNA-seq?", response: "HISAT2 or STAR." }];
    await fetch(`${STUB}/__held?id=g1&turns=${encodeURIComponent(JSON.stringify(turns))}`);
    const held = await machine(browser, `${HOST}?exchange_id=g1&element=1&view=chat`);
    const heldText = await held.frame.locator("#messages").innerText();
    check(
        "a chat without a session opens from its questions and answers",
        held.ready && heldText.includes("Which aligner for RNA-seq?") && heldText.includes("HISAT2 or STAR."),
        heldText.replace(/\s+/g, " ").slice(0, 300),
    );
    check("it says that saving creates a new chat", /Saving creates a new chat and keeps this one/.test(heldText));
    await say(held.frame, "and for counting?");
    const continued = await save(held.frame);
    const added = continued.writes.at(-1);
    check(
        "saving it creates a new chat and keeps the original",
        /^POST c\d+$/.test(added) && continued.chats.g1.document === null,
        JSON.stringify(continued.writes.slice(-2)),
    );

    // A later command opens another chat without reloading the page.
    const marker = await held.page.evaluate(() => (window.__marker = Math.random()));
    await held.page.evaluate((chatId) => window.__command({ type: "open", exchange_id: chatId }), id);
    const switched = await held.frame
        .locator("text=and one more turn")
        .first()
        .waitFor({ timeout: 60000 })
        .then(() => true, () => false);
    check(
        "a later command opens the other chat in the same page and reports its id",
        switched &&
            (await shown(held.page)) === id &&
            (await held.page.evaluate(() => window.__marker)) === marker &&
            (await hosted(held.page)).mounts.length === 1,
        JSON.stringify((await hosted(held.page)).reports),
    );

    // A chat this user cannot open: another user's, or deleted.
    const missing = await machine(browser, `${HOST}?exchange_id=gone&element=1&view=chat`);
    const missingText = await missing.frame.locator("#messages").innerText();
    check(
        "an inaccessible chat shows an error and starts a new conversation",
        missing.ready && /Could not open saved conversation gone/.test(missingText),
        missingText.replace(/\s+/g, " ").slice(0, 300),
    );
    check("it reports the chat view only", (await shown(missing.page)) === null, JSON.stringify((await hosted(missing.page)).reports));

    // A question from Galaxy, put into a new conversation's input and not sent.
    const asked = await machine(browser, `${HOST}?question=${encodeURIComponent("count my datasets please")}&element=1&view=chat`);
    const inInput = asked.ready && (await asked.frame.locator("#input").inputValue()) === "count my datasets please";
    await new Promise((r) => setTimeout(r, 2000));
    const askedText = await asked.frame.locator("#messages").innerText();
    check("the question is put into the input once ready, unsent", inInput && !askedText.includes("count my datasets please"),
        askedText.slice(-200));

    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
    await browser.close();
    process.exit(failed.length ? 1 : 0);
})();
