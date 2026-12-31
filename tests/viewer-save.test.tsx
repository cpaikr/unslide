import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { PresentationViewer } from "../src/unslide/react.js";
import { captureHtmlPages } from "../src/unslide/capture.js";
import { readEmbeddedNotes } from "../src/unslide/embedded-notes.js";
import { findNotesBlock, parseNotes, type ViewerNotesFile } from "../src/unslide/notes.js";
import { inspectPdfPages } from "../src/unslide/pdf-inspection.js";
import { exportHtmlPdf } from "../src/unslide/pdf.js";
import { writeReportHtml } from "../src/unslide/render.js";
import { runUnslide } from "./runtime.js";

const documentId = "보고서-1";
const storageKey = `unslide:notes:${documentId}`;

const styles = `
@page { size: 480px 300px; margin: 0; }
body { margin: 0; font-family: Arial, sans-serif; }
[data-unslide-page] { box-sizing: border-box; width: 480px; height: 300px; padding: 32px; overflow: hidden; break-after: page; }
[data-unslide-page]:last-child { break-after: auto; }
`;

async function writeReport(path: string, id = documentId): Promise<string> {
  const document = (
    <html lang="ko">
      <head>
        <meta charSet="utf-8" />
        <meta name="unslide-protocol" content="1" />
        <title>저장 시험</title>
        <style>{styles}</style>
      </head>
      <body>
        <main>
          <section data-unslide-page="one">
            <p>첫 페이지 — “quoted”</p>
          </section>
          <section data-unslide-page="two">
            <p>Second page</p>
          </section>
        </main>
        <PresentationViewer documentId={id} />
      </body>
    </html>
  );
  await runUnslide(writeReportHtml({ document, outputPath: path }));
  return path;
}

interface PickerState {
  path: string;
  picks: number;
  permission: "granted" | "denied";
  cancel: boolean;
  failWrite: boolean;
  /** Runs once, after the viewer wrote its data and before it commits. */
  beforeCommit?: () => Promise<void>;
}

/**
 * Opens a report whose file picker returns `picker.path`. Chrome's own picker
 * and permission prompt need a person, so this stands in for them while the
 * bytes still come from and go to real files.
 */
async function open(
  browser: Browser,
  path: string,
  options: { supported?: boolean; fragment?: string } = {},
) {
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  const picker: PickerState = {
    path,
    picks: 0,
    permission: "granted",
    cancel: false,
    failWrite: false,
  };
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));
  await page.exposeFunction("testPick", () => {
    picker.picks += 1;
    return picker.cancel ? null : picker.path;
  });
  await page.exposeFunction("testPermission", () => picker.permission);
  await page.exposeFunction("testRead", (file: string) => readFile(file, "base64"));
  await page.exposeFunction("testModified", async (file: string) => (await stat(file)).mtimeMs);
  await page.exposeFunction("testBeforeCommit", async () => {
    const run = picker.beforeCommit;
    delete picker.beforeCommit;
    await run?.();
  });
  await page.exposeFunction("testWrite", async (file: string, data: string) => {
    if (picker.failWrite) return false;
    // Mirror the picker committing on close. A concurrent reader must see a complete report.
    const pending = `${file}.pending`;
    await writeFile(pending, data, "base64");
    await rename(pending, file);
    return true;
  });
  // tsx names nested functions through a helper the browser does not have.
  await page.addInitScript({ content: "globalThis.__name = (target) => target;" });
  await page.addInitScript((supported) => {
    const bridge = window as unknown as Record<string, (...values: string[]) => Promise<unknown>>;
    if (!supported) {
      Reflect.deleteProperty(window, "showOpenFilePicker");
      return;
    }
    Object.assign(window, {
      showOpenFilePicker: async () => {
        const file = (await bridge.testPick!()) as string | null;
        if (file === null) {
          // Runs after the viewer has handled the rejection, which takes no task.
          setTimeout(() => Object.assign(window, { testCancelled: true }));
          throw new DOMException("closed", "AbortError");
        }
        const name = file.split(/[\\/]/).pop()!;
        return [
          {
            name,
            requestPermission: () => bridge.testPermission!(),
            getFile: async () => {
              const text = atob((await bridge.testRead!(file)) as string);
              return new File([Uint8Array.from(text, (c) => c.charCodeAt(0))], name, {
                lastModified: (await bridge.testModified!(file)) as number,
              });
            },
            createWritable: async () => {
              let data = "";
              return {
                write: async (bytes: Uint8Array) => {
                  for (const byte of bytes) data += String.fromCharCode(byte);
                  await bridge.testBeforeCommit!();
                },
                close: async () => {
                  if (!(await bridge.testWrite!(file, btoa(data)))) {
                    throw new DOMException("blocked", "AbortError");
                  }
                },
                abort: async () => undefined,
              };
            },
          },
        ];
      },
    });
  }, options.supported ?? true);
  await page.goto(`${pathToFileURL(path).href}${options.fragment ?? "#present"}`);
  return { page, picker, problems };
}

