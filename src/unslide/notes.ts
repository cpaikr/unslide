/**
 * Notes format v1 and the embedded notes block; docs/PROTOCOL.md defines both.
 *
 * `findNotesBlock` and `parseNotes` run in Node for `unslide notes` and are
 * also serialized into the viewer's browser script, so each must stay
 * self-contained: no imports and no references to module scope.
 */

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
  /** Deletion times by note ID; omitted when nothing was deleted. */
  deleted?: Record<string, string>;
}

export interface NotesBlock {
  /** Offset of the block's first character. */
  readonly start: number;
  /** Offset after the block's last character. */
  readonly end: number;
  /** Text between the tags. */
  readonly json: string;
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
 * Finds the embedded notes block in HTML text. The viewer writes the block
 * with exactly this opening tag and puts it last in the body, so the last
 * match is the block.
 */
export function findNotesBlock(html: string): NotesBlock | null {
  const open = '<script type="application/json" id="unslide-notes">';
  const close = "</script>";
  const start = html.lastIndexOf(open);
  if (start < 0) return null;
  const contentStart = start + open.length;
  const contentEnd = html.indexOf(close, contentStart);
  if (contentEnd < 0) return null;
  return {
    start,
    end: contentEnd + close.length,
    json: html.slice(contentStart, contentEnd),
  };
}

/**
 * Reads notes format v1. Malformed entries are dropped and counted. A note
 * with a missing or malformed timestamp is kept with its other one, or with a
 * fixed old one, so it never outranks a real edit or deletion.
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
  if (file.version !== 1) return { kind: "incompatible", version: String(file.version) };
  if (
    typeof file.documentId !== "string" ||
    typeof file.pages !== "object" ||
    file.pages === null
  ) {
    return { kind: "unreadable" };
  }

  const oldest = "1970-01-01T00:00:00.000Z";
  const isTimestamp = (value: unknown): value is string =>
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) &&
    !Number.isNaN(Date.parse(value));
  const pages = new Map<string, ViewerNote[]>();
  let dropped = 0;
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
      valid.push({
        id: note.id,
        text: note.text,
        x: Math.min(1, Math.max(0, note.x)),
        y: Math.min(1, Math.max(0, note.y)),
        anchor: typeof note.anchor === "string" ? note.anchor : "",
        createdAt: created ?? updated ?? oldest,
        updatedAt: updated ?? created ?? oldest,
      });
    }
    if (valid.length > 0) pages.set(pageId, valid);
  }
  const deleted = new Map<string, string>();
  if (typeof file.deleted === "object" && file.deleted !== null) {
    for (const [id, time] of Object.entries(file.deleted)) {
      if (isTimestamp(time)) deleted.set(id, time);
    }
  }
  return {
    kind: "notes",
    documentId: file.documentId,
    pageOrder: Array.isArray(file.pageOrder)
      ? file.pageOrder.filter((id): id is string => typeof id === "string")
      : [],
    pages,
    deleted,
    dropped,
  };
}
