/**
 * Built-in presentation viewer, delivered as one inline browser script.
 *
 * `viewerClient` is serialized with `Function.prototype.toString` and runs in
 * the reader's browser, so it must stay self-contained: no imports, no
 * references to module scope, and its styles inside it. Type declarations are
 * erased and may be shared. Nothing here touches the document until the reader
 * activates presentation mode; see docs/PROTOCOL.md for the reader-facing
 * contract and the notes format.
 */

export interface ViewerConfig {
  readonly documentId: string;
}

export interface ViewerNote {
  id: string;
  text: string;
  x: number;
  y: number;
  anchor: string;
  createdAt: string;
  updatedAt: string;
}

export interface ViewerNotesFile {
  format: "unslide-notes";
  version: 1;
  documentId: string;
  pageOrder: string[];
  pages: Record<string, ViewerNote[]>;
}

/**
 * Escapes text placed inside an inline `<script>` so the HTML parser cannot
 * end the element early or enter the script-data escaped state.
 */
export function escapeInlineScript(source: string): string {
  return source.replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\!--");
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
  return asciiOnly(
    escapeInlineScript(
      `(() => {\nconst __name = (target) => target;\n(${viewerClient.toString()})(${JSON.stringify({ documentId: config.documentId })});\n})();`,
    ),
  );
}

