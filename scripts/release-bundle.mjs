#!/usr/bin/env node
// Builds, verifies, and certifies the GitHub Release bundle: the npm-format
// package tarball, SHA256SUMS, and a source-bound release-manifest.json.
// `package.json` is the only version authority; every name below derives from it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

export const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = JSON.parse(readFileSync(join(repositoryRoot, "package.json"), "utf8"));
export const packageName = source.name;
export const version = source.version;
export const sourceTag = `v${version}`;
export const tarballName = `${packageName}-${version}.tgz`;
export const bundleFiles = [tarballName, "SHA256SUMS", "release-manifest.json"];
const repositoryMatch = /github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(source.repository.url);
assert.ok(repositoryMatch, "package.json repository must be a GitHub URL");
export const releaseRepository = repositoryMatch[1];

/** The public download URL of one release asset for this package version. */
export const releaseAssetUrl = (name) =>
  `https://github.com/${releaseRepository}/releases/download/${sourceTag}/${name}`;

export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Files every consumer needs, and repository-only material that must not ship.
const requiredPackageFiles = [
  "package/bin/unslide.mjs",
  "package/dist/cli.js",
  "package/dist/unslide/pdf.js",
  "package/dist/unslide/pdf-inspection.js",
  "package/dist/unslide/react.js",
  "package/dist/unslide/react.d.ts",
  "package/dist/unslide/viewer.js",
  "package/docs/CLI.md",
  "package/docs/GUIDE.md",
  "package/docs/PROTOCOL.md",
  "package/docs/SUPPORT.md",
  "package/schema/unslide.schema.json",
  "package/LICENSE",
  "package/README.md",
  "package/package.json",
];
const forbiddenPackagePath =
  /^package\/(?:(?:src|tests|scripts|\.vscode|\.github)\/|(?:AGENTS|PLAN|PRODUCT|ARCHITECTURE|ROADMAP|tsconfig))/;

// The consumer project mirrors the documented pnpm configuration.
const consumerWorkspace =
  "engineStrict: true\nallowBuilds:\n  esbuild: true\n  msgpackr-extract: false\n";

/**
 * Runs a command and returns its result without throwing. On Windows, pnpm is a
 * command shim that only a shell can resolve.
 */
export function run(command, args, options = {}) {
  const viaShell = process.platform === "win32" && command === "pnpm";
  const result = spawnSync(
    viaShell ? "cmd.exe" : command,
    viaShell ? ["/d", "/s", "/c", command, ...args] : args,
    { cwd: repositoryRoot, encoding: "utf8", timeout: 600_000, ...options },
  );
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  };
}

function checked(command, args, options) {
  const result = run(command, args, options);
  assert.equal(
    result.status,
    0,
    `${command} ${args.join(" ")} failed: ${result.error?.message ?? (result.stderr || result.stdout)}`,
  );
  return result.stdout;
}

export const revision = () => checked("git", ["rev-parse", "HEAD"]).trim();
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

/** Reads the regular files of a gzipped ustar archive, as produced by `pnpm pack`. */
export function readTarball(bytes) {
  const archive = gunzipSync(bytes);
  const files = new Map();
  let paxPath;
  for (let offset = 0; offset + 512 <= archive.length;) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start, length) =>
      header
        .subarray(start, start + length)
        .toString("utf8")
        .replace(/\0[\s\S]*$/, "");
    const size = Number.parseInt(field(124, 12).trim() || "0", 8);
    const type = field(156, 1);
    const body = archive.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      paxPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString("utf8"))?.[1];
      continue;
    }
    if (type === "g") continue;
    const prefix = field(345, 155);
    const path = paxPath ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    paxPath = undefined;
    if (type === "0" || type === "") files.set(path, Buffer.from(body));
  }
  return files;
}

