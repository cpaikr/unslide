import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { parseNotes, type ViewerNote } from "../src/unslide/notes.js";
import { PresentationViewer } from "../src/unslide/react.js";
import { writeReportHtml } from "../src/unslide/render.js";
import { runUnslide } from "./runtime.js";

const documentId = "6c1e2f0a-8b3d-4f5e-9a7b-2c4d6e8f0a1b";
const storageKey = `unslide:notes:${documentId}`;

const styles = `
* { box-sizing: border-box; }
body { margin: 0; background: #d8dcd8; font-family: Arial, sans-serif; }
main { display: grid; gap: 24px; justify-content: center; padding: 24px 0; }
[data-unslide-page] { width: 600px; height: 340px; padding: 32px; background: white; overflow: hidden; }
h2 { margin: 0 0 12px; font-size: 28px; }
p { margin: 0 0 12px; font-size: 18px; }
.cards { display: flex; gap: 16px; }
.card { width: 160px; height: 90px; padding: 12px; border: 1px solid #ccd; }
.card span { font-size: 12px; }
.card strong { display: block; font-size: 24px; }
`;

function Report() {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="unslide-protocol" content="1" />
        <title>Targets fixture</title>
        <style>{styles}</style>
      </head>
      <body>
        <main>
          <article data-unslide-page="summary">
            <h2>Summary</h2>
            <p>Costs grew slower. Net revenue grew in every region.</p>
            <div className="cards">
              <div className="card">
                <span>Gross margin</span>
                <strong>41.7%</strong>
              </div>
              <div className="card">
                <span>Churn</span>
                <strong>3.8%</strong>
              </div>
            </div>
          </article>
          <article data-unslide-page="detail">
            <h2>Detail</h2>
            <p>
              Revenue grew fastest in the north.
              <br />
              Margins <span style={{ display: "none" }}>internal </span>held.
            </p>
            <p>
              <a href="#linked">Read the regional notes</a>
            </p>
            <div className="scroller" style={{ height: "24px", overflow: "auto" }}>
              Line one of the appendix.
              <br />
              Line two.
              <br />
              Deep in the box.
            </div>
          </article>
        </main>
        <PresentationViewer documentId={documentId} />
      </body>
    </html>
  );
}

async function scenario(run: (browser: Browser, path: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(resolve(tmpdir(), "unslide-viewer-targets-"));
  const browser = await chromium.launch();
  try {
    const path = resolve(directory, "report.html");
    await runUnslide(writeReportHtml({ document: <Report />, outputPath: path }));
    await run(browser, path);
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
}

async function open(
  browser: Browser,
  path: string,
  options: { fragment?: string; stored?: Record<string, unknown[]> } = {},
): Promise<{ page: Page; problems: string[] }> {
  const context = await browser.newContext({
    viewport: { width: 1200, height: 900 },
    deviceScaleFactor: 1,
    acceptDownloads: true,
  });
  // tsx names nested functions in evaluated callbacks through a helper the
  // browser does not have.
  await context.addInitScript({ content: "globalThis.__name = (target) => target;" });
  const page = await context.newPage();
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text());
  });
  await page.addInitScript(
    ({ key, stored, id }) => {
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText(text: string) {
            Object.assign(window, { copiedText: text });
            return Promise.resolve();
          },
        },
      });
      if (stored && !sessionStorage.getItem("seeded")) {
        sessionStorage.setItem("seeded", "1");
        localStorage.setItem(
          key,
          JSON.stringify({
            format: "unslide-notes",
            version: 1,
            documentId: id,
            pageOrder: [],
            pages: stored,
          }),
        );
      }
    },
    { key: storageKey, stored: options.stored ?? null, id: documentId },
  );
  await page.goto(`${pathToFileURL(path).href}${options.fragment ?? ""}`);
  return { page, problems };
}

/** Client rectangle of `text` inside the first element matching `selector`. */
function textBox(page: Page, selector: string, text: string) {
  return page.evaluate(
    ({ selector, text }) => {
      const element = document.querySelector(selector)!;
      const node = Array.from(element.childNodes).find(
        (child): child is Text => child instanceof Text && child.data.includes(text),
      )!;
      const range = document.createRange();
      const at = node.data.indexOf(text);
      range.setStart(node, at);
      range.setEnd(node, at + text.length);
      const box = range.getBoundingClientRect();
      return { left: box.left, top: box.top, right: box.right, bottom: box.bottom };
    },
    { selector, text },
  );
}