async function addNote(page: Page, text: string): Promise<void> {
  await page.keyboard.press("n");
  await page.keyboard.insertText(text);
  await page.keyboard.press("Escape");
}

async function save(page: Page, expected: RegExp): Promise<void> {
  await page.evaluate(() => {
    document.querySelector("unslide-viewer")!.shadowRoot!.querySelector(".toast")!.textContent = "";
  });
  await page.keyboard.press("Control+s");
  await expectToast(page, expected);
}

async function expectToast(page: Page, expected: RegExp): Promise<void> {
  const read = () =>
    page.evaluate(
      () =>
        document.querySelector("unslide-viewer")?.shadowRoot?.querySelector(".toast")
          ?.textContent ?? "",
    );
  const deadline = Date.now() + 5_000;
  let toast = await read();
  while (!expected.test(toast)) {
    if (Date.now() > deadline) assert.fail(`Toast ${JSON.stringify(toast)} is not ${expected}`);
    await new Promise((done) => setTimeout(done, 20));
    toast = await read();
  }
}

function shownNotes(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    Array.from(
      document
        .querySelector("unslide-viewer")!
        .shadowRoot!.querySelectorAll<HTMLTextAreaElement>(".note textarea"),
      (note) => note.value,
    ).sort(),
  );
}

async function embedded(path: string): Promise<ViewerNotesFile> {
  const block = findNotesBlock(await readFile(path, "utf8"));
  assert.ok(block.json !== null, "file has no notes block");
  return JSON.parse(block.json) as ViewerNotesFile;
}

async function texts(path: string): Promise<string[]> {
  return Object.values((await embedded(path)).pages)
    .flat()
    .map((note) => note.text)
    .sort();
}

async function scenario(run: (browser: Browser, directory: string) => Promise<void>) {
  const directory = await mkdtemp(resolve(tmpdir(), "unslide-viewer-save-"));
  const browser = await chromium.launch();
  try {
    await run(browser, directory);
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test("saving changes only the notes block and the notes return from the file alone", async () => {
  await scenario(async (browser, directory) => {
    const path = await writeReport(resolve(directory, "report.html"));
    // A byte order mark, CRLF, and bytes that are not UTF-8 must survive.
    const original = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      await readFile(path),
      Buffer.from("\r\n<!-- "),
      Buffer.from([0xff, 0xfe, 0x80]),
      Buffer.from(" -->\r\n"),
    ]);
    await writeFile(path, original);
    assert.equal(findNotesBlock(original.toString("utf8")).json, null);

    const { page, picker, problems } = await open(browser, path);
    await save(page, /No notes to save yet/);
    assert.deepEqual(await readFile(path), original);

    const text = "한글 </script><!-- <b>";
    await addNote(page, text);
    await save(page, /^Saved 1 note in report\.html\. Rebuilding/);
    const bytes = await readFile(path);
    const block = findNotesBlock(bytes.toString("latin1"));
    assert.deepEqual(
      Buffer.concat([bytes.subarray(0, block.start), bytes.subarray(block.end)]),
      original,
    );

    // Saving again reuses the file, replaces the block, and works mid-edit.
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("n");
    await page.keyboard.insertText("still typing");
    await save(page, /^Saved 2 notes in report\.html$/);
    assert.equal(picker.picks, 1);
    await page.keyboard.insertText(" on");
    await save(page, /^Saved 2 notes/);
    assert.deepEqual(await texts(path), ["still typing on", text].sort());
    assert.equal(
      (await readFile(path, "latin1")).split('<script type="application/json"').length,
      2,
    );

    // A new context has empty browser storage, as another machine would.
    const other = await open(browser, path);
    assert.deepEqual(await shownNotes(other.page), [text]);
    await other.page.keyboard.press("ArrowRight");
    assert.deepEqual(await shownNotes(other.page), ["still typing on"]);
    assert.deepEqual([...problems, ...other.problems], []);
  });
});

