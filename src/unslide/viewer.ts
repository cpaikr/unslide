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
    announcer: HTMLElement;
    hint: HTMLElement;
    keys: HTMLElement;
    keysButton: HTMLButtonElement;
    panel: HTMLElement;
    moreBefore: HTMLButtonElement;
    moreAfter: HTMLButtonElement;
    panelList: HTMLElement;
    panelCount: HTMLElement;
    panelClose: HTMLButtonElement;
    menu: HTMLElement;
    presentButton: HTMLButtonElement;
    noteButton: HTMLButtonElement;
    tools: HTMLElement;
    toolButtons: Record<"select" | Tool, HTMLButtonElement>;
    toolSwitch: HTMLButtonElement;
    visibilityButton: HTMLButtonElement;
    exportButtons: HTMLButtonElement[];
    idleTimer: number | undefined;
    toastTimer: number | undefined;
    frame: number | undefined;
    panelFrame: number | undefined;
  }

  /**
   * A shown note: its card in the panel and, on a page that is shown, its
   * target as found there or its numbered pin. Rebuilt on every render.
   */
  interface Placed {
    note: ViewerNote;
    page: HTMLElement | null;
    element: HTMLElement;
    marks: HTMLElement;
    pin: HTMLElement | null;
    range: Range | null;
    target: Element | null;
  }

  type Tool = "text" | "element";

  let shell: Shell | null = null;
  let presentation: Presentation | null = null;
  let tool: Tool | null = null;
  // Hides the panel with every mark and pin. Until the reader shows or hides
  // it (`panelChoice`), the panel is shown exactly when there are notes.
  let notesHidden = false;
  let panelChoice: boolean | null = null;
  // The pages whose notes the panel last showed, so it scrolls only when they change.
  let shownRange: string | null = null;
  // The note Shift+J and Shift+K last went to; lit until the reader clicks or presses Esc.
  let currentNoteId: string | null = null;
  // The pointer has rested long enough for a presentation's toolbar to fade.
  let idleElapsed = false;
  // Until then the panel follows scrolling the reader asked for, even under the pointer.
  let followUntil = 0;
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
  --panel-width: clamp(264px, 28vw, 320px);
  --sheet-height: min(46vh, 360px);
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
.marks.active .mark, .marks.current .mark { background: rgb(255 214 61 / 60%); }
.marks.active .outline, .marks.current .outline { background: rgb(242 201 76 / 16%); }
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
.keys-button[aria-expanded="true"] { background: rgb(242 201 76 / 16%); color: var(--accent); }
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
  max-width: min(520px, calc(100vw - 32px));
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
/* Keys as keycaps, in the hint above the toolbar and in the key list. */
kbd {
  display: inline-grid;
  place-items: center;
  min-width: 20px;
  height: 20px;
  padding: 0 5px;
  border-radius: 5px;
  background: rgb(255 255 255 / 9%);
  box-shadow: inset 0 -1px 0 rgb(255 255 255 / 10%);
  color: var(--ink);
  font: 600 11px/1 var(--font);
  white-space: nowrap;
}
.combo { display: inline-flex; align-items: center; gap: 3px; color: var(--ink-muted); }
/* While a tool is on, what to do with it and the keys that work. */
.hint {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  align-items: center;
  gap: 6px 16px;
  max-width: min(640px, calc(100vw - 24px));
  padding: 7px 14px;
  border-radius: 16px;
  background: var(--surface);
  box-shadow: 0 10px 28px rgb(0 0 0 / 32%);
  color: var(--ink-muted);
  font-size: 12px;
  animation: rise 160ms cubic-bezier(0.16, 1, 0.3, 1);
}
.hint-item { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
.hint-lead { color: #fff; font-weight: 600; }
.keys {
  display: flex;
  flex-direction: column;
  width: min(640px, calc(100vw - 24px));
  max-height: calc(100vh - 120px);
  border-radius: 14px;
  background: var(--surface);
  box-shadow: 0 16px 40px rgb(0 0 0 / 40%), 0 2px 6px rgb(0 0 0 / 26%);
  pointer-events: auto;
  animation: rise 160ms cubic-bezier(0.16, 1, 0.3, 1);
}
.keys-head { display: flex; align-items: center; min-height: 48px; padding: 6px 6px 6px 18px; }
.keys-head button { width: 32px; height: 32px; margin-left: auto; }
.keys-head svg { width: 16px; height: 16px; }
.keys-body {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(250px, 1fr));
  gap: 18px 28px;
  overflow-y: auto;
  padding: 2px 18px 18px;
  scrollbar-color: rgb(255 255 255 / 22%) transparent;
  scrollbar-width: thin;
}
.keys h2 { margin: 0 0 6px; color: var(--ink-muted); font-size: 12px; font-weight: 600; }
.keys dl { display: grid; gap: 2px; margin: 0; }
.keys dl div {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 28px;
}
.keys dt { color: var(--ink); font-weight: 400; }
.keys dd { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 4px; margin: 0; }
/* Notes panel: every note in one place, like the comments pane of a slide editor. */
.panel {
  position: fixed;
  z-index: ${zBackdrop + 4};
  top: 12px;
  right: 12px;
  bottom: 12px;
  display: flex;
  flex-direction: column;
  width: var(--panel-width);
  border-radius: 14px;
  background: var(--surface);
  color: var(--ink);
  box-shadow: 0 16px 40px rgb(0 0 0 / 36%), 0 2px 6px rgb(0 0 0 / 26%);
  font: 400 13px/1.4 var(--font);
  pointer-events: auto;
  animation: slide 220ms cubic-bezier(0.16, 1, 0.3, 1);
}
.ui.panel-open .chrome { right: calc(var(--panel-width) + 12px); }
/* At the document's right edge there may be no room to scroll a target clear. */
@media (width > 640px) {
  .ui.panel-left .panel { left: 12px; right: auto; }
  .ui.panel-left.panel-open .chrome { left: calc(var(--panel-width) + 12px); right: 0; }
}
.panel-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 48px;
  padding: 6px 6px 6px 16px;
}
.panel-title { color: #fff; font-size: 14px; font-weight: 600; }
.panel-count { color: var(--ink-muted); font-variant-numeric: tabular-nums; }
.panel-head button { width: 32px; height: 32px; margin-left: auto; }
.panel-head svg { width: 16px; height: 16px; }
.panel-list {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 0 12px 12px;
  scrollbar-color: rgb(255 255 255 / 22%) transparent;
  scrollbar-width: thin;
}
.group + .group { margin-top: 18px; }
/* Notes of pages out of view: how many, and a way to them. */
.more {
  display: flex;
  justify-content: flex-start;
  gap: 8px;
  width: auto;
  height: 34px;
  margin: 0 8px;
  padding: 0 10px;
  border-radius: 8px;
  color: var(--ink-muted);
  font: 500 12px/1 var(--font);
  font-variant-numeric: tabular-nums;
}
.more svg { width: 14px; height: 14px; }
.more-before { margin-bottom: 6px; }
.more-after { margin: 6px 8px 8px; }
.more-after svg { rotate: 180deg; }
.group-head {
  display: flex;
  align-items: baseline;
  gap: 6px;
  margin: 2px 4px 8px;
  color: var(--ink-muted);
  font-size: 12px;
  font-weight: 600;
  transition: color 150ms ease-out;
}
.group-head span + span {
  overflow: hidden;
  font-weight: 400;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.group.current .group-head { color: #fff; }
.group-notes { display: grid; gap: 8px; }
.empty { margin: 20px 10px; color: var(--ink-muted); text-align: center; text-wrap: pretty; }
.empty strong { display: block; margin-bottom: 4px; color: var(--ink); font-weight: 600; }
.note {
  position: relative;
  border-radius: 8px;
  background: var(--note);
  color: var(--note-ink);
  outline: 2px solid transparent;
  outline-offset: 2px;
  transition: outline-color 150ms ease-out;
}
.note.new { animation: enter 160ms cubic-bezier(0.16, 1, 0.3, 1); }
.note.active, .note.current, .note:focus-within { outline-color: var(--accent); }
.note textarea {
  all: unset;
  box-sizing: border-box;
  display: block;
  /* Size on layout, including when a previously hidden page group appears. */
  field-sizing: content;
  width: 100%;
  min-height: 40px;
  padding: 10px 34px 4px 12px;
  overflow: hidden;
  color: var(--note-ink);
  font: 400 14px/1.42 var(--font);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  caret-color: var(--note-ink);
  cursor: text;
}
.note textarea::placeholder { color: rgb(43 36 6 / 64%); }
.note textarea::selection { background: rgb(43 36 6 / 18%); }
.note .delete {
  position: absolute;
  top: 5px;
  right: 5px;
  width: 26px;
  height: 26px;
  color: #5d4f10;
  opacity: 0;
}
.note:hover .delete, .note:focus-within .delete, .note .delete:focus-visible { opacity: 1; }
.note .delete:hover { background: rgb(43 36 6 / 10%); color: var(--note-ink); }
.note button:focus-visible { outline-color: #8a6a00; }
.note .delete svg { width: 14px; height: 14px; stroke-width: 2; }
/* What the note is about; activating it brings that into view. */
.note-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 30px;
  padding: 0 8px 6px 12px;
  color: rgb(43 36 6 / 74%);
  font-size: 12px;
  cursor: pointer;
}
.note-context { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.note-kind { display: grid; flex: none; place-items: center; width: 22px; height: 22px; color: #5d4f10; }
.note-kind svg { width: 15px; height: 15px; stroke-width: 2; }
/* A note without a target, or whose target is gone, is a numbered pin at its point. */
.pin, .badge {
  display: grid;
  place-items: center;
  min-width: 22px;
  height: 22px;
  padding: 0 6px;
  border-radius: 11px 11px 11px 3px;
  background: var(--note);
  color: var(--note-ink);
  font: 700 11px/1 var(--font);
  font-variant-numeric: tabular-nums;
}
.badge { box-shadow: inset 0 0 0 1.5px rgb(43 36 6 / 38%); }
.pin {
  position: absolute;
  width: auto;
  translate: 0 -100%;
  transform-origin: 0 100%;
  box-shadow: 0 0 0 1.5px rgb(17 18 20 / 72%), 0 3px 8px rgb(0 0 0 / 30%);
  pointer-events: auto;
  transition: scale 150ms cubic-bezier(0.16, 1, 0.3, 1);
}
.pin:hover, .pin:active, .marks.active .pin, .marks.current .pin { scale: 1.18; background: var(--note); color: var(--note-ink); }
.pin:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
/* The tool group always shows which tool is on. */
.tools {
  display: flex;
  gap: 2px;
  padding: 2px;
  border-radius: 999px;
  background: rgb(255 255 255 / 6%);
}
.tools button { width: 32px; height: 32px; }
.tool-switch { display: none; width: 48px; grid-auto-flow: column; gap: 1px; }
.tool-switch svg + svg { width: 12px; height: 12px; }
.menu {
  display: grid;
  min-width: 232px;
  padding: 4px;
  border-radius: 12px;
  background: var(--surface);
  box-shadow: 0 12px 32px rgb(0 0 0 / 38%), 0 2px 6px rgb(0 0 0 / 28%);
  pointer-events: auto;
  animation: rise 160ms cubic-bezier(0.16, 1, 0.3, 1);
}
.menu button {
  display: flex;
  justify-content: flex-start;
  gap: 10px;
  width: 100%;
  height: 40px;
  padding: 0 10px;
  border-radius: 8px;
  color: var(--ink);
}
.menu button[aria-checked="true"] { color: var(--accent); }
.menu kbd { margin-left: auto; color: var(--ink-muted); font: 500 12px/1 var(--font); }
.helper {
  position: fixed;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
}
@keyframes enter { from { opacity: 0; } }
@keyframes slide { from { opacity: 0; translate: 16px 0; } }
@keyframes rise { from { opacity: 0; translate: 0 12px; } }
@media (hover: none) {
  .toolbar.idle:not(:hover):not(:focus-within) { opacity: 1; transform: none; }
  .note .delete { opacity: 1; }
}
/* Narrow screens: the panel is a sheet along the bottom, and the tools a menu. */
@media (max-width: 640px) {
  .panel {
    top: auto;
    right: 0;
    bottom: 0;
    left: 0;
    width: auto;
    height: var(--sheet-height);
    border-radius: 16px 16px 0 0;
    animation-name: rise;
  }
  .ui.panel-open .chrome { right: 0; bottom: calc(var(--sheet-height) + 10px); }
  .ui.panel-open .keys { max-height: calc(100vh - var(--sheet-height) - 80px); }
  .tools { display: none; }
  .tool-switch { display: grid; }
  /* Phones have no keys to list; ? still opens the list on a narrow window. */
  .keys-button { display: none; }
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
    select:
      '<path d="M5.2 4.3a.6.6 0 0 1 .8-.8l13.6 5.6a.6.6 0 0 1-.1 1.1l-5.4 1.4a1.8 1.8 0 0 0-1.3 1.3l-1.4 5.4a.6.6 0 0 1-1.1.1z"/>',
    panel: '<rect x="3.5" y="4" width="17" height="16" rx="2"/><path d="M14.5 4v16"/>',
    chevron: '<path d="M7 14.5l5-5 5 5"/>',
    keys: '<rect x="2.5" y="6" width="19" height="12" rx="2"/><path d="M6.5 10h.01M10 10h.01M13.5 10h.01M17 10h.01M8 14h8"/>',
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
      filterPanel();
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
    let viewportWidth = document.documentElement.clientWidth;
    let viewportHeight = document.documentElement.clientHeight;
    // The page fits into the space the notes panel leaves: beside it, or
    // above it where it is a sheet along the bottom.
    if (shell && !shell.panel.hidden) {
      // Offsets ignore the panel's entering animation, which a box would include.
      const panel = shell.panel;
      if (panel.offsetLeft <= 1) viewportHeight = Math.max(0, panel.offsetTop);
      else viewportWidth = Math.max(0, panel.offsetLeft);
    }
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

  function removeNote(pageId: string, note: ViewerNote): void {
    const remaining = (notes.get(pageId) ?? []).filter((candidate) => candidate.id !== note.id);
    if (remaining.length > 0) notes.set(pageId, remaining);
    else notes.delete(pageId);
    // A note that was never typed into exists nowhere else, so nothing to record.
    if (note.updatedAt !== note.createdAt || note.text !== "") {
      saveNote(pageId, note.id, changeTime(note));
    }
  }

  /** What a card says its note is about. */
  function noteContext(note: ViewerNote, found: boolean): string {
    const target = note.target;
    if (target?.kind === "text") {
      const quote = `“${snippet(target.quote)}”`;
      return found ? quote : `Text not found: ${quote}`;
    }
    if (target?.kind === "element") {
      const tag = target.selector.replace(/^.* > |:nth-child.*$/g, "");
      const label = note.anchor ? `${tag} “${note.anchor}”` : tag;
      return found ? label : `Element not found: ${label}`;
    }
    return note.anchor ? `Near “${note.anchor}”` : "On the page";
  }

  /**
   * One note's card in the panel. `marks` hold its target highlights or pin
   * on the page and are removed with it; `number` is its pin's number.
   */
  function noteCard(
    pageId: string,
    note: ViewerNote,
    marks: HTMLElement,
    found: boolean,
    number: number | null,
  ): HTMLElement {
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
        refreshPanel();
        if (others.some((candidate) => candidate.id === note.id)) redrawPending = true;
      }
      if (redrawPending) {
        redrawPending = false;
        renderNotes();
      }
    });

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "delete";
    remove.title = "Delete note";
    remove.setAttribute("aria-label", "Delete note");
    remove.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icons.close}</svg>`;
    // Keep focus in the note so its blur handler does not remove the button mid-click.
    remove.addEventListener("mousedown", (event) => event.preventDefault());
    remove.addEventListener("click", () => {
      // Focus moves on to a neighbouring note rather than dropping to the page.
      const cards = Array.from(shell?.panelList.querySelectorAll(".note") ?? []);
      const at = cards.indexOf(element);
      const neighbour = cards[at + 1] ?? cards[at - 1];
      removeNote(pageId, note);
      element.remove();
      marks.remove();
      refreshPanel();
      const editor = neighbour?.querySelector("textarea");
      if (editor?.isConnected) editor.focus();
      else if (shell) (shell.panel.hidden ? shell.visibilityButton : shell.panelClose).focus();
    });

    const foot = document.createElement("div");
    foot.className = "note-foot";
    const context = document.createElement("span");
    context.className = "note-context";
    context.textContent = noteContext(note, found);
    context.title = context.textContent;
    const kind = document.createElement("span");
    kind.className = number === null ? "note-kind" : "note-kind badge";
    if (number === null) {
      const kindName = note.target?.kind ?? "note";
      kind.title =
        kindName === "element" ? "On an element" : kindName === "text" ? "On text" : "On the page";
      kind.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icons[kindName]}</svg>`;
    } else {
      kind.title = `Pin ${number}`;
      kind.textContent = String(number);
    }
    foot.append(context, kind);
    foot.addEventListener("click", () => {
      reveal(marks);
      textarea.focus();
    });

    // Hovering or editing a note brings out what it is about.
    const emphasize = () => {
      const on = element.matches(":hover") || element.contains(shell?.shadow.activeElement ?? null);
      marks.classList.toggle("active", on);
      element.classList.toggle("active", on);
    };
    element.addEventListener("pointerenter", emphasize);
    element.addEventListener("pointerleave", emphasize);
    element.addEventListener("focusin", () => {
      emphasize();
      reveal(marks);
    });
    element.addEventListener("focusout", () => window.setTimeout(emphasize));

    element.append(textarea, remove, foot);
    return element;
  }

  /**
   * Scrolls a note's target into view, through report elements that scroll
   * too, or its pin, keeping it clear of the notes panel.
   */
  function reveal(marks: HTMLElement): void {
    if (!shell || presentation || !marks.isConnected) return;
    const item = placed.find((candidate) => candidate.marks === marks);
    const target = item?.range ?? item?.target ?? null;
    // Report elements that scroll may clip the target; the window comes last.
    if (target) {
      const from = item?.range
        ? item.range.startContainer.parentElement
        : item?.target?.parentElement;
      scrollIntoScrollers(target, from ?? null);
    }
    const shape = (target ?? marks.firstElementChild)?.getBoundingClientRect();
    if (!shape) return;
    const { panel, ui } = shell;
    const root = document.documentElement;
    const sheet = panel.offsetLeft <= 1;
    const bottom = sheet ? panel.offsetTop : root.clientHeight;
    // Prefer scrolling. If the target would still be under the panel at
    // maximum scroll, move only the viewer controls to the opposite edge.
    const inset = sheet
      ? 0
      : ui.classList.contains("panel-left")
        ? panel.offsetLeft + panel.offsetWidth
        : root.clientWidth - panel.offsetLeft;
    // Leave room for an element outline or the pin growing on focus.
    const gap = 6;
    const onLeft =
      !sheet &&
      shape.right + window.scrollX + gap > root.scrollWidth - inset &&
      shape.left + window.scrollX >= inset;
    ui.classList.toggle("panel-left", onLeft);
    const left = (onLeft ? inset : 0) + gap;
    const right = root.clientWidth - (onLeft ? 0 : inset) - gap;
    // Nearest edge, keeping the start visible for a target wider than the gap.
    const dx = Math.min(shape.left - left, Math.max(0, shape.right - right));
    const dy =
      shape.top >= 0 && shape.bottom <= bottom ? 0 : shape.top + shape.height / 2 - bottom / 2;
    if (!dx && !dy) return;
    window.scrollBy({
      left: dx,
      top: dy,
      behavior: reducedMotion() ? "auto" : "smooth",
    });
  }

  /**
   * Scrolls each report element from `from` outward that scrolls its
   * overflow, so `target` is inside its visible area. A text range may start
   * directly in such an element, which `scrollIntoView` on the element itself
   * would not scroll.
   */
  function scrollIntoScrollers(target: Range | Element, from: Element | null): void {
    for (let element = from; element; element = element.parentElement) {
      if (element === document.body || element === document.documentElement) break;
      const style = getComputedStyle(element);
      if (!/auto|scroll/.test(`${style.overflowX} ${style.overflowY}`)) continue;
      const box = element.getBoundingClientRect();
      const shape = target.getBoundingClientRect();
      const top = box.top + element.clientTop;
      const left = box.left + element.clientLeft;
      const below = shape.bottom - (top + element.clientHeight);
      const right = shape.right - (left + element.clientWidth);
      // Nearest edge, keeping the start in view when the target is larger.
      if (shape.top < top) element.scrollTop -= top - shape.top;
      else if (below > 0) element.scrollTop += Math.min(below, shape.top - top);
      if (shape.left < left) element.scrollLeft -= left - shape.left;
      else if (right > 0) element.scrollLeft += Math.min(right, shape.left - left);
    }
  }

  function reducedMotion(): boolean {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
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

  /**
   * The page groups the panel lists: the presented page, or every page with
   * notes in document order, then page IDs the document no longer has.
   */
  function panelGroups(): Array<{ pageId: string; number: number | null }> {
    if (presentation) {
      const page = presentation.pages[presentation.index];
      return page ? [{ pageId: pageIdOf(page), number: presentation.index + 1 }] : [];
    }
    const order = documentPageIds();
    const groups: Array<{ pageId: string; number: number | null }> = [];
    const seen = new Set<string>();
    order.forEach((pageId, index) => {
      if (seen.has(pageId)) return;
      seen.add(pageId);
      if ((notes.get(pageId) ?? []).length > 0) groups.push({ pageId, number: index + 1 });
    });
    for (const [pageId, list] of notes) {
      if (!seen.has(pageId) && list.length > 0) groups.push({ pageId, number: null });
    }
    return groups;
  }

  /** Shows or hides the panel; true when that changed. */
  function applyPanel(): boolean {
    if (!shell) return false;
    if (panelChoice === null) {
      notesHidden = !Array.from(notes.values()).some((list) => list.length > 0);
      updateChrome();
    }
    const changed = shell.panel.hidden !== notesHidden;
    shell.panel.hidden = notesHidden;
    shell.ui.classList.toggle("panel-open", !notesHidden);
    if (notesHidden) shell.ui.classList.remove("panel-left");
    return changed;
  }

  /**
   * Draws the panel and, over the shown pages, each note's target or pin, then
   * focuses `focusId`'s editor.
   */
  function renderNotes(focusId?: string): void {
    if (!shell) return;
    const ui = shell;
    ui.layers.replaceChildren();
    ui.panelList.replaceChildren();
    pageLayers.clear();
    placed = [];
    shownRange = null;
    // The presented page refits into the space the panel leaves.
    if (applyPanel()) layout();
    if (notesHidden) return;
    const shown = new Map(shownPages().map((page) => [pageIdOf(page), page]));
    for (const group of panelGroups()) {
      const page = shown.get(group.pageId) ?? null;
      const list = [...(notes.get(group.pageId) ?? [])].sort((a, b) => a.y - b.y || a.x - b.x);
      const section = document.createElement("section");
      section.className = "group";
      section.dataset.pageId = group.pageId;
      if (group.number !== null) section.dataset.index = String(group.number - 1);
      const head = document.createElement("div");
      head.className = "group-head";
      const title = document.createElement("span");
      title.textContent = group.number === null ? "Unmatched page" : `Page ${group.number}`;
      const id = document.createElement("span");
      id.textContent = group.pageId;
      head.append(title, id);
      const cards = document.createElement("div");
      cards.className = "group-notes";
      section.append(head, cards);
      section.setAttribute("aria-label", `${title.textContent}, ${group.pageId}`);
      ui.panelList.append(section);

      let layer: HTMLElement | null = null;
      if (page && list.length > 0) {
        layer = document.createElement("div");
        layer.className = "page-layer";
        pageLayers.set(page, layer);
        ui.layers.append(layer);
      }
      const text =
        page && list.some((note) => note.target?.kind === "text") ? format.pageText(page) : null;
      const box = page?.getBoundingClientRect();
      let pins = 0;
      for (const note of list) {
        const target = note.target;
        // Equal matches of a quote are told apart by the note's saved point.
        const distance = (range: Range) => {
          const end = range.getBoundingClientRect();
          if (!box) return 0;
          return Math.hypot(
            (end.right - box.left) / box.width - note.x,
            (end.bottom - box.top) / box.height - note.y,
          );
        };
        const range =
          page && target?.kind === "text" && text ? format.findQuote(text, target, distance) : null;
        const element =
          page && target?.kind === "element"
            ? sameElement(page, target.selector, note.anchor)
            : null;
        const marks = document.createElement("div");
        marks.className = "marks";
        layer?.append(marks);
        // A note without a target, or whose target is gone, is pinned at its point.
        const found = range !== null || element !== null;
        // Notes of a page the document no longer has get no pin, so no number.
        const number = found || !page ? null : (pins += 1);
        let pin: HTMLElement | null = null;
        if (layer && !found) {
          pin = document.createElement("button");
          pin.className = "pin";
          pin.textContent = String(number);
          pin.title = `Note ${number}`;
          pin.setAttribute("aria-label", `Go to note ${number} on this page`);
          marks.append(pin);
        }
        const card = noteCard(group.pageId, note, marks, found, number);
        if (pin) {
          pin.addEventListener("click", () => card.querySelector("textarea")?.focus());
          pin.addEventListener("pointerenter", () => card.classList.add("active"));
          pin.addEventListener("pointerleave", () => card.classList.remove("active"));
        }
        cards.append(card);
        placed.push({ note, page, element: card, marks, pin, range, target: element });
      }
    }
    refreshPanel();
    measure();
    markCurrentNote();
    const created = placed.find((item) => item.note.id === focusId)?.element;
    if (created) {
      // Only a new note enters with motion, so redraws do not flicker.
      created.classList.add("new");
      created.querySelector("textarea")?.focus();
    }
  }

  /** Updates the count and empty state after cards were added or removed. */
  function refreshPanel(): void {
    if (!shell) return;
    const ui = shell;
    for (const group of ui.panelList.querySelectorAll(".group")) {
      if (!group.querySelector(".note") && !presentation) group.remove();
    }
    // Pins count 1, 2, 3 on each page, also after a deletion.
    placed = placed.filter((item) => item.element.isConnected);
    const counts = new Map<HTMLElement, number>();
    for (const item of placed) {
      if (!item.pin || !item.page) continue;
      const number = (counts.get(item.page) ?? 0) + 1;
      counts.set(item.page, number);
      item.pin.textContent = String(number);
      item.pin.title = `Note ${number}`;
      item.pin.setAttribute("aria-label", `Go to note ${number} on this page`);
      const badge = item.element.querySelector<HTMLElement>(".badge");
      if (badge) {
        badge.textContent = String(number);
        badge.title = `Pin ${number}`;
      }
    }
    // A panel the reader did not open goes away with the last note.
    if (panelChoice === null && !Array.from(notes.values()).some((list) => list.length > 0)) {
      if (applyPanel()) layout();
      return;
    }
    const count = ui.panelList.querySelectorAll(".note").length;
    // Every note, also those of pages the panel does not list.
    ui.panelCount.textContent = String(
      Array.from(notes.values()).reduce((total, list) => total + list.length, 0),
    );
    ui.panelList.querySelector(".empty")?.remove();
    filterPanel(true);
    if (count > 0) return;
    const empty = document.createElement("p");
    empty.className = "empty";
    const title = document.createElement("strong");
    title.textContent = presentation ? "No notes on this page" : "No notes yet";
    empty.append(
      title,
      "Press N to add one, T to attach one to text, or E to attach one to an element.",
    );
    ui.panelList.append(empty);
  }

  /** Index ranges of the pages in view: the presented page, or those on screen. */
  function pagesInView(): { first: number; last: number } {
    if (presentation) return { first: presentation.index, last: presentation.index };
    const pages = documentPages();
    let first = -1;
    let last = -1;
    pages.forEach((page, index) => {
      const box = page.getBoundingClientRect();
      if (box.bottom <= 0 || box.top >= window.innerHeight) return;
      if (first === -1) first = index;
      last = index;
    });
    if (first === -1) first = last = mostVisibleIndex(pages);
    return { first, last };
  }

  /**
   * Lists only the notes of the pages in view, with how many notes the pages
   * before and after hold. A group the reader is working in stays listed.
   * In document mode this waits while the pointer is over the panel, so the
   * list does not change under it, unless `force` (after a redraw).
   */
  function filterPanel(force = false): void {
    if (!shell || notesHidden) return;
    const ui = shell;
    if (
      !force &&
      !presentation &&
      performance.now() > followUntil &&
      window.matchMedia("(hover: hover)").matches &&
      ui.panel.matches(":hover")
    ) {
      return;
    }
    const { first, last } = pagesInView();
    const current = currentPage();
    const currentId = current ? pageIdOf(current) : null;
    const active = ui.shadow.activeElement;
    const listed = new Set<string>();
    for (const group of ui.panelList.querySelectorAll<HTMLElement>(".group")) {
      const pageId = group.dataset.pageId ?? "";
      const at = group.dataset.index === undefined ? null : Number(group.dataset.index);
      const shown =
        at === null ||
        (at >= first && at <= last) ||
        (active !== null && group.contains(active)) ||
        group.querySelector(".note.current") !== null;
      group.hidden = !shown;
      group.classList.toggle("current", pageId === currentId);
      if (shown) listed.add(pageId);
    }
    // The pages before and after: their note counts, and the nearest with notes.
    let before = 0;
    let after = 0;
    let previous: number | null = null;
    let next: number | null = null;
    const counted = new Set<string>();
    for (const group of orderedNoteGroups()) {
      if (group.number === null || counted.has(group.pageId)) continue;
      counted.add(group.pageId);
      if (listed.has(group.pageId)) continue;
      const at = group.number - 1;
      const count = savedNotes(group.pageId).length;
      if (at < first) {
        before += count;
        previous = at;
      } else if (at > last) {
        after += count;
        next ??= at;
      }
    }
    const more = (
      control: HTMLButtonElement,
      count: number,
      target: number | null,
      where: string,
    ) => {
      control.hidden = count === 0;
      control.dataset.index = target === null ? "" : String(target);
      const label = control.querySelector("span");
      if (label) label.textContent = `${noteLabel(count)} on ${where} pages`;
    };
    more(ui.moreBefore, before, previous, "earlier");
    more(ui.moreAfter, after, next, "later");
    // Pages in view without notes, while other pages have some.
    const anyListed = ui.panelList.querySelector(".group:not([hidden]) .note") !== null;
    const anyNotes = ui.panelList.querySelector(".note") !== null;
    let quiet = ui.panelList.querySelector<HTMLElement>(".empty-view");
    if (anyNotes && !anyListed) {
      if (!quiet) {
        quiet = document.createElement("p");
        quiet.className = "empty empty-view";
        ui.panelList.append(quiet);
      }
      quiet.textContent = presentation
        ? "No notes on this page."
        : first === last
          ? "No notes on this page."
          : "No notes on these pages.";
    } else {
      quiet?.remove();
    }
    // A new set of pages starts at the top of the list, or at the lit note.
    const range = `${first}:${last}`;
    if (range !== shownRange) {
      shownRange = range;
      if (!(active !== null && ui.panel.contains(active))) {
        ui.panelList.scrollTop = 0;
        scrollToCurrentCard();
      }
    }
    // A count button that went away with its notes hands focus to the panel.
    if (active instanceof HTMLElement && active.classList.contains("more") && active.hidden) {
      ui.panelClose.focus();
    }
  }

  /** Brings the lit note's card into the panel's view. */
  function scrollToCurrentCard(): void {
    if (!shell) return;
    const card = placed.find((item) => item.note.id === currentNoteId)?.element;
    if (!card || card.closest("[hidden]")) return;
    const list = shell.panelList;
    // The list is the cards' offset parent.
    const top = card.offsetTop;
    if (top < list.scrollTop || top + card.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTo({ top: Math.max(0, top - 36), behavior: reducedMotion() ? "auto" : "smooth" });
    }
  }

  /** Scrolling the reader asks for through the viewer moves the panel along, even under the pointer. */
  function followScroll(): void {
    followUntil = performance.now() + 1200;
  }

  function scheduleFollow(): void {
    if (!shell || shell.panelFrame !== undefined) return;
    shell.panelFrame = window.requestAnimationFrame(() => {
      if (!shell) return;
      shell.panelFrame = undefined;
      filterPanel();
    });
  }

  /** Goes to the nearest earlier or later page that has notes. */
  function goToMore(control: HTMLButtonElement): void {
    const index = Number(control.dataset.index);
    if (control.dataset.index === "" || Number.isNaN(index)) return;
    if (presentation) {
      show(index);
      return;
    }
    followScroll();
    documentPages()[index]?.scrollIntoView({
      block: "start",
      behavior: reducedMotion() ? "auto" : "smooth",
    });
  }

  /** Notes in reading order, with the page index each is on (null for an unmatched page). */
  function notesInOrder(): Array<{ note: ViewerNote; index: number | null }> {
    const seen = new Set<string>();
    const order: Array<{ note: ViewerNote; index: number | null }> = [];
    for (const group of orderedNoteGroups()) {
      if (seen.has(group.pageId)) continue;
      seen.add(group.pageId);
      // A presentation shows only document pages.
      if (presentation && group.number === null) continue;
      for (const note of savedNotes(group.pageId)) {
        order.push({ note, index: group.number === null ? null : group.number - 1 });
      }
    }
    return order;
  }

  /**
   * Goes to the next or previous note: from the one last gone to, or else from
   * the page in view. The note's page comes into view and its card and target
   * light up, without moving focus, so the keys keep working.
   */
  function stepNote(delta: 1 | -1): void {
    if (notesHidden) {
      showToast("Notes are hidden. Press B to show them.");
      return;
    }
    followScroll();
    const order = notesInOrder();
    if (order.length === 0) {
      showToast("No notes yet. Press N to add one.");
      return;
    }
    let at = order.findIndex((entry) => entry.note.id === currentNoteId);
    if (at === -1) {
      const { first, last } = pagesInView();
      const forward = order.findIndex((entry) => (entry.index ?? Infinity) >= first);
      let back = -1;
      order.forEach((entry, index) => {
        if (entry.index !== null && entry.index <= last) back = index;
      });
      at = delta > 0 ? (forward === -1 ? order.length : forward) : back;
      if (at === -1 || at === order.length) {
        showToast(delta > 0 ? "No more notes after this page." : "No notes before this page.");
        return;
      }
    } else if (at + delta < 0 || at + delta >= order.length) {
      showToast(delta > 0 ? "That was the last note." : "That was the first note.");
      return;
    } else {
      at += delta;
    }
    const entry = order[at];
    if (!entry) return;
    currentNoteId = entry.note.id;
    if (presentation && entry.index !== null && entry.index !== presentation.index) {
      show(entry.index);
    } else {
      markCurrentNote();
    }
    const item = placed.find((candidate) => candidate.note.id === entry.note.id);
    if (item) reveal(item.marks);
    showToast(`Note ${at + 1} of ${order.length}`, 1600);
  }

  /** Lights the note Shift+J or Shift+K went to, and brings its card into the panel's view. */
  function markCurrentNote(): void {
    if (!shell) return;
    for (const item of placed) {
      const on = item.note.id === currentNoteId;
      item.element.classList.toggle("current", on);
      item.marks.classList.toggle("current", on);
    }
    filterPanel(true);
    scrollToCurrentCard();
  }

  function clearCurrentNote(): void {
    if (currentNoteId === null) return;
    currentNoteId = null;
    for (const item of placed) {
      item.element.classList.remove("current");
      item.marks.classList.remove("current");
    }
    // Its page's group was kept listed for it.
    scheduleFollow();
  }

  /**
   * Places layers over their pages, and marks and pins at their targets.
   * Targets are measured from client rectangles relative to the page box, so
   * the same fractions hold in the document and on the scaled presented page.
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
      const box = item.page ? boxes.get(item.page) : undefined;
      if (!box || box.width === 0 || box.height === 0) return;
      if (item.pin) {
        item.pin.style.left = percent(Math.min(1, Math.max(0, item.note.x)));
        item.pin.style.top = percent(Math.min(1, Math.max(0, item.note.y)));
        return;
      }
      item.marks.replaceChildren(
        ...(shapes[index] ?? []).map((rect) => {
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
    // A new note shows the panel, overriding the reader's choice to hide it;
    // otherwise the panel stays automatic, so it closes with the last note.
    if (notesHidden) {
      notesHidden = false;
      if (panelChoice === false) panelChoice = true;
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
    renderHint();
    updateIdle();
  }

  /** Writes keys as chips: "Shift+J" becomes Shift + J. */
  function keyChips(combo: string): HTMLElement {
    const keys = document.createElement("span");
    keys.className = "combo";
    combo.split("+").forEach((key, index) => {
      if (index > 0) keys.append("+");
      const chip = document.createElement("kbd");
      chip.textContent = key;
      keys.append(chip);
    });
    return keys;
  }

  /** While a tool is on, the keys that work with it stay in view above the toolbar. */
  function renderHint(): void {
    if (!shell) return;
    const hint = shell.hint;
    hint.hidden = tool === null;
    // The hint is not a live region, so the status line reads it out.
    shell.announcer.textContent = "";
    if (!tool) return;
    const items: Array<[string | null, string]> =
      tool === "text"
        ? [
            [null, "Select text on a page to attach a note"],
            ["Esc", "Done"],
          ]
        : [
            [null, "Click an element to attach a note"],
            ["Shift+Scroll", "Larger or smaller"],
            ["Enter", "Attach"],
            ["Esc", "Done"],
          ];
    shell.announcer.textContent = items
      .map(([combo, label]) => (combo ? `${combo.replace("+", " ")}: ${label}` : label))
      .join(". ");
    hint.replaceChildren(
      ...items.map(([combo, label]) => {
        const item = document.createElement("span");
        item.className = combo ? "hint-item" : "hint-item hint-lead";
        if (combo) item.append(keyChips(combo));
        item.append(label);
        return item;
      }),
    );
  }

  function toggleTool(next: Tool): void {
    setTool(tool === next ? null : next);
  }

  function toggleNotes(): void {
    // Focus in the panel being hidden moves to the button that brings it back.
    if (!notesHidden && shell?.panel.contains(shell.shadow.activeElement)) {
      shell.visibilityButton.focus();
    }
    notesHidden = !notesHidden;
    panelChoice = !notesHidden;
    updateChrome();
    renderNotes();
    if (notesHidden) showToast("Notes hidden. Press B to show them.");
  }

  /**
   * The next or previous page: presented, or in document mode scrolled to its
   * top. Going back from inside a page goes to that page's top first.
   */
  function turnPage(delta: 1 | -1): void {
    if (presentation) {
      go(delta);
      return;
    }
    const pages = shownPages();
    if (pages.length === 0) return;
    followScroll();
    const current = mostVisibleIndex(pages);
    const inside = (pages[current]?.getBoundingClientRect().top ?? 0) < -8;
    const index = delta > 0 ? current + 1 : inside ? current : current - 1;
    pages[index]?.scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" });
  }

  /** The report element at a point, under the viewer's own layers. */
  function hitAt(clientX: number, clientY: number): Element | undefined {
    return document.elementsFromPoint(clientX, clientY).find((element) => element !== shell?.host);
  }

  /** The element the element tool means at a point, on a page that is shown. */
  function pickAt(
    clientX: number,
    clientY: number,
  ): { page: HTMLElement; element: Element } | null {
    const hit = hitAt(clientX, clientY);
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

  /**
   * Moves the element tool to the parent of what it points at, or to the
   * child that leads back to the element under the pointer, else the first
   * qualifying child.
   */
  function movePick(direction: "parent" | "child"): void {
    if (!picked) return;
    const { page, element } = picked;
    if (direction === "parent") {
      const parent = element === page ? null : element.parentElement;
      if (parent) picked = { page, element: format.detectElement(page, parent) };
    } else {
      const hit = pointer ? hitAt(pointer.x, pointer.y) : undefined;
      let toward: Element | null = null;
      if (hit && hit !== element && element.contains(hit)) {
        // The highest qualifying element between the pick and the pointer's.
        for (let node: Element | null = hit; node && node !== element; node = node.parentElement) {
          if (format.detectElement(page, node) === node) toward = node;
        }
      }
      const child =
        toward ??
        Array.from(element.children).find(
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
    idleElapsed = false;
    updateIdle();
    window.clearTimeout(ui.idleTimer);
    ui.idleTimer = window.setTimeout(() => {
      idleElapsed = true;
      updateIdle();
    }, 2600);
  }

  /**
   * The toolbar stays in view in document mode. While presenting it fades once
   * the pointer rests, unless the reader is working: a tool on, the tool menu
   * or the key list open, or a note being edited. Hovering or focusing the
   * toolbar keeps it too (CSS).
   */
  function updateIdle(): void {
    if (!shell) return;
    const active = shell.shadow.activeElement;
    const working =
      tool !== null ||
      !shell.menu.hidden ||
      !shell.keys.hidden ||
      (active !== null && shell.panel.contains(active));
    shell.toolbar.classList.toggle("idle", presentation !== null && idleElapsed && !working);
  }

  /** The list of keys, opened with ? or its button. */
  function toggleKeys(open = shell?.keys.hidden ?? false, fromButton = false): void {
    if (!shell) return;
    const ui = shell;
    if (open === !ui.keys.hidden) return;
    const focusInside = ui.keys.contains(ui.shadow.activeElement);
    ui.keys.hidden = !open;
    ui.keysButton.setAttribute("aria-expanded", String(open));
    if (open) {
      closeMenu(false);
      if (fromButton) ui.keys.querySelector<HTMLElement>(".keys-head button")?.focus();
    } else if (focusInside) {
      ui.keysButton.focus();
    }
    updateIdle();
  }

  function buildKeys(sheet: HTMLElement, close: HTMLButtonElement): void {
    sheet.className = "keys";
    sheet.hidden = true;
    sheet.id = "unslide-keys";
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-label", "Keyboard shortcuts");
    const head = document.createElement("div");
    head.className = "keys-head";
    const title = document.createElement("span");
    title.className = "panel-title";
    title.textContent = "Keyboard shortcuts";
    head.append(title, close);
    const sections: Array<[string, Array<[string, ...string[]]>]> = [
      [
        "Pages",
        [
          ["Next page", "J"],
          ["Previous page", "K"],
          ["Turn pages while presenting", "\u2190", "\u2192", "Scroll"],
          ["First or last page", "Home", "End"],
        ],
      ],
      [
        "Notes",
        [
          ["Add a note", "N"],
          ["Next note", "Shift+J"],
          ["Previous note", "Shift+K"],
          ["Show or hide notes", "B"],
          ["Finish typing a note", "Esc"],
          ["Copy notes", "C"],
          ["Download notes", "D"],
          ...(filePicker() ? [["Save notes in this file", "Ctrl+S"] as [string, string]] : []),
        ],
      ],
      [
        "Tools",
        [
          ["Select", "V"],
          ["Note on text", "T"],
          ["Note on element", "E"],
          ["Larger or smaller element", "Shift+Scroll", "Shift+\u2191\u2193"],
          ["Attach to the element", "Enter"],
          ["Stop the tool", "Esc"],
        ],
      ],
      [
        "View",
        [
          ["Present", "P"],
          ["Full screen while presenting", "F"],
          ["Exit the presentation", "Esc"],
          ["Show these shortcuts", "?"],
        ],
      ],
    ];
    const body = document.createElement("div");
    body.className = "keys-body";
    for (const [name, rows] of sections) {
      const section = document.createElement("section");
      const heading = document.createElement("h2");
      heading.textContent = name;
      const list = document.createElement("dl");
      for (const [label, ...combos] of rows) {
        const row = document.createElement("div");
        const term = document.createElement("dt");
        term.textContent = label;
        const keys = document.createElement("dd");
        combos.forEach((combo, index) => {
          if (index > 0) keys.append(" ");
          keys.append(keyChips(combo));
        });
        row.append(term, keys);
        list.append(row);
      }
      section.append(heading, list);
      body.append(section);
    }
    sheet.append(head, body);
  }

  function setIcon(element: HTMLButtonElement, label: string, icon: string): void {
    element.title = label;
    element.setAttribute("aria-label", label);
    element.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>`;
  }

  const toolNames = { select: "Select", text: "Note on text", element: "Note on element" };

  function updateChrome(): void {
    if (!shell) return;
    const current = tool ?? "select";
    for (const [name, control] of Object.entries(shell.toolButtons)) {
      control.setAttribute("aria-pressed", String(name === current));
    }
    for (const item of shell.menu.querySelectorAll<HTMLElement>("[data-tool]")) {
      item.setAttribute("aria-checked", String(item.dataset.tool === current));
    }
    shell.toolSwitch.title = `Tool: ${toolNames[current]}`;
    shell.toolSwitch.setAttribute("aria-label", `Tool: ${toolNames[current]}`);
    shell.toolSwitch.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icons[current]}</svg><svg viewBox="0 0 24 24" aria-hidden="true">${icons.chevron}</svg>`;
    setIcon(shell.visibilityButton, "Notes panel (B)", icons.panel);
    shell.visibilityButton.setAttribute("aria-pressed", String(!notesHidden));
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
    closeMenu(false);
    const notesGroup = [ui.tools, ui.toolSwitch, ui.noteButton];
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
        ui.visibilityButton,
        ui.keysButton,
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
        separator(),
        ui.visibilityButton,
        ui.keysButton,
      );
    }
    updateChrome();
    updateIdle();
  }

  /** Opens the tool menu that stands in for the tool group on narrow screens. */
  function openMenu(): void {
    if (!shell) return;
    toggleKeys(false);
    shell.menu.hidden = false;
    shell.toolSwitch.setAttribute("aria-expanded", "true");
    const items = Array.from(shell.menu.querySelectorAll<HTMLElement>("[data-tool]"));
    (items.find((item) => item.getAttribute("aria-checked") === "true") ?? items[0])?.focus();
  }

  function closeMenu(refocus: boolean): void {
    if (!shell || shell.menu.hidden) return;
    shell.menu.hidden = true;
    shell.toolSwitch.setAttribute("aria-expanded", "false");
    if (refocus) shell.toolSwitch.focus();
    updateIdle();
  }

  function buildMenu(menu: HTMLElement): void {
    menu.className = "menu";
    menu.hidden = true;
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", "Tool");
    for (const [name, key] of [
      ["select", "V"],
      ["text", "T"],
      ["element", "E"],
    ] as const) {
      const item = document.createElement("button");
      item.type = "button";
      item.dataset.tool = name;
      item.setAttribute("role", "menuitemradio");
      item.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icons[name]}</svg><span></span><kbd></kbd>`;
      item.querySelector("span")!.textContent = toolNames[name];
      item.querySelector("kbd")!.textContent = key;
      item.addEventListener("click", () => {
        setTool(name === "select" ? null : name);
        closeMenu(true);
      });
      menu.append(item);
    }
    menu.addEventListener("keydown", (event) => {
      const items = Array.from(menu.querySelectorAll<HTMLElement>("[data-tool]"));
      const at = items.indexOf(event.composedPath()[0] as HTMLElement);
      const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
      if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        event.stopPropagation();
        items[event.key === "Home" ? 0 : items.length - 1]?.focus();
      } else if (step !== 0) {
        event.preventDefault();
        event.stopPropagation();
        items[(at + step + items.length) % items.length]?.focus();
      } else if (event.key === "Escape" || event.key === "Tab") {
        if (event.key === "Escape") event.preventDefault();
        event.stopPropagation();
        closeMenu(event.key === "Escape");
      }
    });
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
    const menu = document.createElement("div");
    buildMenu(menu);
    const hint = document.createElement("div");
    hint.className = "hint";
    hint.hidden = true;
    hint.setAttribute("aria-hidden", "true");
    const announcer = document.createElement("div");
    announcer.className = "helper";
    announcer.setAttribute("role", "status");
    const keys = document.createElement("div");
    buildKeys(
      keys,
      button("Close shortcuts (Esc)", icons.close, () => toggleKeys(false)),
    );
    chrome.append(toast, keys, menu, hint, toolbar);
    ui.append(announcer);

    const panel = document.createElement("aside");
    panel.className = "panel";
    panel.setAttribute("aria-label", "Notes");
    const panelHead = document.createElement("div");
    panelHead.className = "panel-head";
    const panelTitle = document.createElement("span");
    panelTitle.className = "panel-title";
    panelTitle.textContent = "Notes";
    const panelCount = document.createElement("span");
    panelCount.className = "panel-count";
    const panelClose = button("Close notes (B)", icons.close, toggleNotes);
    panelHead.append(panelTitle, panelCount, panelClose);
    const panelList = document.createElement("div");
    panelList.className = "panel-list";
    const moreButton = (direction: "before" | "after") => {
      const control = document.createElement("button");
      control.type = "button";
      control.className = `more more-${direction}`;
      control.hidden = true;
      control.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icons.chevron}</svg><span></span>`;
      control.addEventListener("click", () => goToMore(control));
      return control;
    };
    const moreBefore = moreButton("before");
    const moreAfter = moreButton("after");
    panel.append(panelHead, moreBefore, panelList, moreAfter);
    // A change held back while the pointer was over the panel happens on leaving.
    panel.addEventListener("pointerleave", () => scheduleFollow());
    ui.append(layers, picker, hoverBox, panel, chrome);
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
      announcer,
      hint,
      keys,
      keysButton: button("Keyboard shortcuts (?)", icons.keys, () =>
        toggleKeys(shell?.keys.hidden ?? false, true),
      ),
      panel,
      moreBefore,
      moreAfter,
      panelList,
      panelCount,
      panelClose,
      menu,
      presentButton: button("Present (P)", icons.present, () => activate(null, true)),
      noteButton: button("Add note (N)", icons.note, () => addNote()),
      tools: document.createElement("div"),
      toolButtons: {
        select: button("Select (V)", icons.select, () => setTool(null)),
        text: button("Note on text (T)", icons.text, () => setTool("text")),
        element: button("Note on element (E)", icons.element, () => setTool("element")),
      },
      toolSwitch: button("Tool", icons.select, () => {
        if (shell?.menu.hidden) openMenu();
        else closeMenu(true);
      }),
      visibilityButton: button("Notes panel (B)", icons.panel, toggleNotes),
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
      panelFrame: undefined,
    };
    shell.tools.className = "tools";
    shell.tools.setAttribute("role", "group");
    shell.tools.setAttribute("aria-label", "Tool");
    shell.tools.append(...Object.values(shell.toolButtons));
    shell.toolSwitch.className = "tool-switch";
    shell.toolSwitch.setAttribute("aria-haspopup", "menu");
    shell.toolSwitch.setAttribute("aria-expanded", "false");
    shell.keysButton.classList.add("keys-button");
    shell.keysButton.setAttribute("aria-haspopup", "dialog");
    shell.keysButton.setAttribute("aria-controls", keys.id);
    shell.keysButton.setAttribute("aria-expanded", "false");
    // Editing a note keeps a presentation's toolbar in view.
    shadow.addEventListener("focusin", () => updateIdle());
    shadow.addEventListener("focusout", () => {
      window.setTimeout(updateIdle);
      // A group kept listed while it held focus may go now.
      scheduleFollow();
    });

    window.addEventListener("resize", () => {
      // Its button may be hidden at the new width.
      closeMenu(false);
      scheduleFrame();
    });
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
        // fixed hover box and the page the panel follows; scrolling inside
        // report elements moves targets.
        if (!presentation && event.target === document) {
          showPick();
          scheduleFollow();
        } else if (!(event.target instanceof Node && shell?.shadow.contains(event.target))) {
          scheduleFrame();
        }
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
    document.addEventListener("pointerdown", (event) => {
      const path = event.composedPath();
      if (!path.includes(menu) && !path.includes(shell?.toolSwitch as EventTarget))
        closeMenu(false);
      if (!path.includes(keys) && !path.includes(shell?.keysButton as EventTarget)) {
        toggleKeys(false);
      }
      // A click lets go of the note Shift+J or Shift+K went to.
      if (!placed.some((item) => path.includes(item.element))) clearCurrentNote();
    });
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
    // Shift+wheel walks to a larger or smaller element, like Shift+Up and
    // Shift+Down; the plain wheel keeps scrolling. Wheel steps add up, so a
    // touchpad's many small deltas walk one element per notch's worth.
    let wheelTotal = 0;
    picker.addEventListener(
      "wheel",
      (event) => {
        if (!event.shiftKey || !picked) return;
        event.preventDefault();
        // Some systems turn a vertical wheel with Shift into a horizontal one.
        const raw = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
        const delta = event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? raw : raw * 40;
        wheelTotal = Math.sign(delta) === Math.sign(wheelTotal) ? wheelTotal + delta : delta;
        if (Math.abs(wheelTotal) < 40) return;
        movePick(wheelTotal < 0 ? "parent" : "child");
        wheelTotal = 0;
      },
      { passive: false },
    );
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
    ui.ui.classList.remove("panel-left");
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
    // The wheel turns pages, one per turn of the wheel: steps add up, and a
    // touchpad's coasting after a page turn turns no more pages. Scrolling
    // inside a report element that can still scroll, the panel, or the
    // toolbar keeps its own meaning, and Shift+wheel walks the element tool.
    let wheelTotal = 0;
    let wheelLast = 0;
    let coastUntil = 0;
    listen(document, "wheel", (event) => {
      if (!(event instanceof WheelEvent) || !presentation || !shell) return;
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.deltaY === 0) return;
      const path = event.composedPath();
      if (path.includes(shell.panel) || path.includes(shell.toolbar) || path.includes(shell.keys)) {
        return;
      }
      const delta =
        event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? event.deltaY : event.deltaY * 40;
      if (canScroll(path, delta)) return;
      const now = event.timeStamp;
      if (now < coastUntil) {
        coastUntil = now + 180;
        return;
      }
      if (now - wheelLast > 240 || Math.sign(delta) !== Math.sign(wheelTotal)) wheelTotal = 0;
      wheelLast = now;
      wheelTotal += delta;
      if (Math.abs(wheelTotal) < 40) return;
      go(wheelTotal > 0 ? 1 : -1);
      wheelTotal = 0;
      coastUntil = now + 180;
    });

    const fromToolbar = ui.shadow.activeElement === ui.presentButton;
    renderToolbar();
    show(index);
    if (fromToolbar) presentation.exitButton.focus();
    wake();
    if (!hintShown) {
      hintShown = true;
      showToast("J, K, the arrow keys, or the wheel turn pages. ? lists every key.", 3600);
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
    // The viewer's own controls in their order: pins, panel, menu, toolbar.
    const toolbarControls = focusables(shell.ui);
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

  /** Whether a report element on the wheel's path can still scroll that way. */
  function canScroll(path: EventTarget[], delta: number): boolean {
    for (const target of path) {
      if (!(target instanceof Element) || target === document.documentElement) break;
      if (target === document.body) break;
      if (target.scrollHeight <= target.clientHeight + 1) continue;
      if (!/auto|scroll/.test(getComputedStyle(target).overflowY)) continue;
      if (
        delta < 0
          ? target.scrollTop > 0
          : target.scrollTop + target.clientHeight < target.scrollHeight - 1
      ) {
        return true;
      }
    }
    return false;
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

    if (key === "Escape" && !ui.keys.hidden) {
      event.preventDefault();
      toggleKeys(false);
      return;
    }
    // Esc lets go of a lit note before it exits a presentation.
    if (key === "Escape" && currentNoteId !== null && !tool) {
      event.preventDefault();
      clearCurrentNote();
      return;
    }
    if (event.shiftKey && (key === "j" || key === "k")) {
      event.preventDefault();
      stepNote(key === "j" ? 1 : -1);
      return;
    }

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
      v: () => setTool(null),
      t: () => toggleTool("text"),
      e: () => toggleTool("element"),
      j: () => turnPage(1),
      k: () => turnPage(-1),
      b: toggleNotes,
      "?": () => toggleKeys(),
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
