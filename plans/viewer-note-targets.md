# Viewer Note Targets and Document Mode

## Outcome

A reader attaches a note to the exact text or element it is about, not only to
a point on the page, and does so while scrolling the normal document as well
as while presenting. The toolbar is available in both modes, so presentation
mode, note tools, and export are one click or key away.

## Current state

- Requested by the user on 2026-12-17 after using the
  [presentation viewer](presentation-viewer.md) and
  [in-file save](viewer-in-file-save.md): drag-select text or point at an
  element (shape) and leave a note on it; switch between a text and an element
  selection mode; element detection like the live mode of
  [impeccable](https://impeccable.style/); notes and the toolbar outside
  presentation mode. This request is the scope decision.
- Before this plan, D7 kept the viewer inactive until the reader pressed `P`
  or opened the presentation fragment, and notes sat at a point with a text
  snippet. D7's 2026-12-17 amendment records the change.

## Decisions

- Document mode: the viewer stays dormant on load and adds its UI on the
  reader's first trusted pointer, key, or touch input, or on the presentation
  fragment. Capture and PDF export send no input, so their output stays the
  same with or without the viewer, and print media still hides all viewer UI.
- Toolbar, document mode: Present (`P`); Add note (`N`), Text notes (`T`),
  Element notes (`E`); Copy (`C`), Download (`D`), Save (Ctrl+S, shown where
  the browser has a file picker); Show or hide notes (`H`). Without a file
  picker, Ctrl+S in document mode stays the browser's own shortcut. Presentation mode keeps page navigation, full screen, and exit,
  and gains the same note tools and visibility toggle. Navigation keys keep
  their native scrolling in document mode.
- Text tool: the reader selects text natively inside one page; releasing a
  selection creates a note on it. `N` with a text selection inside a page does
  the same without the tool, which also gives keyboard selection a path.
- Element tool: a transparent layer takes the pointer, so report links and
  hover styles do not react. Hovering highlights the detected element and
  names it; a click creates a note on it. A click where nothing narrower than
  the page is detected creates a point note there. `Esc` leaves the tool.
- Escape order: leave a note being edited, then the active tool, then
  presentation mode.
- Notes format v1 gains an optional `target` on a note:
  `{"kind":"text","quote","prefix","suffix"}` with whitespace-collapsed text
  and up to 32 characters of context on each side, or
  `{"kind":"element","selector"}` with a `:scope`-relative `:nth-child` path
  from the page. `x` and `y` stay required: they place the note, and a note
  whose target no longer resolves after a rebuild stays there without a
  highlight. The field is additive; an older viewer keeps such a note at its
  point and drops `target` when it rewrites the note.
- A malformed `target` counts as a dropped entry, so in-file save refuses the
  block like any other partly malformed one.
- Rendering: each page with visible notes gets an overlay layer. In document
  mode the layers are positioned in document coordinates so they scroll with
  the report without lag, and are measured again on resize, load, font
  loading, and page size changes. In presentation mode one fixed layer covers
  the fitted page, as now. Text targets are highlighted line by line from the
  range's client rectangles and element targets outlined from their box, both
  relative to the page box, so the same code works under the presentation
  transform. A note sits after the end of its text or at the top-right corner
  of its element.
- The viewer adds nothing to report DOM or styles in either mode; overlays
  live in its shadow root.
- Exports: copied text names the target (`on "quote"` or `on <tag> near
  "anchor"`); the JSON download and `unslide notes` carry `target`.
- Code: target capture, detection, and resolution live in
  `src/unslide/targets.ts` as self-contained functions passed into the viewer
  script like the notes-format functions, so browser tests can call them
  directly.

### Revision after the first manual check

Decided with the user on 2026-12-17 after trying the merged viewer:

- Notes panel: every note lives in a panel on the right, like the comments
  pane of a slide editor, grouped by page in reading order. Each entry carries
  a small icon for its kind (text, element, or point). On the page, text
  targets keep their highlight and element targets their outline, and a note
  without a target shows a numbered pin at its `x`/`y`. Hovering or focusing
  an entry lights its mark; activating an entry scrolls its target into view.
  The panel replaces notes drawn over the page. `H` shows or hides the panel
  together with the marks.
- Presentation mode fits the page into the width left beside the panel. In
  document mode the panel overlays the right edge and follows the page in
  view, since the report owns its layout. At narrow widths the panel is a
  sheet from the bottom.
- Tools: `V` select (no tool), `T` text, `E` element, shown as one segmented
  group of three icon buttons that always shows the current tool; at narrow
  widths it collapses to one button with a menu. `N` stays add note.
- Pages: `J` and `K` go to the next and previous page in both modes; in
  document mode they scroll the next or previous page's top into view.
- Element depth: Shift+wheel walks to the parent or child element in both
  modes, alongside Shift+Up and Shift+Down. The plain wheel keeps scrolling.
- Second check, same day: the panel lists only the notes of the pages in view,
  with how many notes earlier and later pages hold and a button to go there;
  Shift+`J` and Shift+`K` go to the next and previous note; `B` replaces `H`
  (the sidebar key of editors), one key per action; the toolbar stays in
  document mode and, while presenting, fades only when the reader is not
  working (no tool on, no note being edited, no menu open); a hint above the
  toolbar shows the active tool's keys, and `?` lists every key; the plain
  wheel turns pages while presenting; walking down the element tree goes back
  toward the element under the pointer.
- No shadcn: the viewer stays a self-contained script without React at run
  time (D7). The panel and toolbar borrow its visual conventions in the
  viewer's own CSS: neutral surfaces, radius, focus rings, segmented group,
  menu, and bottom sheet.
- The notes format does not change.

## Scope

1. Notes format: `target` parsing, validation, export, and `unslide notes`.
2. Target functions: element detection, element selector, text quote, and
   resolution after a rebuild.
3. Viewer shell that exists in both modes: lazy activation on first input,
   toolbar per mode, keyboard map, and visibility toggle.
4. Overlay rendering of notes and targets in document and presentation mode.
5. Text and element tools.
6. Protocol, D7, design, architecture, support, README, and help text.

## Validation

- `pnpm run check`, `pnpm test`, and both proof reports' render, capture,
  export, and inspect-pdf scripts.
- Tests: capture and PDF are identical with and without the viewer after a
  plain load; the toolbar appears only after input; text and element notes are
  created in both modes, survive reload and a rebuild that keeps the text,
  fall back to their point when the target is gone, and round-trip through
  in-file save and `unslide notes`; element detection prefers the meaningful
  element over wrappers and text runs; report links do not fire in the
  element tool.
- Screenshots of both modes and both tools at desktop and narrow widths.
- Manual check in desktop Chrome on a `file://` report.

## Open questions

None.

## Progress

- Scope items 1 to 6 are implemented on `feat/viewer-note-targets`: notes
  format `target`, `src/unslide/targets.ts`, the viewer shell with a toolbar
  in both modes, overlay layers, the text and element tools, and the protocol,
  D7 amendment, design, architecture, support, README, and scaffold comment.
- Tests: `tests/viewer-targets.test.tsx` covers both tools in both modes, key
  walking, report links under the picker, reload, the fallback to a note's
  point, line breaks in quotes, selection across pages, copy, and download;
  `tests/viewer.test.tsx` and `tests/viewer-save.test.tsx` cover activation on
  trusted input only, Ctrl+S in document mode, and a target through in-file
  save and `unslide notes`.
- An independent review led to these changes: a click after Shift+Up or Down
  attaches to the walked-to element; window scrolling in document mode moves
  only the hover box, and `measure` reads every box before writing; Ctrl+S
  stays the browser's in document mode without a file picker; line breaks and
  non-inline boxes separate words in quotes; only a new note animates; toolbar
  focus survives entering and leaving presentation.
- Accepted as is: another tab's save redraws all shown notes, which costs one
  page-text pass per page with a text note.
- PR review: Linux CI showed Chromium sending a trusted pointer move at the
  resting pointer on load, which woke the viewer during capture. A move now
  counts only once the position changes; a probe in Linux Chromium confirms
  capture leaves the viewer dormant. CodeRabbit's findings led to mounting the
  host after `<body>`, leaving out `display: none` text, rejecting blank
  quotes, breaking quote ties by the saved point, checking an element
  target's text against its anchor, picking straight SVG lines, re-picking on
  scroll, refusing selections across a nested page, letting clicks pass an
  idle toolbar, and leaving full screen when presentation ends mid-request.

- Revision implemented on `feat/viewer-notes-panel`: cards in a panel (a
  bottom sheet below 640 px) replace notes drawn on the page; notes without a
  resolved target are numbered pins at their point; presentation fits the page
  beside the panel; the panel follows the page in view in document mode; the
  Select, Text, and Element group (a menu below 640 px); `V`, `J`, `K`, and
  Shift+wheel. Until the reader shows or hides the panel, it is shown exactly
  when there are notes, so a report without notes opens without it.
  `tests/viewer-targets.test.tsx` covers the panel, pins, its toggle key, `V`, `J`/`K`
  in both modes, Shift+wheel, the narrow menu, and the bottom sheet.

- An independent review of the revision led to these changes: the presented
  page fits against the panel's offsets, which ignore its entering animation;
  presentation's focus guard follows the viewer's own controls in DOM order,
  so Tab reaches the panel; pins renumber after a deletion; deleting a note
  moves focus to its neighbour and closing the panel to its toolbar button;
  a panel the reader did not open closes with the last note; the panel button
  keeps one label with a pressed state; the tool menu takes Home and End and
  closes on resize; notes of an unmatched page get no pin number.

- The second check's changes are on the same branch (PR #34):
  `tests/viewer-targets.test.tsx` covers the panel's pages in view with its
  earlier and later counts, Shift+`J`/`K`, the key list, `B`, the walk toward
  the pointer, wheel paging, and the toolbar's fading rules.

- Document-mode fixes for PR #34: note editors size to their content when
  hidden groups come into view. Revealing a target scrolls horizontally if
  needed and moves the panel to the left if the document cannot scroll far
  enough. `tests/viewer-targets.test.tsx` checks multiline notes, both scroll
  directions, and the fallback without a change to report geometry.

## Outcome of review

The user approved the viewer for merge and release after the desktop Chrome
review step. The viewer work is complete.
