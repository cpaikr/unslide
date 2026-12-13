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

- Scope accepted in [D7](../docs/decisions/0007-built-in-presentation-viewer.md).
- This plan is complete. Scope items 1 to 8 are merged and shipped in v0.1.2:
  `PresentationViewer` in `unslide/react` (`src/unslide/viewer.ts`), the
  scaffold, both proof reports, and the protocol, reader, and product docs. The
  later `business-report` starter also places the viewer.
- `pnpm run validate` passes on the Linux CI path. Every regenerated HTML and
  PDF page image of both proof reports was inspected.
- The manual check passed in desktop Chrome on Windows against a `file://`
  report: present, navigate, annotate, copy, download, full screen, rebuild,
  and reopen with the note still attached.

## Decisions

- Delivery: the viewer is one self-contained browser script with its styles.
  The React authoring module serializes static markup and nothing hydrates, so
  `PresentationViewer` (one required `documentId` prop) renders only
  `<script data-unslide-viewer>`. The renderer injects nothing. `unslide init`
  scaffolds include it; the proof reports adopt it with literal UUIDs.
- Bundling (settled): no bundler. `viewerClient` is one function with no
  imports or module-scope references; the component emits
  `(fn.toString())(config)` inside a wrapper that defines an identity
  `__name`, because `tsx`/esbuild keepNames inserts `__name(...)` calls into
  function bodies while `tsc` output does not. `</script` and `<!--` are
  escaped. `tsc` already emits `dist/unslide/viewer.js`, which the package
  `files` glob ships; a test renders the script from a fresh `tsc` build in a
  plain Node process and runs both variants in Chromium.
- Document identity: the report passes a stable ID to the viewer. `unslide
  init` generates a random ID (UUID) once and writes it as a literal into the
  scaffolded report source, so it stays stable across rebuilds and differs
  between independently scaffolded reports, including ones with the same name.
  Browser storage is keyed by that ID and page ID, so notes re-attach to their
  pages after a rebuild. A build-generated, path-derived, or name-derived
  identity is rejected: the first changes on every build, the second collides
  between copies, and the third collides between projects that reuse a report
  name.
- Activation: inactive on a plain load; the script only registers listeners
  and reads the fragment. `P` enters at the most visible page; `#present` at
  the first page and `#present=<page-id>` at that page. The fragment tracks the
  current page through `history.replaceState`; leaving restores the prior
  fragment or clears it. `Esc` ends a note edit first, then exits;
  `beforeprint` exits.
- Navigation: next on Right, Down, PageDown, Space; previous on Left, Up,
  PageUp, Shift+Space; Home and End for first and last; `F` toggles
  fullscreen; `N`, `C`, and `D` add a note, copy, and download. Keys are
  ignored with Ctrl, Meta, or Alt held and while focus is in a note or a form
  field. One screen; no presenter window or overview in this version.
- Scaling and isolation (settled by the spike): pages are never reparented and
  their layout boxes never change. While presenting, the viewer locks root
  scrolling, draws an opaque fixed backdrop from its shadow root, and sets on
  the current page only important inline `transform` (translate plus uniform
  scale from its measured box to a centered fit, `transform-origin: 0 0`),
  `translate`, `rotate`, and `scale` set to `none`, a `z-index` above the
  backdrop, and `position: relative` when the page is static. A `focusin`
  guard moves focus that reaches a page behind the backdrop on to the current
  page or the toolbar; report content gets no attributes such as `inert`. The
  backdrop, the page, and the toolbar and notes layer share the root stacking
  context (backdrop, page, UI in that order) because the shadow host is
  `display: contents`. The `style` attribute of the page and of `<html>` is
  saved and restored as a string. Layout reruns on resize, scroll, full-screen
  change, load, and font readiness.
- Layout constraint: a page ancestor must not be transformed, clip overflow, or
  create a stacking context. Activation names offending ancestors in one
  `console.warn`; `docs/PROTOCOL.md` states the constraint. Both proof reports
  meet it.
- Annotations: typed text notes only. Place by double-click (or a key) on the
  current page, edit inline, delete. No drag-to-move in this version; delete
  and place again. Positions are stored relative to the page box so they
  survive different screen sizes.
