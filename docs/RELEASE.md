# Release

Unslide is distributed only through public GitHub Releases on
`cpaikr/unslide`. The npm registry receives no new versions; 0.1.0 and 0.1.1
remain published there unchanged. [D8](decisions/0008-github-release-distribution.md)
records why. Consumer installation belongs in the
[README](../README.md#install); this runbook owns the artifact, its
verification, and release operations.

## Artifacts

[`scripts/release-bundle.mjs`](../scripts/release-bundle.mjs) derives every
name from `package.json` and builds one bundle per version:

| Asset                   | Content                                                                         |
| ----------------------- | ------------------------------------------------------------------------------- |
| `unslide-<version>.tgz` | The npm-format package from `pnpm pack`: CLI, `unslide/react`, schema, and docs |
| `SHA256SUMS`            | The tarball's SHA-256 in `sha256sum` format                                     |
| `release-manifest.json` | Package name, version, tag, source commit, and tarball digest and size          |

The tarball has no lifecycle scripts that consumers need, and its
`package.json` is private with no registry configuration. Its dependencies are
still resolved from the npm registry at installation. There are no installers,
platform archives, or self-upgrade.

## Verification

Before publication, the release workflow requires for the exact source commit:

- `pnpm run validate`, including every proof report and the adoption test;
- an exact bundle from `assemble`: packed inventory and identity, manifest,
  and checksums, verified again by every later job; and
- clean-consumer certification from `certify` on a fresh runner: the tarball
  checksum is verified against `SHA256SUMS`, the React peers, the tarball, and
  the authoring types are installed with `pnpm add --ignore-scripts` into an
  empty project, and `unslide --version`,
  `--help`, the no-project home view, `init`, and `build report` must succeed
  with the expected identity.

The adoption test runs the same assembly and certification, so every CI run
exercises the release path before a release does. After publication, a final
read-only job downloads the release assets, verifies them, and installs the
tarball by its public release URL in a clean consumer.

## Version preparation and tagging

`package.json` owns `x.y.z`; its source tag is `vx.y.z`. Before 1.0,
compatible features and fixes advance patch and public-contract breaks advance
minor; assess the actual contract rather than commit prefixes, and write
migration notes for breaks. Never move a tag or reuse a published version.

1. Optionally dispatch a build-only candidate run on `main` and review its
   `unslide-release` artifact:

   ```sh
   gh workflow run release.yml --repo cpaikr/unslide --ref main
   ```

2. Change `version` in `package.json` in a pull request, for example
   `chore: release 0.1.2`, and merge it after CI passes.
3. Wait for the push-triggered **CI** run on `main` to succeed for the merge
   commit. The release workflow refuses a tag without that evidence.
4. Resolve the tag for the current `main` commit, then create and push it only
   if the tag is absent and CI succeeded for that commit:

   ```sh
   unset SOURCE_SHA VERSION SOURCE_TAG
   git fetch origin main --tags &&
     SOURCE_SHA="$(git rev-parse origin/main)" &&
     VERSION="$(git show "$SOURCE_SHA:package.json" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d).version))')" &&
     SOURCE_TAG="v$VERSION" &&
     echo "$SOURCE_TAG -> $SOURCE_SHA"
   ```

   Continue only if this printed the tag and commit; after a failed fetch the
   variables stay empty and the next block fails.

   ```sh
   test -n "$SOURCE_SHA" && test -n "$VERSION" &&
     { git ls-remote --exit-code --refs origin "refs/tags/$SOURCE_TAG"; test $? -eq 2; } &&
     CI_RUNS="$(gh run list --repo cpaikr/unslide --workflow ci.yml --branch main --event push --commit "$SOURCE_SHA" --status success --json databaseId --jq length)" &&
     test "$CI_RUNS" -gt 0 &&
     git tag "$SOURCE_TAG" "$SOURCE_SHA" &&
     git push origin "refs/tags/$SOURCE_TAG"
   ```

   `git ls-remote --exit-code` returns 2 only when the remote answered and has
   no such tag; any lookup or CI-query failure stops the chain before tagging.

   If the push fails after `git tag` succeeded, the tag exists only locally and
   rerunning the block stops at `git tag`. Retry the push only when the local
   tag names the resolved commit:

   ```sh
   test "$(git rev-parse "refs/tags/$SOURCE_TAG^{commit}")" = "$SOURCE_SHA" &&
     git push origin "refs/tags/$SOURCE_TAG"
   ```

   If it names another commit, it was never pushed; inspect it before deleting
   that local tag with `git tag -d "$SOURCE_TAG"`.

5. Dispatch the release with the existing tag; tag creation alone publishes
   nothing:

   ```sh
   gh workflow run release.yml --repo cpaikr/unslide --ref main -f tag="$SOURCE_TAG"
   ```

## Release workflow

[`release.yml`](../.github/workflows/release.yml) has only a manual dispatch
trigger, and every job requires both the actor and the triggering actor to be
`sjunepark`. With `tag` empty it builds, validates, and certifies the selected
branch and keeps the bundle as a temporary workflow artifact, without touching
tags or Releases.

With a tag, `metadata` checks that it is a stable `vx.y.z` tag resolving to an
exact commit, that it equals `v<package.json version>`, and that a successful
push-triggered CI run exists on `main` for that commit. `bundle` validates and
assembles, `certify` installs the downloaded bundle, `github_release`
publishes, and `published` installs the public release URL. Only
`github_release` has `contents: write`. No npm credential, OIDC permission, or
repository secret is used.

## Publication and recovery

[`scripts/complete-github-release.mjs`](../scripts/complete-github-release.mjs)
rechecks the remote tag, validates the complete bundle inventory, identity, and
checksums, and creates a draft with generated notes. It uploads only missing
assets, downloads every asset and compares exact bytes, rechecks the tag, and
publishes the draft. It reads the published release back and downloads it
again before reporting success. Workflow artifacts are handoff storage, not an
installation channel.

The publisher never replaces an asset or tag and refuses to alter a published
release. Repository administrators can still change releases outside it;
immutability is enforced by this pipeline, not claimed as a repository
setting. The release operator owns failures:

- A source or validation failure needs a reviewed fix and a new version and
  tag. An infrastructure failure may rerun unchanged source.
- An interrupted upload leaves a draft. Rerun the failed jobs to reuse the same
  bundle; existing assets must match byte for byte before missing ones upload.
  The `unslide-release` workflow artifact expires after 14 days; after that, a
  new dispatch rebuilds the bundle and succeeds only if the rebuilt bytes match
  the draft. Otherwise delete the unpublished draft deliberately or prepare a
  new version.
- If a rebuilt bundle differs from an existing draft, stop and inspect it.
  Prefer rerunning from the original artifact or preparing a new version; do
  not move the tag.
- A published release is verified without mutation. Missing, extra, or
  differing assets fail; corrections require a new version.
- A failed `published` job may be an infrastructure failure, such as a
  transient download or dependency fetch; rerun it unchanged. If inspection
  shows the published release itself does not install, fix forward with a new
  version.

## Local validation

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
pnpm run validate
node scripts/release-bundle.mjs assemble .tmp/release
node scripts/release-bundle.mjs certify .tmp/release
```

`assemble` needs an empty directory and unmodified tracked files, and records
the current `HEAD` as the source commit. Release tests in `tests/release.test.tsx` use temporary files
and fake GitHub responses; they never publish or touch remote tags.
