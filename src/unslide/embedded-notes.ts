import { Effect, FileSystem, Path } from "effect";
import { commandFailure, isMissingFileError } from "./failures.js";
import { findNotesBlock, parseNotes } from "./notes.js";
import type { NotesPage } from "./results.js";

export interface EmbeddedNotes {
  readonly inputPath: string;
  /** Absent when no notes have been saved into the file. */
  readonly documentId?: string;
  readonly pages: NotesPage[];
  readonly dropped: number;
}

/** Reads the notes saved into an HTML artifact, without a browser. */
export const readEmbeddedNotes = Effect.fn("notes.readEmbeddedNotes")(function* (input: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const inputPath = path.resolve(input);
  const html = yield* fs.readFileString(inputPath).pipe(
    Effect.mapError((cause) =>
      commandFailure(cause, {
        command: "notes",
        path: inputPath,
        ...(isMissingFileError(cause) ? { code: "artifact-not-found" as const } : {}),
      }),
    ),
  );
  const block = findNotesBlock(html);
  if (block.json === null) return { inputPath, pages: [], dropped: 0 } satisfies EmbeddedNotes;

  const notes = parseNotes(block.json);
  if (notes.kind !== "notes") {
    return yield* commandFailure(
      new Error("Embedded notes are not readable"),
      { command: "notes", code: "artifact-invalid", path: inputPath },
      notes.kind === "incompatible"
        ? `The embedded notes use notes format version ${notes.version}; this release reads version 1.`
        : "The embedded notes block does not hold notes format v1.",
    );
  }
  // Pages in document order, then notes whose page is no longer in the report.
  const ids = [
    ...notes.pageOrder.filter((id) => notes.pages.has(id)),
    ...[...notes.pages.keys()].filter((id) => !notes.pageOrder.includes(id)),
  ];
  const pages = ids.map((id) => {
    const index = notes.pageOrder.indexOf(id);
    return {
      id,
      ...(index < 0 ? {} : { number: index + 1 }),
      notes: [...(notes.pages.get(id) ?? [])].sort((a, b) => a.y - b.y || a.x - b.x),
    };
  });
  return {
    inputPath,
    documentId: notes.documentId,
    pages,
    dropped: notes.dropped,
  } satisfies EmbeddedNotes;
});