- Anchor context: at placement, each note records a short text snippet from
  the element under it. Coordinates alone do not tell an agent what a note
  refers to; the snippet does.
- Persistence: autosave to `localStorage` key `unslide:notes:<documentId>`,
  notes keyed by page ID. Every save re-reads storage and applies this tab's
  changes by note ID, so other tabs' additions and deletions survive; only the
  redraw waits while a note is edited. Simultaneous writes from two tabs remain
  a documented race (no locking). Unreadable values are replaced on the next
  save; a stored object of another format version, checked on every save, is
  left unchanged while changes stay in the tab for copy and download, and
  saving resumes once it is removed; blocked storage keeps notes in memory with
  an on-screen warning. Stored notes with missing or malformed timestamps are
  kept with the read time.
- Export: one viewer button (and a key) copies every note to the clipboard as
  plain text, ordered by page in DOM order, each group headed by page number
  and ID, each note with its anchor snippet, with brief confirmation. A second
  action downloads the same notes as a JSON file. Copy uses the async Clipboard
  API with a fallback where it is unavailable.
- Notes format: notes format v1 in `docs/PROTOCOL.md`: `format`, `version`,
  `documentId`, `pageOrder` (DOM order when written, because object key order
  is not reliable for integer-like page IDs), and `pages` keyed by page ID.
  Browser storage and the downloaded file share it, and the in-file save plan
  embeds the same object. Notes of page IDs missing from the document stay
  stored and export as an unmatched group after the document's pages.
- Design: restrained screen chrome that recedes behind arbitrary report
  designs: near-black backdrop, one dark pill toolbar at the bottom that fades
  after a short idle (stays on touch devices), authored stroke SVG icons, system
  UI type, and pale yellow paper notes with an amber focus ring. Designed with
  the impeccable skill.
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

- `pnpm run check` and `pnpm test`. `tests/viewer.test.tsx` runs real
  Chromium against rendered fixtures and covers: inactive plain load with a DOM
  identical to a no-viewer build apart from the script; activation from
  `#present` and `#present=<page-id>`; key navigation through every page in DOM
  order with centered uniform fit and resize relayout; exact restoration of
  page and root `style` attributes on exit; keys typed in a note not
  navigating; notes surviving reload and a rebuild that keeps the IDs, and
  deletion; copied text and downloaded JSON listing every note in page order
  with anchors and an unmatched group; unreadable, newer-version, and blocked
  storage; notes adopted across tabs; saves merging by note ID while another
  tab adds, deletes, or writes a newer format mid-edit, and resuming once that
  value is removed; timestamp repair; report `scale`, `rotate`, `translate`,
  and `!important` rules on the page; focus kept off pages behind the
  backdrop; a tag-shaped document ID; page IDs named like object properties;
  toolbar buttons; in-report fragment links leaving presentation mode; print
  media hiding viewer and notes and `beforeprint` exiting; ASCII-only script
  text; the ancestor warning; identical HTML capture and PDF-native page images with
  and without the viewer; and error-free script execution from `tsx` source and
  a fresh `tsc` build. `tests/cli.test.tsx` covers the scaffolded document ID,
  `unchanged` on re-run, distinct IDs across scaffolds, and conflict on edit;
  `tests/adoption.test.tsx` checks the packed `viewer.js` and builds the
  scaffold in a packed consumer.
- `pnpm run validate`, then inspect every regenerated HTML and PDF page image
  of the proof reports.
- Manual check in Chrome on a `file://` report: present, navigate, annotate,
  copy, download, full screen, rebuild, reopen.

## Spike record

On `file://` copies of both proof reports in Playwright Chromium, at 1440x900
and 390x844: the current page scaled to a centered fit over the backdrop for
the portrait spike pages and the landscape operating-review pages, notes
stayed aligned to the page box, and leaving restored the page stack. The async
Clipboard API succeeded on `file://` after a key press, and downloads from a
Blob URL through a shadow-root anchor produced the JSON file. Chromium can
leave `style=""` after `removeAttribute("style")` on an element whose inline
declaration was changed through CSSOM, so restoration writes the saved string
before removing the attribute.

## Open questions

None for this plan.

## Next action

None. [Viewer in-file save](viewer-in-file-save.md) waits for evidence from real
meetings.