test("the newest copy of each note wins and deletions are not undone", async () => {
  await scenario(async (browser, directory) => {
    const path = await writeReport(resolve(directory, "report.html"));
    const built = await readFile(path);
    const first = await open(browser, path);
    await addNote(first.page, "edited later");
    await addNote(first.page, "deleted later");
    await save(first.page, /^Saved 2 notes/);

    // A reader elsewhere adds a note to the same file while this tab is open.
    const second = await open(browser, path);
    await addNote(second.page, "from a colleague");
    await save(second.page, /^Saved 3 notes/);

    const { page } = first;
    await page.locator("unslide-viewer textarea[aria-label]").first().focus();
    await page.keyboard.press("End");
    await page.keyboard.insertText("!");
    await page.keyboard.press("Escape");
    await page.locator("unslide-viewer .note").nth(1).hover();
    await page.locator("unslide-viewer .note").nth(1).getByRole("button").click();

    // Not saved into the file yet: a reload must prefer browser storage.
    await page.reload();
    assert.deepEqual(await shownNotes(page), ["edited later!", "from a colleague"]);
    await save(page, /^Saved 2 notes/);
    assert.deepEqual(await texts(path), ["edited later!", "from a colleague"]);

    // The colleague's stored older copies do not bring anything back.
    await second.page.reload();
    assert.deepEqual(await shownNotes(second.page), ["edited later!", "from a colleague"]);

    // A rebuild drops the block; browser storage still holds every saved note.
    await writeFile(path, built);
    await page.reload();
    assert.deepEqual(await shownNotes(page), ["edited later!", "from a colleague"]);
  });
});

test("cleared text stays cleared, in the file and after a reload", async () => {
  await scenario(async (browser, directory) => {
    const path = await writeReport(resolve(directory, "report.html"));
    const { page } = await open(browser, path);
    await addNote(page, "secret");
    await save(page, /^Saved 1 note/);

    const editor = page.locator("unslide-viewer .note textarea");
    await editor.fill("");
    await page.reload();
    assert.deepEqual(await shownNotes(page), []);

    await addNote(page, "second secret");
    await save(page, /^Saved 1 note/);
    await editor.fill("");
    await save(page, /^Saved 0 notes/);
    assert.deepEqual(await texts(path), []);

    // Typing again in the still open note brings it back with the new text.
    await page.keyboard.insertText("rewritten");
    await save(page, /^Saved 1 note/);
    assert.deepEqual(await texts(path), ["rewritten"]);
  });
});

