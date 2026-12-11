# Viewer In-File Save

## Outcome

Ctrl+S in presentation mode writes the reader's notes into the HTML file
itself, so one file carries the report and its notes, and coding agents can
read the notes from that file without a browser.

## Current state

- Accepted in [D7](../docs/decisions/0007-built-in-presentation-viewer.md) as
  the second stage of the viewer.
- Builds on the [presentation viewer](presentation-viewer.md), which
  delivers notes, browser-storage autosave, clipboard copy, and JSON download;
  the notes format is defined in
  [`docs/PROTOCOL.md`](../docs/PROTOCOL.md#notes-format-v1).
- No implementation yet.

## Decisions

- Save path: Ctrl+S asks the reader for the file once per session through
  Chrome's File System Access picker with read-write access. The viewer reads
  the file's own text from that handle, replaces or inserts the notes block,
  and writes the result back. It does not serialize the live DOM, whose output
  would not reproduce the original bytes, and the document does not carry a
  second copy of its own source.
- Wrong-file guard: the save refuses a picked file whose document ID differs
  from the open document.
- File format: one `<script type="application/json">` block with a documented
  ID, holding the notes format v1 object defined in `docs/PROTOCOL.md`.
- Rebuild: `unslide build` replaces the HTML and does not carry embedded notes
  forward. Notes in browser storage re-attach by document and page ID. The
  save confirmation and `README.md` say so.
- Agent access: `unslide notes <report>` prints the embedded notes, so agents
  do not parse a large HTML file with inlined assets.
- Without the file API, notes remain in browser storage, clipboard copy, and
  JSON download.

## Scope

1. Spike the read-write handle round trip in Chrome on a `file://` report.
2. In-file save with the wrong-file guard.
3. Restore embedded notes on load and resolve embedded versus browser-stored
   notes.
4. Define the embedded block in `docs/PROTOCOL.md` and make protocol validation
   tolerate it.
5. `unslide notes <report>`.
6. Document the save and rebuild behavior in `README.md`.

## Validation

- `pnpm run check` and `pnpm test`.
- Tests: saved HTML differs from the original only in the notes block; notes
  round-trip through save and reload; a file with a different document ID is
  refused; capture and PDF export of a saved file match the original;
  `unslide notes` prints every embedded note in page order.
- `pnpm run validate`.
- Manual check in Chrome on a `file://` report: annotate, save, reopen, send
  the file to another machine and reopen.

## Open questions

- Whether this plan is still needed once JSON download is in use. Start it
  only after the first viewer has been used in real meetings and a single
  portable file is still wanted.
- Resolution rule when embedded and browser-stored notes differ: newest
  timestamp per note, or ask the reader.

## Next action

Wait for the presentation viewer to be used in real meetings and for that use
to confirm the need.
