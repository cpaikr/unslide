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
own document. The viewer is a self-contained browser script; because the React
authoring module serializes static markup and nothing hydrates, the packaged
React component is only a wrapper that emits that script. Scaffolded reports
include it by default; a report may remove it. The renderer still injects
nothing, so D3's ownership boundary holds: the report chooses to carry the
viewer.

The viewer:

- is inactive until the reader presses a key or opens the presentation URL
  fragment, so a plain load opens the document and
  behaves exactly as before;
- finds pages through `data-unslide-page` in DOM order and shows one at a time,
  scaled to fit the viewport from the page's own rendered box, without changing
  report CSS or geometry;
- uses keyboard navigation (next, previous, first, last, fullscreen, exit) on
  one screen; no presenter window;
- lets the reader place, edit, and delete typed text notes on the current
  page, each recording a text snippet from the element under it so a note says
  what it refers to;
- autosaves notes in browser storage keyed by a stable document ID that the
  report supplies and by page ID, so notes re-attach after a rebuild;
- keeps notes in one versioned, machine-readable JSON format keyed by page ID;
  and
- copies all notes to the clipboard as plain text grouped by page, or downloads
  them as a JSON file, for pasting into email, chat, or an agent prompt.

Delivery has two stages. The first ships everything above. The second writes
notes into the HTML file itself on explicit save (Ctrl+S): the reader grants
read-write access to the file, and the viewer replaces only the embedded notes
block in the file's own text. The second stage was to wait until the first had
been used in real meetings and a single portable file was still wanted; on
2026-12-14 the user chose to build it without waiting.

Amendment, 2026-12-17: after using both stages, the user asked to note
specific text or elements and to take notes without presenting. The viewer now
starts on the reader's first trusted input, not only on `P`, and shows its
toolbar over the scrolling document. Notes may carry a target: text the reader
selects, or an element that a picking tool detects under the pointer in the
manner of impeccable's live mode. Targets are an optional field of notes
format v1 beside the required point, so an older reader keeps such notes at
their point. Capture and export send no input, so they still never start the
viewer. [Viewer note targets](../../plans/viewer-note-targets.md) holds the
detailed decisions. After a first manual check the same day, notes moved from
the page into a side panel, with numbered pins on the page for notes without
a target, and the plan's revision section records the keys and tools that
came with it.

Starting on any input was chosen over a separate key for document mode: a
reader who opens the file expects the toolbar without learning a key first,
and capture's lack of input keeps D3's boundary for artifacts. Keeping the
target beside the point, rather than replacing it, keeps the format at
version 1 and gives every note a place when its target is gone.

Copies of the notes in the file and in browser storage combine by note ID: the
newest update wins, and recorded deletion times keep an older copy from
bringing a note back. Asking the reader to resolve differences was rejected
because it would interrupt a meeting for a choice the timestamps usually
settle. They come from each machine's clock, so when two people change the same
note separately and one clock runs ahead, the earlier change can win without
notice. That limit is accepted.

Viewer UI and notes are screen-only. They never appear in print media, so PDF
export and HTML capture are unchanged whether or not the viewer is present.

## Consequences

Benefits:

- One file serves review, presentation, and meeting notes.
- Notes reach agents as text or JSON with enough context to act on, and after
  the second stage from the HTML file without browser access.
- Notes in browser storage survive a rebuild that keeps document and page IDs.
- Capture, export, and the protocol's page model are unaffected.

Costs:

- Unslide now ships client-side behavior and screen UI, which it previously
  avoided entirely. The viewer's own styling must stay isolated from report
  styles in both directions, and the package build must produce a browser
  script.
- Showing one page without restyling the report may require a report to meet a
  layout constraint, which the protocol must then state.
- Saving into the file depends on Chrome's file access API; the first save in a
  session asks the reader to choose the file. Other browsers keep notes in
  browser storage and export them by copy or download.
- A rebuild replaces the HTML file and drops notes embedded in it. Only browser
  storage and exported notes outlive a rebuild.
- The artifact gains an optional notes block that the protocol must define and
  validation must tolerate.

## Rejected Alternatives

- Runtime injection into every artifact. Simpler adoption, but breaks D3's rule
  that the renderer injects nothing and removes the report's choice.
- A separate viewer page that loads the report. Keeps artifacts pure but adds a
  second file and an extra step at meeting time.
- Wrapping reveal.js, Marp, or Shower. Each imposes its own DOM and scaling.
- Freehand pen, highlighter, or laser pointer in the first version. Not
  requested; typed notes cover the need.
- Notes that disappear on close. The user wants notes kept without effort.
- Saving by serializing the live document, or by carrying the original source
  text inside the document. The first does not reproduce the original bytes;
  the second doubles a file that already inlines its assets.
- Carrying embedded notes forward in `unslide build`. A build would then depend
  on its previous output.
- A document identity derived from the build, the file path, or the report
  name. The first changes on every build; the second collides between copies;
  the third collides between independently scaffolded reports with the same
  name.

## Revisit When

Revisit freehand drawing or audio recording when a real meeting need asks for
it; audio is a named future interest. Drop the in-file save stage if JSON
download proves sufficient in meeting use. Revisit the save mechanism if notes
must survive outside Chrome or be merged from several readers.