test("edits outrank copies with future or malformed times, and pages follow the file", async () => {
  await scenario(async (browser, directory) => {
    const path = await writeReport(resolve(directory, "report.html"));
    const built = await readFile(path, "utf8");
    const withNote = (text: string, updatedAt: string) =>
      built.replace(
        "</body>",
        `<script type="application/json" id="unslide-notes">${JSON.stringify({
          format: "unslide-notes",
          version: 1,
          documentId,
          pageOrder: ["one", "two"],
          pages: { one: [{ id: "n", text, x: 0.5, y: 0.5, anchor: "", updatedAt }] },
        })}</script></body>`,
      );

    // An offset time is not format v1, so the note counts as old.
    await writeFile(path, withNote("malformed", "2099-12-11T09:30:00+09:00"));
    const { page } = await open(browser, path);
    const editor = page.locator("unslide-viewer .note textarea");
    await editor.fill("edited");
    await page.reload();
    assert.deepEqual(await shownNotes(page), ["edited"]);

    // A colleague whose clock runs ahead saves the same note during the edit.
    await editor.focus();
    await writeFile(path, withNote("from the future", "2099-01-01T00:00:00.000Z"));
    await save(page, /^Saved 1 note/);
    await editor.fill("typed after");
    await save(page, /^Saved 1 note/);
    assert.deepEqual(await texts(path), ["typed after"]);

    // The report was rebuilt with a new first page while this tab stayed open.
    await writeFile(
      path,
      built.replace("<main>", '<main><section data-unslide-page="zero"></section>'),
    );
    await save(page, /^Saved 1 note/);
    assert.deepEqual((await embedded(path)).pageOrder, ["zero", "one", "two"]);
  });
});

test("refused, cancelled, and failed saves leave the file unchanged and ask again", async () => {
  await scenario(async (browser, directory) => {
    const path = await writeReport(resolve(directory, "report.html"));
    const otherPath = await writeReport(resolve(directory, "other.html"), "another-document");
    const plainPath = resolve(directory, "plain.html");
    await writeFile(plainPath, "<!doctype html><body>Not a report</body>");
    const { page, picker, problems } = await open(browser, path);
    await addNote(page, "keep me");

    const unchanged = async (file: string, expected: RegExp) => {
      const before = await readFile(file);
      picker.path = file;
      await save(page, expected);
      assert.deepEqual(await readFile(file), before);
    };
    await unchanged(otherPath, /other\.html is not this report/);
    await unchanged(plainPath, /plain\.html is not this report/);
    picker.permission = "denied";
    await unchanged(path, /needs permission/);
    picker.permission = "granted";
    picker.failWrite = true;
    await unchanged(path, /could not be saved/);
    picker.failWrite = false;

    picker.cancel = true;
    await page.keyboard.press("Control+s");
    await page.waitForFunction(() => "testCancelled" in window, undefined, { timeout: 5_000 });
    picker.cancel = false;

    // Notes this viewer cannot read are never replaced.
    const built = await readFile(path, "utf8");
    for (const json of [
      JSON.stringify({ format: "unslide-notes", version: 2 }),
      "{ broken",
      JSON.stringify({ format: "unslide-notes", version: 1, documentId: "x", pages: {} }),
      JSON.stringify({
        format: "unslide-notes",
        version: 1,
        documentId,
        pages: { one: [{ id: "no-place", text: "would be lost" }] },
      }),
      JSON.stringify({
        format: "unslide-notes",
        version: 1,
        documentId,
        pages: {},
        deleted: { n: "bad" },
      }),
    ]) {
      await writeFile(
        path,
        built.replace(
          "</body>",
          `<script type="application/json" id="unslide-notes">${json}</script></body>`,
        ),
      );
      await unchanged(path, /holds notes this viewer cannot read/);
    }
    await writeFile(path, built.replace("</body>", '<p id="unslide-notes"></p></body>'));
    await unchanged(path, /cannot be placed/);

    await writeFile(path, built);
    await save(page, /^Saved 1 note/);
    assert.deepEqual(await texts(path), ["keep me"]);
    assert.deepEqual(problems, []);
  });
});