/** Checks the packed inventory and that the tarball identifies this package version. */
export function inspectTarball(bytes) {
  const files = readTarball(bytes);
  const paths = [...files.keys()];
  for (const required of requiredPackageFiles) {
    assert.ok(files.has(required), `Missing packed file: ${required}`);
  }
  const forbidden = paths.filter((path) => forbiddenPackagePath.test(path));
  assert.deepEqual(forbidden, [], "Package contains repository-only files");
  const manifest = JSON.parse(files.get("package/package.json").toString("utf8"));
  assert.equal(manifest.name, packageName, "Packed package name differs from source");
  assert.equal(manifest.version, version, "Packed package version differs from source");
  assert.equal(manifest.private, true, "Packed package must stay unpublishable to registries");
  assert.equal(manifest.publishConfig, undefined, "Packed package must not configure a registry");
  return paths;
}

/** Validates the complete bundle inventory, source identity, and every checksum. */
export function verifyBundle(directory, sourceSha = revision()) {
  const manifest = json(join(directory, "release-manifest.json"));
  assert.equal(manifest.name, packageName, "Release manifest package differs from source");
  assert.equal(manifest.version, version, "Release manifest version differs from source");
  assert.equal(manifest.tag, sourceTag, "Release manifest tag differs from source version");
  assert.equal(manifest.sourceRevision, sourceSha, "Release manifest source revision differs");
  assert.equal(manifest.package.file, tarballName, "Release manifest names a different tarball");
  const tarball = readFileSync(join(directory, tarballName));
  assert.equal(manifest.package.sha256, digest(tarball), "Release tarball checksum mismatch");
  assert.equal(manifest.package.size, tarball.length, "Release tarball size mismatch");
  assert.equal(
    readFileSync(join(directory, "SHA256SUMS"), "utf8"),
    `${digest(tarball)}  ${tarballName}\n`,
    "Checksum inventory mismatch",
  );
  assert.deepEqual(
    readdirSync(directory).sort(),
    [...bundleFiles].sort(),
    "Release bundle contains missing or unexpected files",
  );
  inspectTarball(tarball);
  return { manifest, files: [...bundleFiles] };
}

/**
 * Packs the checked-out source into an empty directory as a verified release
 * bundle. The manifest binds the bundle to HEAD, so tracked files must be
 * unmodified unless a local test explicitly allows otherwise.
 */