export function viewerClient(config: ViewerConfig): void {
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
  // True while the notes in memory may differ from storage (a failed or
  // refused save), so they must not be replaced by a re-read.
  let unsavedNotes = false;
  let reloadPending = false;
  let storageWarned = false;
  // Set when storage holds notes this viewer cannot read but must not destroy.
  let storageReadOnly = false;
  let hintShown = false;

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
    download: '<path d="M12 4v11"/><path d="M7 10.5l5 4.5 5-4.5"/><path d="M5 20h14"/>',
    enterFullscreen:
      '<path d="M4 9V5a1 1 0 0 1 1-1h4M15 4h4a1 1 0 0 1 1 1v4M20 15v4a1 1 0 0 1-1 1h-4M9 20H5a1 1 0 0 1-1-1v-4"/>',
    exitFullscreen:
      '<path d="M9 4v4a1 1 0 0 1-1 1H4M20 9h-4a1 1 0 0 1-1-1V4M15 20v-4a1 1 0 0 1 1-1h4M4 15h4a1 1 0 0 1 1 1v4"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
  };

  // Notes format and storage --------------------------------------------------

  function isNote(value: unknown): value is ViewerNote {
    if (typeof value !== "object" || value === null) return false;
    const note = value as Record<string, unknown>;
    return (
      typeof note.id === "string" &&
      typeof note.text === "string" &&
      typeof note.x === "number" &&
      Number.isFinite(note.x) &&
      typeof note.y === "number" &&
      Number.isFinite(note.y)
    );
  }

  /**
   * Returns stored notes, or null when storage is unavailable so the caller
   * keeps the notes it already holds in memory.
   */
  function readNotes(): Map<string, ViewerNote[]> | null {
    let raw: string | null = null;
    try {
      raw = window.localStorage.getItem(storageKey);
    } catch {
      return null;
    }
    storageReadOnly = false;
    if (raw === null) return new Map();
    let parsed: Partial<ViewerNotesFile> | null = null;
    try {
      parsed = JSON.parse(raw) as Partial<ViewerNotesFile>;
    } catch {
      parsed = null;
    }
    if (parsed?.format === "unslide-notes" && parsed.version !== 1) {
      storageReadOnly = true;
      console.warn(
        `Unslide viewer: stored notes under "${storageKey}" use notes format version ${String(parsed.version)}, which this viewer cannot read; they are left unchanged and new notes are not saved.`,
      );
      return new Map();
    }
    if (
      parsed?.format !== "unslide-notes" ||
      parsed.documentId !== documentId ||
      typeof parsed.pages !== "object" ||
      parsed.pages === null
    ) {
      console.warn(
        `Unslide viewer: stored notes under "${storageKey}" are unreadable and were ignored; they will be replaced when a note is saved.`,
      );
      return new Map();
    }
    const pages = new Map<string, ViewerNote[]>();
    let dropped = 0;
    for (const [pageId, list] of Object.entries(parsed.pages)) {
      if (!Array.isArray(list)) {
        dropped += 1;
        continue;
      }
      const notesOfPage: unknown[] = list;
      dropped += notesOfPage.filter((note) => !isNote(note)).length;
      const valid = notesOfPage.filter(isNote).map((note) => ({
        id: note.id,
        text: note.text,
        x: Math.min(1, Math.max(0, note.x)),
        y: Math.min(1, Math.max(0, note.y)),
        anchor: typeof note.anchor === "string" ? note.anchor : "",
        createdAt: typeof note.createdAt === "string" ? note.createdAt : "",
        updatedAt: typeof note.updatedAt === "string" ? note.updatedAt : "",
      }));
      if (valid.length > 0) pages.set(pageId, valid);
    }
    if (dropped > 0) {
      console.warn(
        `Unslide viewer: ${dropped} stored note entries under "${storageKey}" do not match notes format v1 and were ignored.`,
      );
    }
    return pages;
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

  function notesFile(): ViewerNotesFile {
    const pages = Object.create(null) as Record<string, ViewerNote[]>;
    for (const { pageId } of orderedNoteGroups()) {
      pages[pageId] = savedNotes(pageId).map((note) => ({ ...note, text: note.text.trim() }));
    }
    return {
      format: "unslide-notes",
      version: 1,
      documentId,
      pageOrder: documentPageIds(),
      pages,
    };
  }

  function persist(): void {
    if (storageReadOnly) {
      unsavedNotes = true;
      if (!storageWarned) {
        storageWarned = true;
        showToast(
          "Notes from a newer viewer are stored here, so new notes are not saved. Copy or download them.",
        );
      }
      return;
    }
    try {
      const file = notesFile();
      if (Object.keys(file.pages).length === 0) {
        window.localStorage.removeItem(storageKey);
      } else {
        window.localStorage.setItem(storageKey, JSON.stringify(file));
      }
      unsavedNotes = false;
    } catch {
      unsavedNotes = true;
      if (!storageWarned) {
        storageWarned = true;
        showToast("This browser is not keeping notes. Copy or download them before closing.");
      }
    }
  }

  /** Re-reads storage unless that would discard notes it does not hold. */
  function reloadNotes(): void {
    if (unsavedNotes) return;
    const stored = readNotes();
    if (stored) notes = stored;
  }

  function notesText(): string {
    const lines = [`Notes on "${document.title.trim() || "Untitled report"}"`];
    for (const { pageId, number } of orderedNoteGroups()) {
      lines.push("", number === null ? `Unmatched page (${pageId})` : `Page ${number} (${pageId})`);
      for (const note of savedNotes(pageId)) {
        const [first = "", ...rest] = note.text.trim().split(/\r?\n/);
        const prefix = note.anchor ? `near "${note.anchor}": ` : "";
        lines.push(`- ${prefix}${first}`, ...rest.map((line) => `  ${line}`));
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
    if (
      style.zIndex !== "auto" &&
      (style.position !== "static" || /flex|grid/.test(parentDisplay))
    ) {
      reasons.push(`z-index: ${style.zIndex}`);
    }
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
    if (/transform|opacity|filter|perspective|translate|rotate|scale/.test(style.willChange)) {
      reasons.push(`will-change: ${style.willChange}`);
    }
    if (reasons.length > 0) problems.push(`creates a stacking context (${reasons.join(", ")})`);
    return problems;
  }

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
    // Position first: report offsets on a static page take effect only once it
    // is positioned, and the measurement must include them.
    if (getComputedStyle(page).position === "static")
      page.style.setProperty("position", "relative");
    page.style.setProperty("transform", "none");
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
    page.style.setProperty("z-index", String(zBackdrop + 1));
    page.style.setProperty("transform-origin", "0 0");
    page.style.setProperty(
      "transform",
      `translate(${left - box.left}px, ${top - box.top}px) scale(${scale})`,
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
    const remaining = (notes.get(pageId) ?? []).filter((candidate) => candidate !== note);
    if (remaining.length > 0) notes.set(pageId, remaining);
    else notes.delete(pageId);
    persist();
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
        note.updatedAt = new Date().toISOString();
        autosize(textarea);
        persist();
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
          removeNote(pageId, note);
          element.remove();
        }
        if (reloadPending) {
          reloadPending = false;
          reloadNotes();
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
    reloadNotes();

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
    // Another tab presenting the same report saved notes: adopt them so this
    // tab's next save does not drop them. Wait while a note is being edited.
    listen(window, "storage", (event) => {
      if (!state || !(event instanceof StorageEvent) || event.key !== storageKey) return;
      if (state.shadow.activeElement instanceof HTMLTextAreaElement) {
        reloadPending = true;
        return;
      }
      reloadNotes();
      renderNotes();
    });
    listen(document, "fullscreenchange", () => {
      if (state && !document.fullscreenElement) state.enteredFullscreen = false;
      updateChrome();
      scheduleLayout();
    });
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

    show(index);
    wake();
    if (!hintShown) {
      hintShown = true;
      showToast("Arrow keys move between pages. N adds a note. Esc exits.", 3200);
    }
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