test("a save keeps newer changes and does not overwrite a rebuild", async () => {
  await scenario(async (browser, directory) => {
    const path = await writeReport(resolve(directory, "report.html"));
    const { page, picker } = await open(browser, path);
    await addNote(page, "first");
    await save(page, /^Saved 1 note/);
    const editor = page.locator("unslide-viewer .note textarea");
    const withText = async (text: string) => {
      const saved = await readFile(path, "utf8");
      const file = await embedded(path);
      const [note] = file.pages.one!;
      Object.assign(note!, { text, updatedAt: "2099-01-01T00:00:00.000Z" });
      file.deleted = {};
      await writeFile(
        path,
        saved.replace(findNotesBlock(saved).json!, () => JSON.stringify(file)),
      );
    };

    // Browser storage refuses writes, so this edit stays pending and gets old.
    await page.evaluate(() => {
      Object.assign(window, { realSetItem: Storage.prototype.setItem });
      Storage.prototype.setItem = () => {
        throw new Error("full");
      };
    });
    await editor.fill("older pending edit");
    await page.keyboard.press("Escape");
    await withText("newer in file");
    await save(page, /^Saved 1 note/);
    assert.deepEqual(await texts(path), ["newer in file"]);
    await page.evaluate(() => {
      Storage.prototype.setItem = (
        window as unknown as { realSetItem: Storage["setItem"] }
      ).realSetItem;
    });

    // Leaving a cleared editor shows a newer copy adopted meanwhile.
    await writeFile(path, await readFile(await writeReport(resolve(directory, "built.html"))));
    await page.evaluate((key) => localStorage.removeItem(key), storageKey);
    const other = await open(browser, path);
    await addNote(other.page, "shared");
    await save(other.page, /^Saved 1 note/);
    const cleared = other.page.locator("unslide-viewer .note textarea");
    const shared = await readFile(path);
    await cleared.fill("");
    await writeFile(path, shared);
    await withText("newer than the clearing");
    await save(other.page, /^Saved 1 note/);
    await other.page.keyboard.press("Escape");
    assert.deepEqual(await shownNotes(other.page), ["newer than the clearing"]);
    await save(other.page, /^Saved 1 note/);
    assert.deepEqual(await texts(path), ["newer than the clearing"]);

    // A save requested while another is being written follows it.
    other.picker.beforeCommit = async () => {
      await cleared.fill("typed during the save");
      await other.page.keyboard.press("Control+s");
    };
    await other.page.keyboard.press("Control+s");
    const deadline = Date.now() + 5_000;
    // The file may be read while the browser is still writing it.
    const latest = () => texts(path).catch(() => []);
    while ((await latest())[0] !== "typed during the save") {
      assert.ok(Date.now() < deadline, "the second save was dropped");
      await new Promise((done) => setTimeout(done, 20));
    }

    // A rebuild that lands during the save is kept.
    const rebuilt = (await readFile(path, "utf8")).replace("Second page", "Rebuilt second page");
    other.picker.beforeCommit = () => writeFile(path, rebuilt);
    await save(other.page, /changed while saving/);
    assert.equal(await readFile(path, "utf8"), rebuilt);
    assert.equal(picker.picks, 1);
  });
});

test("only real markup counts as the notes block or the end of the body", async () => {
  await scenario(async (browser, directory) => {
    const id = "report\r\n2026";
    const path = await writeReport(resolve(directory, "report.html"), id);
    const example = `<script type="application/json" id="unslide-notes">${JSON.stringify({
      format: "unslide-notes",
      version: 1,
      documentId: id,
      pageOrder: ["one"],
      pages: { one: [{ id: "n", text: "example", x: 0, y: 0 }] },
    })}</script>`;
    await writeFile(path, `${await readFile(path, "utf8")}<!-- ${example} goes before </body> -->`);
    assert.deepEqual((await runUnslide(readEmbeddedNotes(path))).pages, []);

    const { page } = await open(browser, path);
    await addNote(page, "real");
    await save(page, /^Saved 1 note/);
    assert.deepEqual(await texts(path), ["real"]);

    // Only the closing tag is missing: browsers still read the complete notes,
    // so the CLI does too, and the next save closes the block.
    const saved = await readFile(path, "utf8");
    await writeFile(path, saved.slice(0, findNotesBlock(saved).end - "</script>".length));
    assert.equal((await runUnslide(readEmbeddedNotes(path))).pages[0]?.notes[0]?.text, "real");
    const unclosed = await open(browser, path);
    assert.deepEqual(await shownNotes(unclosed.page), ["real"]);
    await save(unclosed.page, /^Saved 1 note/);
    assert.ok((await readFile(path, "utf8")).endsWith("</script>"));

    // A file cut off inside the notes is damaged, not free of notes.
    await writeFile(path, saved.slice(0, findNotesBlock(saved).end - 20));
    await assert.rejects(runUnslide(readEmbeddedNotes(path)));
  });
});

