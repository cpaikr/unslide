# HTML Artifact Protocol v1

Protocol v1 is the nonvisual contract between an HTML report and Unslide's
browser tooling. It is independent of React and prescribes no page element,
geometry, or visual foundation.

## Version

New artifacts declare this metadata in the document head:

```html
<meta name="unslide-protocol" content="1" />
```

Artifacts created before package version 0.1.0 may omit the metadata and are
treated as v1. An unknown, empty, or duplicate declaration fails with manual
migration guidance. Unslide does not rewrite report source.

## Pages

Every capturable page carries `data-unslide-page="<id>"`:

```html
<article data-unslide-page="summary">...</article>
<figure data-unslide-page="analysis">...</figure>
```

- The ID is nonempty and unique within the document.
- DOM order is page order.
- Any capturable HTML element may carry the marker.
- The marker adds no class, wrapper, styling, geometry, chrome, or numbering.

Validation preserves each page's ID, DOM order, and lowercase tag name. Public
CLI results expose DOM order as one-based `number`; the internal zero-based
`index` remains an implementation detail, not an HTML protocol field. The
versioned result contract is described in
[CLI Result and Review Manifest Contract](RESULTS.md). An artifact with no
marked pages, an empty ID, or a duplicate ID is invalid.

## Static Readiness

Browser loading and protocol validation use bounded waits for document load,
`document.fonts.ready`, and every HTML image to load and decode. Failures
identify the pending or failed resource and, when applicable, its marked page.
PDF export repeats readiness after applying print media and also waits for
tracked requests, so resources activated only for print are covered before
Chromium prints.

Document, font, image-load, and image-decode waits are bounded to five seconds
each. All tracked requests share one five-second window per readiness check.
Protocol v1 supports static visual resources. It does not stabilize animations
or delayed client rendering and has no author-controlled asynchronous readiness
signal; those capabilities remain deferred until real inputs establish their
contracts.

Readiness validation does not inspect CSS, measure overflow, repair content, or
apply visual defaults. It also does not enforce the first-party React writer's
separate standalone-resource rules.

Page selection never narrows validation. A focused capture validates the whole
artifact and only limits which already-validated page is rasterized.

## Presentation Viewer

A report may place the optional viewer from `unslide/react` in `<body>`:

```tsx
<PresentationViewer documentId="0b6f3c8e-5d1a-4c2b-9e7f-3a4b5c6d7e8f" />
```

It renders one inline `<script data-unslide-viewer="<documentId>">`. On a plain load the
script only registers listeners and reads the URL fragment; it adds no element,
style, or attribute, so protocol validation, HTML capture, and PDF export
behave as without it. The viewer does not change the page model above.

### Activation and Fragment

- The viewer starts on the reader's first pointer, touch, wheel, or key input,
  or on a presentation fragment. Only input the browser marks as trusted
  counts; events dispatched from script, including a script scrolling the
  page, leave it dormant. A pointer move counts only once the pointer's
  position changes, since browsers also send moves where the pointer already
  rests, for example on load. Starting appends one shadow-root host to
  `<html>` after `<body>`, so selectors on body children keep matching, and
  shows the toolbar over the scrolling document (document mode).
- Once started, the viewer handles these keys outside form fields and
  without Ctrl, Meta, or Alt, unless a report handler already called
  `preventDefault`: `N`, `V`, `T`, `E`, `J`, `K`, Shift with `J` or `K`, `B`,
  `?`, `C`, and `D` in both modes, `P` in document mode, and Esc, which closes
  the key list, then leaves an active note tool, then lets go of a note lit by
  Shift with `J` or `K`, then exits presentation mode.
  While the element tool points at an element it also takes Enter, Shift with
  Up or Down, and Shift with the wheel. Other keys, including arrows and
  Space, and the plain wheel keep their native scrolling in document mode;
  while presenting, the plain wheel turns pages unless it is over the viewer's
  panel or toolbar or inside a report element that can still scroll.
- Ctrl+S (Cmd+S on macOS) saves notes into the file, also while typing a note.
  In document mode it does so only where the browser offers a file picker;
  elsewhere it stays the browser's own shortcut.
- `P` opens presentation mode at the page most visible on screen.
- `#present` opens it at the first page and `#present=<page-id>` (the
  URI-encoded page ID) at that page; an unknown ID opens the first page.
