# GitHub Release Distribution

## Outcome

Unslide versions are published only as immutable GitHub Releases carrying
`unslide-<version>.tgz`, `SHA256SUMS`, and `release-manifest.json`, built and
certified from a maintainer-pushed `vx.y.z` tag. Consumers install the tarball
by its release URL. The npm registry and Release Please are retired.

## Current state

- Accepted in [D8](../docs/decisions/0008-github-release-distribution.md),
  which supersedes D6.
- Implemented on branch `feat/github-release-distribution`: the bundle and
  consumer-certification script, the ported draft-first publisher, the
  manual-dispatch `release.yml`, `unslide --version`, the private package
  manifest, removal of Release Please, and the README install path and release
  runbook.
- No GitHub Release carries a tarball yet. Release Please created the v0.1.1
  Release without assets, v0.1.0 has only a tag, and npm 0.1.0 and 0.1.1 stay
  as published.
- Not exercised before merge: a dispatched candidate run, a real publication,
  and installation from a real release URL.

## Decisions

- Artifact: the `pnpm pack` tarball of the root package, not a standalone
  binary. No installer, self-upgrade, or version check.
- `package.json` owns the version and is the source of every asset name and of
  `--version` output.
- `unslide init` is unchanged. It writes `unslide.json`, the report source, and
  starter CSS, never `package.json`; the consumer's `pnpm add -D <release URL>`
  already records the dependency before `init` can run.
- CI evidence for a tag is a successful push-triggered `ci.yml` run on `main`
  for the exact commit, because CI runs automatically on pushes to `main`.
- The adoption test and the release workflow share
  `scripts/release-bundle.mjs` for assembly and clean-consumer certification.
- Consumer certification installs with `--ignore-scripts`; Unslide needs no
  lifecycle scripts. The README keeps the documented pnpm `allowBuilds`
  configuration for ordinary installs.

## Scope

1. Bundle assembly, verification, and clean-consumer certification.
2. Draft-first, immutable publication ported from `darty`.
3. Manual-dispatch release workflow with candidate runs.
4. `unslide --version` for installation identity checks.
5. README installation, release runbook, and current-state docs.

## Validation

- `pnpm run check`.
- `pnpm test`: `tests/release.test.tsx` covers bundle verification, the
  publisher against fake GitHub responses, and the workflow's trigger, gating,
  permissions, and pins; `tests/adoption.test.tsx` assembles and certifies a
  real bundle; `tests/cli.test.tsx` covers `--version`.
- `pnpm run validate` on the Linux CI reference path.
- After merge: a build-only candidate run of `release.yml` on `main`.

## Next action

After merge, dispatch a candidate run and review its `unslide-release`
artifact, then cut the first release with the steps in
[docs/RELEASE.md](../docs/RELEASE.md#version-preparation-and-tagging) and
confirm the `published` job installs it by URL.