test("notes parsing reports what it cannot keep", () => {
  const body = "<svg><title/></svg><style>/* </body> */</style><p title='</body>'>";
  assert.equal(findNotesBlock(`${body}</body></html>`).start, body.length);

  const file = {
    format: "unslide-notes",
    version: 1,
    documentId,
    pageOrder: [] as unknown,
    pages: {} as unknown,
  };
  const parse = (change: object) => parseNotes(JSON.stringify({ ...file, ...change }));
  const dropped = (change: object) => {
    const parsed = parse(change);
    return parsed.kind === "notes" ? parsed.dropped : parsed.kind;
  };
  assert.equal(dropped({}), 0);
  assert.equal(dropped({ version: { toString: null } }), "unreadable");
  assert.deepEqual(parse({ version: 2 }), { kind: "incompatible", version: "2" });
  assert.equal(dropped({ pages: [] }), "unreadable");
  assert.equal(dropped({ pageOrder: ["one", 7] }), 1);
  assert.equal(dropped({ pageOrder: "one" }), 1);
  assert.equal(dropped({ deleted: { n: "bad" } }), 1);
  assert.equal(dropped({ deleted: [] }), 1);
  assert.equal(dropped({ deleted: { n: "+010000-01-01T00:00:00.000Z" } }), 0);

  // A deletion hides the note it covers, but not a later edit.
  const note = { text: "t", x: 0, y: 0, updatedAt: "2026-01-02T00:00:00.000Z" };
  const parsed = parse({
    pages: {
      one: [
        { ...note, id: "gone" },
        { ...note, id: "kept" },
      ],
    },
    deleted: { gone: note.updatedAt, kept: "2026-01-01T00:00:00.000Z" },
  });
  assert.ok(parsed.kind === "notes");
  assert.deepEqual(
    parsed.pages.get("one")?.map(({ id }) => id),
    ["kept"],
  );

  // A target that does not hold is dropped; its note stays at its point.
  const targeted = (target: unknown) => {
    const result = parse({ pages: { one: [{ ...note, id: "n", x: 0.4, y: 0.6, target }] } });
    assert.ok(result.kind === "notes");
    const [kept] = result.pages.get("one") ?? [];
    assert.ok(kept, "the note is kept");
    assert.deepEqual([kept.x, kept.y], [0.4, 0.6]);
    return { dropped: result.dropped, target: kept.target };
  };
  const text = { kind: "text", quote: "grew", prefix: "Net ", suffix: " in" };
  assert.deepEqual(targeted({ ...text, extra: 1 }), { dropped: 0, target: text });
  const element = { kind: "element", selector: ":scope > div:nth-child(2) > svg:nth-child(1)" };
  assert.deepEqual(targeted(element), { dropped: 0, target: element });
  for (const invalid of [
    "text",
    { kind: "text", quote: "", prefix: "", suffix: "" },
    { kind: "text", quote: " \n ", prefix: "", suffix: "" },
    { kind: "text", quote: "q", prefix: 1, suffix: "" },
    { kind: "element", selector: "div > p" },
    { kind: "element", selector: ":scope > div:nth-child(1), body" },
    { kind: "shape" },
  ]) {
    assert.deepEqual(targeted(invalid), { dropped: 1, target: undefined }, JSON.stringify(invalid));
  }
});

