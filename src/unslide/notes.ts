/**
 * Notes format v1 and the embedded notes block; docs/PROTOCOL.md defines both.
 *
 * `findNotesBlock` and `parseNotes` run in Node for `unslide notes` and are
 * also serialized into the viewer's browser script, so each must stay
 * self-contained: no imports and no references to module scope.
 */

/**
 * What a note is about, beyond its point. `x` and `y` still place the note,
 * so a target that no longer resolves leaves the note where it was.
 */
export type NoteTarget =
  /** Whitespace-collapsed selected text, with up to 32 characters around it. */
  | { kind: "text"; quote: string; prefix: string; suffix: string }
  /** A `:scope > …:nth-child(n)` path from the page element. */
  | { kind: "element"; selector: string };

export interface ViewerNote {
  id: string;
  text: string;
  x: number;
  y: number;
  anchor: string;
  createdAt: string;
  updatedAt: string;
  target?: NoteTarget;
}

export interface ViewerNotesFile {
  format: "unslide-notes";
  version: 1;
  documentId: string;
  pageOrder: string[];
  pages: Record<string, ViewerNote[]>;
  /** Deletion times by note ID; omitted when nothing was deleted. */
  deleted?: Record<string, string>;
}

/** Where the block is, or where it belongs when the file has none. */
export interface NotesBlock {
  /** Offset of the block's first character, or of the place to insert one. */
  readonly start: number;
  /** Offset after the block's last character; equals `start` without a block. */
  readonly end: number;
  /** Text between the tags, or null when the file has no block. */
  readonly json: string | null;
}

export type ParsedNotes =
  | { readonly kind: "unreadable" }
  | { readonly kind: "incompatible"; readonly version: string }
  | {
      readonly kind: "notes";
      readonly documentId: string;
      readonly pageOrder: string[];
      readonly pages: Map<string, ViewerNote[]>;
      readonly deleted: Map<string, string>;
      /** Entries that do not match the format and were left out. */
      readonly dropped: number;
    };

/**
 * Finds the embedded notes block in HTML text, or the end of the body where it
 * belongs. The viewer writes the block with exactly this opening tag. Comments,
 * quoted attributes, and raw-text elements are skipped, since they can mention
 * the same tags. Like a browser, this reads a block that is never closed to the
 * end of the text, so a truncated file does not pass as one without notes.
 */
export function findNotesBlock(html: string): NotesBlock {
  const open = '<script type="application/json" id="unslide-notes">';
  const markup =
    /<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<(\/?)([a-z][^\s/>]*)(?:"[^"]*"|'[^']*'|[^"'>])*>/gi;
  let block: NotesBlock | null = null;
  let bodyEnd = html.length;
  for (let match = markup.exec(html); match; match = markup.exec(html)) {
    const name = match[2]?.toLowerCase();
    if (match[1]) {
      if (name === "body") bodyEnd = match.index;
      continue;
    }
    if (!name || !/^(?:script|style|textarea|title)$/.test(name)) continue;
    // Inline SVG can hold an empty `<title/>` or `<style/>`.
    if (match[0].endsWith("/>")) continue;
    const contentStart = markup.lastIndex;
    const closing = new RegExp(`</${name}(?=[\\s/>])[^>]*>`, "gi");
    closing.lastIndex = contentStart;
    const close = closing.exec(html);
    const end = close ? closing.lastIndex : html.length;
    if (match[0] === open) {
      block = { start: match.index, end, json: html.slice(contentStart, close?.index) };
    }
    markup.lastIndex = end;
  }
  return block ?? { start: bodyEnd, end: bodyEnd, json: null };
}

/**
 * Reads notes format v1. Malformed entries are dropped and counted. A note
 * with a missing or malformed timestamp is kept with its other one, or with a
 * fixed old one. A note deleted at or after its last update is left out. A
 * malformed target is dropped and counted, and the note kept without it.
 */
