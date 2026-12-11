# D8 — GitHub Release Distribution

Date: 2026-12-11

Status: accepted; supersedes [D6](0006-public-npm-distribution.md)

## Context

[D6](0006-public-npm-distribution.md) published `unslide` to the npm registry
through Release Please and OIDC trusted publishing. Versions 0.1.0 and 0.1.1
were released that way. The maintainer no longer wants to publish to the npm
registry, and Release Please derived versions from commit prefixes, needed a
long-lived `RELEASE_PLEASE_TOKEN`, and published on tag creation.

The sibling `darty` repository already distributes its Node SDK as an
npm-format tarball attached to immutable GitHub Releases, following the
maintainer's standalone CLI distribution practice: one source tag, artifacts
built from that tag in CI, published SHA-256 checksums, clean-consumer
verification of the exact artifact before publication, and corrections only
through a new version.

Unslide is a Node package with a CLI and the `unslide/react` import, not a
standalone binary. Its consumers already need Node, a package manager, and
Playwright Chromium, and they resolve its dependencies from the npm registry.

## Decision

GitHub Releases on `cpaikr/unslide` are the only distribution channel. Each
release carries `unslide-<version>.tgz` built from tagged source,
`SHA256SUMS`, and a `release-manifest.json` that binds the version, tag,
source commit, and tarball digest. Consumers verify the checksum and install
the tarball by its release URL. The package is marked private and has no
registry configuration, so `npm publish` is refused.

`package.json` owns the version. An operator prepares the version change in a
reviewed pull request, tags the merged `main` commit `v<version>` by hand, and
dispatches the release workflow with that tag. Tag creation does not publish.
The workflow requires successful CI for the exact commit, runs full
validation, assembles the bundle, installs it in a clean consumer with
lifecycle scripts disabled, then publishes draft-first and never replaces an
asset or alters a published release.

Conventional Commits remain the commit style, but they no longer select
versions. Before 1.0, compatible changes advance the patch version and
public-contract breaks advance the minor version, assessed by the operator.
`CHANGELOG.md` is frozen through 0.1.1; GitHub generated release notes own
later summaries. There is no installer, self-upgrade, or version check;
upgrading means installing the newer release URL.

## Consequences

- Consumers no longer receive versions through `pnpm add unslide` or other
  registry resolution; they pin a release URL, and the lockfile records its
  integrity.
- npm versions 0.1.0 and 0.1.1 stay published and unchanged. The registry
  receives no further versions.
- The v0.1.1 GitHub Release has no tarball asset and v0.1.0 has only a tag;
  the first release from this pipeline is the first one installable by URL.
- Releases need no npm account, OIDC trust, or repository secret; the final
  workflow job uses the workflow token with `contents: write`.
- Checksums detect corruption against the published manifest; they do not
  prove publisher identity if both files were replaced.

## Revisit When

Reconsider registry publication if consumers need registry resolution, such as
semver ranges or dependency deduplication across packages, or if a signature or
provenance requirement appears that GitHub Releases cannot meet.
