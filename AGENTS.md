# AGENTS.md

<!-- effect-solutions:start -->

## Effect

Before writing Effect code, run `effect-solutions list`, then
`effect-solutions show <topic>` for the relevant guide. If the helper is
missing, use Bun 1.1+ and this pinned lookup without a global install.
Replace `basics` with a topic from the list.

```sh
npx --yes effect-solutions@0.5.3 list
npx --yes effect-solutions@0.5.3 show basics
```

Check the examples against the Effect version pinned in `package.json`.
If neither lookup works, report the gap and continue independent work.
Do not guess Effect patterns.

<!-- effect-solutions:end -->

## Work

- Read `PRODUCT.md` and use `ROADMAP.md` to select current and queued work. Read
  the selected plan completely before implementation. Do not implement a
  deferred capability before an explicit scope decision accepts it.
- Read `docs/DESIGN.md` for authoring changes, `ARCHITECTURE.md` for system
  boundaries, and the relevant `docs/decisions/` record before changing an
  accepted constraint.
- Read `docs/RELEASE.md` before preparing a release or changing release
  automation.
- Execute one roadmap item at a time. Update its plan in place when decisions,
  evidence, blockers, or the next action change; update `ROADMAP.md` only when
  queue state or order changes.

## Boundaries

- Produce explicit fixed-page standalone HTML; derive PDF from that HTML.
- Reports own DOM, geometry, visual design, print CSS, and content fit. Tooling
  owns only nonvisual build, validation, capture, and export behavior.
- Keep browser automation in development tooling, caller calculations and
  domain models outside Unslide, and project configuration nonvisual.
- Use the `impeccable` skill for all interface and visual design work,
  including viewer UI and report design, from first draft through polish.
- Require repeated report evidence before adding reusable concepts. New
  adapters or plugin seams require two proven implementations.

## Commands and Validation

- Install with `pnpm install --frozen-lockfile` and
  `pnpm exec playwright install chromium`.
- Run `pnpm run check` for source changes, `pnpm test` for rendering or capture
  changes, and `pnpm run validate` for the full suite and all configured proof
  reports.
- For a report change, run its `render`, `capture`, `export`, and `inspect-pdf`
  scripts from `package.json`; inspect every HTML and PDF page image.
- For contract or scope changes, keep `PRODUCT.md`, `docs/DESIGN.md`,
  `ARCHITECTURE.md`, `ROADMAP.md`, affected plans, and relevant decisions
  consistent.
- In live plans and current-state docs, name validation commands and covered
  behavior instead of recording volatile totals, generated dimensions, dated
  audit results, or other facts that command output already owns. Keep numeric
  values when they define a contract or preserve historical decision context.

## Release and Publishing

- GitHub Releases are the only distribution channel; never publish to the npm
  registry. The release workflow publishes `unslide-<version>.tgz`,
  `SHA256SUMS`, and `release-manifest.json` and nothing else.
- `package.json` owns the version. Version changes, source tags, workflow
  dispatches, and GitHub Releases are explicit maintainer actions; ordinary
  implementation work does not perform them.
- Use Conventional Commits; they do not select versions. Before 1.0,
  compatible changes advance patch and public-contract breaks advance minor.
- A version `x.y.z` must be published only from the matching `vx.y.z` source
  tag. Published tags and assets are immutable; corrections use a new version.
- `CHANGELOG.md` is frozen history through 0.1.1; do not add entries.
