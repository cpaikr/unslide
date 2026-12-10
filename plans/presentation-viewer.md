# Built-in Presentation Viewer

## Outcome

A report opened in Chrome can switch into a one-page-at-a-time presentation
mode with keyboard navigation, and the reader can leave typed notes on pages
that persist in the browser automatically and in the HTML file on save, in a
form coding agents can read. Print, capture, and PDF output are unchanged.

## Current state

- Scope accepted in [D7](../docs/decisions/0007-built-in-presentation-viewer.md);
  `PRODUCT.md`, `docs/DESIGN.md`, and `ARCHITECTURE.md` reflect it.
- Prior-art survey: no existing viewer accepts arbitrary marked pages without
  imposing its own DOM and scaling. Marp CLI's bespoke template is the
  reference for key map and fullscreen behavior.
- No implementation yet.

## Decisions

- Delivery: a packaged React component that report source places in its
  document, exported from the public React entry. The renderer injects
  nothing. `unslide init` scaffolds include it; the proof reports adopt it.
- Activation: inactive on load. A key (`P`) or URL fragment enters
  presentation mode; `Esc` returns to the normal page stack.
- Navigation: next on Right, Down, PageDown, Space; previous on Left, Up,
  PageUp; Home and End for first and last; `F` toggles fullscreen. One screen;
  no presenter window or overview in this version.
- Scaling: compute a uniform transform from the current page's rendered box to
  the viewport. Never change report CSS or page geometry.
- Annotations: typed text notes only. Place by double-click (or a key) on the
  current page, edit inline, drag to move, delete. Positions are stored
  relative to the page box so they survive different screen sizes.
- Persistence: autosave to `localStorage` keyed by document identity and page
  ID. Ctrl+S in presentation mode writes the HTML file with notes embedded,
  using Chrome's File System Access save picker (asks once per session).
  Without that API, notes remain in browser storage only.
- Copy: one viewer button (and a key) copies every note to the clipboard as
  plain text, ordered by page in DOM order, each group headed by page number
  and ID, with brief confirmation. Uses the async Clipboard API with a
  fallback for `file://` pages where it is unavailable.
- Design: use the impeccable skill for the viewer's UI design and polish.
- File format: one `<script type="application/json">` block with a documented
  ID, holding a versioned object of notes keyed by page ID (text, position,
  timestamps). Agents read it directly from the file.
- Isolation: viewer UI lives in a shadow root or equivalent so report styles
  and viewer styles cannot affect each other. Viewer UI and notes are hidden in
  print media.

## Scope

1. Viewer component with activation, single-page display, fit scaling,
   keyboard navigation, and fullscreen.
2. Text annotations: create, edit, move, delete, per page; copy all notes to
   the clipboard.
3. Browser-storage autosave and in-file save, including restoring embedded
   notes on load and resolving embedded versus browser-stored notes.
4. Define the annotations block in `docs/PROTOCOL.md` and make protocol
   validation tolerate it.
5. Adopt the viewer in the `init` scaffold and both proof reports.
6. Document reader keys and the save behavior in `README.md`.

Out of scope: freehand drawing, laser pointer, presenter window, audio
recording, annotations in PDF.

## Validation

- `pnpm run check` and `pnpm test`.
- Tests: viewer inactive on load; HTML capture and PDF export of a report with
  the viewer match one without it; key navigation reaches every marked page in
  DOM order; notes round-trip through save and reload; copied text lists every note
  in page order; saved HTML differs from
  the original only in the annotations block; print media hides viewer and
  notes.
- `pnpm run validate`, then inspect every regenerated HTML and PDF page image
  of the proof reports.
- Manual check in Chrome on a `file://` report: present, navigate, annotate,
  copy, save, reopen.

## Open questions

- How the in-file save serializes the document without capturing runtime viewer
  state: tear the viewer down before serializing, or keep the original HTML
  text in the document for rewriting. Decide during step 3 with a round-trip
  test.

## Next action

Start scope item 1.
