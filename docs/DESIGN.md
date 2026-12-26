# Product Design

This document defines the authoring experience and ownership model. The
[artifact protocol](PROTOCOL.md) owns browser-consumption requirements, the
[support contract](SUPPORT.md) owns verified delivery limits, and
[Repository Workflow](WORKFLOW.md) owns commands.

## Authoring Experience

An author or coding agent should be able to:

1. Prepare display-ready values in ordinary code.
2. Compose explicit pages with arbitrary HTML and CSS.
3. Mark those pages without adopting a prescribed element or page component.
4. Build one standalone HTML artifact.
5. Inspect the actual browser-rendered pages.
6. Export the same HTML through the supported browser when PDF is needed.
7. Inspect the actual PDF pages and revise source until both targets are right.

The author decides every visual property. Unslide makes the lifecycle
predictable.

The accepted consumer workflow adds focused or complete `review` as a
composition of these same steps. It records exact artifact evidence but does
not judge the report. See the [CLI command contract](COMMANDS.md),
[result and manifest contract](RESULTS.md), and
[React authoring contract](AUTHORING.md).

The packaged [authoring guide](GUIDE.md) teaches the workflow through editable
business-report source. It keeps the page manifest, repeated page families,
numbering, contents, assets, fit debugging, and visual acceptance inside the
report while the [CLI workflow reference](CLI.md) explains lifecycle freshness.

## Vocabulary

| Term                | Meaning                                                                                          |
| ------------------- | ------------------------------------------------------------------------------------------------ |
| Report              | User-owned source and data that produce a complete ordered document                              |
| Page                | An explicitly composed capturable region and, for supported PDF export, one printed sheet        |
| Page marker         | A nonvisual protocol attribute that gives a page a stable unique identity and observable order   |
| Repeated material   | Any report-owned structure reused across pages, such as a label, logo, or number                 |
| HTML artifact       | The canonical standalone delivery output                                                         |
| PDF artifact        | A delivery output printed from canonical HTML, not a second renderer                             |
| Inspection artifact | A disposable image rendered from the HTML or PDF target being judged                             |
| Recipe              | Optional editable visual source; never a runtime requirement                                     |
| Viewer              | Optional report-placed component that presents pages one at a time on screen                     |
| Annotation          | A typed note a reader attaches to a page, text, or element in the viewer, kept as nonvisual JSON |

These terms describe behavior, not required React components, classes, or DOM
structure.

## Ownership

### Caller

The caller owns business calculations, domain models, provenance, conclusions,
and values prepared for display. Unslide does not introduce an expression
language or universal report schema.

### Report source

Report source owns:

- the complete document tree and semantics;
- explicit page sequence and conditional pages;
- dimensions, orientation, margins, padding, and overflow behavior;
- screen and print layout;
- fonts, assets, colors, typography, and design tokens; and
- repeated material, numbering, or their absence.

Normal code may reuse report-local components or split content manually.
Unslide does not measure remaining space or redistribute content.

### Unslide

Unslide owns compilation, standalone serialization, protocol validation,
isolated Chromium operation, capture, PDF export, target-native inspection, and
safe artifact publication.

The renderer injects no document shell, reset, stylesheet, page frame,
geometry, chrome, or typography. Validation may report observable contract
failures but never restyles or repairs a report.

## Artifact Boundary

The HTML protocol stays smaller than any authoring implementation. It defines
version metadata, ordered unique page markers, and bounded readiness for the
document, fonts, and images. Protocol v1 supports static visual resources, not
animations or delayed client rendering, and has no author-controlled
asynchronous readiness signal. See [HTML Artifact Protocol v1](PROTOCOL.md)
for the normative contract.

React is the first supported source implementation because the proof reports
establish typed TSX and static server rendering. A generalized renderer seam
remains deferred until a second real implementation reveals what varies.

## Project Configuration

Configuration tells tooling where report source and derived artifacts live.
The [JSON Schema](../schema/unslide.schema.json) is the field-level source of
truth. Geometry, fonts, margins, colors, chrome, and all other visual choices
remain in source.

Conventional artifact paths may be derived from the report name, while source
stays explicit and existing overrides stay authoritative. Source absence is
observable report state rather than a reason to block unrelated artifact work.
Configuration still contains no freshness or visual policy.

## HTML and PDF Inspection

HTML capture loads canonical HTML in isolated Chromium, waits for protocol
readiness, and writes one image per marked element. It works across unrelated
DOM structures and geometries and uses no personal browser state.

PDF export applies report-owned print CSS. A report must provide one active,
unqualified base `@page` size using a supported named size or positive
absolute dimensions. Export rejects missing, non-concrete, or ambiguous sizing
instead of accepting Chromium's implicit Letter fallback. Export waits again
after print media activates so print-only static resources are ready. Exact
print color adjustment remains an authored CSS choice.

For supported export, one marked HTML page must produce one PDF page and all
pages in a PDF share one geometry. The produced PDF is validated before
publication for structural delivery invariants, not generic visual fidelity.
It is then rasterized directly for inspection; every PDF-native page image is
required evidence, and HTML screenshots are not PDF evidence.

Tagged output and outlines are useful defaults, not claims of PDF/UA or WCAG
conformance. Exact environment, semantics, accessibility limits, repeatability,
and deferred PDF features belong to the [support contract](SUPPORT.md).

## Presentation Viewer

A report may place the packaged viewer component in its document, and
scaffolds include it by default. The viewer stays dormant until the reader's
first input or its URL fragment, then shows a toolbar over the scrolling
document. From there the reader opens presentation mode, which shows one
marked page at a time scaled to the screen and navigates by keyboard. In
either mode the reader places, edits, and deletes typed notes: at a point, on
text they select, or on a report element that a picking tool detects and
names as the pointer moves, following the live mode of
[impeccable](https://impeccable.style/). A note on text or an element
highlights or outlines it and finds it again after a rebuild that keeps it;
any other note, and one whose target is gone, is a numbered pin at its point.
The notes themselves are listed in a panel beside the page, like the comments
pane of a slide editor, so note text no longer sits on the page. Each note also records a text snippet
from what it is on. Notes autosave in browser storage under a report-supplied
document ID and the page ID, so they survive a rebuild that keeps both IDs.
Changing the document ID detaches existing notes; notes of a renamed or removed
page are kept as unmatched. The reader copies all notes to the clipboard as
plain text grouped by page, or downloads them as machine-readable JSON.
An explicit save writes the notes into the HTML file, so one file carries the
report and its notes; a rebuild produces a file without them.

The viewer never restyles report pages outside presentation mode, and report
styles do not reach the viewer's shadow root; note highlights, outlines, and pins
are drawn in that shadow root over the page, never in report markup. While
presenting it transforms only the current page, which requires page ancestors
without transforms, overflow clipping, or stacking contexts. Viewer UI and notes are screen-only,
so capture and PDF export are the same with or without it. The
[artifact protocol](PROTOCOL.md#presentation-viewer) owns the fragment,
layout constraint, and notes format;
[D7](decisions/0007-built-in-presentation-viewer.md) records the decision.

## Recipes and Continuing Scope

Scaffolding may create removable report source and styling. A managed recipe
registry remains deferred until repeated adoption proves that one-time source
is insufficient; any future design must preserve user ownership, modification
safety, and an explicit conflict path.

Automatic pagination, fit repair, visual editing, presentation behavior
beyond the optional viewer, business calculations, mandatory design systems, and speculative adapters
remain outside the product boundary. [D3](decisions/0003-headless-artifact-protocol.md)
records the rationale, and the
[product scope](../PRODUCT.md#deferred-capability-gates) owns the evidence
gates.
