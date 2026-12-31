# Unslide

Unslide builds explicit fixed-page reports from TypeScript, React, HTML, and
CSS. The canonical artifact is standalone HTML; the same HTML can be captured
in Chromium, exported to a structurally validated PDF, and inspected as
target-native page images.

Reports own the complete document, geometry, styling, print rules, and content
fit. Unslide owns only the nonvisual build, validation, capture, and export
lifecycle. It does not paginate, move overflowing content, or prescribe a
design system.

## Install

Unslide is installed per project from a package tarball attached to its
[GitHub Releases](https://github.com/cpaikr/unslide/releases). It is not
published to the npm registry; the registry's 0.1.0 and 0.1.1 are earlier
versions that receive no updates. v0.1.2 is the first release that carries an
`unslide-<version>.tgz` asset; the older v0.1.1 release and v0.1.0 tag have
none and cannot be installed this way.

### Prerequisites

- Node.js 24.15 or newer within Node 24.
- pnpm, configured as below. The verified environment is listed in the
  [delivery contract](docs/SUPPORT.md); other platforms and package managers are
  not claimed.
- `curl` and `shasum` (or `sha256sum`) to check the download.
- Network access to GitHub for the tarball and to the npm registry, which still
  serves Unslide's dependencies.

Configure pnpm in the project before installation:

```yaml
# pnpm-workspace.yaml
engineStrict: true
allowBuilds:
  esbuild: true
  msgpackr-extract: false
```

### Download, verify, and install

Choose a release and set `VERSION` to its number without the `v`. Download the
tarball and `SHA256SUMS` from that release and check the digest:

```sh
VERSION=x.y.z
BASE="https://github.com/cpaikr/unslide/releases/download/v$VERSION"
curl -fsSLO "$BASE/unslide-$VERSION.tgz"
curl -fsSLO "$BASE/SHA256SUMS"
shasum -a 256 -c SHA256SUMS
```

On Linux, `sha256sum -c SHA256SUMS` is equivalent. Stop if the check does not
print `OK`. Then make the project an ES module package, install the React 19 peer
dependencies, add the same release URL as a development dependency with the
authoring types, and install the package-matched browser:

```sh
pnpm pkg set type=module
pnpm add react react-dom
pnpm add -D "$BASE/unslide-$VERSION.tgz" typescript @types/node @types/react
pnpm dlx playwright@1.65.2 install chromium
```

pnpm records the URL and the tarball's integrity in `pnpm-lock.yaml`, so later
installs fail if the published bytes change. The downloaded files can then be
deleted. `npm install --save-dev "$BASE/unslide-$VERSION.tgz"` installs the same
tarball, but release verification covers only pnpm.

### Run and verify

The package installs the `unslide` command into the project's
`node_modules/.bin`; run it with `pnpm exec`, which needs no `PATH` change.
Confirm that the reported version matches the release you selected:

```sh
pnpm exec unslide --version
pnpm exec unslide --help
```

### Upgrade

Read the release notes of the newer version, repeat the download and checksum
steps with its `VERSION`, and run `pnpm add -D` with its URL. Before 1.0, a
minor version may break public contracts and names its migration steps.

## First Report

Initialize a report project:

```sh
pnpm exec unslide init
pnpm exec unslide init --yes
```

The first command is a dry run. The confirmed command creates a source-only
`unslide.json`, `report.tsx`, removable starter `report.css`, and a safe
`.gitignore` when one does not exist. It never overwrites files with different
contents.

Choose the multi-page teaching starter or add a report to an existing project:

```sh
pnpm exec unslide init --starter business-report --yes
pnpm exec unslide add quarterly-review --starter business-report
pnpm exec unslide add quarterly-review --starter business-report --yes
pnpm exec tsc --noEmit -p quarterly-review/tsconfig.json
```

`init` and `add` are dry runs without `--yes`. `add` reports every starter-file
conflict before writing and leaves the existing project unchanged on failure.

Build and inspect the report:

```sh
pnpm exec unslide review report --page-id welcome
pnpm exec unslide review report
pnpm exec unslide review report --pdf
```

`review` rebuilds HTML, validates the complete artifact, captures the requested
scope, and optionally exports and captures the actual PDF. Its manifest records
direct paths and hashes for the completed evidence. It does not establish
visual fidelity: inspect every recorded HTML and PDF-native page image.

Primitive `build`, `inspect`, `capture`, `export`, and `inspect-pdf` commands
remain independently usable. They intentionally do not refresh their upstream
artifacts. The packaged [authoring guide](docs/GUIDE.md) follows the business
starter through realistic source structure and delivery; the compact
[CLI workflow reference](docs/CLI.md) distinguishes primitive, composed,
configured, and standalone-artifact paths.

## Authoring Contract

A report exports a complete React `<html>` document as either a created element
or a synchronous zero-prop component and marks each page with the versioned
[HTML artifact protocol](docs/PROTOCOL.md). Ordinary values and collections
flow into report source without a Unslide data model. `unslide/react` publishes
the `ReportSource` type plus `readTextAsset` and `inlineAsset`; the helpers
accept paths or source-relative `file:` URLs, and binary inlining supports
common image, WOFF, WOFF2, TTF, and OTF formats. Recognized unresolved resource
dependencies are rejected by the first-party writer.

HTML remains independently viewable without React, Node.js, Playwright, or a
server. PDF and inspection images are derived delivery evidence, not parallel
authoring formats.

Protocol v1 supports static visual resources. Animations, delayed client
rendering, and an author-controlled asynchronous readiness signal are not
supported inputs. Print color adjustment is report-owned CSS, and exact color
reproduction across rendering environments is not guaranteed.

The project [JSON Schema](schema/unslide.schema.json) rejects unknown fields.
Each report requires only `source`; conventional HTML, PDF, capture, and
PDF-capture paths are derived by report name unless explicitly overridden.
Configuration loading additionally rejects paths that escape the project root
and overlapping source and output paths. A missing source is report state and
does not block discovery or work on another report. Visual choices do not
belong in configuration.

## Presenting and Notes

**Upgrading from 0.2.0.** Starting with 0.3.0, the viewer activates on the
first reader input, even before you press `P`. In document mode it handles
the shortcuts below, including Ctrl+S (Cmd+S on Mac) where Chrome offers
a file picker. To keep the report passive, remove `PresentationViewer` and
rebuild. To keep using notes, retain the same document and page IDs.
Existing version 1 notes need no conversion.

A report can carry the optional presentation viewer exported by
`unslide/react`. `unslide init` places it with a generated document ID; keep
that ID unchanged, and give independent reports different IDs:

```tsx
<body>
  <main>{/* marked pages */}</main>
  <PresentationViewer documentId="0b6f3c8e-5d1a-4c2b-9e7f-3a4b5c6d7e8f" />
</body>
```

Open the HTML file in Chrome and move the mouse or press a key: a toolbar
appears at the bottom of the window and stays while you scroll the report.
Press `?` or the toolbar's keyboard button for a list of every key. Press `P` to
present, or open the file with `#present` or `#present=<page-id>` appended to
the URL. Presentation mode shows one page at a time, scaled to the window, and
keeps the page in the URL so a reload returns to it.

| Key                  | Action                                                             |
| -------------------- | ------------------------------------------------------------------ |
| `P`                  | Present, starting at the visible page                              |
| `N`                  | Add a note on the selected text, or mid-page                       |
| `V`                  | Select: put the note tools away                                    |
| `T`                  | Text tool: select text to attach a note to it                      |
| `E`                  | Element tool: click a report element to note it                    |
| `J`, `K`             | Next, previous page                                                |
| Shift+`J`, Shift+`K` | Next, previous note                                                |
| `B`                  | Hide or show the notes panel                                       |
| `?`                  | List every key                                                     |
| `C`                  | Copy all notes as text                                             |
| `D`                  | Download all notes as JSON                                         |
| Ctrl+S               | Save all notes in the HTML file                                    |
| Esc                  | Finish editing a note, then leave the tool, then exit presentation |

While presenting:

| Key                           | Action                   |
| ----------------------------- | ------------------------ |
| Right, Down, PageDown, Space  | Next page                |
| Left, Up, PageUp, Shift+Space | Previous page            |
| Home, End                     | First, last page         |
| Mouse wheel                   | Next or previous page    |
| `F`                           | Toggle full screen       |
| Double-click the page         | Add a note at that point |

The toolbar offers the same actions; Select, Text, and Element form one group
that shows which tool is on, and on narrow screens one button with a menu.
With the text tool on, drag over report text within one page and let go: the
text is highlighted and a note opens. With the element tool on, the element
under the pointer is outlined and named; Shift+Up and Shift+Down, or Shift
with the mouse wheel, move to its parent or back toward the element under the
pointer, and a click or Enter attaches a note. While a tool is on, a line above
the toolbar shows what to do and its keys. Report links do not react while the
element tool is on. While presenting, the toolbar fades once the mouse rests,
except while a tool is on or a note is being edited.

Notes are listed in a panel on the right, by page; on narrow screens it is a
sheet along the bottom. The panel lists the notes of the pages on screen, and
says how many notes earlier and later pages hold, with a button to go there.
While presenting, the page fits beside the panel. In the scrolling document
the panel covers the report's right edge. If scrolling cannot uncover a
target behind the panel, the panel moves to the left.

On the page, a note on text highlights it, a note on an element outlines
it, and any other note is a numbered pin. The icon or
number at a card's corner says which. Hover a card to light up what it is
about, click its footer to scroll there, and click a pin to edit its note.
Delete a note with its card's delete button or by clearing its text. Notes
cannot be moved: delete and place again. While a note is being edited, keys
type into it instead of navigating. The panel opens by itself when there are
notes; `B` hides or shows it with every mark and pin. Shift+`J` and Shift+`K`
go from note to note across pages and light up each one.

A note on text or an element is marked there, also after a rebuild that keeps
it; if it is gone, the note becomes a pin where it was. Each note records a short snippet of the report text it is on, so
a copied note such as `- on "Net revenue": check against plan` says what it
refers to. Copy lists notes by page in document order, headed by page number and ID.
Download saves the same notes in the JSON format defined by the
[artifact protocol](docs/PROTOCOL.md#notes-format-v1).

Notes save automatically in the browser's storage for that document ID and
page ID, so they survive reloads and a rebuild that keeps both IDs. Changing
the document ID detaches every note; renaming or removing a page moves its
notes to an "unmatched page" group in copies and downloads. Saved notes stay in
that browser profile and disappear if its site data is cleared; copy or
download them to keep or share them. Several tabs can open the same report:
each save merges by note, so notes added or deleted in another tab survive.

Ctrl+S puts the notes in the HTML file itself, so one file carries the report
and its notes to another reader or machine. The first time, Chrome asks you to
choose the file and allow editing: pick the report you have open. Later saves go
to the same file until you close or reload the page. Edits after a save stay in
browser storage until you press Ctrl+S again. `unslide build` replaces the file
without its saved notes; notes you wrote or saved in this browser reappear from
its storage, so save again to put them in the new file. `unslide notes <name>`
prints the saved notes for a script or coding agent. Browsers without Chrome's
file picker keep copy and download.

Printing, HTML capture, and PDF export never show the viewer or notes. The
viewer needs page ancestors without
transforms, overflow clipping, or stacking contexts; the
[protocol](docs/PROTOCOL.md#layout-constraint) lists the conditions, and the
browser console names any offending element.

## CLI Automation Contract

With no command, `unslide` discovers the nearest `unslide.json` from the
current directory or its parents and lists configured reports. Each report
includes absolute source, HTML, PDF, capture, PDF-capture, and review-manifest
path state. Existence and modification time are observations only; they do not
claim freshness.

Every invocation writes one compact JSON result-schema-v1 document followed by
one newline. Its envelope has `toolVersion`, `command`, `status`, `result` or
`error`, and always-present `warnings`, `timings`, and `help` arrays.

| Exit | Meaning                        |
| ---- | ------------------------------ |
| `0`  | Success or an idempotent no-op |
| `1`  | Operational failure            |
| `2`  | Invalid command usage          |

Default stderr is empty. Operational failures use an `error` record with a
stable `code`, a concise `message`, and relevant structured context. The
current operational codes are `project-not-found`,
`project-config-unreadable`, `project-config-invalid`,
`report-not-found`, `source-not-found`, `artifact-not-found`, `artifact-invalid`,
`browser-not-installed`, and `command-failed`. Usage errors use
`code: usage` with exit 2.

`unslide --version` prints the installed package name and version.
Top-level and per-command `--help` are noninteractive. Unknown flags and extra
values still fail when combined with help; help bypasses only missing required
values. Commands returned in `help` are complete and should be run as
written.

| Option                           | Contract                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `--log-level <off\|info\|debug>` | Overrides `UNSLIDE_LOG_LEVEL`; default `off`                                                           |
| `--full`                         | Available only to `inspect`, `capture`, `export`, and `review`; removes authored-diagnostic truncation |

Default diagnostics show at most 10 issues and 1,000 Unicode characters per
authored message or resource, with exact totals. `--full` never exposes raw
dependency causes, but it may reveal complete report-authored text and resource
identifiers.

Enabled logging writes newline-delimited Effect JSON to stderr without
changing the stdout result. Report-authored console calls and React
warnings are isolated from both automation channels by default and appear only
as bounded structured debug records. `info` records major phases; `debug` adds
detailed lifecycle and Effect-cause evidence. Logging and `--full` output can
contain local paths or authored content and should be handled as sensitive
diagnostics.

## Package Surface and Compatibility

The public package exposes only:

- the `unslide` executable;
- `unslide/react` for React authoring, local-asset helpers, and the optional
  presentation viewer;
- the project [JSON Schema](schema/unslide.schema.json);
- the packaged [authoring guide](docs/GUIDE.md) and
  [CLI workflow reference](docs/CLI.md);
- the [artifact protocol](docs/PROTOCOL.md); and
- the [supported delivery contract](docs/SUPPORT.md).

Browser sessions, validators, capture internals, and speculative adapter seams
remain implementation details.

`unslide.json` version 1 and artifact protocol v1 are the persisted
contracts. Unsupported versions fail with manual migration guidance; the CLI
does not rewrite user-owned configuration or source. The package remains 0.x,
so breaking public-contract changes require an explicit pre-1.0 minor release
and migration note.

## Repository Development

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
pnpm run format
pnpm run check
pnpm run validate
```

Oxlint owns linting, Oxfmt owns formatting, and `tsc` owns type checking.
`pnpm run check` composes their non-writing checks and is the source-validation
entry point used by CI through `pnpm run validate`. Use `pnpm run lint`,
`pnpm run format:check`, or `pnpm run typecheck` when iterating on one concern.

Linked consumers execute compiled `dist`. After changing this repository's
package source, run `pnpm run build:package` before using a link, or run
`pnpm pack --pack-destination .tmp/package` and install the fresh tarball.
The production CLI does not detect stale linked builds.

See the
[Repository Workflow](https://github.com/cpaikr/unslide/blob/main/docs/WORKFLOW.md)
for proof-report commands, generated artifacts, packed-consumer testing, and
visual inspection requirements.

The consumer-authoring contracts are documented in
[CLI Commands](docs/COMMANDS.md), [Result and Manifest Model](docs/RESULTS.md),
and [React Authoring](docs/AUTHORING.md).

Repository-only documentation has one responsibility per file:

- [Product](https://github.com/cpaikr/unslide/blob/main/PRODUCT.md) defines
  the user, job, principles, and scope.
- [Product Design](https://github.com/cpaikr/unslide/blob/main/docs/DESIGN.md)
  defines authoring vocabulary and ownership.
- [Architecture](https://github.com/cpaikr/unslide/blob/main/ARCHITECTURE.md)
  maps runtime components and invariants.
- [Roadmap](https://github.com/cpaikr/unslide/blob/main/ROADMAP.md) records
  current and ordered work; linked plan files own execution detail.
- [Release](https://github.com/cpaikr/unslide/blob/main/docs/RELEASE.md) is
  the publishing runbook.
- [Decision records](https://github.com/cpaikr/unslide/tree/main/docs/decisions)
  preserve accepted rationale.

## License

Unslide is available under the [MIT License](LICENSE).
