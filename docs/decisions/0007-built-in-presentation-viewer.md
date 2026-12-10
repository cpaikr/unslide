# D7 — Built-in Presentation Viewer with Text Annotations

Date: 2026-12-11

Status: accepted

## Context

Unslide reports are opened in Chrome for meetings. The browser shows the
artifact as a vertically scrolling stack of pages, which works for review but
not for presenting. The primary user wants a PowerPoint-like mode in the same
HTML file: one page at a time, scaled to the screen, keyboard navigation, and
typed notes left on a page during the meeting, without managing a separate
viewer or notes file.

The product boundary excluded presentation controls and slide navigation, and
[D3](0003-headless-artifact-protocol.md) forbids runtime modules from injecting
chrome into artifacts. A prior-art survey found no reusable viewer that accepts
arbitrary marked pages without imposing its own DOM and scaling (reveal.js,
Marp, Shower), so the viewer must be built against protocol page markers.

## Decision

Unslide provides an optional presentation viewer that a report places in its
own document as a packaged React component. Scaffolded reports include it by
default; a report may remove it. The renderer still injects nothing, so D3's
ownership boundary holds: the report chooses to carry the viewer.

The viewer:

- is inactive until the reader presses a key, so the document opens and
  behaves exactly as before;
- finds pages through `data-unslide-page` in DOM order and shows one at a time,
  scaled to fit the viewport from the page's own rendered box, without changing
  report CSS or geometry;
- uses keyboard navigation (next, previous, first, last, fullscreen, exit) on
  one screen; no presenter window;
- lets the reader place, edit, move, and delete typed text notes on the current
  page;
- autosaves notes in browser storage keyed by document and page ID, and writes
  them into the HTML file itself on explicit save (Ctrl+S) through the
  browser's file-save permission;
- stores persisted notes as a nonvisual, machine-readable JSON block keyed by
  page ID, so coding agents and tooling can read them from the file; and
- copies all notes to the clipboard as plain text grouped by page with one
  button, for pasting into email, chat, or an agent prompt.

Viewer UI and notes are screen-only. They never appear in print media, so PDF
export and HTML capture are unchanged whether or not the viewer is present.

## Consequences

Benefits:

- One file serves review, presentation, and meeting notes.
- Notes saved into the HTML are durable, portable, and readable by agents
  without browser access.
- Capture, export, and the protocol's page model are unaffected.

Costs:

- Unslide now ships client-side behavior and screen UI, which it previously
  avoided entirely. The viewer's own styling must stay isolated from report
  styles in both directions.
- Saving into the file depends on Chrome's file-save API; the first save in a
  session asks the reader to choose the file. Other browsers keep notes only in
  browser storage.
- The artifact gains an optional annotations block that the protocol must
  define and validation must tolerate.

## Rejected Alternatives

- Runtime injection into every artifact. Simpler adoption, but breaks D3's rule
  that the renderer injects nothing and removes the report's choice.
- A separate viewer page that loads the report. Keeps artifacts pure but adds a
  second file and an extra step at meeting time.
- Wrapping reveal.js, Marp, or Shower. Each imposes its own DOM and scaling.
- Freehand pen, highlighter, or laser pointer in the first version. Not
  requested; typed notes cover the need.
- Notes that disappear on close. The user wants notes kept without effort.

## Revisit When

Revisit freehand drawing or audio recording when a real meeting need asks for
it; audio is a named future interest. Revisit the save mechanism if notes must
survive outside Chrome or be merged from several readers.
