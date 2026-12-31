import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import type { CSSProperties } from "react";
import { chromium, type Browser, type Page } from "playwright";
import { PresentationViewer } from "../src/unslide/react.js";
import { captureHtmlPages as captureHtmlPagesEffect } from "../src/unslide/capture.js";
import { exportHtmlPdf as exportHtmlPdfEffect } from "../src/unslide/pdf.js";
import { inspectPdfPages as inspectPdfPagesEffect } from "../src/unslide/pdf-inspection.js";
import { writeReportHtml as writeReportHtmlEffect } from "../src/unslide/render.js";
import { escapeInlineScript, viewerScript } from "../src/unslide/viewer.js";
import { runUnslide } from "./runtime.js";

const execFileAsync = promisify(execFile);
const repositoryRoot = resolve(".");
const documentId = "0b6f3c8e-5d1a-4c2b-9e7f-3a4b5c6d7e8f";
const viewport = { width: 1200, height: 800 };

const styles = `
@page { size: 480px 300px; margin: 0; }
* { box-sizing: border-box; }
body { margin: 0; background: #d8dcd8; font-family: Arial, sans-serif; }
main { display: grid; gap: 24px; justify-content: center; padding: 24px 0; }
[data-unslide-page] { width: 480px; height: 300px; margin: 0; padding: 32px; background: white; overflow: hidden; }
h2 { margin: 0 0 12px; font-size: 28px; }
p { margin: 0; font-size: 16px; }
/* Offsets on a static page apply only once the viewer positions it. */
figure[data-unslide-page] { top: 40px; left: 12px; }
@media print {
  body { background: white; }
  main { display: block; padding: 0; }
  [data-unslide-page] { break-after: page; }
  [data-unslide-page]:last-child { break-after: auto; }
}
`;

interface FixtureOptions {
  viewer?: boolean;
  viewerDocumentId?: string;
  extraCss?: string;
  alphaText?: string;
  wrapperStyle?: CSSProperties;
  pages?: Array<"alpha" | "beta" | "gamma">;
  extraPages?: string[];
}

function Fixture({
  viewer = true,
  viewerDocumentId = documentId,
  extraCss = "",
  alphaText = "First page body",
  wrapperStyle,
  pages = ["alpha", "beta", "gamma"],
  extraPages = [],
}: FixtureOptions) {
  return (
    <html lang="en" style={{ scrollPaddingTop: "0px" }}>
      <head>
        <meta charSet="utf-8" />
        <meta name="unslide-protocol" content="1" />
        <title>Viewer fixture</title>
        <style>{styles + extraCss}</style>
      </head>
      <body>
        <main style={wrapperStyle}>
          {pages.includes("alpha") && (
            <article data-unslide-page="alpha">
              <h2>Alpha heading</h2>
              <p>{alphaText}</p>
              <input aria-label="Report field" defaultValue="" />
            </article>
          )}
          {pages.includes("beta") && (
            <section data-unslide-page="beta" style={{ color: "rgb(20, 30, 40)" }}>
              <h2>Beta heading</h2>
              <p>Net revenue grew in every region.</p>
            </section>
          )}
          {pages.includes("gamma") && (
            <figure data-unslide-page="gamma">
              <figcaption id="gamma-caption">Gamma caption</figcaption>
            </figure>
          )}
          {extraPages.map((id) => (
            <aside data-unslide-page={id} key={id}>
              <p>{`Extra page ${id}`}</p>
            </aside>
          ))}
        </main>
        {viewer && <PresentationViewer documentId={viewerDocumentId} />}
      </body>
    </html>
  );
}

async function temporaryDirectory(prefix: string): Promise<string> {
  return mkdtemp(resolve(tmpdir(), prefix));
}

async function writeFixture(path: string, options: FixtureOptions = {}): Promise<string> {
  await runUnslide(writeReportHtmlEffect({ document: <Fixture {...options} />, outputPath: path }));
  return path;
}

interface Session {
  page: Page;
  problems: string[];
  warnings: string[];
}

async function withBrowser(run: (browser: Browser) => Promise<void>): Promise<void> {
  const browser = await chromium.launch();
  try {
    await run(browser);
  } finally {
    await browser.close();
  }
}

async function openPage(browser: Browser, url: string, initScript?: string): Promise<Session> {
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 1,
    acceptDownloads: true,
  });
  if (initScript) await context.addInitScript({ content: initScript });
  const page = await context.newPage();
  const problems: string[] = [];
  const warnings: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text());
    if (message.type() === "warning") warnings.push(message.text());
  });
  page.on("pageerror", (error) => problems.push(error.message));
  await page.goto(url);
  return { page, problems, warnings };
}

interface ViewerSnapshot {
  /** Presentation mode is on. */
  active: boolean;
  /** The viewer's UI exists, in either mode. */
  shown: boolean;
  hash: string;
  current: string | null;
  notes: string[];
  toast: string;
}

function snapshot(page: Page): Promise<ViewerSnapshot> {
  return page.evaluate(() => {
    const shadow = document.querySelector("unslide-viewer")?.shadowRoot;
    const current = Array.from(document.querySelectorAll<HTMLElement>("[data-unslide-page]")).find(
      (element) => element.style.zIndex !== "",
    );
    return {
      active: Boolean(shadow?.querySelector(".presenting")),
      shown: shadow !== undefined && shadow !== null,
      hash: window.location.hash,
      current: current?.getAttribute("data-unslide-page") ?? null,
      notes: Array.from(
        shadow?.querySelectorAll<HTMLTextAreaElement>(".note textarea") ?? [],
        (note) => note.value,
      ),
      toast: shadow?.querySelector(".toast")?.textContent ?? "",
    };
  });
}

function pageBox(page: Page, pageId: string) {
  return page.evaluate((id) => {
    const box = document.querySelector(`[data-unslide-page="${id}"]`)!.getBoundingClientRect();
    return { left: box.left, top: box.top, width: box.width, height: box.height };
  }, pageId);
}