export function parseNotes(raw: string): ParsedNotes {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: "unreadable" };
  }
  if (typeof parsed !== "object" || parsed === null) return { kind: "unreadable" };
  const file = parsed as Record<string, unknown>;
  if (file.format !== "unslide-notes") return { kind: "unreadable" };
  if (file.version !== 1) {
    return typeof file.version === "number" || typeof file.version === "string"
      ? { kind: "incompatible", version: String(file.version) }
      : { kind: "unreadable" };
  }
  if (
    typeof file.documentId !== "string" ||
    typeof file.pages !== "object" ||
    file.pages === null ||
    Array.isArray(file.pages)
  ) {
    return { kind: "unreadable" };
  }

  const oldest = "1970-01-01T00:00:00.000Z";
  const isTimestamp = (value: unknown): value is string =>
    typeof value === "string" &&
    /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) &&
    !Number.isNaN(Date.parse(value));
  let dropped = 0;
  const deleted = new Map<string, string>();
  if (typeof file.deleted === "object" && file.deleted !== null && !Array.isArray(file.deleted)) {
    for (const [id, time] of Object.entries(file.deleted)) {
      if (isTimestamp(time)) deleted.set(id, time);
      else dropped += 1;
    }
  } else if (file.deleted !== undefined) {
    dropped += 1;
  }
  const pageOrder: string[] = [];
  if (Array.isArray(file.pageOrder)) {
    for (const id of file.pageOrder as unknown[]) {
      if (typeof id === "string") pageOrder.push(id);
      else dropped += 1;
    }
  } else if (file.pageOrder !== undefined) {
    dropped += 1;
  }
  const pages = new Map<string, ViewerNote[]>();
  for (const [pageId, list] of Object.entries(file.pages)) {
    if (!Array.isArray(list)) {
      dropped += 1;
      continue;
    }
    const valid: ViewerNote[] = [];
    for (const entry of list as unknown[]) {
      const note = (typeof entry === "object" && entry !== null ? entry : {}) as Record<
        string,
        unknown
      >;
      if (
        typeof note.id !== "string" ||
        typeof note.text !== "string" ||
        typeof note.x !== "number" ||
        !Number.isFinite(note.x) ||
        typeof note.y !== "number" ||
        !Number.isFinite(note.y)
      ) {
        dropped += 1;
        continue;
      }
      const created = isTimestamp(note.createdAt) ? note.createdAt : undefined;
      const updated = isTimestamp(note.updatedAt) ? note.updatedAt : undefined;
      const updatedAt = updated ?? created ?? oldest;
      const target = note.target as Record<string, unknown> | null | undefined;
      const textTarget =
        typeof target === "object" &&
        target !== null &&
        target.kind === "text" &&
        typeof target.quote === "string" &&
        target.quote.trim() !== "" &&
        typeof target.prefix === "string" &&
        typeof target.suffix === "string";
      const elementTarget =
        typeof target === "object" &&
        target !== null &&
        target.kind === "element" &&
        typeof target.selector === "string" &&
        /^:scope(?: > [a-z][\w-]*:nth-child\(\d+\))+$/i.test(target.selector);
      if (target !== undefined && !textTarget && !elementTarget) dropped += 1;
      const removal = deleted.get(note.id);
      if (removal !== undefined && Date.parse(removal) >= Date.parse(updatedAt)) continue;
      valid.push({
        id: note.id,
        text: note.text,
        x: Math.min(1, Math.max(0, note.x)),
        y: Math.min(1, Math.max(0, note.y)),
        anchor: typeof note.anchor === "string" ? note.anchor : "",
        createdAt: created ?? updated ?? oldest,
        updatedAt,
        ...(textTarget
          ? {
              target: {
                kind: "text" as const,
                quote: target.quote as string,
                prefix: target.prefix as string,
                suffix: target.suffix as string,
              },
            }
          : {}),
        ...(elementTarget
          ? { target: { kind: "element" as const, selector: target.selector as string } }
          : {}),
      });
    }
    if (valid.length > 0) pages.set(pageId, valid);
  }
  return {
    kind: "notes",
    documentId: file.documentId,
    pageOrder,
    pages,
    deleted,
    dropped,
  };
}
