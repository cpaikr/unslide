/**
 * Built-in presentation viewer, delivered as one inline browser script.
 *
 * `viewerClient` is serialized with `Function.prototype.toString` and runs in
 * the reader's browser, so it must stay self-contained: no imports, no
 * references to module scope, and its styles inside it. The notes-format
 * functions it shares with the CLI, and the note-target functions in
 * targets.ts, are serialized too and passed in. Type
 * declarations are erased and may be shared. Nothing here touches the
 * document until the reader's first pointer, key, or touch input, or the
 * presentation fragment; see docs/PROTOCOL.md for the reader-facing contract
 * and the notes format.
 */

import {
  findNotesBlock,
  parseNotes,
  type NoteTarget,
  type ViewerNote,
  type ViewerNotesFile,
} from "./notes.js";
import {
  detectElement,
  elementPath,
  findElement,
  findQuote,
  pageText,
  quoteRange,
  textRects,
} from "./targets.js";

export interface ViewerConfig {
  readonly documentId: string;
}

/**
 * Escapes text placed inside an inline `<script>` so the HTML parser cannot
 * end the element early or enter the script-data escaped state. Escaping the
 * opening tag also keeps the viewer's own copy of the notes block tag from
 * being found as a block in the file's text.
 */
export function escapeInlineScript(source: string): string {
  return source
    .replace(/<\/(script)/gi, "<\\/$1")
    .replace(/<(script)/gi, "\\x3c$1")
    .replace(/<!--/g, "<\\!--");
}

/**
 * Escapes every non-ASCII code unit so the script reads the same whatever
 * character encoding the report declares, or fails to declare.
 */
