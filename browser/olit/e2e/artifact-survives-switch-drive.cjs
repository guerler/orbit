// The invariant the ownership rule exists for: an artifact made in a conversation is still there
// when the conversation is reopened. Galaxy keeps the conversation, so reopening its save replaces
// the agent and the shell's memory, and only what was saved comes back.
const { chromium } = require("playwright");
const APP = (process.env.APP_URL || "http://localhost:5173/") + "?dataset_id=d1";
const STUB = "http://127.0.0.1:8099";

const results = [];
function check(name, ok, detail) {
    results.push({ name, ok });
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const paneFrames = (p) => p.evaluate(() => document.querySelectorAll("#artifact-content iframe").length);
async function reopenSaved(page) {
    const stored = async () => (await fetch(`${STUB}/__visualizations`)).json();
    const known = new Set((await stored()).visualizations.map((v) => v.id));
    await page.click("#save-btn:not([disabled])", { timeout: 30000 });
    let made;
    for (let i = 0; i < 40 && !made; i++) {
        made = (await stored()).visualizations.find((v) => !known.has(v.id));
        if (!made) await new Promise((r) => setTimeout(r, 250));
    }
    await page.goto(`${process.env.APP_URL || "http://localhost:5173/"}?visualization_id=${made?.id}`, {
        waitUntil: "domcontentloaded",
    });
    return made;
}

(async () => {
    const browser = await chromium.launch();
    const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
    await context.addCookies([{ name: "galaxysession", value: "e2e", url: process.env.APP_URL || "http://localhost:5173/" }]);
    const page = await context.newPage();
    const logs = [];
    page.on("console", (m) => logs.push(`[${m.type()}] ${m.text()}`));
    page.on("pageerror", (e) => logs.push(`[pageerror] ${e.message}`));
    await page.goto(APP, { waitUntil: "domcontentloaded" });

    const booted = await page.waitForFunction(
        () => /Ready\./.test(document.body.innerText), null, { timeout: 120000 })
        .then(() => true).catch(() => false);
    check("the agent boots", booted, booted ? "" : (await page.innerText("body")).slice(0, 200));
    if (!booted) {
        console.log(logs.slice(-20).join("\n"));
        await browser.close();
        process.exit(1);
    }

    // A turn that produces a visualization artifact.
    await fetch(`${STUB}/__script?name=visualization`);
    await fetch(`${STUB}/__forget`);
    await page.fill("#input", "open the structure in a viewer");
    await page.click("#send-btn");
    const made = await page.waitForFunction(
        () => document.querySelectorAll("#artifact-content iframe").length > 0,
        null, { timeout: 90000 }).then(() => true).catch(() => false);
    check("a turn produces an artifact", made, `${await paneFrames(page)} frame(s)`);
    if (!made) {
        await browser.close();
        process.exit(1);
    }

    check("the conversation is saved", !!(await reopenSaved(page)));
    const rebooted = await page.waitForFunction(
        () => /Ready\./.test(document.body.innerText), null, { timeout: 120000 })
        .then(() => true).catch(() => false);
    check("the agent comes back on the save", rebooted);
    const survived = await page.waitForFunction(
        () => document.querySelectorAll("#artifact-content iframe").length > 0,
        null, { timeout: 30000 }).then(() => true).catch(() => false);
    check("the artifact is still shown after reopening", survived, `${await paneFrames(page)} frame(s)`);

    check("the pane offers its button again, so the artifact is reachable",
        !(await page.evaluate(() => document.querySelector("#artifact-btn").classList.contains("hidden"))));

    await browser.close();
    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
    process.exit(failed.length ? 1 : 0);
})();