- While presenting, the viewer replaces the fragment with
  `#present=<page-id>` for the current page through `history.replaceState`, so
  a reload keeps position.
- When the reader exits (Esc with no note tool active, or the exit button),
  the viewer restores the fragment that was present before activation, or
  clears it, and scrolls the last shown page into view.
- When the fragment changes to one that is not a presentation fragment, for
  example through an in-report link or Back, the viewer exits, keeps the new
  fragment, and scrolls to its target, so ordinary in-report links work.
- `beforeprint` leaves presentation mode. Viewer UI and notes are also
  `display: none` in print media.

### Layout Constraint

While presenting, pages stay where the report put them. The viewer sets inline
`overflow: hidden` on `<html>`, covers the viewport with its own backdrop, and
gives only the current page important inline declarations: `transform` (a
translation and uniform scale from its rendered box to a centered fit),
`translate`, `rotate`, and `scale` set to `none`, `transform-origin`, a
`z-index` above the backdrop, and `position: relative` when the page is
otherwise statically positioned. Report rules on the page itself, including
`!important` ones, therefore cannot move it off the viewer's fit. Leaving
restores each changed `style` attribute exactly. Viewer UI and notes live in a
shadow root, not in pages. Focus that reaches a page behind the backdrop moves
on to the current page or the viewer toolbar; the viewer adds no attributes to
report content.

This works only when no ancestor of a marked page:

- is transformed (`transform`, `translate`, `rotate`, `scale`, or
  `perspective`);
- clips overflow (any `overflow` other than `visible`; `<html>` and `<body>`
  are exempt); or
- creates a stacking context, for example through `z-index` on a positioned or
  flex or grid item, `opacity` below 1, `filter`, `isolation: isolate`,
  `contain`, or `will-change` naming such a property.

On entering presentation mode the viewer names every such ancestor in one
`console.warn`; affected pages may be hidden, clipped, or misplaced while
presenting. A statically positioned page also becomes the containing block of
its absolutely positioned descendants while it is shown.

### Notes Format v1