function asciiOnly(source: string): string {
  return source.replace(
    /[^\t\n\r\x20-\x7e]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** Returns the complete inline script text for one viewer instance. */
export function viewerScript(config: ViewerConfig): string {
  const helpers = [
    findNotesBlock,
    parseNotes,
    pageText,
    quoteRange,
    findQuote,
    textRects,
    elementPath,
    findElement,
    detectElement,
  ];
  // tsx and other esbuild-based loaders may compile with keepNames, which
  // inserts calls to a module-level `__name` helper into function bodies. The
  // serialized function has no module scope, so the wrapper supplies an
  // identity shim; `tsc` output never references it.
  // `<` can only occur inside JSON strings, where `<` reads back as the
  // same character but no longer looks like markup to the standalone
  // writer's resource scan.
  const configJson = JSON.stringify({ documentId: config.documentId }).replace(/</g, "\\u003c");
  return asciiOnly(
    escapeInlineScript(
      `(() => {\nconst __name = (target) => target;\n(${viewerClient.toString()})(${configJson}, { ${helpers.map((helper) => `${helper.name}: ${helper.toString()}`).join(", ")} });\n})();`,
    ),
  );
}

/** Functions shared with Node code, serialized into the script and passed in. */
interface NotesFormat {
  readonly findNotesBlock: typeof findNotesBlock;
  readonly parseNotes: typeof parseNotes;
  readonly pageText: typeof pageText;
  readonly quoteRange: typeof quoteRange;
  readonly findQuote: typeof findQuote;
  readonly textRects: typeof textRects;
  readonly elementPath: typeof elementPath;
  readonly findElement: typeof findElement;
  readonly detectElement: typeof detectElement;
}

export function viewerClient(config: ViewerConfig, format: NotesFormat): void {
  const registry = Symbol.for("unslide.presentationViewer");
  const globalRecord = window as unknown as Record<symbol, unknown>;
  if (globalRecord[registry]) return;
  globalRecord[registry] = true;

  const documentId = config.documentId;
  const storageKey = `unslide:notes:${documentId}`;
  const pageSelector = "[data-unslide-page]";
  const fragmentPattern = /^#present(?:=(.*))?$/;
  const zBackdrop = 2147483000;
  const anchorLimit = 80;
  const hostTag = "unslide-viewer";
  const blockId = "unslide-notes";

  /** Notes by page ID, with the deletions that outrank older copies of a note. */
  interface Notebook {
    pages: Map<string, ViewerNote[]>;
    deleted: Map<string, string>;
  }

  // TypeScript's DOM library does not declare the picker or permission calls.
  type WritableFileHandle = FileSystemFileHandle & {
    requestPermission(options: { mode: "readwrite" }): Promise<PermissionState>;
  };
  type FilePicker = (options: {
    types: Array<{ description: string; accept: Record<string, string[]> }>;
  }) => Promise<WritableFileHandle[]>;

  interface Presentation {
    pages: HTMLElement[];
    index: number;
    backdrop: HTMLElement;
    counter: HTMLElement;
    prevButton: HTMLButtonElement;
    nextButton: HTMLButtonElement;
    fullscreenButton: HTMLButtonElement;
    exitButton: HTMLButtonElement;
    rootStyle: string | null;
    pageStyle: string | null;
    priorHash: string;
    enteredFullscreen: boolean;
    teardown: Array<() => void>;
  }

  /** The viewer's UI, added on the reader's first input and kept until the page closes. */
  interface Shell {
    host: HTMLElement;
    shadow: ShadowRoot;
    ui: HTMLElement;
    layers: HTMLElement;
    picker: HTMLElement;
    hoverBox: HTMLElement;
    hoverLabel: HTMLElement;
    toolbar: HTMLElement;
    toast: HTMLElement;
    presentButton: HTMLButtonElement;
    noteButton: HTMLButtonElement;
    textButton: HTMLButtonElement;
    elementButton: HTMLButtonElement;
    visibilityButton: HTMLButtonElement;
    exportButtons: HTMLButtonElement[];
    idleTimer: number | undefined;
    toastTimer: number | undefined;
    frame: number | undefined;
  }

  /** A shown note and its target as found in the page, once per render. */
  interface Placed {
    note: ViewerNote;
    page: HTMLElement;
    element: HTMLElement;
    marks: HTMLElement;
    range: Range | null;
    target: Element | null;
  }

  type Tool = "text" | "element";

  let shell: Shell | null = null;
  let presentation: Presentation | null = null;
  let tool: Tool | null = null;
  let notesHidden = false;
  let placed: Placed[] = [];
  // Overlay layers by page, positioned over each page box.
  const pageLayers = new Map<HTMLElement, HTMLElement>();
  // What the element tool points at; the page itself means a point note.
  let picked: { page: HTMLElement; element: Element } | null = null;
  // Where the pointer was when the keys last walked the pick, which holds
  // until the pointer moves away, so a click takes the walked-to element.
  let walkedFrom: { x: number; y: number } | null = null;
  let pointer: { x: number; y: number } | null = null;
  // Page IDs are arbitrary strings such as "constructor" or "__proto__", so
  // notes live in a Map and exported objects have no prototype.
  let notes = new Map<string, ViewerNote[]>();
  let deleted = new Map<string, string>();
  // The notes block this document was opened with, then what was last saved
  // into the file; null until presentation mode first needs it.
  let embedded: Notebook | null = null;
  // The file the reader chose for in-file save, kept until the page closes.
  let savedFile: WritableFileHandle | null = null;
  let savingFile = false;
  // A save was requested after the running one fixed what it writes.
  let saveAgain = false;
  let rebuildHintShown = false;
  // Local note changes not yet written, by note ID; a string is a deletion time.
  // Every save re-reads storage and merges these into it, so another tab's
  // unrelated notes survive. Copy and download read `notes`, which already
  // includes them, so a refused change is never lost from this tab.
  const pendingChanges = new Map<string, { pageId: string; change: ViewerNote | string }>();
  // A storage change arrived while a note was being edited; redraw on blur.
  let redrawPending = false;
  let storageWarned = false;
  // The last stored value warned about, so each save does not repeat it.
  let warnedValue: string | null = null;
  let hintShown = false;
  // Whether the last Tab press moved focus backward, for the focus guard.
  let tabBackward = false;

  const css = `
:host { display: contents !important; }
.ui {
  all: initial;
  display: contents;
  --ink: #e7e8eb;
  --ink-muted: #b7bac1;
  --surface: #25272b;
  --accent: #f2c94c;
  --note: #ffe68a;
  --note-ink: #2b2406;
  --font: system-ui, -apple-system, "Segoe UI", Roboto, "Apple SD Gothic Neo", "Noto Sans KR", sans-serif;
}
.ui *, .ui *::before, .ui *::after { box-sizing: border-box; }
.backdrop {
  position: fixed;
  inset: 0;
  z-index: ${zBackdrop};
  background: #111214;
  animation: enter 180ms cubic-bezier(0.16, 1, 0.3, 1);
}
/* Document mode: layers sit in document coordinates and scroll with the report. */
.layers {
  position: absolute;
  top: 0;
  left: 0;
  z-index: ${zBackdrop + 3};
  pointer-events: none;
}
.presenting .layers { position: fixed; }
.page-layer { position: absolute; }
.mark {
  position: absolute;
  border-radius: 2px;
  background: rgb(255 214 61 / 34%);
  transition: background-color 150ms ease-out;
}
.outline {
  position: absolute;
  box-sizing: content-box;
  margin: -4px;
  padding: 2px;
  border: 2px solid rgb(242 201 76 / 88%);
  border-radius: 4px;
  box-shadow: 0 0 0 1px rgb(17 18 20 / 45%), inset 0 0 0 1px rgb(17 18 20 / 45%);
  transition: background-color 150ms ease-out;
}
.marks.active .mark { background: rgb(255 214 61 / 60%); }
.marks.active .outline { background: rgb(242 201 76 / 16%); }
.picker {
  position: fixed;
  inset: 0;
  z-index: ${zBackdrop + 2};
  cursor: crosshair;
  pointer-events: auto;
}
.hover {
  position: fixed;
  z-index: ${zBackdrop + 3};
  border: 2px solid var(--accent);
  border-radius: 4px;
  background: rgb(242 201 76 / 10%);
  box-shadow: 0 0 0 1px rgb(17 18 20 / 50%), inset 0 0 0 1px rgb(17 18 20 / 50%);
  pointer-events: none;
  transition: left 110ms ease-out, top 110ms ease-out, width 110ms ease-out, height 110ms ease-out;
}
.hover-label {
  position: absolute;
  bottom: calc(100% + 6px);
  left: -2px;
  max-width: min(320px, 80vw);
  overflow: hidden;
  padding: 2px 7px;
  border-radius: 4px;
  background: var(--surface);
  color: var(--ink);
  box-shadow: 0 4px 12px rgb(0 0 0 / 28%);
  font: 500 11px/16px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.hover.below .hover-label { top: calc(100% + 6px); bottom: auto; }
[hidden] { display: none !important; }
.chrome {
  position: fixed;
  z-index: ${zBackdrop + 4};
  right: 0;
  bottom: 16px;
  left: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  pointer-events: none;
  color: var(--ink);
  font: 500 13px/1.35 var(--font);
}
.toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 2px;
  max-width: calc(100vw - 24px);
  padding: 4px;
  border-radius: 22px;
  background: var(--surface);
  box-shadow: 0 12px 32px rgb(0 0 0 / 38%), 0 2px 6px rgb(0 0 0 / 28%);
  pointer-events: auto;
  transition: opacity 220ms cubic-bezier(0.16, 1, 0.3, 1), transform 220ms cubic-bezier(0.16, 1, 0.3, 1);
}
.toolbar.idle:not(:hover):not(:focus-within) { opacity: 0; transform: translateY(8px); }
/* A faded toolbar must not take clicks or taps meant for the report under it. */
.toolbar.idle:not(:focus-within) { pointer-events: none; }
button {
  all: unset;
  box-sizing: border-box;
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  border-radius: 999px;
  color: var(--ink-muted);
  cursor: pointer;
  transition: background-color 150ms ease-out, color 150ms ease-out;
}
button:hover { background: rgb(255 255 255 / 9%); color: #fff; }
button:active { background: rgb(255 255 255 / 15%); }
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
button[aria-pressed="true"] { background: rgb(242 201 76 / 16%); color: var(--accent); }
button[aria-pressed="true"]:hover { background: rgb(242 201 76 / 24%); color: var(--accent); }
button:disabled { opacity: 0.32; cursor: default; background: none; color: var(--ink-muted); }
svg {
  width: 20px;
  height: 20px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.75;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.counter {
  min-width: 60px;
  padding: 0 6px;
  color: var(--ink);
  font-variant-numeric: tabular-nums;
  text-align: center;
  white-space: nowrap;
}
.separator { width: 1px; height: 20px; margin: 0 5px; background: rgb(255 255 255 / 13%); }
.toast {
  max-width: min(440px, calc(100vw - 32px));
  padding: 8px 14px;
  border-radius: 999px;
  background: #f3f3f1;
  color: #17181a;
  box-shadow: 0 10px 28px rgb(0 0 0 / 35%);
  text-align: center;
  opacity: 0;
  transform: translateY(6px);
  transition: opacity 200ms cubic-bezier(0.16, 1, 0.3, 1), transform 200ms cubic-bezier(0.16, 1, 0.3, 1);
}
.toast.visible { opacity: 1; transform: none; }
.note {
  position: absolute;
  z-index: 1;
  width: clamp(150px, 40%, 224px);
  translate: calc(var(--flip-x, 0) * -100%) calc(var(--flip-y, 0) * -100%);
  border-radius: 3px;
  background: var(--note);
  color: var(--note-ink);
  box-shadow: 0 10px 24px rgb(0 0 0 / 24%), 0 1px 3px rgb(0 0 0 / 22%);
  pointer-events: auto;
}
.note.new { animation: enter 160ms cubic-bezier(0.16, 1, 0.3, 1); }
.note:focus-within { outline: 2px solid #8a6a00; outline-offset: 2px; }
.note textarea {
  all: unset;
  box-sizing: border-box;
  display: block;
  width: 100%;
  min-height: 42px;
  padding: 10px 32px 10px 12px;
  overflow: hidden;
  color: var(--note-ink);
  font: 400 14px/1.42 var(--font);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  caret-color: var(--note-ink);
  cursor: text;
}
.note textarea::placeholder { color: rgb(43 36 6 / 68%); }
.note textarea::selection { background: rgb(43 36 6 / 18%); }
.note button {
  position: absolute;
  top: 5px;
  right: 5px;
  width: 26px;
  height: 26px;
  color: #5d4f10;
  opacity: 0;
}
.note:hover button, .note:focus-within button, .note button:focus-visible { opacity: 1; }
.note button:hover { background: rgb(43 36 6 / 10%); color: var(--note-ink); }
.note button:focus-visible { outline-color: #8a6a00; }
.note svg { width: 14px; height: 14px; stroke-width: 2; }
.helper {
  position: fixed;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
}
@keyframes enter { from { opacity: 0; } }
@media (hover: none) {
  .toolbar.idle:not(:hover):not(:focus-within) { opacity: 1; transform: none; }
  .note button { opacity: 1; }
}
@media (max-width: 440px) {
  button { width: 32px; height: 32px; }
  .counter { min-width: 50px; padding: 0 2px; }
  .separator { margin: 0 2px; }
}
@media (prefers-reduced-motion: reduce) {
  .ui * { animation: none !important; transition: none !important; }
}
@media print {
  :host, .ui, .ui * { display: none !important; }
}
`;

  const icons = {
    present:
      '<rect x="3.5" y="4.5" width="17" height="12" rx="1.5"/><path d="M10.5 8.2v4.6l3.8-2.3z"/><path d="M9 20h6M12 16.5V20"/>',
    text: '<path d="M5.5 7V5h13v2"/><path d="M12 5v14"/><path d="M9.5 19h5"/>',
    element:
      '<path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M4 16v3a1 1 0 0 0 1 1h3"/><path d="M13 13l7.5 2.5-3.2 1.3-1.3 3.2z"/>',
    show: '<path d="M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.75"/>',
    hide: '<path d="M4 4l16 16"/><path d="M9.9 5.8A9.8 9.8 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a17 17 0 0 1-3 3.7M6.6 7.4A16.6 16.6 0 0 0 2.5 12s3.5 6.5 9.5 6.5c1.6 0 3-.4 4.3-1"/><path d="M10 10a2.75 2.75 0 0 0 3.9 3.9"/>',
    previous: '<path d="M15 6l-6 6 6 6"/>',
    next: '<path d="M9 6l6 6-6 6"/>',
    note: '<path d="M5 4h14a1 1 0 0 1 1 1v9l-6 6H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z"/><path d="M14 20v-5a1 1 0 0 1 1-1h5"/><path d="M9.5 7.5v6M6.5 10.5h6"/>',
    copy: '<rect x="8.5" y="8.5" width="11.5" height="11.5" rx="2"/><path d="M15.5 8.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7.5a2 2 0 0 0 2 2h2.5"/>',
    save: '<path d="M14 3H7a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V7z"/><path d="M14 3v4h4"/><path d="M12 10.5v6.5"/><path d="M9 14.5l3 2.5 3-2.5"/>',
    download: '<path d="M12 4v11"/><path d="M7 10.5l5 4.5 5-4.5"/><path d="M5 20h14"/>',
    enterFullscreen:
      '<path d="M4 9V5a1 1 0 0 1 1-1h4M15 4h4a1 1 0 0 1 1 1v4M20 15v4a1 1 0 0 1-1 1h-4M9 20H5a1 1 0 0 1-1-1v-4"/>',
    exitFullscreen:
      '<path d="M9 4v4a1 1 0 0 1-1 1H4M20 9h-4a1 1 0 0 1-1-1V4M15 20v-4a1 1 0 0 1 1-1h4M4 15h4a1 1 0 0 1 1 1v4"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
  };

  // Notes format and storage --------------------------------------------------

  /**
   * The time of a change to `note`: now, or just after its newest known copy
   * or deletion, which can lie ahead when it came from another machine's clock.
   */
  function changeTime(note: ViewerNote): string {
    let latest = Math.max(Date.parse(note.updatedAt), Date.parse(deleted.get(note.id) ?? "") || 0);
    for (const pages of [notes, embeddedNotes().pages]) {
      for (const list of pages.values()) {
        for (const copy of list) {
          if (copy.id === note.id) latest = Math.max(latest, Date.parse(copy.updatedAt));
        }
      }
    }
    // The last time a Date can hold, beyond which toISOString throws.
    const limit = 8.64e15;
    return new Date(Math.min(limit, Math.max(Date.now(), latest + 1))).toISOString();
  }

  /** Combines two copies: each note's newest version wins, and so does a later deletion. */
  function mergeNotebooks(first: Notebook, second: Notebook): Notebook {
    const newest = new Map<string, { pageId: string; note: ViewerNote }>();
    const removals = new Map<string, string>();
    for (const copy of [first, second]) {
      for (const [pageId, list] of copy.pages) {
        for (const note of list) {
          const known = newest.get(note.id);
          if (!known || Date.parse(note.updatedAt) >= Date.parse(known.note.updatedAt)) {
            newest.set(note.id, { pageId, note });
          }
        }
      }
      for (const [id, time] of copy.deleted) {
        const known = removals.get(id);
        if (known === undefined || Date.parse(time) > Date.parse(known)) removals.set(id, time);
      }
    }
    const pages = new Map<string, ViewerNote[]>();
    for (const [id, { pageId, note }] of newest) {
      const removal = removals.get(id);
      if (removal !== undefined && Date.parse(removal) >= Date.parse(note.updatedAt)) continue;
      removals.delete(id);
      const list = pages.get(pageId);
      if (list) list.push(note);
      else pages.set(pageId, [note]);
    }
    return { pages, deleted: removals };
  }

  function emptyNotebook(): Notebook {
    return { pages: new Map(), deleted: new Map() };
  }

  /** The notes block of the open document; a block it cannot use counts as empty. */
  function embeddedNotes(): Notebook {
    if (embedded) return embedded;
    embedded = emptyNotebook();
    const block = document.getElementById(blockId);
    if (!block) return embedded;
    const parsed = format.parseNotes(block.textContent ?? "");
    if (parsed.kind !== "notes" || parsed.documentId !== documentId) {
      console.warn(
        parsed.kind === "incompatible"
          ? `Unslide viewer: the notes saved in this file use notes format version ${parsed.version}, which this viewer cannot read; they are not shown.`
          : "Unslide viewer: the notes saved in this file are unreadable or belong to another document; they are not shown.",
      );
      return embedded;
    }
    if (parsed.dropped > 0) {
      console.warn(
        `Unslide viewer: ${parsed.dropped} note entries saved in this file do not match notes format v1 and were ignored.`,
      );
    }
    embedded = { pages: parsed.pages, deleted: parsed.deleted };
    return embedded;
  }

  /** Warns once per stored value, since every save re-reads storage. */
  function warnStored(raw: string, message: string): void {
    if (warnedValue === raw) return;
    warnedValue = raw;
    console.warn(message);
  }

  type StoredNotes =
    | { kind: "unavailable" }
    | { kind: "incompatible" }
    | { kind: "notes"; notebook: Notebook };

  /**
   * Reads storage as it is now. "incompatible" is a notes file of another
   * format version, which must be left unchanged; an unreadable value reads
   * as no notes and is replaced by the next save.
   */
  function readStored(): StoredNotes {
    let raw: string | null = null;
    try {
      raw = window.localStorage.getItem(storageKey);
    } catch {
      return { kind: "unavailable" };
    }
    if (raw === null) return { kind: "notes", notebook: emptyNotebook() };
    const parsed = format.parseNotes(raw);
    if (parsed.kind === "incompatible") {
      warnStored(
        raw,
        `Unslide viewer: stored notes under "${storageKey}" use notes format version ${parsed.version}, which this viewer cannot read; they are left unchanged and new notes are not saved.`,
      );
      return { kind: "incompatible" };
    }
    if (parsed.kind === "unreadable" || parsed.documentId !== documentId) {
      warnStored(
        raw,
        `Unslide viewer: stored notes under "${storageKey}" are unreadable and were ignored; they will be replaced when a note is saved.`,
      );
      return { kind: "notes", notebook: emptyNotebook() };
    }
    if (parsed.dropped > 0) {
      warnStored(
        raw,
        `Unslide viewer: ${parsed.dropped} stored note entries under "${storageKey}" do not match notes format v1 and were ignored.`,
      );
    }
    return { kind: "notes", notebook: { pages: parsed.pages, deleted: parsed.deleted } };
  }

  function documentPageIds(): string[] {
    return Array.from(document.querySelectorAll<HTMLElement>(pageSelector), (page) =>
      String(page.getAttribute("data-unslide-page")),
    );
  }

  /** Page IDs with saved notes: document pages in DOM order, then unmatched IDs. */
  function orderedNoteGroups(): Array<{ pageId: string; number: number | null }> {
    const order = documentPageIds();
    const groups: Array<{ pageId: string; number: number | null }> = [];
    order.forEach((pageId, index) => {
      if (savedNotes(pageId).length > 0) groups.push({ pageId, number: index + 1 });
    });
    for (const pageId of notes.keys()) {
      if (!order.includes(pageId) && savedNotes(pageId).length > 0) {
        groups.push({ pageId, number: null });
      }
    }
    return groups;
  }

  /** Non-empty notes of one page in reading order (top to bottom, then left to right). */
  function savedNotes(pageId: string): ViewerNote[] {
    return (notes.get(pageId) ?? [])
      .filter((note) => note.text.trim() !== "")
      .sort((a, b) => a.y - b.y || a.x - b.x);
  }

  function notesFile(pageOrder = documentPageIds()): ViewerNotesFile {
    const pages = Object.create(null) as Record<string, ViewerNote[]>;
    for (const { pageId } of orderedNoteGroups()) {
      pages[pageId] = savedNotes(pageId).map((note) => ({ ...note, text: note.text.trim() }));
    }
    const file: ViewerNotesFile = {
      format: "unslide-notes",
      version: 1,
      documentId,
      pageOrder,
      pages,
    };
    if (deleted.size > 0) {
      file.deleted = Object.create(null) as Record<string, string>;
      for (const [id, time] of deleted) file.deleted[id] = time;
    }
    return file;
  }

  /** Shows `base` in this tab combined with its unsaved note changes; the newest wins. */
  function adopt(base: Notebook): void {
    const pending = emptyNotebook();
    for (const [id, { pageId, change }] of pendingChanges) {
      if (typeof change === "string") pending.deleted.set(id, change);
      else pending.pages.set(pageId, [...(pending.pages.get(pageId) ?? []), change]);
    }
    const merged = mergeNotebooks(base, pending);
    notes = merged.pages;
    deleted = merged.deleted;
  }

  function warnUnsaved(message: string): void {
    if (storageWarned || !shell) return;
    storageWarned = true;
    showToast(message);
  }

  /**
   * Writes pending changes against storage as it is at this moment, so a
   * stored value of another version is checked before it could be replaced or
   * removed. Two tabs writing in the same instant can still race; storage
   * offers no lock.
   */
  function savePending(): void {
    const stored = readStored();
    if (stored.kind === "unavailable") {
      warnUnsaved("This browser is not keeping notes. Copy or download them before closing.");
      return;
    }
    if (stored.kind === "incompatible") {
      warnUnsaved(
        "Notes from a newer viewer are stored here, so new notes are not saved. Copy or download them.",
      );
      return;
    }
    adopt(mergeNotebooks(embeddedNotes(), stored.notebook));
    try {
      const file = notesFile();
      if (Object.keys(file.pages).length === 0 && !file.deleted) {
        window.localStorage.removeItem(storageKey);
      } else {
        window.localStorage.setItem(storageKey, JSON.stringify(file));
      }
      pendingChanges.clear();
      storageWarned = false;
    } catch {
      warnUnsaved("This browser is not keeping notes. Copy or download them before closing.");
    }
  }

  /** Records one note's current state, or its deletion time, and saves it. */
  function saveNote(pageId: string, id: string, change: ViewerNote | string): void {
    pendingChanges.set(id, { pageId, change });
    savePending();
  }

  /**
   * Adopts the file's and storage's notes as they are now, combined with this
   * tab's unsaved changes, and retries those when storage accepts writes again.
   */
  function reconcileNotes(): void {
    const stored = readStored();
    if (stored.kind !== "notes") {
      // Nothing readable to add: keep what the tab has and show the file's notes.
      adopt(mergeNotebooks(embeddedNotes(), { pages: notes, deleted }));
      return;
    }
    adopt(mergeNotebooks(embeddedNotes(), stored.notebook));
    if (pendingChanges.size > 0) savePending();
  }

  function notesText(): string {
    const lines = [`Notes on "${document.title.trim() || "Untitled report"}"`];
    for (const { pageId, number } of orderedNoteGroups()) {
      lines.push("", number === null ? `Unmatched page (${pageId})` : `Page ${number} (${pageId})`);
      for (const note of savedNotes(pageId)) {
        const [first = "", ...rest] = note.text.trim().split(/\r?\n/);
        const target = note.target;
        const tag =
          target?.kind === "element" ? target.selector.replace(/^.* > |:nth-child.*$/g, "") : "";
        const prefix =
          target?.kind === "text"
            ? `on "${target.quote}": `
            : target?.kind === "element"
              ? `on <${tag}>${note.anchor ? ` near "${note.anchor}"` : ""}: `
              : note.anchor
                ? `near "${note.anchor}": `
                : "";
        lines.push(`- ${prefix}${first}`);
        // One push per line: spreading a long note could exceed argument limits.
        for (const line of rest) lines.push(`  ${line}`);
      }
    }
    return `${lines.join("\n")}\n`;
  }

  function noteCount(): number {
    return orderedNoteGroups().reduce((total, group) => total + savedNotes(group.pageId).length, 0);
  }

  function newId(): string {
    try {
      return crypto.randomUUID();
    } catch {
      return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    }
  }

  // Anchor context -------------------------------------------------------------

  function snippet(text: string | null | undefined): string {
    const normalized = (text ?? "").replace(/\s+/g, " ").trim();
    if (normalized.length <= anchorLimit) return normalized;
    return `${normalized.slice(0, anchorLimit - 1).trimEnd()}…`;
  }

  function textAround(element: Element | null, page: HTMLElement): string {
    for (let current = element; current; current = current.parentElement) {
      const text = snippet(current.textContent);
      if (text) return text;
      if (current === page) break;
    }
    return "";
  }

  function anchorAt(page: HTMLElement, clientX: number, clientY: number): string {
    const caretDocument = document as Document & {
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node } | null;
    };
    const caret = caretDocument.caretPositionFromPoint?.(clientX, clientY);
    if (caret && caret.offsetNode.nodeType === Node.TEXT_NODE && page.contains(caret.offsetNode)) {
      const text = textAround(caret.offsetNode.parentElement, page);
      if (text) return text;
    }
    const hit = document
      .elementsFromPoint(clientX, clientY)
      .find((element) => page.contains(element));
    return hit ? textAround(hit, page) : "";
  }

  // Layout -------------------------------------------------------------------

  function describeElement(element: Element): string {
    const id = element.id ? `#${element.id}` : "";
    const classes = Array.from(element.classList)
      .slice(0, 2)
      .map((name) => `.${name}`)
      .join("");
    return `<${element.tagName.toLowerCase()}${id}${classes}>`;
  }

  function ancestorProblems(element: Element, style: CSSStyleDeclaration): string[] {
    const problems: string[] = [];
    const isRoot = element === document.documentElement;
    const isBody = element === document.body;
    if (
      style.transform !== "none" ||
      style.translate !== "none" ||
      style.rotate !== "none" ||
      style.scale !== "none" ||
      style.perspective !== "none"
    ) {
      problems.push("is transformed");
    }
    if (!isRoot && !isBody && (style.overflowX !== "visible" || style.overflowY !== "visible")) {
      problems.push(`clips overflow (overflow: ${style.overflowX} ${style.overflowY})`);
    }
    if (isRoot) return problems;
    const parentDisplay = element.parentElement
      ? getComputedStyle(element.parentElement).display
      : "";
    const reasons: string[] = [];
    if (style.position === "fixed" || style.position === "sticky")
      reasons.push(`position: ${style.position}`);
    // z-index applies to positioned boxes and to flex and grid items.
    const zIndexApplies = style.position !== "static" || /flex|grid/.test(parentDisplay);
    if (style.zIndex !== "auto" && zIndexApplies) reasons.push(`z-index: ${style.zIndex}`);
    if (Number(style.opacity) < 1) reasons.push(`opacity: ${style.opacity}`);
    if (style.filter !== "none") reasons.push("filter");
    if (style.backdropFilter && style.backdropFilter !== "none") reasons.push("backdrop-filter");
    if (style.mixBlendMode !== "normal") reasons.push(`mix-blend-mode: ${style.mixBlendMode}`);
    if (style.isolation === "isolate") reasons.push("isolation: isolate");
    if (style.clipPath !== "none") reasons.push("clip-path");
    if (style.maskImage && style.maskImage !== "none") reasons.push("mask");
    if (/layout|paint|strict|content/.test(style.contain))
      reasons.push(`contain: ${style.contain}`);
    if (style.containerType && style.containerType !== "normal") {
      reasons.push(`container-type: ${style.containerType}`);
    }
    // will-change on a property whose non-initial value creates a stacking
    // context creates one now.
    const stackingHints = willChangeStacking.filter((property) =>
      property === "z-index" ? zIndexApplies : true,
    );
    if (
      style.willChange
        .split(",")
        .some((token) => stackingHints.includes(token.trim().toLowerCase()))
    ) {
      reasons.push(`will-change: ${style.willChange}`);
    }
    if (reasons.length > 0) problems.push(`creates a stacking context (${reasons.join(", ")})`);
    return problems;
  }

  const willChangeStacking = [
    "z-index",
    "transform",
    "translate",
    "rotate",
    "scale",
    "perspective",
    "opacity",
    "filter",
    "backdrop-filter",
    "mix-blend-mode",
    "isolation",
    "clip-path",
    "mask",
    "mask-image",
    "mask-border",
    "contain",
    "view-transition-name",
  ];

  function warnAboutAncestors(pages: HTMLElement[]): void {
    const seen = new Set<Element>();
    const messages: string[] = [];
    for (const page of pages) {
      for (let ancestor = page.parentElement; ancestor; ancestor = ancestor.parentElement) {
        if (seen.has(ancestor)) continue;
        seen.add(ancestor);
        for (const problem of ancestorProblems(ancestor, getComputedStyle(ancestor))) {
          messages.push(`${describeElement(ancestor)} ${problem}`);
        }
      }
    }
    if (messages.length > 0) {
      console.warn(
        `Unslide viewer: pages may be hidden, clipped, or misplaced in presentation mode because a page ancestor ${messages.join("; ")}. Page ancestors must not be transformed, clip overflow, or create a stacking context (see the Unslide artifact protocol).`,
      );
    }
  }

  function scheduleFrame(): void {
    if (!shell || shell.frame !== undefined) return;
    shell.frame = window.requestAnimationFrame(() => {
      if (!shell) return;
      shell.frame = undefined;
      layout();
      measure();
      autosizeNotes();
    });
  }

  /** Fits the presented page to the viewport; nothing to do in document mode. */
  function layout(): void {
    if (!presentation) return;
    const page = presentation.pages[presentation.index];
    if (!page) return;
    restorePageStyle(page, presentation.pageStyle);
    // Viewer declarations are important so report `!important` rules cannot
    // keep the page behind the backdrop or move it off the notes layer.
    // Position first: report offsets on a static page take effect only once it
    // is positioned, and the measurement must include them.
    if (getComputedStyle(page).position === "static")
      page.style.setProperty("position", "relative", "important");
    // The independent transform properties compose with `transform`, so the
    // fit below must start from an untransformed box.
    for (const property of ["transform", "translate", "rotate", "scale"]) {
      page.style.setProperty(property, "none", "important");
    }
    const box = page.getBoundingClientRect();
    const viewportWidth = document.documentElement.clientWidth;
    const viewportHeight = document.documentElement.clientHeight;
    const margin = Math.round(
      Math.min(32, Math.max(8, Math.min(viewportWidth, viewportHeight) * 0.03)),
    );
    const scale =
      box.width > 0 && box.height > 0
        ? Math.min(
            (viewportWidth - margin * 2) / box.width,
            (viewportHeight - margin * 2) / box.height,
          )
        : 1;
    const width = box.width * scale;
    const height = box.height * scale;
    const left = (viewportWidth - width) / 2;
    const top = (viewportHeight - height) / 2;
    page.style.setProperty("z-index", String(zBackdrop + 1), "important");
    page.style.setProperty("transform-origin", "0 0", "important");
    page.style.setProperty(
      "transform",
      `translate(${left - box.left}px, ${top - box.top}px) scale(${scale})`,
      "important",
    );
  }

  function restorePageStyle(page: HTMLElement, saved: string | null): void {
    // Writing the attribute first replaces Chromium's lazily synchronized
    // inline declaration; removing it directly can leave `style=""` behind.
    page.setAttribute("style", saved ?? "");
    if (saved === null) page.removeAttribute("style");
  }

  // Notes UI -------------------------------------------------------------------

  function documentPages(): HTMLElement[] {
    return Array.from(document.querySelectorAll<HTMLElement>(pageSelector));
  }

  function pageIdOf(page: Element): string {
    return String(page.getAttribute("data-unslide-page"));
  }

  /** The presented page, or the page most visible on screen. */
  function currentPage(): HTMLElement | null {
    if (presentation) return presentation.pages[presentation.index] ?? null;
    const pages = documentPages();
    return pages.length > 0 ? (pages[mostVisibleIndex(pages)] ?? null) : null;
  }

  /** Pages whose notes are shown: the presented page, or every page once per ID. */
  function shownPages(): HTMLElement[] {
    if (presentation) {
      const page = presentation.pages[presentation.index];
      return page ? [page] : [];
    }
    const seen = new Set<string>();
    return documentPages().filter((page) => {
      const id = pageIdOf(page);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  }

  function autosize(textarea: HTMLTextAreaElement): void {
    textarea.style.height = "auto";
    textarea.style.height = `${textarea.scrollHeight}px`;
  }

  /** Fits every shown note to its text, reading all heights before writing any. */
  function autosizeNotes(): void {
    const editors = placed.flatMap((item) => item.element.querySelector("textarea") ?? []);
    for (const editor of editors) editor.style.height = "auto";
    const heights = editors.map((editor) => editor.scrollHeight);
    editors.forEach((editor, index) => {
      editor.style.height = `${heights[index]}px`;
    });
  }

  function removeNote(pageId: string, note: ViewerNote): void {
    const remaining = (notes.get(pageId) ?? []).filter((candidate) => candidate.id !== note.id);
    if (remaining.length > 0) notes.set(pageId, remaining);
    else notes.delete(pageId);
    // A note that was never typed into exists nowhere else, so nothing to record.
    if (note.updatedAt !== note.createdAt || note.text !== "") {
      saveNote(pageId, note.id, changeTime(note));
    }
  }

  /** One note's editor; `marks` are its target highlights, removed with it. */
  function noteElement(pageId: string, note: ViewerNote, marks: HTMLElement): HTMLElement {
    const element = document.createElement("div");
    element.className = "note";
    element.dataset.noteId = note.id;

    const textarea = document.createElement("textarea");
    textarea.value = note.text;
    textarea.rows = 1;
    textarea.placeholder = "Type a note";
    const label =
      note.target?.kind === "text"
        ? `Note on "${snippet(note.target.quote)}"`
        : note.anchor
          ? `Note near "${note.anchor}"`
          : "Note";
    textarea.setAttribute("aria-label", label);
    textarea.addEventListener("input", () => {
      note.text = textarea.value;
      note.updatedAt = changeTime(note);
      autosize(textarea);
      // Cleared text is a deletion at once, so an older copy cannot return.
      saveNote(pageId, note.id, note.text.trim() === "" ? note.updatedAt : note);
    });
    textarea.addEventListener("keydown", (event) => {
      if (event.key === "Escape" || (event.key === "Enter" && (event.ctrlKey || event.metaKey))) {
        event.preventDefault();
        event.stopPropagation();
        textarea.blur();
      }
    });
    textarea.addEventListener("blur", () => {
      if (note.text.trim() === "") {
        // Clearing the text already recorded the deletion. Recording another
        // here could delete a newer copy adopted since, so show that instead.
        const others = (notes.get(pageId) ?? []).filter((candidate) => candidate !== note);
        if (others.length > 0) notes.set(pageId, others);
        else notes.delete(pageId);
        element.remove();
        marks.remove();
        if (others.some((candidate) => candidate.id === note.id)) redrawPending = true;
      }
      if (redrawPending) {
        redrawPending = false;
        renderNotes();
      }
    });

    const remove = document.createElement("button");
    remove.type = "button";
    remove.title = "Delete note";
    remove.setAttribute("aria-label", "Delete note");
    remove.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icons.close}</svg>`;
    // Keep focus in the note so its blur handler does not remove the button mid-click.
    remove.addEventListener("mousedown", (event) => event.preventDefault());
    remove.addEventListener("click", () => {
      removeNote(pageId, note);
      element.remove();
      marks.remove();
    });

    // Hovering or editing a note brings out what it is about.
    const emphasize = () =>
      marks.classList.toggle(
        "active",
        element.matches(":hover") || element.contains(shell?.shadow.activeElement ?? null),
      );
    element.addEventListener("pointerenter", () => marks.classList.add("active"));
    element.addEventListener("pointerleave", emphasize);
    element.addEventListener("focusin", () => marks.classList.add("active"));
    element.addEventListener("focusout", () => window.setTimeout(emphasize));

    element.append(textarea, remove);
    return element;
  }

  /**
   * The element at a saved path, when it is still the one the note was made
   * on: a rebuild that removes an earlier sibling hands its path to another
   * element. An element with text must still read as the note's anchor.
   */
  function sameElement(page: HTMLElement, selector: string, anchor: string): Element | null {
    const element = format.findElement(page, selector);
    if (!element) return null;
    const own = snippet(format.pageText(element).text);
    return own === "" || own === anchor ? element : null;
  }

  /** Draws every shown note with its target, then focuses `focusId`'s editor. */
  function renderNotes(focusId?: string): void {
    if (!shell) return;
    shell.layers.replaceChildren();
    pageLayers.clear();
    placed = [];
    if (notesHidden) return;
    for (const page of shownPages()) {
      const pageId = pageIdOf(page);
      const list = notes.get(pageId) ?? [];
      if (list.length === 0) continue;
      const layer = document.createElement("div");
      layer.className = "page-layer";
      pageLayers.set(page, layer);
      shell.layers.append(layer);
      const text = list.some((note) => note.target?.kind === "text") ? format.pageText(page) : null;
      const box = page.getBoundingClientRect();
      for (const note of list) {
        const marks = document.createElement("div");
        marks.className = "marks";
        const element = noteElement(pageId, note, marks);
        layer.append(marks, element);
        const target = note.target;
        // Equal matches of a quote are told apart by the note's saved point.
        const distance = (range: Range) => {
          const end = range.getBoundingClientRect();
          return Math.hypot(
            (end.right - box.left) / box.width - note.x,
            (end.bottom - box.top) / box.height - note.y,
          );
        };
        placed.push({
          note,
          page,
          element,
          marks,
          range: target?.kind === "text" && text ? format.findQuote(text, target, distance) : null,
          target:
            target?.kind === "element" ? sameElement(page, target.selector, note.anchor) : null,
        });
      }
    }
    measure();
    autosizeNotes();
    const created = placed.find((item) => item.note.id === focusId)?.element;
    if (created) {
      // Only a new note enters with motion, so redraws do not flicker.
      created.classList.add("new");
      created.querySelector("textarea")?.focus();
    }
  }

  /**
   * Places layers over their pages and notes at their targets. Targets are
   * measured from client rectangles relative to the page box, so the same
   * fractions hold in the document and on the scaled presented page.
   */
  function measure(): void {
    if (!shell) return;
    // Every box is read before any style is written, so the browser lays the
    // document out once rather than once per note.
    const origin = shell.layers.getBoundingClientRect();
    const boxes = new Map<HTMLElement, DOMRect>(
      Array.from(pageLayers.keys(), (page) => [page, page.getBoundingClientRect()]),
    );
    const shapes = placed.map((item) =>
      (item.range
        ? format.textRects(item.range)
        : item.target
          ? [item.target.getBoundingClientRect()]
          : []
      ).filter((rect) => rect.width > 0 || rect.height > 0),
    );
    for (const [page, layer] of pageLayers) {
      const box = boxes.get(page);
      if (!box) continue;
      Object.assign(layer.style, {
        left: `${box.left - origin.left}px`,
        top: `${box.top - origin.top}px`,
        width: `${box.width}px`,
        height: `${box.height}px`,
      });
    }
    const percent = (value: number) => `${value * 100}%`;
    placed.forEach((item, index) => {
      const box = boxes.get(item.page);
      const shown = shapes[index] ?? [];
      if (!box || box.width === 0 || box.height === 0) return;
      item.marks.replaceChildren(
        ...shown.map((rect) => {
          const mark = document.createElement("div");
          mark.className = item.range ? "mark" : "outline";
          Object.assign(mark.style, {
            left: percent((rect.left - box.left) / box.width),
            top: percent((rect.top - box.top) / box.height),
            width: percent(rect.width / box.width),
            height: percent(rect.height / box.height),
          });
          return mark;
        }),
      );
      // After the end of the text, or at an element's top-right corner; the
      // saved point when the target is gone.
      let x = item.note.x;
      let y = item.note.y;
      const end = item.range ? shown[shown.length - 1] : shown[0];
      if (end) {
        x = (end.right - box.left) / box.width;
        y = ((item.range ? end.bottom : end.top) - box.top) / box.height;
      }
      x = Math.min(1, Math.max(0, x));
      y = Math.min(1, Math.max(0, y));
      item.element.style.left = percent(x);
      item.element.style.top = percent(y);
      item.element.style.setProperty("--flip-x", x > 0.72 ? "1" : "0");
      item.element.style.setProperty("--flip-y", y > 0.82 ? "1" : "0");
    });
    showPick();
  }

  function createNote(
    page: HTMLElement,
    x: number,
    y: number,
    anchor: string,
    target?: NoteTarget,
  ): void {
    const now = new Date().toISOString();
    const note: ViewerNote = {
      id: newId(),
      text: "",
      x: Math.min(1, Math.max(0, x)),
      y: Math.min(1, Math.max(0, y)),
      anchor,
      createdAt: now,
      updatedAt: now,
      ...(target ? { target } : {}),
    };
    const pageId = pageIdOf(page);
    const list = notes.get(pageId) ?? [];
    list.push(note);
    notes.set(pageId, list);
    if (notesHidden) {
      notesHidden = false;
      updateChrome();
    }
    renderNotes(note.id);
  }

  /**
   * The reader's text selection when it lies within one page that is shown;
   * "pages" when it spans several.
   */
  function selectedText(): { page: HTMLElement; range: Range } | "pages" | null {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
    const range = selection.getRangeAt(0);
    const pageAt = (node: Node) =>
      (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(pageSelector) ??
      null;
    const start = pageAt(range.startContainer);
    const end = pageAt(range.endContainer);
    if (!start && !end) return null;
    if (start !== end || !start) return "pages";
    // A page marked inside this one may lie between the ends.
    const inner = start.querySelectorAll(pageSelector);
    if (Array.from(inner).some((page) => range.intersectsNode(page))) return "pages";
    if (presentation && start !== presentation.pages[presentation.index]) return null;
    return { page: start, range };
  }

  /**
   * Adds a note at a point, or on the selected text when there is a selection
   * and no point. Without either it goes in the middle of the page's part on
   * screen.
   */
  function addNote(clientX?: number, clientY?: number, onPage?: HTMLElement): void {
    if (!shell) return;
    if (clientX === undefined) {
      const selection = selectedText();
      if (selection === "pages") {
        showToast("Select text within one page to attach a note.");
        return;
      }
      if (selection) {
        addTextNote(selection.page, selection.range);
        return;
      }
    }
    const page = onPage ?? currentPage();
    if (!page) return;
    const box = page.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) return;
    const left = Math.max(box.left, 0);
    const right = Math.min(box.right, window.innerWidth);
    const top = Math.max(box.top, 0);
    const bottom = Math.min(box.bottom, window.innerHeight);
    const pointX = clientX ?? (right > left ? (left + right) / 2 : box.left + box.width / 2);
    const pointY = clientY ?? (bottom > top ? (top + bottom) / 2 : box.top + box.height / 2);
    createNote(
      page,
      (pointX - box.left) / box.width,
      (pointY - box.top) / box.height,
      anchorAt(page, pointX, pointY),
    );
  }

  function addTextNote(page: HTMLElement, range: Range): void {
    const quote = format.quoteRange(format.pageText(page), range);
    if (!quote) {
      showToast("Select text on the page to attach a note.");
      return;
    }
    const box = page.getBoundingClientRect();
    const last = format.textRects(range).pop();
    window.getSelection()?.removeAllRanges();
    createNote(
      page,
      last ? (last.right - box.left) / box.width : 0.5,
      last ? (last.bottom - box.top) / box.height : 0.5,
      snippet(quote.quote),
      { kind: "text", ...quote },
    );
  }

  function addElementNote(page: HTMLElement, element: Element): void {
    const selector = format.elementPath(page, element);
    const box = page.getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    if (!selector || box.width === 0 || box.height === 0) {
      addNote(rect.left + rect.width / 2, rect.top + rect.height / 2, page);
      return;
    }
    createNote(
      page,
      (rect.right - box.left) / box.width,
      (rect.top - box.top) / box.height,
      // Block boundaries read as spaces, so a card reads "Gross margin 41.7%".
      snippet(format.pageText(element).text) || textAround(element, page),
      { kind: "element", selector },
    );
  }

  // Note tools -----------------------------------------------------------------

  function setTool(next: Tool | null): void {
    if (!shell) return;
    tool = next;
    shell.picker.hidden = tool !== "element";
    picked = null;
    walkedFrom = null;
    showPick();
    updateChrome();
    if (tool === "text") showToast("Select text on a page to attach a note. Esc stops.", 3200);
    if (tool === "element") {
      showToast("Click an element to attach a note. Shift+↑ picks its parent. Esc stops.", 3600);
    }
  }

  function toggleTool(next: Tool): void {
    setTool(tool === next ? null : next);
  }

  function toggleNotes(): void {
    notesHidden = !notesHidden;
    updateChrome();
    renderNotes();
    showToast(notesHidden ? "Notes hidden. Press H to show them." : "Notes shown.");
  }

  /** The element the element tool means at a point, on a page that is shown. */
  function pickAt(
    clientX: number,
    clientY: number,
  ): { page: HTMLElement; element: Element } | null {
    const hit = document
      .elementsFromPoint(clientX, clientY)
      .find((element) => element !== shell?.host);
    const page = hit?.closest<HTMLElement>(pageSelector);
    if (!hit || !page) return null;
    if (presentation && page !== presentation.pages[presentation.index]) return null;
    return { page, element: format.detectElement(page, hit) };
  }

  /**
   * Attaches a note to what the element tool picked: the element, or a point
   * when only the page was picked, at the pointer or else mid-page.
   */
  function attachPick(
    target: { page: HTMLElement; element: Element },
    clientX?: number,
    clientY?: number,
  ): void {
    walkedFrom = null;
    if (target.element !== target.page) {
      addElementNote(target.page, target.element);
      return;
    }
    const rect = target.page.getBoundingClientRect();
    addNote(
      clientX ?? rect.left + rect.width / 2,
      clientY ?? rect.top + rect.height / 2,
      target.page,
    );
  }

  /** Moves the element tool to the parent or first qualifying child of what it points at. */
  function movePick(direction: "parent" | "child"): void {
    if (!picked) return;
    const { page, element } = picked;
    if (direction === "parent") {
      const parent = element === page ? null : element.parentElement;
      if (parent) picked = { page, element: format.detectElement(page, parent) };
    } else {
      const child = Array.from(element.children).find(
        (candidate) => format.detectElement(page, candidate) === candidate,
      );
      if (child) picked = { page, element: child };
    }
    walkedFrom = pointer;
    showPick();
  }

  function showPick(): void {
    if (!shell) return;
    const { hoverBox, hoverLabel } = shell;
    if (!picked || tool !== "element" || !picked.element.isConnected) {
      hoverBox.hidden = true;
      return;
    }
    const rect = picked.element.getBoundingClientRect();
    hoverBox.hidden = false;
    Object.assign(hoverBox.style, {
      left: `${rect.left - 4}px`,
      top: `${rect.top - 4}px`,
      width: `${rect.width + 8}px`,
      height: `${rect.height + 8}px`,
    });
    hoverBox.classList.toggle("below", rect.top < 34);
    hoverLabel.textContent =
      picked.element === picked.page
        ? "Page: click to place a note here"
        : describeElement(picked.element);
  }

  // Export ---------------------------------------------------------------------

  function noteLabel(count: number): string {
    return `${count} ${count === 1 ? "note" : "notes"}`;
  }

  function copyWithSelection(text: string): boolean {
    if (!shell) return false;
    const helper = document.createElement("textarea");
    helper.className = "helper";
    helper.value = text;
    shell.shadow.append(helper);
    helper.focus();
    helper.select();
    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    }
    helper.remove();
    return copied;
  }

  function copyNotes(): void {
    const count = noteCount();
    if (count === 0) {
      showToast(
        presentation
          ? "No notes yet. Double-click the page or press N to add one."
          : "No notes yet. Press N, T, or E to add one.",
      );
      return;
    }
    const text = notesText();
    const report = (copied: boolean) =>
      showToast(
        copied
          ? `Copied ${noteLabel(count)} to the clipboard`
          : "Copy failed in this browser. Use Download instead.",
      );
    const fallback = () => report(copyWithSelection(text));
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(() => report(true), fallback);
    } else {
      fallback();
    }
  }

  function downloadNotes(): void {
    if (!shell) return;
    const count = noteCount();
    if (count === 0) {
      showToast("No notes to download yet.");
      return;
    }
    const blob = new Blob([`${JSON.stringify(notesFile(), null, 2)}\n`], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const base = document.title
      .trim()
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/g, "");
    const link = document.createElement("a");
    link.href = url;
    link.download = `${(base || "unslide").slice(0, 60)}-notes.json`;
    shell.shadow.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    showToast(`Downloaded ${noteLabel(count)}`);
  }

  // In-file save ---------------------------------------------------------------

  function filePicker(): FilePicker | undefined {
    return (window as unknown as { showOpenFilePicker?: FilePicker }).showOpenFilePicker;
  }

  /** One character per byte, so untouched parts of the file keep their exact bytes. */
  function bytesToText(bytes: Uint8Array): string {
    const parts: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      parts.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)));
    }
    return parts.join("");
  }

  function textToBytes(text: string): Uint8Array<ArrayBuffer> {
    const bytes = new Uint8Array(text.length);
    for (let index = 0; index < text.length; index += 1) bytes[index] = text.charCodeAt(index);
    return bytes;
  }

  /** The notes block; ASCII only, so it reads the same in any file encoding. */
  function notesBlock(pageOrder: string[]): string {
    const json = JSON.stringify(notesFile(pageOrder)).replace(
      /[<\u007f-\uffff]/g,
      (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
    return `<script type="application/json" id="${blockId}">${json}</script>`;
  }

  /**
   * Replaces or inserts the notes block in the chosen file's own text and
   * returns what to tell the reader. Throws a message for the reader when the
   * file must be left unchanged.
   */
  async function writeNotesInto(handle: WritableFileHandle): Promise<string> {
    const opened = await handle.getFile();
    const bytes = new Uint8Array(await opened.arrayBuffer());
    const parser = new DOMParser();
    const picked = parser.parseFromString(new TextDecoder().decode(bytes), "text/html");
    const viewer = picked.querySelector("script[data-unslide-viewer]");
    // HTML parsing turns every line break in an attribute into a line feed.
    if (viewer?.getAttribute("data-unslide-viewer") !== documentId.replace(/\r\n?/g, "\n")) {
      throw new Error(
        `${handle.name} is not this report, so it was not changed. Choose the file you have open.`,
      );
    }
    const source = bytesToText(bytes);
    const block = format.findNotesBlock(source);
    const hadBlock = block.json !== null;
    const fileNotes =
      block.json !== null
        ? format.parseNotes(new TextDecoder().decode(textToBytes(block.json)))
        : null;
    if (
      fileNotes &&
      (fileNotes.kind !== "notes" || fileNotes.documentId !== documentId || fileNotes.dropped > 0)
    ) {
      throw new Error(
        `${handle.name} holds notes this viewer cannot read, so it was not changed. Copy or download your notes.`,
      );
    }

    // Keep notes saved into the file since it was opened, then adopt the result.
    if (fileNotes?.kind === "notes") embedded = mergeNotebooks(embeddedNotes(), fileNotes);
    reconcileNotes();
    const count = noteCount();
    if (count === 0 && !hadBlock) return "No notes to save yet.";

    // The file may have been rebuilt with other pages since it was opened.
    const pageOrder = Array.from(picked.querySelectorAll(pageSelector), (page) =>
      String(page.getAttribute("data-unslide-page")),
    );
    const next = `${source.slice(0, block.start)}${notesBlock(pageOrder)}${source.slice(block.end)}`;
    // The search above only approximates HTML parsing: confirm a parser sees one block.
    const blocks = parser.parseFromString(next, "text/html").querySelectorAll(`[id="${blockId}"]`);
    if (blocks.length !== 1 || blocks[0]?.textContent !== format.findNotesBlock(next).json) {
      throw new Error(
        `Notes cannot be placed in ${handle.name}, so it was not changed. Copy or download them.`,
      );
    }
    const saved = { pages: notes, deleted };
    saveAgain = false;
    const writable = await handle.createWritable();
    try {
      await writable.write(textToBytes(next));
      // A rebuild may have replaced the file meanwhile. The API has no lock, so
      // one that lands between this check and the close is still overwritten.
      const current = await handle.getFile();
      if (current.lastModified !== opened.lastModified || current.size !== opened.size) {
        throw new Error(
          `${handle.name} changed while saving, so the notes were not written. Press Ctrl+S to try again.`,
        );
      }
      await writable.close();
    } catch (error) {
      await writable.abort().catch(() => undefined);
      throw error;
    }
    embedded = saved;
    // Notes that came from the file also go to browser storage, where they
    // outlive a rebuild.
    savePending();
    const message = `Saved ${noteLabel(count)} in ${handle.name}`;
    if (rebuildHintShown) return message;
    rebuildHintShown = true;
    return `${message}. Rebuilding the report replaces the file without them.`;
  }

  async function saveIntoFile(): Promise<void> {
    if (savingFile) {
      saveAgain = true;
      return;
    }
    const pick = filePicker();
    if (!pick) {
      showToast("This browser cannot save into the file. Copy or download the notes.", 4000);
      return;
    }
    savingFile = true;
    try {
      if (!savedFile) {
        const [handle] = await pick
          .call(window, {
            types: [{ description: "HTML report", accept: { "text/html": [".html", ".htm"] } }],
          })
          .catch((error: unknown) => {
            // Only here does an abort mean that the reader closed the picker.
            if (error instanceof DOMException && error.name === "AbortError") return [];
            throw error;
          });
        if (!handle) return;
        savedFile = handle;
      }
      if ((await savedFile.requestPermission({ mode: "readwrite" })) !== "granted") {
        throw new Error("Saving needs permission to edit the file. Press Ctrl+S to try again.");
      }
      const message = await writeNotesInto(savedFile);
      showToast(message, 4000);
      if (shell) {
        if (shell.shadow.activeElement instanceof HTMLTextAreaElement) redrawPending = true;
        else renderNotes();
      }
    } catch (error) {
      // Ask again next time, since the file may be the wrong one, moved, or locked.
      savedFile = null;
      if (error instanceof DOMException) {
        console.warn(`Unslide viewer: saving notes into the file failed: ${error.message}`);
        showToast("The file could not be saved. Copy or download the notes.", 4000);
      } else {
        showToast(error instanceof Error ? error.message : String(error), 5000);
      }
    } finally {
      savingFile = false;
    }
    // After a failure the reader has been told to save again.
    const repeat = saveAgain && savedFile !== null;
    saveAgain = false;
    if (repeat) await saveIntoFile();
  }

  // Chrome ---------------------------------------------------------------------

  function showToast(message: string, duration = 2400): void {
    if (!shell) return;
    const ui = shell;
    ui.toast.textContent = message;
    ui.toast.classList.add("visible");
    window.clearTimeout(ui.toastTimer);
    ui.toastTimer = window.setTimeout(() => {
      ui.toast.classList.remove("visible");
    }, duration);
  }

  function wake(): void {
    if (!shell) return;
    const ui = shell;
    ui.toolbar.classList.remove("idle");
    window.clearTimeout(ui.idleTimer);
    ui.idleTimer = window.setTimeout(() => {
      ui.toolbar.classList.add("idle");
    }, 2600);
  }

  function setIcon(element: HTMLButtonElement, label: string, icon: string): void {
    element.title = label;
    element.setAttribute("aria-label", label);
    element.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>`;
  }

  function updateChrome(): void {
    if (!shell) return;
    shell.textButton.setAttribute("aria-pressed", String(tool === "text"));
    shell.elementButton.setAttribute("aria-pressed", String(tool === "element"));
    setIcon(
      shell.visibilityButton,
      notesHidden ? "Show notes (H)" : "Hide notes (H)",
      notesHidden ? icons.show : icons.hide,
    );
    if (!presentation) return;
    const total = presentation.pages.length;
    presentation.counter.textContent = `${presentation.index + 1} / ${total}`;
    presentation.counter.setAttribute("aria-label", `Page ${presentation.index + 1} of ${total}`);
    presentation.prevButton.disabled = presentation.index === 0;
    presentation.nextButton.disabled = presentation.index === total - 1;
    const fullscreen = document.fullscreenElement !== null;
    setIcon(
      presentation.fullscreenButton,
      fullscreen ? "Exit full screen (F)" : "Full screen (F)",
      fullscreen ? icons.exitFullscreen : icons.enterFullscreen,
    );
  }

  /** Lays out the toolbar for the current mode. */
  function renderToolbar(): void {
    if (!shell) return;
    const ui = shell;
    const notesGroup = [ui.noteButton, ui.textButton, ui.elementButton, ui.visibilityButton];
    if (presentation) {
      ui.toolbar.setAttribute("aria-label", "Presentation");
      ui.toolbar.replaceChildren(
        presentation.prevButton,
        presentation.counter,
        presentation.nextButton,
        separator(),
        ...notesGroup,
        separator(),
        ...ui.exportButtons,
        separator(),
        presentation.fullscreenButton,
        presentation.exitButton,
      );
    } else {
      ui.toolbar.setAttribute("aria-label", "Report");
      ui.toolbar.replaceChildren(
        ui.presentButton,
        separator(),
        ...notesGroup,
        separator(),
        ...ui.exportButtons,
      );
    }
    updateChrome();
  }

  function button(label: string, icon: string, action: () => void): HTMLButtonElement {
    const element = document.createElement("button");
    element.type = "button";
    setIcon(element, label, icon);
    element.addEventListener("click", action);
    return element;
  }

  function separator(): HTMLElement {
    const element = document.createElement("span");
    element.className = "separator";
    element.setAttribute("aria-hidden", "true");
    return element;
  }

  /**
   * Adds the viewer's UI on the reader's first input, so a load without input,
   * as in capture and export, leaves the document exactly as authored. A
   * document without pages gets no UI.
   */
  function ensureShell(): Shell | null {
    if (shell) return shell;
    if (!document.body || documentPages().length === 0) return null;
    const host = document.createElement(hostTag);
    host.setAttribute("style", "display: contents");
    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = css;
    const ui = document.createElement("div");
    ui.className = "ui";
    const layers = document.createElement("div");
    layers.className = "layers";
    const picker = document.createElement("div");
    picker.className = "picker";
    picker.hidden = true;
    const hoverBox = document.createElement("div");
    hoverBox.className = "hover";
    hoverBox.hidden = true;
    const hoverLabel = document.createElement("span");
    hoverLabel.className = "hover-label";
    hoverBox.append(hoverLabel);
    const chrome = document.createElement("div");
    chrome.className = "chrome";
    const toast = document.createElement("div");
    toast.className = "toast";
    toast.setAttribute("role", "status");
    toast.setAttribute("aria-live", "polite");
    const toolbar = document.createElement("div");
    toolbar.className = "toolbar";
    toolbar.setAttribute("role", "toolbar");
    chrome.append(toast, toolbar);
    ui.append(layers, picker, hoverBox, chrome);
    shadow.append(style, ui);
    // After <body>, not in it: a new last child of <body> would change which
    // report elements match selectors such as `main:last-child`.
    document.documentElement.append(host);

    shell = {
      host,
      shadow,
      ui,
      layers,
      picker,
      hoverBox,
      hoverLabel,
      toolbar,
      toast,
      presentButton: button("Present (P)", icons.present, () => activate(null, true)),
      noteButton: button("Add note (N)", icons.note, () => addNote()),
      textButton: button("Note on text (T)", icons.text, () => toggleTool("text")),
      elementButton: button("Note on element (E)", icons.element, () => toggleTool("element")),
      visibilityButton: button("Hide notes (H)", icons.hide, toggleNotes),
      exportButtons: [
        button("Copy notes (C)", icons.copy, copyNotes),
        button("Download notes (D)", icons.download, downloadNotes),
        ...(filePicker()
          ? [button("Save notes in this file (Ctrl+S)", icons.save, () => void saveIntoFile())]
          : []),
      ],
      idleTimer: undefined,
      toastTimer: undefined,
      frame: undefined,
    };

    window.addEventListener("resize", scheduleFrame);
    // Capture also sees scrolling inside report elements, which moves targets.
    document.addEventListener(
      "scroll",
      (event) => {
        // Content moved under a resting pointer: the element tool now points
        // at what is there, and a pick walked with the keys no longer holds.
        if (tool === "element" && pointer) {
          walkedFrom = null;
          picked = pickAt(pointer.x, pointer.y);
        }
        // Layers scroll with the document, so window scrolling moves only the
        // fixed hover box; scrolling inside report elements moves targets.
        if (!presentation && event.target === document) showPick();
        else scheduleFrame();
      },
      { capture: true, passive: true },
    );
    new ResizeObserver(scheduleFrame).observe(document.documentElement);
    if (document.readyState !== "complete") window.addEventListener("load", scheduleFrame);
    document.fonts.ready.then(scheduleFrame, () => undefined);
    // Another tab changed the stored notes: adopt them now so exports are
    // current and unsaved changes resume saving. Only the redraw waits while
    // a note is being edited, so the editor keeps its focus and caret.
    window.addEventListener("storage", (event) => {
      if (!shell || event.key !== storageKey) return;
      reconcileNotes();
      if (shell.shadow.activeElement instanceof HTMLTextAreaElement) redrawPending = true;
      else renderNotes();
    });
    document.addEventListener("pointermove", wake);
    document.addEventListener("pointerdown", wake);
    // The text tool attaches a note once the reader lets go of a selection.
    document.addEventListener("pointerup", (event) => {
      if (tool !== "text" || event.composedPath().includes(host)) return;
      window.setTimeout(() => {
        const selection = selectedText();
        if (selection === "pages") showToast("Select text within one page to attach a note.");
        else if (selection) addTextNote(selection.page, selection.range);
      });
    });
    document.addEventListener("dblclick", (event) => {
      const page = presentation?.pages[presentation.index];
      if (!page || tool || !(event.target instanceof Node) || !page.contains(event.target)) return;
      event.preventDefault();
      window.getSelection()?.removeAllRanges();
      addNote(event.clientX, event.clientY, page);
    });
    picker.addEventListener("pointermove", (event) => {
      pointer = { x: event.clientX, y: event.clientY };
      if (walkedFrom && Math.hypot(pointer.x - walkedFrom.x, pointer.y - walkedFrom.y) < 6) return;
      walkedFrom = null;
      picked = pickAt(event.clientX, event.clientY);
      showPick();
    });
    picker.addEventListener("pointerleave", () => {
      picked = null;
      walkedFrom = null;
      showPick();
    });
    picker.addEventListener("click", (event) => {
      // What the label names, including a parent or child picked with the keys.
      const target = picked ?? pickAt(event.clientX, event.clientY);
      if (target) attachPick(target, event.clientX, event.clientY);
    });

    reconcileNotes();
    renderToolbar();
    renderNotes();
    wake();
    return shell;
  }

  // Fragment -------------------------------------------------------------------

  function fragmentTarget(): { pageId: string | null } | null {
    const match = fragmentPattern.exec(window.location.hash);
    if (!match) return null;
    if (match[1] === undefined || match[1] === "") return { pageId: null };
    try {
      return { pageId: decodeURIComponent(match[1]) };
    } catch {
      return { pageId: match[1] };
    }
  }

  function replaceHash(hash: string): void {
    try {
      const url = new URL(window.location.href);
      url.hash = hash;
      window.history.replaceState(window.history.state, "", url.href);
    } catch {
      // Some embedded or opaque documents cannot rewrite their URL; position
      // tracking is a convenience, so presentation continues without it.
    }
  }

  // Presentation lifecycle -----------------------------------------------------

  function pageIndex(pages: HTMLElement[], pageId: string | null): number {
    if (pageId === null) return 0;
    const index = pages.findIndex((page) => page.getAttribute("data-unslide-page") === pageId);
    return Math.max(0, index);
  }

  function mostVisibleIndex(pages: HTMLElement[]): number {
    let best = 0;
    let bestArea = -1;
    pages.forEach((page, index) => {
      const box = page.getBoundingClientRect();
      const width = Math.min(box.right, window.innerWidth) - Math.max(box.left, 0);
      const height = Math.min(box.bottom, window.innerHeight) - Math.max(box.top, 0);
      const area = Math.max(0, width) * Math.max(0, height);
      if (area > bestArea) {
        best = index;
        bestArea = area;
      }
    });
    return best;
  }

  function show(index: number): void {
    if (!presentation) return;
    const target = Math.min(presentation.pages.length - 1, Math.max(0, index));
    const active = shell?.shadow.activeElement;
    if (active instanceof HTMLTextAreaElement) active.blur();
    const previous = presentation.pages[presentation.index];
    if (previous) restorePageStyle(previous, presentation.pageStyle);
    presentation.index = target;
    const page = presentation.pages[target];
    if (!page) return;
    presentation.pageStyle = page.getAttribute("style");
    picked = null;
    layout();
    renderNotes();
    updateChrome();
    replaceHash(`#present=${encodeURIComponent(String(page.getAttribute("data-unslide-page")))}`);
  }

  function toggleFullscreen(): void {
    if (!presentation) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => undefined);
    } else if (document.documentElement.requestFullscreen) {
      const requester = presentation;
      requester.enteredFullscreen = true;
      document.documentElement.requestFullscreen().then(
        () => {
          // Presentation ended while the request was pending.
          if (presentation !== requester) document.exitFullscreen().catch(() => undefined);
        },
        () => {
          requester.enteredFullscreen = false;
          showToast("Full screen is not available here.");
        },
      );
    }
  }

  function activate(pageId: string | null, fromKey: boolean): void {
    if (presentation) return;
    const pages = documentPages();
    if (pages.length === 0) {
      console.warn("Unslide viewer: the document has no [data-unslide-page] elements to present.");
      return;
    }
    const ui = ensureShell();
    if (!ui) return;
    warnAboutAncestors(pages);
    const active = ui.shadow.activeElement;
    if (active instanceof HTMLTextAreaElement) active.blur();

    const backdrop = document.createElement("div");
    backdrop.className = "backdrop";
    ui.ui.prepend(backdrop);
    ui.ui.classList.add("presenting");
    const counter = document.createElement("span");
    counter.className = "counter";
    const rootStyle = document.documentElement.getAttribute("style");
    document.documentElement.style.setProperty("overflow", "hidden");

    const index = pageId === null && fromKey ? mostVisibleIndex(pages) : pageIndex(pages, pageId);
    presentation = {
      pages,
      index,
      backdrop,
      counter,
      prevButton: button("Previous page (←)", icons.previous, () => go(-1)),
      nextButton: button("Next page (→)", icons.next, () => go(1)),
      fullscreenButton: button("Full screen (F)", icons.enterFullscreen, toggleFullscreen),
      exitButton: button("Exit presentation (Esc)", icons.close, () => exit()),
      rootStyle,
      pageStyle: pages[index]?.getAttribute("style") ?? null,
      priorHash: fragmentPattern.test(window.location.hash) ? "" : window.location.hash,
      enteredFullscreen: false,
      teardown: [],
    };
    const listen = (target: EventTarget, type: string, handler: (event: Event) => void) => {
      target.addEventListener(type, handler);
      presentation?.teardown.push(() => target.removeEventListener(type, handler));
    };
    listen(document, "fullscreenchange", () => {
      if (presentation && !document.fullscreenElement) presentation.enteredFullscreen = false;
      updateChrome();
      scheduleFrame();
    });
    listen(document, "focusin", guardFocus);

    const fromToolbar = ui.shadow.activeElement === ui.presentButton;
    renderToolbar();
    show(index);
    if (fromToolbar) presentation.exitButton.focus();
    wake();
    if (!hintShown) {
      hintShown = true;
      showToast("Arrow keys move between pages. N, T, or E adds a note. Esc exits.", 3200);
    }
  }

  const focusableSelector =
    "a[href], area[href], button, input, select, textarea, iframe, summary, [tabindex], [contenteditable]";

  function focusables(root: ParentNode): HTMLElement[] {
    return Array.from(root.querySelectorAll<HTMLElement>(focusableSelector)).filter(
      (element) =>
        element.tabIndex >= 0 &&
        !element.matches(":disabled") &&
        element.getClientRects().length > 0,
    );
  }

  /**
   * Pages behind the backdrop stay in the tab order, because the viewer adds
   * no attributes to report content. Focus that lands there moves on to the
   * current page or the toolbar in the direction the reader was tabbing, so
   * keys never reach hidden content and Escape still exits.
   */
  function guardFocus(event: Event): void {
    if (!presentation || !shell || !(event.target instanceof Element)) return;
    const target = event.target;
    const page = presentation.pages[presentation.index];
    if (!page || target === shell.host || page.contains(target)) return;
    const pageControls = focusables(page);
    const toolbarControls = focusables(shell.toolbar);
    const ring = [...pageControls, ...toolbarControls];
    const beforePage = Boolean(
      target.compareDocumentPosition(page) & Node.DOCUMENT_POSITION_FOLLOWING,
    );
    const next = tabBackward
      ? beforePage
        ? ring[ring.length - 1]
        : (pageControls[pageControls.length - 1] ?? ring[ring.length - 1])
      : beforePage
        ? ring[0]
        : (toolbarControls[0] ?? ring[0]);
    if (next) next.focus();
    else if (target instanceof HTMLElement) target.blur();
  }

  function go(delta: number): void {
    if (presentation) show(presentation.index + delta);
  }

  /**
   * Leaves presentation mode for the document, where the toolbar and notes
   * stay. A reader exit brings the last shown page into view; a fragment exit
   * (an in-report link or Back) honors the new fragment.
   */
  function exit(reason: "reader" | "fragment" = "reader"): void {
    if (!presentation || !shell) return;
    const ended = presentation;
    const fromToolbar = shell.shadow.activeElement === ended.exitButton;
    const active = shell.shadow.activeElement;
    if (active instanceof HTMLTextAreaElement) active.blur();
    const page = ended.pages[ended.index];
    for (const remove of ended.teardown) remove();
    if (page) restorePageStyle(page, ended.pageStyle);
    restorePageStyle(document.documentElement, ended.rootStyle);
    ended.backdrop.remove();
    shell.ui.classList.remove("presenting");
    presentation = null;
    picked = null;
    if (ended.enteredFullscreen && document.fullscreenElement) {
      document.exitFullscreen().catch(() => undefined);
    }
    renderToolbar();
    if (fromToolbar) shell.presentButton.focus();
    if (reason === "fragment") {
      const id = window.location.hash.slice(1);
      let decoded = id;
      try {
        decoded = decodeURIComponent(id);
      } catch {
        decoded = id;
      }
      if (decoded) document.getElementById(decoded)?.scrollIntoView();
    } else {
      replaceHash(ended.priorHash);
      page?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    renderNotes();
  }

  // Global listeners: the only work done before the first input -----------------

  function isEditable(target: EventTarget | undefined): boolean {
    if (!(target instanceof HTMLElement)) return false;
    return (
      target.isContentEditable ||
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement
    );
  }

  // Only the reader's own input wakes the viewer: events a report or a tool
  // dispatches from script leave the document as authored. Browsers also
  // send trusted pointer moves where the pointer already is, on load or after
  // layout changes, so a move counts only once the position changes.
  const inputEvents = ["pointermove", "pointerdown", "touchstart", "wheel"];
  let restingAt: { x: number; y: number } | null = null;
  const wakeOnInput = (event: Event) => {
    if (!event.isTrusted) return;
    if (event instanceof PointerEvent && event.type === "pointermove") {
      const at = { x: event.clientX, y: event.clientY };
      const moved = restingAt !== null && (restingAt.x !== at.x || restingAt.y !== at.y);
      restingAt = at;
      if (!moved) return;
    }
    if (!ensureShell()) return;
    for (const type of inputEvents) document.removeEventListener(type, wakeOnInput, true);
  };
  for (const type of inputEvents) {
    document.addEventListener(type, wakeOnInput, { capture: true, passive: true });
  }

  document.addEventListener("keydown", (event) => {
    if (event.key === "Tab") tabBackward = event.shiftKey;
    const ui = event.isTrusted ? ensureShell() : shell;
    if (!ui) return;
    // Also while typing a note. Non-Latin layouts and input methods report
    // another key, so fall back to the key's position for those.
    if (
      !event.defaultPrevented &&
      (presentation || filePicker()) &&
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      (event.key.toLowerCase() === "s" ||
        (event.code === "KeyS" && !/^[\x20-\x7e]$/.test(event.key)))
    ) {
      event.preventDefault();
      if (!event.repeat) void saveIntoFile();
      return;
    }
    if (event.defaultPrevented || event.isComposing) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const origin = event.composedPath()[0];
    if (isEditable(origin)) return;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    const onOwnButton = origin instanceof HTMLButtonElement && ui.shadow.contains(origin);
    if (onOwnButton && (key === " " || key === "Enter")) return;

    if (tool === "element" && picked) {
      const pick = picked;
      const moves: Record<string, () => void> = {
        Enter: () => attachPick(pick),
        ...(event.shiftKey
          ? { ArrowUp: () => movePick("parent"), ArrowDown: () => movePick("child") }
          : {}),
      };
      const move = moves[key];
      if (move) {
        event.preventDefault();
        move();
        return;
      }
    }

    const actions: Record<string, () => void> = {
      n: () => addNote(),
      t: () => toggleTool("text"),
      e: () => toggleTool("element"),
      h: toggleNotes,
      c: copyNotes,
      d: downloadNotes,
    };
    if (tool) actions.Escape = () => setTool(null);
    if (presentation) {
      const presenting = presentation;
      Object.assign(actions, {
        ArrowRight: () => go(1),
        ArrowDown: () => go(1),
        PageDown: () => go(1),
        " ": () => go(event.shiftKey ? -1 : 1),
        ArrowLeft: () => go(-1),
        ArrowUp: () => go(-1),
        PageUp: () => go(-1),
        Home: () => show(0),
        End: () => show(presenting.pages.length - 1),
        f: toggleFullscreen,
      });
      if (!tool) actions.Escape = () => exit();
    } else {
      actions.p = () => activate(null, true);
    }
    const action = actions[key];
    if (!action) return;
    event.preventDefault();
    action();
  });

  window.addEventListener("hashchange", () => {
    const target = fragmentTarget();
    if (target && !presentation) {
      activate(target.pageId, false);
    } else if (target && presentation) {
      show(pageIndex(presentation.pages, target.pageId));
    } else if (!target && presentation) {
      exit("fragment");
    }
  });

  // Printing always uses the normal page stack.
  window.addEventListener("beforeprint", () => exit());

  const start = () => {
    const target = fragmentTarget();
    if (target) activate(target.pageId, false);
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
}