export function assembleBundle(directory, { allowDirty = false } = {}) {
  if (!allowDirty) {
    const changes = checked("git", ["status", "--porcelain", "--untracked-files=no"]).trim();
    assert.equal(
      changes,
      "",
      `Tracked files differ from HEAD; refusing to bind the bundle:\n${changes}`,
    );
  }
  mkdirSync(directory, { recursive: true });
  assert.deepEqual(readdirSync(directory), [], `${directory} must be empty`);
  const stage = mkdtempSync(join(tmpdir(), "unslide-pack-"));
  try {
    // `prepack` rebuilds dist from source before packing.
    checked("pnpm", ["pack", "--pack-destination", stage]);
    copyFileSync(join(stage, tarballName), join(directory, tarballName));
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  const tarball = readFileSync(join(directory, tarballName));
  inspectTarball(tarball);
  const sha256 = digest(tarball);
  writeFileSync(join(directory, "SHA256SUMS"), `${sha256}  ${tarballName}\n`);
  const sourceRevision = revision();
  writeJson(join(directory, "release-manifest.json"), {
    name: packageName,
    version,
    tag: sourceTag,
    sourceRevision,
    package: { file: tarballName, sha256, size: tarball.length },
  });
  return verifyBundle(directory, sourceRevision);
}

/**
 * Installs the bundle's tarball into an empty consumer project with lifecycle
 * scripts disabled, then checks identity, help, and an init + build round trip.
 * `specifier` defaults to the verified local tarball; pass a release URL to
 * exercise the published installation path. `reactVersion` selects the React
 * peer pair and defaults to the one this repository develops against.
 */
export function certifyConsumer(
  directory,
  consumerRoot,
  { specifier, sourceSha, reactVersion = source.devDependencies.react } = {},
) {
  const { manifest } = verifyBundle(directory, sourceSha);
  const tarball = resolve(directory, manifest.package.file);
  mkdirSync(consumerRoot, { recursive: true });
  assert.deepEqual(readdirSync(consumerRoot), [], `${consumerRoot} must be empty`);
  writeJson(join(consumerRoot, "package.json"), {
    name: "unslide-clean-consumer",
    private: true,
    type: "module",
    packageManager: source.packageManager,
  });
  writeFileSync(join(consumerRoot, "pnpm-workspace.yaml"), consumerWorkspace);
  const pnpm = (args) => checked("pnpm", args, { cwd: consumerRoot });
  const pinned = (name) => `${name}@${source.devDependencies[name]}`;
  // React is a peer dependency; the types and compiler are what README asks authors to install.
  pnpm(["add", "--ignore-scripts", `react@${reactVersion}`, `react-dom@${reactVersion}`]);
  pnpm([
    "add",
    "--save-dev",
    "--ignore-scripts",
    specifier ?? `file:${tarball}`,
    ...["typescript", "@types/node", "@types/react"].map(pinned),
  ]);
  pnpm(["install", "--frozen-lockfile", "--ignore-scripts"]);

  const outputs = {};
  const expectCli = (key, args, status, check) => {
    const result = run("pnpm", ["exec", "unslide", "--format", "json", ...args], {
      cwd: consumerRoot,
    });
    const label = `unslide ${args.join(" ")}`.trim();
    assert.equal(result.status, status, `${label} exited ${result.status}: ${result.stdout}`);
    assert.equal(result.stderr, "", `${label} wrote to stderr`);
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.toolVersion, manifest.version, `${label} reported another version`);
    check(envelope);
    outputs[key] = envelope;
  };
  const expectStatus = (expected) => (envelope) => assert.equal(envelope.result.status, expected);
  expectCli("version", ["--version"], 0, ({ result }) =>
    assert.deepEqual(result, { kind: "version", name: packageName, version: manifest.version }),
  );
  expectCli("help", ["--help"], 0, ({ result }) => assert.match(result.usage, / <command>$/));
  expectCli("home", [], 1, ({ error, help }) => {
    assert.equal(error.code, "project-not-found");
    assert.match(help.join("\n"), /init/);
  });
  expectCli("initPlan", ["init"], 0, expectStatus("planned"));
  expectCli("initCreate", ["init", "--yes"], 0, expectStatus("created"));
  expectCli("initRepeat", ["init", "--yes"], 0, expectStatus("unchanged"));
  expectCli("build", ["build", "report"], 0, ({ result }) => assert.equal(result.kind, "build"));
  assert.match(
    readFileSync(join(consumerRoot, "artifacts", "report.html"), "utf8"),
    /<script data-unslide-viewer="">/,
    "Scaffold build did not include the presentation viewer",
  );
  return { manifest, tarball, outputs };
}

/** Downloads this version's published assets into an empty directory. */
export async function downloadRelease(directory) {
  mkdirSync(directory, { recursive: true });
  assert.deepEqual(readdirSync(directory), [], `${directory} must be empty`);
  for (const name of bundleFiles) {
    const response = await fetch(releaseAssetUrl(name));
    assert.ok(response.ok, `Could not download ${name}: HTTP ${response.status}`);
    writeFileSync(join(directory, name), Buffer.from(await response.arrayBuffer()));
  }
}

const usage = `Usage: release-bundle.mjs <command> <directory>
  assemble DIR           pack the checked-out source into a verified bundle
  verify DIR             verify a bundle against the checked-out source
  certify DIR            install the bundle's tarball in a clean consumer
  certify-published DIR  download the published release and install it by URL`;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, argument, ...rest] = process.argv.slice(2);
  try {
    assert.ok(argument && rest.length === 0, usage);
    const directory = resolve(argument);
    const consumer = () => mkdtempSync(join(tmpdir(), "unslide-release-consumer-"));
    if (command === "assemble") {
      assembleBundle(directory);
    } else if (command === "verify") {
      verifyBundle(directory);
    } else if (command === "certify") {
      const root = consumer();
      try {
        certifyConsumer(directory, root);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    } else if (command === "certify-published") {
      await downloadRelease(directory);
      const root = consumer();
      try {
        certifyConsumer(directory, root, { specifier: releaseAssetUrl(tarballName) });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    } else {
      assert.fail(usage);
    }
    console.log(`${command}: ${tarballName} (${sourceTag})`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
