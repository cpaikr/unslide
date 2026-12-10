# Built-in Presentation Viewer

## Outcome

A report opened in Chrome can switch into a one-page-at-a-time presentation
mode with keyboard navigation. The reader can leave typed notes on pages; notes
persist in the browser automatically and leave it as clipboard text or a JSON
file that coding agents can act on. Print, capture, and PDF output are
unchanged.

Saving notes into the HTML file itself is the follow-on plan,
[viewer in-file save](viewer-in-file-save.md).

## Current state

- Scope accepted in [D7](../docs/decisions/0007-built-in-presentation-viewer.md);
  `PRODUCT.md`, `docs/DESIGN.md`, and `ARCHITECTURE.md` reflect it.
- Prior-art survey: no existing viewer accepts arbitrary marked pages without
  imposing its own DOM and scaling. Marp CLI's bespoke template is the
  reference for key map and fullscreen behavior.
- No implementation yet.

## Decisions

- Delivery: the viewer is one self-contained browser script with its styles.
  The React authoring module serializes static markup and nothing hydrates, so
  the packaged component exported from the public React entry is a thin wrapper
  that emits that script inline. The renderer injects nothing. `unslide init`
  scaffolds include it; the proof reports adopt it.
- Document identity: the report passes a stable ID to the viewer. `unslide
  init` generates a random ID (UUID) once and writes it as a literal into the
  scaffolded report source, so it stays stable across rebuilds and differs
  between independently scaffolded reports, including ones with the same name.
  Browser storage is keyed by that ID and page ID, so notes re-attach to their
  pages after a rebuild. A build-generated, path-derived, or name-derived
  identity is rejected: the first changes on every build, the second collides
  between copies, and the third collides between projects that reuse a report
  name.
- Activation: inactive on a plain load. A key (`P`) or URL fragment enters
  presentation mode; `Esc` returns to the normal page stack. The fragment
  tracks the current page so a reload keeps position.
- Navigation: next on Right, Down, PageDown, Space; previous on Left, Up,
  PageUp; Home and End for first and last; `F` toggles fullscreen. Navigation
  and activation keys are ignored while a note is being edited. One screen; no
  presenter window or overview in this version.
- Scaling: compute a uniform transform from the current page's rendered box to
  the viewport. Never change report CSS or page geometry. The mechanism for
  isolating one page from arbitrary report wrappers is settled by the spike in
  scope item 1.
- Annotations: typed text notes only. Place by double-click (or a key) on the
  current page, edit inline, delete. No drag-to-move in this version; delete
  and place again. Positions are stored relative to the page box so they
  survive different screen sizes.
- Anchor context: at placement, each note records a short text snippet from
  the element under it. Coordinates alone do not tell an agent what a note
  refers to; the snippet does.
- Persistence: autosave to `localStorage` under the document and page ID.
- Export: one viewer button (and a key) copies every note to the clipboard as
  plain text, ordered by page in DOM order, each group headed by page number
  and ID, each note with its anchor snippet, with brief confirmation. A second
  action downloads the same notes as a JSON file. Copy uses the async Clipboard
  API with a fallback where it is unavailable.
- Notes format: one versioned JSON object with the document ID and notes keyed
  by page ID (text, position, anchor snippet, timestamps). Browser storage and
  the downloaded file share it, and the in-file save plan embeds the same
  object.
- Design: use the impeccable skill for the viewer's UI design and polish.
- Isolation: viewer UI and notes live in a shadow root or equivalent, outside
  the page elements, so report styles and viewer styles cannot affect each
  other. Viewer UI and notes are hidden in print media.

## Scope

1. Spike, before other work: on a `file://` copy of both proof reports in
   Chrome, prove single-page isolation and fit scaling without editing report
   CSS, and confirm clipboard and download behavior. Record the chosen
   mechanism and any layout constraint a report must meet here.
2. Decide how the viewer script is bundled and inlined by the package build,
   which currently runs `tsc` only.
3. Viewer component with activation, single-page display, fit scaling,
   keyboard navigation, and fullscreen.
4. Text annotations: create, edit, delete, per page, with anchor context and
   browser-storage autosave.
5. Copy all notes to the clipboard and download them as JSON.
6. Define the notes format, and any viewer layout constraint from the spike,
   in `docs/PROTOCOL.md`.
7. Adopt the viewer in the `init` scaffold and both proof reports.
8. Document reader keys and note behavior in `README.md`.

Out of scope: saving notes into the HTML file, drag-to-move, freehand drawing,
laser pointer, presenter window, audio recording, annotations in PDF.

## Validation

- `pnpm run check` and `pnpm test`.
- Tests: viewer inactive on a plain load and active on a load with the
  presentation fragment; HTML capture and PDF export of a report with
  the viewer match one without it; key navigation reaches every marked page in
  DOM order; keys typed into a note do not navigate; notes survive reload, and
  survive a rebuild that keeps the document ID and page IDs; copied text and
  downloaded JSON list every note in page order with its anchor snippet; print
  media hides viewer and notes.
- `pnpm run validate`, then inspect every regenerated HTML and PDF page image
  of the proof reports.
- Manual check in Chrome on a `file://` report: present, navigate, annotate,
  copy, download, rebuild, reopen.

## Open questions

- Which isolation mechanism holds for both proof reports, and what a report
  must avoid for the viewer to work (for example, transformed ancestors of a
  page). Scope item 1 answers this.
- Bundling of the viewer script: a bundler step in `build:package`, or a
  dependency-free script small enough to compile with `tsc` alone. Scope item 2
  answers this.

## Next action

Run the scope item 1 spike.
