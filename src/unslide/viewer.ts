/**
 * Built-in presentation viewer, delivered as one inline browser script.
 *
 * `viewerClient` is serialized with `Function.prototype.toString` and runs in
 * the reader's browser, so it must stay self-contained: no imports, no
 * references to module scope, and its styles inside it. The notes-format
 * functions it shares with the CLI are serialized too and passed in. Type
 * declarations are erased and may be shared. Nothing here touches the document until the reader
 * activates presentation mode; see docs/PROTOCOL.md for the reader-facing
 * contract and the notes format.
 */

import { findNotesBlock, parseNotes, type ViewerNote, type ViewerNotesFile } from "./notes.js";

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
      `(() => {\nconst __name = (target) => target;\n(${viewerClient.toString()})(${configJson}, { findNotesBlock: ${findNotesBlock.toString()}, parseNotes: ${parseNotes.toString()} });\n})();`,
    ),
  );
}

interface NotesFormat {
  readonly findNotesBlock: typeof findNotesBlock;
  readonly parseNotes: typeof parseNotes;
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
    host: HTMLElement;
    shadow: ShadowRoot;
    notesLayer: HTMLElement;
    toolbar: HTMLElement;
    counter: HTMLElement;
    prevButton: HTMLButtonElement;
    nextButton: HTMLButtonElement;
    fullscreenButton: HTMLButtonElement;
    toast: HTMLElement;
    rootStyle: string | null;
    pageStyle: string | null;
    priorHash: string;
    enteredFullscreen: boolean;
    idleTimer: number | undefined;
    toastTimer: number | undefined;
    frame: number | undefined;
    teardown: Array<() => void>;
  }

  let state: Presentation | null = null;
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
.notes {
  position: fixed;
  z-index: ${zBackdrop + 2};
  pointer-events: none;
}
.chrome {
  position: fixed;
  z-index: ${zBackdrop + 2};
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
  align-items: center;
  gap: 2px;
  padding: 4px;
  border-radius: 999px;
  background: var(--surface);
  box-shadow: 0 12px 32px rgb(0 0 0 / 38%), 0 2px 6px rgb(0 0 0 / 28%);
  pointer-events: auto;
  transition: opacity 220ms cubic-bezier(0.16, 1, 0.3, 1), transform 220ms cubic-bezier(0.16, 1, 0.3, 1);
}
.toolbar.idle:not(:hover):not(:focus-within) { opacity: 0; transform: translateY(8px); }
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
  width: clamp(150px, 40%, 224px);
  translate: calc(var(--flip-x, 0) * -100%) calc(var(--flip-y, 0) * -100%);
  border-radius: 3px;
  background: var(--note);
  color: var(--note-ink);
  box-shadow: 0 10px 24px rgb(0 0 0 / 24%), 0 1px 3px rgb(0 0 0 / 22%);
  pointer-events: auto;
  animation: enter 160ms cubic-bezier(0.16, 1, 0.3, 1);
}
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
    if (storageWarned || !state) return;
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
        const prefix = note.anchor ? `near "${note.anchor}": ` : "";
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

  function scheduleLayout(): void {
    if (!state || state.frame !== undefined) return;
    state.frame = window.requestAnimationFrame(() => {
      if (!state) return;
      state.frame = undefined;
      layout();
    });
  }

  function layout(): void {
    if (!state) return;
    const page = state.pages[state.index];
    if (!page) return;
    restorePageStyle(page, state.pageStyle);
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
    Object.assign(state.notesLayer.style, {
      left: `${left}px`,
      top: `${top}px`,
      width: `${width}px`,
      height: `${height}px`,
    });
  }

  function restorePageStyle(page: HTMLElement, saved: string | null): void {
    // Writing the attribute first replaces Chromium's lazily synchronized
    // inline declaration; removing it directly can leave `style=""` behind.
    page.setAttribute("style", saved ?? "");
    if (saved === null) page.removeAttribute("style");
  }

  // Notes UI -------------------------------------------------------------------

  function currentPage(): { page: HTMLElement; pageId: string } | null {
    if (!state) return null;
    const page = state.pages[state.index];
    return page ? { page, pageId: String(page.getAttribute("data-unslide-page")) } : null;
  }

  function autosize(textarea: HTMLTextAreaElement): void {
    textarea.style.height = "auto";
    textarea.style.height = `${textarea.scrollHeight}px`;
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

  function renderNotes(focusId?: string): void {
    if (!state) return;
    const current = currentPage();
    state.notesLayer.replaceChildren();
    if (!current) return;
    const { pageId } = current;
    for (const note of notes.get(pageId) ?? []) {
      const element = document.createElement("div");
      element.className = "note";
      element.dataset.noteId = note.id;
      element.style.left = `${note.x * 100}%`;
      element.style.top = `${note.y * 100}%`;
      element.style.setProperty("--flip-x", note.x > 0.72 ? "1" : "0");
      element.style.setProperty("--flip-y", note.y > 0.82 ? "1" : "0");

      const textarea = document.createElement("textarea");
      textarea.value = note.text;
      textarea.rows = 1;
      textarea.placeholder = "Type a note";
      textarea.setAttribute("aria-label", note.anchor ? `Note near "${note.anchor}"` : "Note");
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
      });

      element.append(textarea, remove);
      state.notesLayer.append(element);
      autosize(textarea);
      if (note.id === focusId) textarea.focus();
    }
  }

  function addNote(clientX?: number, clientY?: number): void {
    const current = currentPage();
    if (!state || !current) return;
    const box = current.page.getBoundingClientRect();
    const pointX = clientX ?? box.left + box.width / 2;
    const pointY = clientY ?? box.top + box.height / 2;
    const now = new Date().toISOString();
    const note: ViewerNote = {
      id: newId(),
      text: "",
      x: Math.min(1, Math.max(0, (pointX - box.left) / box.width)),
      y: Math.min(1, Math.max(0, (pointY - box.top) / box.height)),
      anchor: anchorAt(current.page, pointX, pointY),
      createdAt: now,
      updatedAt: now,
    };
    const list = notes.get(current.pageId) ?? [];
    list.push(note);
    notes.set(current.pageId, list);
    renderNotes(note.id);
  }

  // Export ---------------------------------------------------------------------

  function noteLabel(count: number): string {
    return `${count} ${count === 1 ? "note" : "notes"}`;
  }

  function copyWithSelection(text: string): boolean {
    if (!state) return false;
    const helper = document.createElement("textarea");
    helper.className = "helper";
    helper.value = text;
    state.shadow.append(helper);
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
      showToast("No notes yet. Double-click the page or press N to add one.");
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
    if (!state) return;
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
    state.shadow.append(link);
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
      if (state) {
        if (state.shadow.activeElement instanceof HTMLTextAreaElement) redrawPending = true;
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
    if (!state) return;
    const presentation = state;
    presentation.toast.textContent = message;
    presentation.toast.classList.add("visible");
    window.clearTimeout(presentation.toastTimer);
    presentation.toastTimer = window.setTimeout(() => {
      presentation.toast.classList.remove("visible");
    }, duration);
  }

  function wake(): void {
    if (!state) return;
    const presentation = state;
    presentation.toolbar.classList.remove("idle");
    window.clearTimeout(presentation.idleTimer);
    presentation.idleTimer = window.setTimeout(() => {
      presentation.toolbar.classList.add("idle");
    }, 2600);
  }

  function updateChrome(): void {
    if (!state) return;
    const total = state.pages.length;
    state.counter.textContent = `${state.index + 1} / ${total}`;
    state.counter.setAttribute("aria-label", `Page ${state.index + 1} of ${total}`);
    state.prevButton.disabled = state.index === 0;
    state.nextButton.disabled = state.index === total - 1;
    const fullscreen = document.fullscreenElement !== null;
    state.fullscreenButton.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${fullscreen ? icons.exitFullscreen : icons.enterFullscreen}</svg>`;
    const label = fullscreen ? "Exit full screen (F)" : "Full screen (F)";
    state.fullscreenButton.title = label;
    state.fullscreenButton.setAttribute("aria-label", label);
  }

  function button(label: string, icon: string, action: () => void): HTMLButtonElement {
    const element = document.createElement("button");
    element.type = "button";
    element.title = label;
    element.setAttribute("aria-label", label);
    element.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>`;
    element.addEventListener("click", action);
    return element;
  }

  function separator(): HTMLElement {
    const element = document.createElement("span");
    element.className = "separator";
    element.setAttribute("aria-hidden", "true");
    return element;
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
    if (!state) return;
    const target = Math.min(state.pages.length - 1, Math.max(0, index));
    const active = state.shadow.activeElement;
    if (active instanceof HTMLTextAreaElement) active.blur();
    const previous = state.pages[state.index];
    if (previous) restorePageStyle(previous, state.pageStyle);
    state.index = target;
    const page = state.pages[target];
    if (!page) return;
    state.pageStyle = page.getAttribute("style");
    layout();
    renderNotes();
    updateChrome();
    replaceHash(`#present=${encodeURIComponent(String(page.getAttribute("data-unslide-page")))}`);
  }

  function toggleFullscreen(): void {
    if (!state) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => undefined);
    } else if (document.documentElement.requestFullscreen) {
      state.enteredFullscreen = true;
      document.documentElement.requestFullscreen().catch(() => {
        if (state) state.enteredFullscreen = false;
        showToast("Full screen is not available here.");
      });
    }
  }

  function activate(pageId: string | null, fromKey: boolean): void {
    if (state) return;
    const pages = Array.from(document.querySelectorAll<HTMLElement>(pageSelector));
    if (pages.length === 0) {
      console.warn("Unslide viewer: the document has no [data-unslide-page] elements to present.");
      return;
    }
    warnAboutAncestors(pages);

    const host = document.createElement(hostTag);
    host.setAttribute("style", "display: contents");
    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = css;
    const ui = document.createElement("div");
    ui.className = "ui";
    const backdrop = document.createElement("div");
    backdrop.className = "backdrop";
    const notesLayer = document.createElement("div");
    notesLayer.className = "notes";
    const chrome = document.createElement("div");
    chrome.className = "chrome";
    const toast = document.createElement("div");
    toast.className = "toast";
    toast.setAttribute("role", "status");
    toast.setAttribute("aria-live", "polite");
    const toolbar = document.createElement("div");
    toolbar.className = "toolbar";
    toolbar.setAttribute("role", "toolbar");
    toolbar.setAttribute("aria-label", "Presentation");
    const counter = document.createElement("span");
    counter.className = "counter";
    const prevButton = button("Previous page (←)", icons.previous, () => go(-1));
    const nextButton = button("Next page (→)", icons.next, () => go(1));
    const fullscreenButton = button("Full screen (F)", icons.enterFullscreen, toggleFullscreen);
    toolbar.append(
      prevButton,
      counter,
      nextButton,
      separator(),
      button("Add note (N)", icons.note, () => addNote()),
      button("Copy notes (C)", icons.copy, copyNotes),
      button("Download notes (D)", icons.download, downloadNotes),
      ...(filePicker()
        ? [button("Save notes in this file (Ctrl+S)", icons.save, () => void saveIntoFile())]
        : []),
      separator(),
      fullscreenButton,
      button("Exit presentation (Esc)", icons.close, () => exit()),
    );
    chrome.append(toast, toolbar);
    ui.append(backdrop, notesLayer, chrome);
    shadow.append(style, ui);

    const rootStyle = document.documentElement.getAttribute("style");
    document.documentElement.style.setProperty("overflow", "hidden");
    document.body.append(host);

    const index = pageId === null && fromKey ? mostVisibleIndex(pages) : pageIndex(pages, pageId);
    state = {
      pages,
      index,
      host,
      shadow,
      notesLayer,
      toolbar,
      counter,
      prevButton,
      nextButton,
      fullscreenButton,
      toast,
      rootStyle,
      pageStyle: pages[index]?.getAttribute("style") ?? null,
      priorHash: fragmentPattern.test(window.location.hash) ? "" : window.location.hash,
      enteredFullscreen: false,
      idleTimer: undefined,
      toastTimer: undefined,
      frame: undefined,
      teardown: [],
    };

    const listen = (target: EventTarget, type: string, handler: (event: Event) => void) => {
      target.addEventListener(type, handler);
      state?.teardown.push(() => target.removeEventListener(type, handler));
    };
    listen(window, "resize", scheduleLayout);
    // Root scrolling is locked for the reader, but focus or script can still
    // scroll the document and move the page box that the transform targets.
    listen(window, "scroll", scheduleLayout);
    // Another tab changed the stored notes: adopt them now so exports are
    // current and unsaved changes resume saving. Only the redraw waits while
    // a note is being edited, so the editor keeps its focus and caret.
    listen(window, "storage", (event) => {
      if (!state || !(event instanceof StorageEvent) || event.key !== storageKey) return;
      reconcileNotes();
      if (state.shadow.activeElement instanceof HTMLTextAreaElement) redrawPending = true;
      else renderNotes();
    });
    listen(document, "fullscreenchange", () => {
      if (state && !document.fullscreenElement) state.enteredFullscreen = false;
      updateChrome();
      scheduleLayout();
    });
    listen(document, "focusin", guardFocus);
    listen(document, "pointermove", wake);
    listen(document, "pointerdown", wake);
    listen(document, "dblclick", (event) => {
      const current = currentPage();
      if (
        !current ||
        !(event instanceof MouseEvent) ||
        !(event.target instanceof Node) ||
        !current.page.contains(event.target)
      ) {
        return;
      }
      event.preventDefault();
      window.getSelection()?.removeAllRanges();
      addNote(event.clientX, event.clientY);
    });
    if (document.readyState !== "complete") listen(window, "load", scheduleLayout);
    document.fonts.ready.then(scheduleLayout, () => undefined);

    reconcileNotes();
    show(index);
    wake();
    if (!hintShown) {
      hintShown = true;
      showToast("Arrow keys move between pages. N adds a note. Esc exits.", 3200);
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
    if (!state || !(event.target instanceof Element)) return;
    const target = event.target;
    const page = state.pages[state.index];
    if (!page || target === state.host || page.contains(target)) return;
    const pageControls = focusables(page);
    const toolbarControls = focusables(state.toolbar);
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
    if (state) show(state.index + delta);
  }

  /**
   * Leaves presentation mode. A reader exit brings the last shown page into
   * view; a fragment exit (an in-report link or Back) honors the new fragment.
   */
  function exit(reason: "reader" | "fragment" = "reader"): void {
    if (!state) return;
    const presentation = state;
    const active = presentation.shadow.activeElement;
    if (active instanceof HTMLTextAreaElement) active.blur();
    const page = presentation.pages[presentation.index];
    for (const remove of presentation.teardown) remove();
    if (presentation.frame !== undefined) window.cancelAnimationFrame(presentation.frame);
    window.clearTimeout(presentation.idleTimer);
    window.clearTimeout(presentation.toastTimer);
    if (page) restorePageStyle(page, presentation.pageStyle);
    restorePageStyle(document.documentElement, presentation.rootStyle);
    presentation.host.remove();
    state = null;
    if (presentation.enteredFullscreen && document.fullscreenElement) {
      document.exitFullscreen().catch(() => undefined);
    }
    if (reason === "fragment") {
      const id = window.location.hash.slice(1);
      let decoded = id;
      try {
        decoded = decodeURIComponent(id);
      } catch {
        decoded = id;
      }
      if (decoded) document.getElementById(decoded)?.scrollIntoView();
      return;
    }
    replaceHash(presentation.priorHash);
    page?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  // Global listeners: the only work done before activation ----------------------

  function isEditable(target: EventTarget | undefined): boolean {
    if (!(target instanceof HTMLElement)) return false;
    return (
      target.isContentEditable ||
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement
    );
  }

  document.addEventListener("keydown", (event) => {
    if (event.key === "Tab") tabBackward = event.shiftKey;
    // Also while typing a note. Non-Latin layouts and input methods report
    // another key, so fall back to the key's position for those.
    if (
      state &&
      !event.defaultPrevented &&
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

    if (!state) {
      if (key === "p") {
        event.preventDefault();
        activate(null, true);
      }
      return;
    }

    const presentation = state;
    const onOwnButton = origin instanceof HTMLButtonElement && presentation.shadow.contains(origin);
    if (onOwnButton && (key === " " || key === "Enter")) return;

    const actions: Record<string, () => void> = {
      ArrowRight: () => go(1),
      ArrowDown: () => go(1),
      PageDown: () => go(1),
      " ": () => go(event.shiftKey ? -1 : 1),
      ArrowLeft: () => go(-1),
      ArrowUp: () => go(-1),
      PageUp: () => go(-1),
      Home: () => show(0),
      End: () => show(presentation.pages.length - 1),
      Escape: exit,
      f: toggleFullscreen,
      n: () => addNote(),
      c: copyNotes,
      d: downloadNotes,
    };
    const action = actions[key];
    if (!action) return;
    event.preventDefault();
    action();
  });

  window.addEventListener("hashchange", () => {
    const target = fragmentTarget();
    if (target && !state) {
      activate(target.pageId, false);
    } else if (target && state) {
      show(pageIndex(state.pages, target.pageId));
    } else if (!target && state) {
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