function elementBox(page: Page, selector: string) {
  return page.evaluate((selector) => {
    const box = document.querySelector(selector)!.getBoundingClientRect();
    return { left: box.left, top: box.top, right: box.right, bottom: box.bottom };
  }, selector);
}

/** The reader's first input: a pointer that moves. */
async function wake(page: Page): Promise<void> {
  await page.mouse.move(10, 10);
  await page.mouse.move(14, 12);
}

async function dragOver(page: Page, selector: string, text: string): Promise<void> {
  const box = await textBox(page, selector, text);
  const y = (box.top + box.bottom) / 2;
  await page.mouse.move(box.left + 1, y);
  await page.mouse.down();
  await page.mouse.move(box.right - 1, y, { steps: 8 });
  await page.mouse.up();
}

function stored(page: Page): Promise<Record<string, ViewerNote[]>> {
  return page.evaluate(
    (key) => JSON.parse(localStorage.getItem(key) ?? "null")?.pages ?? {},
    storageKey,
  );
}

/** Marks and outlines drawn for notes, with the note boxes, in client pixels. */
function drawn(page: Page) {
  return page.evaluate(() => {
    const shadow = document.querySelector("unslide-viewer")!.shadowRoot!;
    const boxes = (selector: string) =>
      Array.from(shadow.querySelectorAll(selector), (element) => {
        const box = element.getBoundingClientRect();
        return { left: box.left, top: box.top, right: box.right, bottom: box.bottom };
      });
    return {
      marks: boxes(".mark"),
      outlines: boxes(".outline"),
      pins: boxes(".pin"),
      notes: boxes(".note"),
      texts: Array.from(
        shadow.querySelectorAll<HTMLTextAreaElement>(".note textarea"),
        (n) => n.value,
      ),
    };
  });
}

function pressed(page: Page, name: RegExp) {
  return page.getByRole("button", { name }).getAttribute("aria-pressed");
}

function hoverLabel(page: Page) {
  return page.evaluate(() => {
    const shadow = document.querySelector("unslide-viewer")!.shadowRoot!;
    const box = shadow.querySelector<HTMLElement>(".hover")!;
    return box.hidden ? null : shadow.querySelector(".hover-label")!.textContent;
  });
}