Browser storage, the downloaded file, and the [embedded notes
block](#embedded-notes-block) hold the same JSON object:

```json
{
  "format": "unslide-notes",
  "version": 1,
  "documentId": "0b6f3c8e-5d1a-4c2b-9e7f-3a4b5c6d7e8f",
  "pageOrder": ["cover", "signals", "regions"],
  "pages": {
    "signals": [
      {
        "id": "68edd85d-cb38-407c-9a17-706793376806",
        "text": "Check this against the plan.",
        "x": 0.31,
        "y": 0.35,
        "anchor": "Net revenue",
        "createdAt": "2026-12-11T09:30:00.000Z",
        "updatedAt": "2026-12-11T09:31:12.000Z"
      }
    ]
  }
}
```

| Field        | Meaning                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------ |
| `format`     | Always `"unslide-notes"`                                                                                     |
| `version`    | Format version; this section defines `1`                                                                     |
| `documentId` | The `documentId` the report passed to the viewer                                                             |
| `pageOrder`  | The document's page IDs in DOM order when the object was written                                             |
| `pages`      | Notes keyed by page ID; key order carries no meaning, so order pages by `pageOrder`                          |
| `deleted`    | Optional. ISO 8601 UTC deletion times keyed by note ID, so an older copy does not bring a note back          |
| `id`         | Note identifier, unique within the object                                                                    |
| `text`       | Nonempty, trimmed note text; may contain line breaks                                                         |
| `x`, `y`     | Placement point as fractions (0 to 1) of the page box, from its top-left corner                              |
| `anchor`     | Whitespace-normalized text of the report element at the placement point, at most 80 characters; may be empty |
| `target`     | Optional. The text or element the note is about; see [Note Targets](#note-targets)                           |
| `createdAt`  | ISO 8601 UTC creation time                                                                                   |
| `updatedAt`  | ISO 8601 UTC time of the last text change                                                                    |

A reader of this format should tolerate a stored note whose `createdAt` or
`updatedAt` is missing or not an ISO 8601 UTC time: the viewer keeps such a
note and substitutes its other timestamp, or 1970-01-01 when neither is valid,
so everything it writes or exports carries valid timestamps. The substituted
time then counts like any other when copies are combined. A note whose deletion
time in `deleted` is at or after its `updatedAt` is deleted.

#### Note Targets

A note made on selected text or on a report element records what it is about:

```json
{ "kind": "text", "quote": "revenue grew", "prefix": "Summary Net ", "suffix": " in every region." }
{ "kind": "element", "selector": ":scope > div:nth-child(3) > div:nth-child(1)" }
```

- A text target's `quote` is the selected visible text of one page, not
  blank, with whitespace runs collapsed to single spaces and a line break or a
  boundary of any box that is not plain inline read as a space. Text in
  `display: none` subtrees is left out. `prefix` and `suffix` hold up to 32
  characters of the page text, collapsed the same way, before and after it.
  The viewer finds the quote again in the page's text and, of several
  occurrences, picks the one whose surroundings match the most context, or of
  equally good ones the one closest to the note's point.
- An element target's `selector` is a path of `:scope > tag:nth-child(n)`
  steps from the page element to the target element, which the viewer
  resolves with `querySelector` on the page. When the element found there has
  text that no longer reads as the note's `anchor`, a rebuild has put another
  element at that path, and the note stays at its point.
- `x` and `y` remain required. They place a note without a target, and one
  whose target no longer resolves after a rebuild, and they let a reader that does not know `target`
  keep the note at a point; such a reader drops `target` when it rewrites the
  note.
- A `target` of any other shape is not read completely: the note is kept
  without it, the viewer does not save over a file block holding one, and
  `unslide notes` reports it as an ignored entry.

Each page's notes are listed in reading order: top to bottom, then left to
right. A page ID in `pages` but not in `pageOrder` is unmatched: the page was
removed or renamed since the note was written. The viewer keeps unmatched notes
and exports them after the document's pages.

The viewer stores the object in `localStorage` under
`unslide:notes:<documentId>`. Notes therefore re-attach after a rebuild that
keeps the document ID and page IDs. Every save re-reads the stored object and
merges only this tab's changes into it, by note `id` and newest time, so notes another tab added or deleted for the same document ID
survive. A started viewer also adopts another tab's saves when they arrive;
while a note is being edited, only the redraw waits until editing ends. Two
tabs saving in the same instant can still overwrite one another, since
browser storage offers no lock.

An unreadable stored value is ignored with a console warning and replaced on
the next save. A stored object with another `version` is left unchanged: the
check happens on every save, and changes are then kept in the tab, where Copy
and Download still include them, and saved once the stored object is removed or
readable again. When storage is unavailable, notes last only until the page is
closed or reloaded.

### Embedded Notes Block

Ctrl+S (Cmd+S on macOS) or the toolbar's save button writes the notes into the
HTML file. The artifact then holds one block, last in `<body>`:

```html
<script type="application/json" id="unslide-notes">{"format":"unslide-notes",…}</script>
```

- The opening tag is exactly as shown, and the ID is reserved for this block.
- The content is the notes format v1 object. Every `<` and non-ASCII character
  is a JSON `\u` escape, so the block ends at the first `</script>` and reads
  the same in any ASCII-compatible file encoding.
- The block is optional and inert: validation, capture, and PDF export treat an
  artifact the same with or without it.

Saving uses the browser's file picker, which the reader answers once per page
load. The viewer edits the chosen file's own bytes and changes nothing outside
the block. It leaves the file unchanged when the file's viewer script names
another document ID, when the file already holds a notes block the viewer
cannot read completely, or when the reader declines write access. Where the browser has
no file picker, notes stay in browser storage, copy, and download.

The viewer also stops when the file changed while it was saving, such as by a
rebuild. The browser offers no lock against other programs, so a change in the
instant before the save completes can still be overwritten; rebuild again if
that happens.

Starting the viewer combines the embedded notes with browser storage, and
saving also combines notes added to the file since it was opened. For each note
ID the copy with the newest `updatedAt` wins, and a deletion wins over any copy
not updated after it. Times come from each machine's clock. When two people
change the same note without seeing each other's copy and one clock runs ahead,
the earlier change can win without notice. `unslide build` writes a new file without the block;
notes saved or edited in this browser return from its storage.

`unslide notes` prints the block's notes without a browser.

## Public Surface

The public contract is this HTML shape, the viewer fragment, the notes format,
and the embedded notes block. Validation, browser loading, capture, and the viewer's internals remain
packaged implementation details; there is no public Playwright or validator
API.