test("without the file picker the reader is told to copy or download", async () => {
  await scenario(async (browser, directory) => {
    const path = await writeReport(resolve(directory, "report.html"));
    const { page } = await open(browser, path, { supported: false });
    await addNote(page, "stays in storage");
    await save(page, /cannot save into the file/);
    assert.equal(await page.locator("unslide-viewer [title*='Ctrl+S']").count(), 0);
    assert.match(
      (await page.evaluate((key) => localStorage.getItem(key), storageKey)) ?? "",
      /stays in storage/,
    );
  });
});

test("Ctrl+S is the report's own until the reader uses the page", async () => {
  await scenario(async (browser, directory) => {
    const path = await writeReport(resolve(directory, "report.html"));
    const { page, picker } = await open(browser, path, { fragment: "" });
    const dispatchSave = () =>
      page.evaluate(
        () =>
          !document.body.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "s",
              code: "KeyS",
              ctrlKey: true,
              bubbles: true,
              cancelable: true,
            }),
          ),
      );
    // A key from script is not the reader's, so the viewer stays dormant.
    assert.equal(await dispatchSave(), false);
    assert.equal(picker.picks, 0);
    assert.equal(await page.evaluate(() => document.querySelector("unslide-viewer")), null);

    await page.mouse.move(20, 20);
    await page.mouse.move(24, 22);
    // A note on selected text keeps its target in the file and in unslide notes.
    await page.evaluate(() => {
      const range = document.createRange();
      range.selectNodeContents(document.querySelector('[data-unslide-page="two"] p')!);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
    });
    await addNote(page, "in the document");
    await save(page, /^Saved 1 note/);
    assert.equal(picker.picks, 1);
    assert.deepEqual(await texts(path), ["in the document"]);
    const target = { kind: "text", quote: "Second page", prefix: "", suffix: "" };
    assert.deepEqual((await embedded(path)).pages.two?.[0]?.target, target);
    assert.deepEqual(
      (await runUnslide(readEmbeddedNotes(path))).pages[0]?.notes[0]?.target,
      target,
    );
  });
});

test("capture, PDF export, and unslide notes read a saved file", { timeout: 120_000 }, async () => {
  await scenario(async (browser, directory) => {
    const path = await writeReport(resolve(directory, "report.html"));
    const originalPath = await writeReport(resolve(directory, "original.html"));
    const { page } = await open(browser, path, { fragment: "#present=two" });
    await addNote(page, "on the second page");
    await page.keyboard.press("ArrowLeft");
    await addNote(page, "첫 페이지 메모");
    await save(page, /^Saved 2 notes/);

    const images = async (input: string, name: string) => {
      const html = await runUnslide(captureHtmlPages(input, resolve(directory, `${name}-html`)));
      const pdfPath = resolve(directory, `${name}.pdf`);
      await runUnslide(exportHtmlPdf(input, pdfPath));
      const pdf = await runUnslide(inspectPdfPages(pdfPath, resolve(directory, `${name}-pdf`)));
      assert.equal(html.pages.length, 2);
      assert.equal(pdf.pages.length, 2);
      return Promise.all(
        [...html.pages, ...pdf.pages].map((item) => readFile(item.outputPath, "base64")),
      );
    };
    assert.deepEqual(await images(path, "saved"), await images(originalPath, "original"));

    const notes = await runUnslide(readEmbeddedNotes(path));
    assert.equal(notes.documentId, documentId);
    assert.deepEqual(
      notes.pages.map(({ id, number, notes: list }) => [id, number, list.map((n) => n.text)]),
      [
        ["one", 1, ["첫 페이지 메모"]],
        ["two", 2, ["on the second page"]],
      ],
    );
    assert.deepEqual((await runUnslide(readEmbeddedNotes(originalPath))).pages, []);

    // A renamed page keeps its notes, listed last and without a number.
    const saved = await readFile(path, "utf8");
    const file = await embedded(path);
    file.pageOrder = ["two"];
    await writeFile(path, saved.replace(findNotesBlock(saved).json!, JSON.stringify(file)));
    assert.deepEqual(
      (await runUnslide(readEmbeddedNotes(path))).pages.map(({ id, number }) => [id, number]),
      [
        ["two", 1],
        ["one", undefined],
      ],
    );
  });
});