function near(actual: number, expected: number, tolerance = 1.5): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not near ${expected}`);
}

test("the text tool attaches a note to a selection that follows it into presentation", async () => {
  await scenario(async (browser, path) => {
    const { page, problems } = await open(browser, path);
    await wake(page);
    await page.keyboard.press("t");
    assert.equal(await pressed(page, /^Note on text/), "true");

    await dragOver(page, '[data-unslide-page="summary"] p', "revenue grew");
    // The note opens once the release settles, so wait for its editor.
    await page.waitForFunction(
      () =>
        document.querySelector("unslide-viewer")?.shadowRoot?.activeElement instanceof
        HTMLTextAreaElement,
    );
    await page.keyboard.insertText("Which regions?");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    assert.equal(await pressed(page, /^Note on text/), "false", "Esc leaves the tool");

    const [note] = (await stored(page)).summary ?? [];
    assert.deepEqual(note?.target, {
      kind: "text",
      quote: "revenue grew",
      prefix: "Summary Costs grew slower. Net ",
      suffix: " in every region. Gross margin 4",
    });
    assert.equal(note?.anchor, "revenue grew");

    const check = async () => {
      const text = await textBox(page, '[data-unslide-page="summary"] p', "revenue grew");
      const { marks, pins, texts } = await drawn(page);
      // The note is in the panel; on the page only its text is marked.
      assert.deepEqual(texts, ["Which regions?"]);
      assert.equal(marks.length, 1);
      assert.equal(pins.length, 0);
      near(marks[0]!.left, text.left);
      near(marks[0]!.right, text.right);
      near(marks[0]!.top, text.top);
    };
    await check();

    await page.keyboard.press("p");
    await page.keyboard.press("Home");
    await check();
    await page.keyboard.press("Escape");

    await page.reload();
    await wake(page);
    await check();
    assert.deepEqual(problems, []);
  });
});

test("the element tool detects, walks, and attaches to report elements", async () => {
  await scenario(async (browser, path) => {
    const { page, problems } = await open(browser, path);
    await wake(page);
    await page.keyboard.press("e");
    assert.equal(await pressed(page, /^Note on element/), "true");

    // The label inside the card is too small, so its card is detected.
    const label = await textBox(page, ".card span", "Gross margin");
    const point = { x: label.left + 4, y: (label.top + label.bottom) / 2 };
    const hover = async () => {
      await page.mouse.move(point.x + 1, point.y);
      await page.mouse.move(point.x, point.y);
    };
    await hover();
    assert.equal(await hoverLabel(page), "<div.card>");
    await page.mouse.click(point.x, point.y);
    await page.keyboard.insertText("Source?");
    await page.keyboard.press("Escape");
    const [note] = (await stored(page)).summary ?? [];
    assert.deepEqual(note?.target, {
      kind: "element",
      selector: ":scope > div:nth-child(3) > div:nth-child(1)",
    });
    assert.equal(note?.anchor, "Gross margin 41.7%");

    // The keys walk the tree; Enter attaches to what the label names.
    await hover();
    await page.keyboard.press("Shift+ArrowUp");
    assert.equal(await hoverLabel(page), "<div.cards>");
    await page.keyboard.press("Shift+ArrowUp");
    assert.equal(await hoverLabel(page), "Page: click to place a note here");
    // Down leads back toward the element under the pointer.
    await page.keyboard.press("Shift+ArrowDown");
    assert.equal(await hoverLabel(page), "<div.cards>");
    await page.keyboard.press("Shift+ArrowDown");
    assert.equal(await hoverLabel(page), "<div.card>");
    const heading = await elementBox(page, '[data-unslide-page="summary"] h2');
    await page.mouse.move(heading.left + 3, heading.top + 3);
    assert.equal(await hoverLabel(page), "<h2>");
    await page.keyboard.press("Shift+ArrowDown");
    assert.equal(await hoverLabel(page), "<h2>", "a heading has no pickable child");
    await page.keyboard.press("Enter");
    await page.keyboard.insertText("Rename");
    await page.keyboard.press("Escape");

    // A click after walking attaches to the walked-to element, not the one below.
    await hover();
    await page.keyboard.press("Shift+ArrowUp");
    await page.mouse.click(point.x, point.y);
    await page.keyboard.insertText("Add a third card");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    assert.equal(await pressed(page, /^Note on element/), "false");
    assert.equal(await hoverLabel(page), null);
    assert.deepEqual(
      // Stored in reading order.
      ((await stored(page)).summary ?? []).map((item) => item.target),
      [
        { kind: "element", selector: ":scope > h2:nth-child(1)" },
        { kind: "element", selector: ":scope > div:nth-child(3) > div:nth-child(1)" },
        { kind: "element", selector: ":scope > div:nth-child(3)" },
      ],
    );

    const card = await elementBox(page, ".card");
    const row = await elementBox(page, ".cards");
    const { outlines } = await drawn(page);
    assert.equal(outlines.length, 3);
    // Drawn in reading order: heading, card, row.
    for (const [outline, box] of [
      [outlines[1]!, card],
      [outlines[2]!, row],
    ] as const) {
      // The outline sits 4 px outside the element.
      near(outline.left, box.left - 4);
      near(outline.right, box.right + 4);
    }
    assert.deepEqual(problems, []);
  });
});

test("in presentation the element tool picks only the shown page", async () => {
  await scenario(async (browser, path) => {
    const { page, problems } = await open(browser, path, { fragment: "#present=detail" });
    await wake(page);
    await page.keyboard.press("e");
    assert.equal(await hoverLabel(page), null, "the backdrop is not a page");
    const heading = await elementBox(page, '[data-unslide-page="detail"] h2');
    await page.mouse.click(heading.left + 10, (heading.top + heading.bottom) / 2);
    await page.keyboard.insertText("Rename");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    assert.equal(
      await page.evaluate(() =>
        Boolean(document.querySelector("unslide-viewer")!.shadowRoot!.querySelector(".presenting")),
      ),
      true,
      "Esc leaves the tool before presentation mode",
    );
    assert.deepEqual((await stored(page)).detail?.[0]?.target, {
      kind: "element",
      selector: ":scope > h2:nth-child(1)",
    });

    // A report link under the picker does not navigate.
    await page.keyboard.press("e");
    const link = await elementBox(page, '[data-unslide-page="detail"] a');
    await page.mouse.click(link.left + 8, (link.top + link.bottom) / 2);
    await page.keyboard.insertText("Link target");
    await page.keyboard.press("Escape");
    assert.equal(await page.evaluate(() => window.location.hash), "#present=detail");
    assert.equal((await stored(page)).detail?.[1]?.target?.kind, "element");
    assert.deepEqual(problems, []);
  });
});

test("N attaches to selected text, and a selection across pages is refused", async () => {
  await scenario(async (browser, path) => {
    const { page, problems } = await open(browser, path);
    await wake(page);
    await dragOver(page, '[data-unslide-page="detail"] p', "fastest");
    await page.keyboard.press("n");
    await page.keyboard.insertText("Since when?");
    await page.keyboard.press("Escape");
    assert.equal((await stored(page)).detail?.[0]?.target?.kind, "text");

    // A line break reads as a space, so words on either side stay apart, and
    // hidden text is not part of what was selected.
    await page.evaluate(() => {
      const texts = Array.from(
        document.querySelector('[data-unslide-page="detail"] p')!.childNodes,
      ).filter((node): node is Text => node instanceof Text && node.data.trim() !== "");
      const [before, after] = [texts[0]!, texts[texts.length - 1]!];
      const range = document.createRange();
      range.setStart(before, before.data.indexOf("north"));
      range.setEnd(after, after.data.indexOf("held") + "held".length);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
    });
    await page.keyboard.press("n");
    await page.keyboard.insertText("Two lines");
    await page.keyboard.press("Escape");
    const lines = (await stored(page)).detail?.[1]?.target;
    assert.equal(lines?.kind === "text" ? lines.quote : null, "north. Margins held");

    await page.evaluate(() => {
      const range = document.createRange();
      range.setStart(document.querySelector('[data-unslide-page="summary"] p')!.firstChild!, 4);
      range.setEnd(document.querySelector('[data-unslide-page="detail"] p')!.firstChild!, 7);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
    });
    await page.keyboard.press("n");
    assert.match(
      await page.evaluate(
        () =>
          document.querySelector("unslide-viewer")!.shadowRoot!.querySelector(".toast")!
            .textContent,
      ),
      /^Select text within one page/,
    );
    assert.equal((await drawn(page)).texts.length, 2);
    assert.deepEqual(problems, []);
  });
});

test("a note whose target is gone stays at its saved point and exports its target", async () => {
  const note = (id: string, target: unknown) => ({
    id,
    text: `note ${id}`,
    x: 0.25,
    y: 0.5,
    anchor: "Summary",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    target,
  });
  await scenario(async (browser, path) => {
    const { page, problems } = await open(browser, path, {
      stored: {
        summary: [
          note("a", { kind: "text", quote: "no longer here", prefix: "", suffix: "" }),
          note("b", { kind: "element", selector: ":scope > table:nth-child(9)" }),
          note("c", { kind: "text", quote: "" }),
          note("d", { kind: "text", quote: "grew", prefix: "Net revenue ", suffix: " in every" }),
        ],
      },
    });
    await wake(page);
    const summary = await elementBox(page, '[data-unslide-page="summary"]');
    const { marks, outlines, pins, notes } = await drawn(page);
    assert.equal(outlines.length, 0);
    assert.equal(marks.length, 1, "only the quote still in the page is marked");
    assert.equal(notes.length, 4, "every note is in the panel");
    // The others are numbered pins whose corner is at the saved point.
    assert.equal(pins.length, 3);
    for (const box of pins) {
      near(box.left, summary.left + (summary.right - summary.left) * 0.25);
      near(box.bottom, summary.top + (summary.bottom - summary.top) * 0.5);
    }
    // "grew" appears twice on the page; the saved context picks the second.
    const first = await textBox(page, '[data-unslide-page="summary"] p', "Costs grew");
    const second = await textBox(page, '[data-unslide-page="summary"] p', "revenue grew");
    near(marks[0]!.right, second.right);
    assert.ok(marks[0]!.left > first.right);

    await page.keyboard.press("c");
    await page.waitForFunction(() => "copiedText" in window);
    const copied = await page.evaluate(
      () => (window as unknown as { copiedText: string }).copiedText,
    );
    assert.match(copied, /^- on "no longer here": note a$/m);
    assert.match(copied, /^- on <table> near "Summary": note b$/m);
    assert.match(copied, /^- near "Summary": note c$/m);
    assert.match(copied, /^- on "grew": note d$/m);

    const downloadEvent = page.waitForEvent("download");
    await page.keyboard.press("d");
    const file = await readFile(await (await downloadEvent).path(), "utf8");
    const parsed = parseNotes(file);
    assert.equal(parsed.kind, "notes");
    if (parsed.kind !== "notes") return;
    const targets = (parsed.pages.get("summary") ?? []).map((item) => item.target?.kind ?? null);
    assert.deepEqual(targets.sort(), ["element", "text", "text", null].sort());
    assert.deepEqual(problems, []);
  });
});

test("equal quote matches go to the saved point, and a replaced element is not outlined", async () => {
  const note = (id: string, x: number, anchor: string, target: unknown) => ({
    id,
    text: `note ${id}`,
    x,
    y: 0.3,
    anchor,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    target,
  });
  const grew = { kind: "text", quote: "grew", prefix: "", suffix: "" };
  const heading = { kind: "element", selector: ":scope > h2:nth-child(1)" };
  await scenario(async (browser, path) => {
    const { page, problems } = await open(browser, path, {
      stored: {
        summary: [
          note("left", 0.05, "grew", grew),
          note("right", 0.95, "grew", grew),
          note("same", 0.5, "Summary", heading),
          // A rebuild put another heading at this path.
          note("replaced", 0.5, "Overview", heading),
        ],
      },
    });
    await wake(page);
    const first = await textBox(page, '[data-unslide-page="summary"] p', "Costs grew");
    const second = await textBox(page, '[data-unslide-page="summary"] p', "revenue grew");
    const { marks, outlines } = await drawn(page);
    assert.equal(marks.length, 2);
    near(marks[0]!.right, first.right);
    near(marks[1]!.right, second.right);
    assert.equal(outlines.length, 1, "only the unchanged heading is outlined");
    assert.deepEqual(problems, []);
  });
});

test("the panel lists notes and pins point notes; V, J, K, B, and Shift+wheel work", async () => {
  await scenario(async (browser, path) => {
    const { page, problems } = await open(browser, path);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await wake(page);
    const panelShown = () =>
      page.evaluate(
        () =>
          !document
            .querySelector("unslide-viewer")!
            .shadowRoot!.querySelector<HTMLElement>(".panel")!.hidden,
      );
    // Nothing to list yet, so the panel waits.
    assert.equal(await panelShown(), false);
    assert.equal(await pressed(page, /^Notes panel/), "false");

    // The first note opens the panel by itself, and it closes with the last one.
    await page.keyboard.press("n");
    await page.keyboard.insertText("Gone soon");
    await page.locator("unslide-viewer .note").getByRole("button", { name: "Delete note" }).click();
    assert.equal(await panelShown(), false);

    // A note without a target is a numbered pin, with the same number in its card.
    await page.keyboard.press("n");
    await page.keyboard.insertText("Whole page");
    await page.keyboard.press("Escape");
    assert.equal(await panelShown(), true);
    const { pins, notes } = await drawn(page);
    assert.equal(pins.length, 1);
    assert.equal(notes.length, 1);
    assert.equal(await page.locator("unslide-viewer .note .badge").textContent(), "1");
    await page.locator("unslide-viewer .pin").click();
    assert.equal(
      await page.evaluate(
        () =>
          (
            document.querySelector("unslide-viewer")!.shadowRoot!
              .activeElement as HTMLTextAreaElement
          ).value,
      ),
      "Whole page",
    );
    await page.keyboard.press("Escape");

    // Pins renumber after a deletion, and focus moves to the next card.
    await page.keyboard.press("n");
    await page.keyboard.insertText("Second");
    await page.keyboard.press("Escape");
    assert.deepEqual(await page.locator("unslide-viewer .pin").allTextContents(), ["1", "2"]);
    await page.locator("unslide-viewer .note").first().hover();
    await page
      .locator("unslide-viewer .note")
      .first()
      .getByRole("button", { name: "Delete note" })
      .click();
    assert.deepEqual(await page.locator("unslide-viewer .pin").allTextContents(), ["1"]);
    assert.equal(await page.locator("unslide-viewer .note .badge").textContent(), "1");
    await page.keyboard.press("Escape");

    // B hides the panel with every pin, and shows them again.
    await page.keyboard.press("b");
    assert.equal(await panelShown(), false);
    assert.equal((await drawn(page)).pins.length, 0);
    await page.keyboard.press("b");
    assert.equal(await panelShown(), true);
    assert.equal((await drawn(page)).pins.length, 1);

    // Shift+wheel walks like Shift+Up and Shift+Down; V puts the tool away.
    await page.keyboard.press("e");
    const label = await textBox(page, ".card span", "Gross margin");
    await page.mouse.move(label.left + 5, label.top + 4);
    await page.mouse.move(label.left + 4, label.top + 4);
    assert.equal(await hoverLabel(page), "<div.card>");
    await page.keyboard.down("Shift");
    await page.mouse.wheel(0, -100);
    await page.waitForFunction(
      () =>
        document.querySelector("unslide-viewer")!.shadowRoot!.querySelector(".hover-label")!
          .textContent === "<div.cards>",
    );
    await page.mouse.wheel(0, 100);
    await page.waitForFunction(
      () =>
        document.querySelector("unslide-viewer")!.shadowRoot!.querySelector(".hover-label")!
          .textContent === "<div.card>",
    );
    await page.keyboard.up("Shift");
    await page.keyboard.press("v");
    assert.equal(await pressed(page, /^Select/), "true");
    assert.equal(await pressed(page, /^Note on element/), "false");

    // J and K turn pages, in the document and while presenting.
    await page.setViewportSize({ width: 1200, height: 420 });
    const top = (id: string) =>
      page.evaluate(
        (id) => document.querySelector(`[data-unslide-page="${id}"]`)!.getBoundingClientRect().top,
        id,
      );
    // The next page's top comes as close to the top of the screen as the document allows.
    const before = await top("detail");
    await page.keyboard.press("j");
    await page.waitForFunction(
      () =>
        window.scrollY > 0 &&
        window.scrollY >= document.documentElement.scrollHeight - innerHeight - 1,
    );
    assert.ok((await top("detail")) < before);
    await page.keyboard.press("k");
    await page.waitForFunction(
      () =>
        Math.abs(
          document.querySelector('[data-unslide-page="summary"]')!.getBoundingClientRect().top,
        ) < 1,
    );
    assert.ok((await top("summary")) > -1);
    await page.keyboard.press("p");
    // Tab from the page reaches the viewer's own controls, the panel included.
    const reached = new Set<string>();
    for (let step = 0; step < 24; step += 1) {
      await page.keyboard.press("Tab");
      reached.add(
        await page.evaluate(() => {
          const active = document.querySelector("unslide-viewer")!.shadowRoot!.activeElement;
          return active?.closest(".panel") ? "panel" : active?.closest(".toolbar") ? "toolbar" : "";
        }),
      );
    }
    assert.ok(reached.has("panel") && reached.has("toolbar"));
    // Tabbing may end in a note's editor, where J would type; the keys act from outside it.
    await page.evaluate(() =>
      (
        document.querySelector("unslide-viewer")!.shadowRoot!.activeElement as HTMLElement | null
      )?.blur(),
    );
    await page.keyboard.press("j");
    assert.equal(new URL(page.url()).hash, "#present=detail");
    await page.keyboard.press("k");
    assert.equal(new URL(page.url()).hash, "#present=summary");
    await page.keyboard.press("Escape");

    // Narrow screens: the tools are one menu, and the panel a bottom sheet.
    await page.setViewportSize({ width: 360, height: 700 });
    await page.getByRole("button", { name: /^Tool: Select/ }).click();
    await page.getByRole("menuitemradio", { name: /Note on text/ }).click();
    assert.equal(
      await page.getByRole("button", { name: /^Tool: Note on text/ }).getAttribute("aria-expanded"),
      "false",
    );
    const sheet = await page.locator("unslide-viewer .panel").boundingBox();
    assert.equal(sheet?.x, 0);
    assert.equal(Math.round((sheet?.y ?? 0) + (sheet?.height ?? 0)), 700);
    assert.deepEqual(problems, []);
  });
});

test("revealing a note scrolls report elements that clip its text", async () => {
  await scenario(async (browser, path) => {
    const { page, problems } = await open(browser, path, {
      stored: {
        detail: [
          {
            id: "deep",
            text: "Check the appendix",
            x: 0.5,
            y: 0.9,
            anchor: "Deep in the box.",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            // The quote starts in the scrolling element's own text.
            target: { kind: "text", quote: "Deep in the box.", prefix: "Line two. ", suffix: "" },
          },
        ],
      },
    });
    await wake(page);
    const clipped = () =>
      page.evaluate(() => {
        const box = document.querySelector(".scroller")!;
        const text = Array.from(box.childNodes).find((node) => node.textContent?.includes("Deep"))!;
        const range = document.createRange();
        range.selectNodeContents(text);
        const shape = range.getBoundingClientRect();
        const area = box.getBoundingClientRect();
        return shape.top < area.top - 1 || shape.bottom > area.bottom + 1;
      });
    assert.equal(await clipped(), true);
    await page.locator("unslide-viewer .note-foot").click();
    assert.equal(await clipped(), false);
    assert.deepEqual(problems, []);
  });
});

function pointNote(id: string, text: string, y: number) {
  return {
    id,
    text,
    x: 0.5,
    y,
    anchor: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

test("a multiline note fits when its hidden page scrolls into view", async () => {
  await scenario(async (browser, path) => {
    const text = "One\nTwo\nThree\nFour\nFive\n" + "Long review comment. ".repeat(5);
    const { page, problems } = await open(browser, path, {
      stored: { detail: [pointNote("later", text, 0.3)] },
    });
    await page.setViewportSize({ width: 1200, height: 300 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await wake(page);
    const editor = page.locator("unslide-viewer .note textarea");
    await editor.waitFor({ state: "attached" });
    assert.equal(await editor.isVisible(), false);
    await page.keyboard.press("j");
    await editor.waitFor({ state: "visible" });
    assert.equal(await editor.inputValue(), text);
    assert.ok(await editor.evaluate((el) => el.clientHeight >= el.scrollHeight));
    await page.setViewportSize({ width: 360, height: 600 });
    assert.ok(await editor.evaluate((el) => el.clientHeight >= el.scrollHeight));
    assert.deepEqual(problems, []);
  });
});

test("revealing a pin scrolls horizontally or moves the panel at the document edge", async () => {
  await scenario(async (browser, path) => {
    const { page, problems } = await open(browser, path, {
      stored: {
        summary: [
          { ...pointNote("right", "Right edge", 0.2), x: 0.9 },
          { ...pointNote("left", "Left edge", 0.4), x: 0.01 },
        ],
      },
    });
    await page.setViewportSize({ width: 800, height: 600 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await wake(page);
    const report = page.locator('[data-unslide-page="summary"]');
    const original = await report.boundingBox();
    const panel = page.locator("unslide-viewer .panel");
    const pins = page.locator("unslide-viewer .pin");
    const right = (await pins.first().boundingBox())!;
    assert.ok(right.x > (await panel.boundingBox())!.x);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 800);
    await page.locator("unslide-viewer .note-foot").first().click();
    const moved = (await panel.boundingBox())!;
    assert.ok(moved.x + moved.width <= right.x);
    assert.deepEqual(await report.boundingBox(), original);
    const editor = page.getByRole("textbox").first();
    assert.ok(await editor.evaluate((el) => el.matches(":focus")));
    await page.keyboard.insertText("Edited ");
    assert.match(await editor.inputValue(), /Edited /);
    await page.keyboard.press("Escape");
    await page.keyboard.press("p");
    const fitted = (await report.boundingBox())!;
    assert.ok(fitted.x + fitted.width <= (await panel.boundingBox())!.x);
    await page.keyboard.press("Escape");

    // With spare scroll range, the panel can stay on the right.
    await page.addStyleTag({ content: "main { width: 1400px; }" });
    await page.setViewportSize({ width: 820, height: 600 });
    await page.waitForFunction(() => {
      const pin = document.querySelector("unslide-viewer")!.shadowRoot!.querySelector(".pin")!;
      return pin.getBoundingClientRect().left > innerWidth;
    });
    await page.keyboard.press("Shift+J");
    assert.ok((await pins.last().boundingBox())!.x < 0);
    assert.ok(await page.evaluate(() => window.scrollX > 0));
    const revealed = (await pins.first().boundingBox())!;
    assert.ok(revealed.x + revealed.width <= (await panel.boundingBox())!.x + 1);
    await page.keyboard.press("Shift+J");
    assert.ok((await pins.last().boundingBox())!.x >= 0);
    assert.deepEqual(problems, []);
  });
});

test("the panel lists the pages in view; Shift+J and Shift+K go to notes; ? lists the keys", async () => {
  await scenario(async (browser, path) => {
    const { page, problems } = await open(browser, path, {
      stored: {
        summary: [pointNote("a", "First", 0.2)],
        detail: [pointNote("b", "Second", 0.3), pointNote("c", "Third", 0.6)],
      },
    });
    await page.emulateMedia({ reducedMotion: "reduce" });
    // Only the first page is in view.
    await page.setViewportSize({ width: 1200, height: 300 });
    await wake(page);
    const panel = () =>
      page.evaluate(() => {
        const shadow = document.querySelector("unslide-viewer")!.shadowRoot!;
        const more = (side: string) => {
          const control = shadow.querySelector<HTMLElement>(`.more-${side}`)!;
          return control.hidden ? null : control.textContent;
        };
        return {
          listed: Array.from(
            shadow.querySelectorAll<HTMLTextAreaElement>(".group:not([hidden]) textarea"),
            (textarea) => textarea.value,
          ),
          before: more("before"),
          after: more("after"),
          current:
            shadow.querySelector<HTMLTextAreaElement>(".note.current textarea")?.value ?? null,
          count: shadow.querySelector(".panel-count")!.textContent,
        };
      });
    assert.deepEqual(await panel(), {
      listed: ["First"],
      before: null,
      after: "2 notes on later pages",
      current: null,
      count: "3",
    });

    // Shift+J and Shift+K go from note to note, lighting each without taking focus.
    await page.keyboard.press("Shift+J");
    assert.equal((await panel()).current, "First");
    await page.keyboard.press("Shift+J");
    await page.waitForFunction(() =>
      Array.from(
        document
          .querySelector("unslide-viewer")!
          .shadowRoot!.querySelectorAll<HTMLTextAreaElement>(".group:not([hidden]) textarea"),
      ).some((textarea) => textarea.value === "Second"),
    );
    assert.equal((await panel()).current, "Second");
    assert.ok(await page.evaluate(() => window.scrollY > 0));
    await page.keyboard.press("Shift+K");
    assert.equal((await panel()).current, "First");
    await page.keyboard.press("Escape");
    assert.equal((await panel()).current, null);

    // The count of later notes goes to their page.
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForFunction(
      () =>
        document.querySelector("unslide-viewer")!.shadowRoot!.querySelector(".more-after")!
          .textContent === "2 notes on later pages",
    );
    await page.locator("unslide-viewer .more-after").click();
    await page.waitForFunction(
      () =>
        Math.abs(
          document.querySelector('[data-unslide-page="detail"]')!.getBoundingClientRect().top,
        ) < 1,
    );
    // The panel follows at once, although the pointer is still over it.
    await page.waitForFunction(
      () =>
        document.querySelector("unslide-viewer")!.shadowRoot!.querySelector(".more-before")!
          .textContent === "1 note on earlier pages",
    );
    const after = await panel();
    assert.deepEqual(after.listed, ["Second", "Third"]);
    assert.equal(after.after, null);

    // ? lists every key, and Esc closes the list.
    const keys = page.getByRole("dialog", { name: "Keyboard shortcuts" });
    await page.keyboard.press("?");
    assert.equal(await keys.isVisible(), true);
    assert.equal(
      await page
        .getByRole("button", { name: "Keyboard shortcuts (?)" })
        .getAttribute("aria-expanded"),
      "true",
    );
    await page.keyboard.press("Escape");
    assert.equal(await keys.isVisible(), false);
    // From its button, the list takes focus, and hands it back when it closes.
    await page.getByRole("button", { name: "Keyboard shortcuts (?)" }).click();
    await page.keyboard.press("Escape");
    assert.equal(await keys.isVisible(), false);
    assert.equal(
      await page.evaluate(
        () =>
          document
            .querySelector("unslide-viewer")!
            .shadowRoot!.activeElement?.getAttribute("aria-label") ?? null,
      ),
      "Keyboard shortcuts (?)",
    );
    // With notes hidden, Shift+J says so instead of walking hidden notes.
    await page.keyboard.press("b");
    await page.keyboard.press("Shift+J");
    assert.equal(
      await page.locator("unslide-viewer .toast").textContent(),
      "Notes are hidden. Press B to show them.",
    );
    assert.deepEqual(problems, []);
  });
});

test("while presenting, the wheel turns pages and the toolbar stays while the reader works", async () => {
  await scenario(async (browser, path) => {
    const { page, problems } = await open(browser, path);
    await wake(page);
    const idle = () =>
      page.evaluate(() =>
        document
          .querySelector("unslide-viewer")!
          .shadowRoot!.querySelector(".toolbar")!
          .classList.contains("idle"),
      );
    // In the document the toolbar never fades.
    await page.waitForTimeout(2900);
    assert.equal(await idle(), false);

    await page.keyboard.press("p");
    await page.mouse.move(600, 300);
    await page.mouse.wheel(0, 120);
    await page.waitForURL(/#present=detail$/);
    // One turn of the wheel turns one page, also when it keeps coasting.
    await page.mouse.wheel(0, 120);
    assert.equal(new URL(page.url()).hash, "#present=detail");
    await page.waitForTimeout(400);
    await page.mouse.wheel(0, -120);
    await page.waitForURL(/#present=summary$/);

    // The toolbar fades once the pointer rests, but not while a tool is on.
    await page.waitForFunction(
      () =>
        document
          .querySelector("unslide-viewer")!
          .shadowRoot!.querySelector(".toolbar")!
          .classList.contains("idle"),
      undefined,
      { timeout: 5000 },
    );
    await page.keyboard.press("e");
    assert.equal(await idle(), false);
    const hint = page.locator("unslide-viewer .hint");
    assert.match((await hint.textContent()) ?? "", /Shift\+ScrollLarger or smaller/);
    await page.waitForTimeout(2900);
    assert.equal(await idle(), false);
    await page.keyboard.press("v");
    assert.equal(await hint.isVisible(), false);
    assert.equal(await idle(), true);
    assert.deepEqual(problems, []);
  });
});
