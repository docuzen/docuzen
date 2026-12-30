// Browser check that unsaved edits are tracked and survive: the real frontend + the real
// sidecar (no model), in WebKit (what the packaged app runs) and Chromium. The unit tests use
// a stand-in editor; only the real one shows whether an untouched document counts as edited.
//
//   node tools/visual/unsaved.mjs            # both engines
//   ENGINE=webkit node tools/visual/unsaved.mjs
import { chromium, webkit } from "playwright";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchTree, cleanupStaged } from "./support.mjs";

process.env.TAURI_DEV_HOST ??= "127.0.0.1";
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const filler = Array.from({ length: 60 }, (_, i) => `Filler paragraph ${i + 1}, long enough to scroll.`).join("\n\n");
// Constructs the editor writes back differently, or renders after the document has loaded.
const MD = `---
title: Plan
---
Setext title
============

First paragraph.

- one
- two
    - nested
+ other marker

3) third
4) fourth

| a | b |
|---|:-:|
| 1 | [[ expand this ]] |

Inline $x^2$ and:

$$
\\int_0^1 x\\,dx
$$

\`\`\`mermaid
flowchart LR
  A --> B
\`\`\`

***

${filler}

Last paragraph.
`;
const HTML = `<!doctype html>
<html><head><title>Plan</title></head><body><h1>Plan</h1><p id="first">First paragraph.</p><p>Last paragraph.</p></body></html>
`;

let failures = 0;
function check(name, ok, detail = "") {
  if (!ok) failures++;
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail ? ` — ${detail}` : ""}`);
}

async function run(engineName, engine, kind, vitePort) {
  const dir = await mkdtemp(join(tmpdir(), "unsaved-"));
  const docPath = join(dir, kind === "md" ? "plan.md" : "plan.html");
  await writeFile(docPath, kind === "md" ? MD : HTML);
  const browser = await engine.launch(); // first: a missing browser must not leave servers running
  const srv = await launchTree(repoRoot, { vitePort, docPath }).catch(async (e) => {
    await browser.close();
    throw e;
  });
  const label = (s) => `${engineName} ${kind}: ${s}`;
  try {
    const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
    const root = kind === "md" ? page.locator("#editor") : page.frameLocator("iframe.htmlframe").locator("body");
    const ready = async () => {
      await root.locator("h1").waitFor({ state: "visible", timeout: 30_000 });
      await page.waitForTimeout(1500); // mermaid, math and the 200 ms edit listener have all run
    };
    const dirty = () => page.locator("#tabs .tab.dirty").count();
    const type = async (text) => {
      if (kind === "html") await page.locator("#htmlEditToggle").click();
      await root.locator("p", { hasText: "First paragraph" }).click();
      await page.keyboard.press("End");
      await page.keyboard.type(text);
      await page.waitForTimeout(600);
    };
    await page.goto(srv.url);
    await ready();
    check(label("an untouched document is not marked as edited"), (await dirty()) === 0);

    await type(" typed");
    check(label("typing marks the tab"), (await dirty()) === 1);
    check(label("the file is not written"), !(await readFile(docPath, "utf8")).includes("typed"));

    let question = "";
    page.once("dialog", (d) => ((question = d.message()), d.dismiss()));
    await page.locator("#tabs .tab .tclose").first().click();
    await page.waitForTimeout(300);
    check(label("closing asks, and Cancel keeps the tab"), /without saving/.test(question) && (await dirty()) === 1, question);

    await page.reload(); // as after a quit: only localStorage and the file are left
    await ready();
    check(label("the edits come back after a restart"), (await root.innerText()).includes("typed") && (await dirty()) === 1);

    if (kind === "md") {
      const at = await page.locator(".doc").evaluate((d) => ((d.scrollTop = 900), d.scrollTop));
      await writeFile(docPath, MD.replace("Last paragraph.", "Last paragraph, changed elsewhere."));
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.waitForTimeout(500);
      const said = await page.locator("#docNotice").innerText().catch(() => "");
      check(label("coming back says the file changed"), /changed on disk/.test(said), said);
      check(label("the reader's place is kept"), (await page.locator(".doc").evaluate((d) => d.scrollTop)) === at);
    }
  } finally {
    await browser.close();
    await srv.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

const engines = { webkit, chromium };
const names = process.env.ENGINE ? [process.env.ENGINE] : Object.keys(engines);
let port = 4650;
await Promise.all(names.flatMap((n) => (process.env.KIND ? [process.env.KIND] : ["md", "html"]).map((kind) => run(n, engines[n], kind, port++))));
await cleanupStaged();
console.log(failures ? `\n${failures} failure(s)` : "\nall ok");
process.exit(failures ? 1 : 0);