/** Console events arrive on their own channel, so wait for them. */
async function waitForMessage(messages: string[], pattern: RegExp): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!messages.some((message) => pattern.test(message))) {
    if (Date.now() > deadline) assert.fail(`No console message matched ${pattern}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** The document without the viewer's own host element. */
function documentMarkup(page: Page): Promise<string> {
  return page.evaluate(() => {
    const clone = document.documentElement.cloneNode(true) as HTMLElement;
    clone.querySelector("unslide-viewer")?.remove();
    return clone.outerHTML;
  });
}

const storageKey = `unslide:notes:${documentId}`;

function storedValue(page: Page): Promise<string | null> {
  return page.evaluate((key) => window.localStorage.getItem(key), storageKey);
}

function storedTexts(value: string | null): Record<string, string[]> {
  const file = JSON.parse(value ?? "null") as { pages: Record<string, Array<{ text: string }>> };
  return Object.fromEntries(
    Object.entries(file.pages).map(([pageId, list]) => [pageId, list.map((note) => note.text)]),
  );
}

async function downloadedNotes(page: Page): Promise<{
  pages: Record<string, Array<{ text: string; createdAt: string; updatedAt: string }>>;
}> {
  const downloadEvent = page.waitForEvent("download");
  await page.keyboard.press("d");
  const download = await downloadEvent;
  return JSON.parse(await readFile(await download.path(), "utf8"));
}

function testNote(id: string, text: string) {
  return {
    id,
    text,
    x: 0.3,
    y: 0.3,
    anchor: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

test("emitted script escapes HTML parser terminators and wraps a serialized config", () => {
  const script = viewerScript({ documentId: "</script><!-- hostile" });
  assert.doesNotMatch(script, /<\/script/i);
  assert.doesNotMatch(script, /<!--/);
  assert.match(script, /\\u003c\/script>\\u003c!-- hostile/);
  assert.equal(escapeInlineScript("a</SCRIPT b<!--c"), "a<\\/SCRIPT b<\\!--c");
  assert.match(viewerScript({ documentId: "보고서" }), /^[\t\n\r\x20-\x7e]*$/);
  assert.match(viewerScript({ documentId: "보고서" }), /\\ubcf4\\uace0\\uc11c/);
  assert.throws(() => PresentationViewer({ documentId: " " }), /nonempty documentId/);
  const tagShaped = viewerScript({ documentId: "<img src='cover.png'>" });
  assert.doesNotMatch(tagShaped, /<img/);
  assert.match(tagShaped, /\\u003cimg src='cover.png'>/);
});

test("a tag-shaped document ID builds and keys notes by the exact ID", async () => {
  const directory = await temporaryDirectory("unslide-viewer-tag-id-");
  try {
    const tagId = "<img src='cover.png'>";
    const path = await writeFixture(resolve(directory, "report.html"), { viewerDocumentId: tagId });
    await withBrowser(async (browser) => {
      const { page, problems } = await openPage(browser, `${pathToFileURL(path).href}#present`);
      await page.keyboard.press("n");
      await page.keyboard.type("Keyed exactly");
      const stored = await page.evaluate(
        (key) => JSON.parse(window.localStorage.getItem(key) ?? "null"),
        `unslide:notes:${tagId}`,
      );
      assert.equal(stored.documentId, tagId);
      assert.deepEqual(problems, []);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a plain load leaves the document untouched until the reader's first input", async () => {
  const directory = await temporaryDirectory("unslide-viewer-plain-");
  try {
    const withViewer = await writeFixture(resolve(directory, "viewer.html"));
    const withoutViewer = await writeFixture(resolve(directory, "plain.html"), { viewer: false });
    const html = await readFile(withViewer, "utf8");
    assert.equal(html.split(`<script data-unslide-viewer="${documentId}">`).length, 2);

    await withBrowser(async (browser) => {
      const viewer = await openPage(browser, pathToFileURL(withViewer).href);
      const plain = await openPage(browser, pathToFileURL(withoutViewer).href);
      const withoutScript = () =>
        viewer.page.evaluate(() => {
          const clone = document.documentElement.cloneNode(true) as HTMLElement;
          clone.querySelector("script[data-unslide-viewer]")?.remove();
          return clone.outerHTML;
        });
      const plainMarkup = await documentMarkup(plain.page);
      // Scrolling by script, as capture does, is not reader input.
      await viewer.page.evaluate(() => window.scrollTo(0, 200));
      assert.equal(await withoutScript(), plainMarkup);
      assert.equal((await snapshot(viewer.page)).shown, false);

      // Browsers send trusted moves where the pointer already rests, on load
      // or after layout changes; those are not input either.
      await viewer.page.mouse.move(0, 0);
      await viewer.page.mouse.move(0, 0);
      assert.equal((await snapshot(viewer.page)).shown, false);
      const lastInBody = () =>
        viewer.page.evaluate(() => document.body.lastElementChild?.outerHTML.slice(0, 60));
      const bodyEnd = await lastInBody();

      // The first input adds only the viewer's host element, after <body>,
      // so report selectors such as `:last-child` keep matching.
      await viewer.page.mouse.move(40, 40);
      assert.equal((await snapshot(viewer.page)).shown, true);
      assert.equal(await lastInBody(), bodyEnd);
      assert.equal(
        await viewer.page.evaluate(
          () =>
            document.querySelector("unslide-viewer")?.parentElement === document.documentElement,
        ),
        true,
      );
      assert.equal((await snapshot(viewer.page)).active, false);
      await viewer.page.keyboard.press("ArrowRight");
      assert.equal(
        await viewer.page.evaluate(() => {
          const clone = document.documentElement.cloneNode(true) as HTMLElement;
          clone.querySelector("script[data-unslide-viewer]")?.remove();
          clone.querySelector("unslide-viewer")?.remove();
          return clone.outerHTML;
        }),
        plainMarkup,
      );
      assert.deepEqual(
        await viewer.page.evaluate(() => [
          document.adoptedStyleSheets.length,
          document.styleSheets.length,
          window.location.hash,
        ]),
        [0, 1, ""],
      );
      assert.deepEqual(viewer.problems, []);
      assert.deepEqual(viewer.warnings, []);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("presentation fragment activates at the named or first page", async () => {
  const directory = await temporaryDirectory("unslide-viewer-fragment-");
  try {
    const path = await writeFixture(resolve(directory, "report.html"));
    await withBrowser(async (browser) => {
      const { page, problems } = await openPage(browser, `${pathToFileURL(path).href}#present`);
      let state = await snapshot(page);
      assert.equal(state.active, true);
      assert.equal(state.current, "alpha");
      assert.equal(state.hash, "#present=alpha");

      await page.goto(`${pathToFileURL(path).href}#present=gamma`);
      await page.reload();
      state = await snapshot(page);
      assert.equal(state.current, "gamma");

      await page.evaluate(() => {
        window.location.hash = "#present=beta";
      });
      await page.waitForFunction(
        () =>
          document.querySelector<HTMLElement>('[data-unslide-page="beta"]')?.style.zIndex !== "",
      );
      assert.equal((await snapshot(page)).current, "beta");
      assert.equal((await snapshot(page)).hash, "#present=beta");
      assert.deepEqual(problems, []);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("keys navigate every marked page in DOM order and fit it to the viewport", async () => {
  const directory = await temporaryDirectory("unslide-viewer-keys-");
  try {
    const path = await writeFixture(resolve(directory, "report.html"));
    await withBrowser(async (browser) => {
      const { page, problems, warnings } = await openPage(browser, pathToFileURL(path).href);
      await page.keyboard.press("Alt+p");
      assert.equal((await snapshot(page)).active, false, "modified P does not activate");
      await page.focus("input");
      await page.keyboard.press("p");
      assert.equal((await snapshot(page)).active, false, "P typed into a report field is ignored");
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

      await page.keyboard.press("p");
      const visited = [(await snapshot(page)).current];
      for (const key of ["ArrowRight", "ArrowDown", "PageDown", "Space"]) {
        await page.keyboard.press(key);
        visited.push((await snapshot(page)).current);
      }
      assert.deepEqual(visited, ["alpha", "beta", "gamma", "gamma", "gamma"]);

      const box = await pageBox(page, "gamma");
      assert.ok(Math.abs(box.left + box.width / 2 - viewport.width / 2) < 1);
      assert.ok(Math.abs(box.top + box.height / 2 - viewport.height / 2) < 1);
      assert.ok(box.width <= viewport.width && box.height <= viewport.height);
      assert.ok(box.width > 480, "the page scales up to fill the viewport");
      assert.ok(Math.abs(box.width / box.height - 480 / 300) < 0.01, "scaling is uniform");

      const backwards = [];
      for (const key of ["ArrowLeft", "ArrowUp", "PageUp"]) {
        await page.keyboard.press(key);
        backwards.push((await snapshot(page)).current);
      }
      assert.deepEqual(backwards, ["beta", "alpha", "alpha"]);
      await page.keyboard.press("End");
      assert.equal((await snapshot(page)).current, "gamma");
      await page.keyboard.press("Home");
      assert.equal((await snapshot(page)).current, "alpha");
      await page.keyboard.press("Shift+Space");
      assert.equal((await snapshot(page)).current, "alpha");

      await page.setViewportSize({ width: 500, height: 900 });
      await page.waitForFunction(() => {
        const box = document.querySelector('[data-unslide-page="alpha"]')!.getBoundingClientRect();
        return box.width < 500;
      });

      await page.keyboard.press("Escape");
      assert.equal((await snapshot(page)).active, false);
      assert.deepEqual(problems, []);
      assert.deepEqual(warnings, []);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("exit restores page and root inline styles exactly", async () => {
  const directory = await temporaryDirectory("unslide-viewer-restore-");
  try {
    const path = await writeFixture(resolve(directory, "report.html"));
    await withBrowser(async (browser) => {
      const { page, problems } = await openPage(browser, pathToFileURL(path).href);
      const before = await documentMarkup(page);
      assert.match(before, /<html lang="en" style="scroll-padding-top:0px">/);
      assert.match(before, /data-unslide-page="beta" style="color:rgb\(20, 30, 40\)"/);
      await page.keyboard.press("p");
      await page.keyboard.press("ArrowRight");
      const presenting = await page.evaluate(() => {
        const beta = document.querySelector<HTMLElement>('[data-unslide-page="beta"]')!;
        return {
          root: document.documentElement.style.overflow,
          transform: beta.style.transform,
          position: beta.style.position,
          zIndex: beta.style.zIndex,
        };
      });
      assert.equal(presenting.root, "hidden");
      assert.match(presenting.transform, /^translate\(.+\) scale\(.+\)$/);
      assert.equal(presenting.position, "relative");
      assert.ok(Number(presenting.zIndex) > 2147483000);
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("Escape");
      assert.equal(await documentMarkup(page), before);
      assert.equal(await page.evaluate(() => window.location.hash), "");
      assert.deepEqual(problems, []);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("keys typed into a note edit the note instead of navigating", async () => {
  const directory = await temporaryDirectory("unslide-viewer-typing-");
  try {
    const path = await writeFixture(resolve(directory, "report.html"));
    await withBrowser(async (browser) => {
      const { page, problems } = await openPage(browser, `${pathToFileURL(path).href}#present`);
      await page.keyboard.press("n");
      await page.keyboard.type("Next p f n c d ");
      for (const key of ["ArrowRight", "ArrowDown", "PageDown", "Space", "End", "Home"]) {
        await page.keyboard.press(key);
      }
      let state = await snapshot(page);
      assert.equal(state.current, "alpha");
      assert.equal(state.hash, "#present=alpha");
      assert.deepEqual(state.notes, ["Next p f n c d  "]);

      await page.keyboard.press("Escape");
      state = await snapshot(page);
      assert.equal(state.active, true, "Escape ends the edit before leaving presentation mode");
      await page.keyboard.press("ArrowRight");
      assert.equal((await snapshot(page)).current, "beta");
      await page.keyboard.press("Escape");
      assert.equal((await snapshot(page)).active, false);
      assert.deepEqual(problems, []);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("notes survive reload and a rebuild that keeps document and page IDs", async () => {
  const directory = await temporaryDirectory("unslide-viewer-persist-");
  try {
    const path = await writeFixture(resolve(directory, "report.html"));
    await withBrowser(async (browser) => {
      const { page, problems } = await openPage(
        browser,
        `${pathToFileURL(path).href}#present=beta`,
      );
      const heading = await page.evaluate(() => {
        const box = document.querySelector('[data-unslide-page="beta"] p')!.getBoundingClientRect();
        return { x: box.left + 20, y: box.top + box.height / 2 };
      });
      await page.mouse.dblclick(heading.x, heading.y);
      await page.keyboard.type("Confirm the regional split");
      await page.keyboard.press("Escape");
      await page.keyboard.press("n");
      await page.keyboard.press("Escape");
      assert.deepEqual((await snapshot(page)).notes, ["Confirm the regional split"]);

      const stored = await page.evaluate(
        (key) => JSON.parse(window.localStorage.getItem(key) ?? "null"),
        `unslide:notes:${documentId}`,
      );
      assert.equal(stored.format, "unslide-notes");
      assert.equal(stored.version, 1);
      assert.equal(stored.documentId, documentId);
      assert.deepEqual(Object.keys(stored.pages), ["beta"]);
      const [note] = stored.pages.beta;
      assert.equal(note.anchor, "Net revenue grew in every region.");
      assert.ok(note.x > 0 && note.x < 1 && note.y > 0 && note.y < 1);
      assert.ok(Date.parse(note.createdAt) <= Date.parse(note.updatedAt));

      await page.reload();
      let state = await snapshot(page);
      assert.equal(state.current, "beta");
      assert.deepEqual(state.notes, ["Confirm the regional split"]);

      await writeFixture(path, { alphaText: "Rebuilt body text" });
      await page.reload();
      state = await snapshot(page);
      assert.equal(state.current, "beta");
      assert.deepEqual(state.notes, ["Confirm the regional split"]);
      assert.equal(
        await page.locator('[data-unslide-page="alpha"] p').textContent(),
        "Rebuilt body text",
      );

      const noteBox = await page.evaluate(() => {
        const shadow = document.querySelector("unslide-viewer")!.shadowRoot!;
        const box = shadow.querySelector(".note")!.getBoundingClientRect();
        return { x: box.right - 18, y: box.top + 18 };
      });
      await page.mouse.move(noteBox.x, noteBox.y);
      await page.mouse.click(noteBox.x, noteBox.y);
      assert.deepEqual((await snapshot(page)).notes, []);
      // Only the deletion is recorded, so an older copy in the file stays deleted.
      const afterDelete = JSON.parse((await storedValue(page)) ?? "null") as {
        pages: object;
        deleted: object;
      };
      assert.deepEqual(afterDelete.pages, {});
      assert.equal(Object.keys(afterDelete.deleted).length, 1);
      assert.deepEqual(problems, []);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("copy and download list every note in page order with anchors", async () => {
  const directory = await temporaryDirectory("unslide-viewer-export-");
  try {
    const path = await writeFixture(resolve(directory, "report.html"));
    await withBrowser(async (browser) => {
      // Record clipboard writes instead of replacing the machine's clipboard.
      // Init scripts are plain strings: tsx-compiled functions may reference a
      // Node-only `__name` helper.
      const { page, problems } = await openPage(
        browser,
        pathToFileURL(path).href,
        `Object.defineProperty(navigator, "clipboard", {
          value: { writeText(text) { window.copiedText = text; return Promise.resolve(); } },
        });`,
      );
      const note = (id: string, text: string, y: number, anchor: string) => ({
        id,
        text,
        x: 0.5,
        y,
        anchor,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
      const seeded = JSON.stringify({
        format: "unslide-notes",
        version: 1,
        documentId,
        pageOrder: ["retired", "gamma", "alpha"],
        pages: {
          retired: [note("r1", "Old page remark", 0.2, "Retired text")],
          gamma: [
            note("g2", "Lower gamma note", 0.8, ""),
            note("g1", "Upper gamma note\nsecond line", 0.1, "Gamma caption"),
          ],
          alpha: [note("a1", "Alpha remark", 0.4, "Alpha heading")],
        },
      });
      // Page functions receive plain data: tsx may wrap named inner functions in
      // a Node-only `__name` helper that does not exist in the page.
      await page.evaluate(([key, value]) => window.localStorage.setItem(key, value), [
        `unslide:notes:${documentId}`,
        seeded,
      ] as const);

      await page.keyboard.press("p");
      await page.keyboard.press("c");
      await page.waitForFunction(() =>
        /Copied 4 notes/.test(
          document.querySelector("unslide-viewer")?.shadowRoot?.querySelector(".toast")
            ?.textContent ?? "",
        ),
      );
      assert.equal(
        await page.evaluate(() => (window as unknown as { copiedText: string }).copiedText),
        [
          'Notes on "Viewer fixture"',
          "",
          "Page 1 (alpha)",
          '- near "Alpha heading": Alpha remark',
          "",
          "Page 3 (gamma)",
          '- near "Gamma caption": Upper gamma note',
          "  second line",
          "- Lower gamma note",
          "",
          "Unmatched page (retired)",
          '- near "Retired text": Old page remark',
          "",
        ].join("\n"),
      );

      const downloadEvent = page.waitForEvent("download");
      await page.keyboard.press("d");
      const download = await downloadEvent;
      assert.equal(download.suggestedFilename(), "Viewer-fixture-notes.json");
      const file = JSON.parse(await readFile(await download.path(), "utf8"));
      assert.equal(file.format, "unslide-notes");
      assert.equal(file.version, 1);
      assert.equal(file.documentId, documentId);
      assert.deepEqual(file.pageOrder, ["alpha", "beta", "gamma"]);
      assert.deepEqual(Object.keys(file.pages), ["alpha", "gamma", "retired"]);
      assert.deepEqual(
        file.pages.gamma.map((note: { id: string; anchor: string }) => [note.id, note.anchor]),
        [
          ["g1", "Gamma caption"],
          ["g2", ""],
        ],
      );
      assert.equal(file.pages.retired[0].text, "Old page remark");
      assert.deepEqual(problems, []);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("unreadable or blocked storage does not break presentation", async () => {
  const directory = await temporaryDirectory("unslide-viewer-storage-");
  try {
    const path = await writeFixture(resolve(directory, "report.html"));
    await withBrowser(async (browser) => {
      const corrupt = await openPage(browser, pathToFileURL(path).href);
      await corrupt.page.evaluate(
        (key) => window.localStorage.setItem(key, "{not json"),
        `unslide:notes:${documentId}`,
      );
      await corrupt.page.keyboard.press("p");
      assert.equal((await snapshot(corrupt.page)).active, true);
      await waitForMessage(corrupt.warnings, /stored notes .* are unreadable/);
      await corrupt.page.keyboard.press("n");
      await corrupt.page.keyboard.type("Replaces the unreadable value");
      assert.match(
        String(
          await corrupt.page.evaluate(
            (key) => window.localStorage.getItem(key),
            `unslide:notes:${documentId}`,
          ),
        ),
        /Replaces the unreadable value/,
      );
      assert.deepEqual(corrupt.problems, []);

      const newer = JSON.stringify({ format: "unslide-notes", version: 2, documentId, pages: {} });
      const future = await openPage(browser, pathToFileURL(path).href);
      await future.page.evaluate(([key, value]) => window.localStorage.setItem(key, value), [
        `unslide:notes:${documentId}`,
        newer,
      ] as const);
      await future.page.keyboard.press("p");
      await future.page.keyboard.press("n");
      await future.page.keyboard.type("Not saved over a newer format");
      assert.equal(
        await future.page.evaluate(
          (key) => window.localStorage.getItem(key),
          `unslide:notes:${documentId}`,
        ),
        newer,
      );
      assert.match((await snapshot(future.page)).toast, /newer viewer/);
      await waitForMessage(future.warnings, /format version 2/);
      await future.page.keyboard.press("Escape");
      await future.page.keyboard.press("Escape");
      await future.page.keyboard.press("p");
      assert.deepEqual(
        (await snapshot(future.page)).notes,
        ["Not saved over a newer format"],
        "unsaved notes survive leaving and re-entering presentation mode",
      );
      assert.deepEqual(future.problems, []);

      const context = await browser.newContext({ viewport });
      await context.addInitScript({
        content: `Object.defineProperty(window, "localStorage", {
          get() { throw new DOMException("blocked", "SecurityError"); },
        });`,
      });
      const page = await context.newPage();
      const problems: string[] = [];
      page.on("pageerror", (error) => problems.push(error.message));
      await page.goto(`${pathToFileURL(path).href}#present`);
      await page.keyboard.press("n");
      await page.keyboard.type("Kept in memory");
      const state = await snapshot(page);
      assert.deepEqual(state.notes, ["Kept in memory"]);
      assert.match(state.toast, /not keeping notes/);
      assert.deepEqual(problems, []);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("print media hides the viewer, and printing exits presentation mode", async () => {
  const directory = await temporaryDirectory("unslide-viewer-print-");
  try {
    const path = await writeFixture(resolve(directory, "report.html"));
    await withBrowser(async (browser) => {
      const { page, problems } = await openPage(browser, pathToFileURL(path).href);
      const before = await documentMarkup(page);
      await page.keyboard.press("p");
      await page.keyboard.press("n");
      await page.keyboard.type("Screen-only note");
      await page.keyboard.press("Escape");
      await page.emulateMedia({ media: "print" });
      const hidden = await page.evaluate(() => {
        const shadow = document.querySelector("unslide-viewer")!.shadowRoot!;
        return [".ui", ".backdrop", ".layers", ".note", ".toolbar"].map((selector) => {
          const element = shadow.querySelector(selector)!;
          return [selector, getComputedStyle(element).display, element.getClientRects().length];
        });
      });
      assert.deepEqual(hidden, [
        [".ui", "none", 0],
        [".backdrop", "none", 0],
        [".layers", "none", 0],
        [".note", "none", 0],
        [".toolbar", "none", 0],
      ]);
      await page.emulateMedia({ media: "screen" });
      await page.evaluate(() => window.dispatchEvent(new Event("beforeprint")));
      assert.equal((await snapshot(page)).active, false);
      assert.equal(await documentMarkup(page), before);
      assert.deepEqual(problems, []);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("toolbar buttons act like keys and in-report links leave presentation", async () => {
  const directory = await temporaryDirectory("unslide-viewer-toolbar-");
  try {
    const path = await writeFixture(resolve(directory, "report.html"));
    await withBrowser(async (browser) => {
      const { page, problems } = await openPage(browser, `${pathToFileURL(path).href}#present`);
      const button = (name: RegExp) => page.getByRole("button", { name });
      await button(/^Next page/).click();
      await button(/^Next page/).click();
      assert.equal((await snapshot(page)).current, "gamma");
      assert.equal(await button(/^Next page/).isDisabled(), true);
      await button(/^Previous page/).click();
      assert.equal((await snapshot(page)).current, "beta");
      await button(/^Add note/).click();
      await page.keyboard.type("From the toolbar");
      await page.keyboard.press("Escape");
      assert.deepEqual((await snapshot(page)).notes, ["From the toolbar"]);
      await button(/^Exit presentation/).click();
      assert.equal((await snapshot(page)).active, false);
      assert.equal(await page.evaluate(() => window.location.hash), "");

      await page.keyboard.press("p");
      await page.keyboard.press("End");
      await page.evaluate(() => {
        window.location.hash = "#gamma-caption";
      });
      await page.waitForFunction(
        () => !document.querySelector("unslide-viewer")?.shadowRoot?.querySelector(".presenting"),
      );
      const result = await page.evaluate(() => {
        const box = document.getElementById("gamma-caption")!.getBoundingClientRect();
        return {
          hash: window.location.hash,
          visible: box.top >= 0 && box.bottom <= window.innerHeight,
        };
      });
      assert.deepEqual(result, { hash: "#gamma-caption", visible: true });
      assert.deepEqual(problems, []);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("page IDs named like object properties keep their notes", async () => {
  const directory = await temporaryDirectory("unslide-viewer-ids-");
  try {
    const path = await writeFixture(resolve(directory, "report.html"), {
      extraPages: ["constructor", "__proto__"],
    });
    await withBrowser(async (browser) => {
      const { page, problems } = await openPage(
        browser,
        `${pathToFileURL(path).href}#present=constructor`,
        `Object.defineProperty(navigator, "clipboard", {
          value: { writeText(text) { window.copiedText = text; return Promise.resolve(); } },
        });`,
      );
      assert.equal((await snapshot(page)).current, "constructor");
      await page.keyboard.press("n");
      await page.keyboard.type("Constructor note");
      await page.keyboard.press("Escape");
      await page.keyboard.press("End");
      assert.equal((await snapshot(page)).current, "__proto__");
      await page.keyboard.press("n");
      await page.keyboard.type("Proto note");
      await page.keyboard.press("Escape");

      await page.reload();
      assert.deepEqual((await snapshot(page)).notes, ["Proto note"]);
      await page.keyboard.press("c");
      await page.waitForFunction(() => "copiedText" in window);
      const copied = await page.evaluate(
        () => (window as unknown as { copiedText: string }).copiedText,
      );
      assert.match(
        copied,
        /Page 4 \(constructor\)\n- near "Extra page constructor": Constructor note/,
      );
      assert.match(copied, /Page 5 \(__proto__\)\n- near "Extra page __proto__": Proto note/);

      const downloadEvent = page.waitForEvent("download");
      await page.keyboard.press("d");
      const file = JSON.parse(await readFile(await (await downloadEvent).path(), "utf8"));
      assert.deepEqual(Object.keys(file.pages), ["constructor", "__proto__"]);
      assert.equal(file.pages.constructor[0].text, "Constructor note");
      assert.deepEqual(problems, []);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("notes saved in another tab are adopted instead of overwritten", async () => {
  const directory = await temporaryDirectory("unslide-viewer-tabs-");
  try {
    const path = await writeFixture(resolve(directory, "report.html"));
    await withBrowser(async (browser) => {
      const first = await openPage(browser, `${pathToFileURL(path).href}#present`);
      const second = await first.page.context().newPage();
      await second.goto(`${pathToFileURL(path).href}#present`);
      await first.page.keyboard.press("n");
      await first.page.keyboard.type("From the first tab");
      await first.page.keyboard.press("Escape");
      await second.waitForFunction(
        () =>
          document.querySelector("unslide-viewer")?.shadowRoot?.querySelectorAll(".note").length ===
          1,
      );
      // The page now shares the screen with the notes panel.
      const alpha = await second.locator('[data-unslide-page="alpha"]').boundingBox();
      await second.mouse.dblclick(alpha!.x + alpha!.width / 2, alpha!.y + 40);
      await second.keyboard.type("From the second tab");
      await second.keyboard.press("Escape");
      const stored = await second.evaluate(
        (key) => JSON.parse(window.localStorage.getItem(key) ?? "null"),
        `unslide:notes:${documentId}`,
      );
      assert.deepEqual(
        stored.pages.alpha.map((note: { text: string }) => note.text),
        ["From the second tab", "From the first tab"],
      );
      assert.deepEqual(first.problems, []);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("saves merge by note ID, so another tab's changes during an edit survive", async () => {
  const directory = await temporaryDirectory("unslide-viewer-merge-");
  try {
    const path = await writeFixture(resolve(directory, "report.html"));
    await withBrowser(async (browser) => {
      const first = await openPage(browser, `${pathToFileURL(path).href}#present`);
      const second = await first.page.context().newPage();
      await second.goto(pathToFileURL(path).href);
      await first.page.keyboard.press("n");
      await first.page.keyboard.type("Draft from the first tab");

      // Another tab adds a note while the first tab's editor keeps focus.
      await second.evaluate(
        ([key, note]) => {
          const file = JSON.parse(window.localStorage.getItem(key) ?? "null");
          file.pages.beta = [note];
          window.localStorage.setItem(key, JSON.stringify(file));
        },
        [storageKey, testNote("other", "From the second tab")] as const,
      );
      // Chromium delivers another tab's storage write asynchronously, so wait
      // until this tab can read it before saving again.
      await first.page.waitForFunction(
        (key) => /From the second tab/.test(window.localStorage.getItem(key) ?? ""),
        storageKey,
      );
      await first.page.keyboard.type(", continued");
      assert.deepEqual(storedTexts(await storedValue(first.page)), {
        alpha: ["Draft from the first tab, continued"],
        beta: ["From the second tab"],
      });

      // An empty draft discarded on blur deletes only itself.
      await first.page.keyboard.press("Escape");
      await first.page.keyboard.press("n");
      await first.page.keyboard.press("Escape");
      assert.deepEqual(storedTexts(await storedValue(first.page)), {
        alpha: ["Draft from the first tab, continued"],
        beta: ["From the second tab"],
      });

      // A deletion in another tab is not undone by this tab's next save.
      await second.evaluate((key) => {
        const file = JSON.parse(window.localStorage.getItem(key) ?? "null");
        delete file.pages.beta;
        window.localStorage.setItem(key, JSON.stringify(file));
      }, storageKey);
      await first.page.waitForFunction(
        (key) => !/From the second tab/.test(window.localStorage.getItem(key) ?? ""),
        storageKey,
      );
      await first.page.keyboard.press("n");
      await first.page.keyboard.type("Second draft");
      await first.page.keyboard.press("Escape");
      assert.deepEqual(storedTexts(await storedValue(first.page)), {
        alpha: ["Draft from the first tab, continued", "Second draft"],
      });
      assert.deepEqual(first.problems, []);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a newer stored format pauses saving mid-edit, and saving resumes once it is gone", async () => {
  const directory = await temporaryDirectory("unslide-viewer-pause-");
  try {
    const path = await writeFixture(resolve(directory, "report.html"));
    await withBrowser(async (browser) => {
      const first = await openPage(browser, `${pathToFileURL(path).href}#present`);
      const second = await first.page.context().newPage();
      await second.goto(pathToFileURL(path).href);
      await first.page.keyboard.press("n");
      await first.page.keyboard.type("Kept while paused");

      const newer = JSON.stringify({ format: "unslide-notes", version: 2, documentId, pages: {} });
      await second.evaluate(([key, value]) => window.localStorage.setItem(key, value), [
        storageKey,
        newer,
      ] as const);
      await first.page.waitForFunction(
        ([key, value]) => window.localStorage.getItem(key) === value,
        [storageKey, newer] as const,
      );
      await first.page.keyboard.type(", edited");
      assert.equal(await storedValue(first.page), newer, "the newer value is left unchanged");
      assert.match((await snapshot(first.page)).toast, /newer viewer/);
      await first.page.keyboard.press("Escape");
      assert.equal(await storedValue(first.page), newer);
      const draft = await downloadedNotes(first.page);
      assert.deepEqual(
        draft.pages.alpha?.map((note) => note.text),
        ["Kept while paused, edited"],
        "a refused draft stays available to download",
      );

      await second.evaluate((key) => window.localStorage.removeItem(key), storageKey);
      await first.page.waitForFunction(
        (key) => /Kept while paused, edited/.test(window.localStorage.getItem(key) ?? ""),
        storageKey,
      );
      await first.page.keyboard.press("n");
      await first.page.keyboard.type("After resuming");
      assert.deepEqual(storedTexts(await storedValue(first.page)), {
        alpha: ["Kept while paused, edited", "After resuming"],
      });
      assert.deepEqual(first.problems, []);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("stored notes with missing or malformed timestamps export valid ones", async () => {
  const directory = await temporaryDirectory("unslide-viewer-timestamps-");
  try {
    const path = await writeFixture(resolve(directory, "report.html"));
    await withBrowser(async (browser) => {
      const { page, problems } = await openPage(browser, pathToFileURL(path).href);
      const { createdAt: _created, updatedAt: _updated, ...missing } = testNote("m", "Missing");
      const seeded = JSON.stringify({
        format: "unslide-notes",
        version: 1,
        documentId,
        pageOrder: ["alpha"],
        pages: {
          alpha: [
            missing,
            { ...testNote("b", "Malformed"), createdAt: "yesterday", updatedAt: 5 },
            testNote("v", "Valid"),
          ],
        },
      });
      await page.evaluate(([key, value]) => window.localStorage.setItem(key, value), [
        storageKey,
        seeded,
      ] as const);
      await page.keyboard.press("p");
      const file = await downloadedNotes(page);
      const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
      assert.deepEqual(
        file.pages.alpha?.map((note) => note.text),
        ["Missing", "Malformed", "Valid"],
      );
      for (const note of file.pages.alpha ?? []) {
        assert.match(note.createdAt, iso);
        assert.match(note.updatedAt, iso);
        if (note.text === "Valid") {
          assert.equal(note.createdAt, "2026-01-01T00:00:00.000Z");
        } else {
          assert.equal(note.updatedAt, "1970-01-01T00:00:00.000Z", "never outranks a real edit");
        }
      }
      assert.deepEqual(problems, []);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("report transforms and important rules do not displace the presented page", async () => {
  const directory = await temporaryDirectory("unslide-viewer-transforms-");
  try {
    const path = await writeFixture(resolve(directory, "report.html"), {
      extraCss: `
section[data-unslide-page] {
  scale: 0.5; translate: 40px 10px; rotate: 4deg;
  transform: skewX(8deg) !important; z-index: 0 !important;
}`,
    });
    await withBrowser(async (browser) => {
      const { page, problems } = await openPage(
        browser,
        pathToFileURL(path).href,
        `localStorage.setItem(${JSON.stringify(storageKey)}, ${JSON.stringify(
          JSON.stringify({
            format: "unslide-notes",
            version: 1,
            documentId,
            pageOrder: [],
            pages: { beta: [testNote("layer", "Layer")] },
          }),
        )});`,
      );
      const before = await documentMarkup(page);
      await page.evaluate(() => {
        window.location.hash = "#present=beta";
      });
      await page.waitForFunction(
        () =>
          document.querySelector<HTMLElement>('[data-unslide-page="beta"]')?.style.zIndex !== "",
      );
      const placement = await page.evaluate(() => {
        const beta = document.querySelector<HTMLElement>('[data-unslide-page="beta"]')!;
        const box = beta.getBoundingClientRect();
        const layer = document
          .querySelector("unslide-viewer")!
          .shadowRoot!.querySelector(".page-layer")!
          .getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        // The panel's own offset, without its entering animation.
        const panel = document
          .querySelector("unslide-viewer")!
          .shadowRoot!.querySelector<HTMLElement>(".panel")!;
        return {
          area: panel.offsetLeft,
          box: [box.left, box.top, box.width, box.height],
          layer: [layer.left, layer.top, layer.width, layer.height],
          onTop: hit !== null && beta.contains(hit),
        };
      });
      placement.box.forEach((value, index) =>
        assert.ok(
          Math.abs(value - (placement.layer[index] ?? NaN)) < 1,
          "page matches notes layer",
        ),
      );
      const [left = 0, top = 0, width = 0, height = 0] = placement.box;
      // Centered in the space beside the notes panel.
      assert.ok(Math.abs(left + width / 2 - placement.area / 2) < 1);
      assert.ok(Math.abs(top + height / 2 - viewport.height / 2) < 1);
      assert.ok(Math.abs(width / height - 480 / 300) < 0.01, "no report rotation or skew remains");
      assert.equal(placement.onTop, true, "the page sits above the backdrop");

      await page.keyboard.press("Escape");
      assert.equal(await documentMarkup(page), before);
      assert.equal(
        await page.evaluate(
          () => getComputedStyle(document.querySelector('[data-unslide-page="beta"]')!).scale,
        ),
        "0.5",
      );
      assert.deepEqual(problems, []);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("focus cannot reach controls on pages behind the backdrop", async () => {
  const directory = await temporaryDirectory("unslide-viewer-focus-");
  try {
    const path = await writeFixture(resolve(directory, "report.html"));
    await withBrowser(async (browser) => {
      const { page, problems } = await openPage(
        browser,
        `${pathToFileURL(path).href}#present=beta`,
      );
      const focusedHiddenField = () =>
        page.evaluate(
          () =>
            document.activeElement === document.querySelector('[data-unslide-page="alpha"] input'),
        );
      for (const key of [...Array(8).fill("Tab"), ...Array(8).fill("Shift+Tab")]) {
        await page.keyboard.press(key);
        assert.equal(await focusedHiddenField(), false, `${key} skips the hidden page`);
      }
      await page.evaluate(() =>
        document.querySelector<HTMLInputElement>('[data-unslide-page="alpha"] input')!.focus(),
      );
      assert.equal(await focusedHiddenField(), false, "script focus is moved too");
      await page.keyboard.press("Escape");
      assert.equal((await snapshot(page)).active, false, "Escape still exits");
      assert.equal(
        await page.evaluate(
          () =>
            document.querySelector<HTMLInputElement>('[data-unslide-page="alpha"] input')!.value,
        ),
        "",
      );

      // Controls on the current page stay usable.
      await page.evaluate(() => {
        window.location.hash = "#present=alpha";
      });
      await page.waitForFunction(() => document.querySelector("unslide-viewer") !== null);
      await page.locator('[data-unslide-page="alpha"] input').click();
      await page.keyboard.type("np");
      assert.equal(
        await page.evaluate(
          () =>
            document.querySelector<HTMLInputElement>('[data-unslide-page="alpha"] input')!.value,
        ),
        "np",
      );
      assert.deepEqual((await snapshot(page)).notes, []);
      assert.deepEqual(problems, []);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("activation warns about page ancestors that break isolation", async () => {
  const directory = await temporaryDirectory("unslide-viewer-ancestors-");
  try {
    const path = await writeFixture(resolve(directory, "report.html"), {
      wrapperStyle: { transform: "translateZ(0)", overflow: "hidden" },
    });
    await withBrowser(async (browser) => {
      const { page, problems, warnings } = await openPage(browser, pathToFileURL(path).href);
      assert.deepEqual(warnings, []);
      await page.keyboard.press("p");
      await waitForMessage(warnings, /<main> is transformed/);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0] ?? "", /<main> clips overflow/);
      assert.deepEqual(problems, []);
    });
    const hinted = await writeFixture(resolve(directory, "hinted.html"), {
      wrapperStyle: { position: "relative", willChange: "z-index" },
    });
    await withBrowser(async (browser) => {
      const { page, warnings } = await openPage(browser, pathToFileURL(hinted).href);
      await page.keyboard.press("p");
      await waitForMessage(warnings, /<main> creates a stacking context \(will-change: z-index\)/);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("HTML capture and PDF export are identical with and without the viewer", async () => {
  const directory = await temporaryDirectory("unslide-viewer-delivery-");
  try {
    const outputs: Record<string, { captures: Buffer[]; pdfPages: Buffer[] }> = {};
    for (const viewer of [true, false]) {
      const name = viewer ? "viewer" : "plain";
      const html = await writeFixture(resolve(directory, `${name}.html`), { viewer });
      const captures = resolve(directory, `${name}-captures`);
      const pdf = resolve(directory, `${name}.pdf`);
      const pdfCaptures = resolve(directory, `${name}-pdf-captures`);
      await runUnslide(captureHtmlPagesEffect(html, captures));
      await runUnslide(exportHtmlPdfEffect(html, pdf));
      await runUnslide(inspectPdfPagesEffect(pdf, pdfCaptures));
      const read = async (folder: string) =>
        Promise.all((await readdir(folder)).sort().map((file) => readFile(resolve(folder, file))));
      outputs[name] = { captures: await read(captures), pdfPages: await read(pdfCaptures) };
    }
    assert.equal(outputs.viewer?.captures.length, 3);
    assert.equal(outputs.viewer?.pdfPages.length, 3);
    assert.deepEqual(outputs.viewer, outputs.plain);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test(
  "emitted script runs without errors from tsx source and the tsc-built package",
  { timeout: 180_000 },
  async () => {
    await mkdir(resolve(repositoryRoot, ".tmp"), { recursive: true });
    const outDir = await mkdtemp(resolve(repositoryRoot, ".tmp", "viewer-dist-"));
    const directory = await temporaryDirectory("unslide-viewer-modes-");
    try {
      await execFileAsync(process.execPath, [
        resolve(repositoryRoot, "node_modules/typescript/bin/tsc"),
        "-p",
        resolve(repositoryRoot, "tsconfig.build.json"),
        "--outDir",
        outDir,
      ]);
      const environment = { ...process.env };
      delete environment.NODE_OPTIONS;
      const { stdout: distScript } = await execFileAsync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { PresentationViewer } = await import(${JSON.stringify(pathToFileURL(resolve(outDir, "unslide/react.js")).href)});
process.stdout.write(renderToStaticMarkup(createElement(PresentationViewer, { documentId: ${JSON.stringify(documentId)} })));`,
        ],
        { cwd: repositoryRoot, env: environment },
      );
      assert.ok(distScript.startsWith(`<script data-unslide-viewer="${documentId}">`));
      assert.doesNotMatch(distScript, /__name\(/, "tsc output needs no keepNames shim");

      const sourcePath = await writeFixture(resolve(directory, "source.html"));
      const distPath = resolve(directory, "dist.html");
      await runUnslide(
        writeReportHtmlEffect({ document: <Fixture viewer={false} />, outputPath: distPath }),
      );
      await writeFile(
        distPath,
        (await readFile(distPath, "utf8")).replace("</body>", `${distScript}</body>`),
      );

      await withBrowser(async (browser) => {
        for (const [mode, path] of [
          ["tsx", sourcePath],
          ["dist", distPath],
        ] as const) {
          const { page, problems, warnings } = await openPage(browser, pathToFileURL(path).href);
          await page.keyboard.press("p");
          await page.keyboard.press("n");
          await page.keyboard.type(`${mode} note`);
          await page.keyboard.press("Escape");
          await page.keyboard.press("End");
          assert.equal((await snapshot(page)).current, "gamma", mode);
          await page.keyboard.press("Escape");
          assert.equal((await snapshot(page)).active, false, mode);
          await page.keyboard.press("p");
          assert.equal((await snapshot(page)).active, true, mode);
          assert.deepEqual(problems, [], mode);
          assert.deepEqual(warnings, [], mode);
          await page.context().close();
        }
      });
    } finally {
      await rm(outDir, { recursive: true, force: true });
      await rm(directory, { recursive: true, force: true });
    }
  },
);
