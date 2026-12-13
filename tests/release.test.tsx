import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { completeGitHubRelease, type GhResult } from "../scripts/complete-github-release.mjs";
import {
  bundleFiles,
  digest,
  readTarball,
  releaseAssetUrl,
  tarballName,
  verifyBundle,
  version,
} from "../scripts/release-bundle.mjs";

const repositoryRoot = resolve(".");
const read = (path: string) => readFileSync(resolve(repositoryRoot, path), "utf8");
const sourceSha = "a".repeat(40);

/** A minimal ustar archive holding the given regular files. */
function tarball(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [path, contents] of Object.entries(files)) {
    const body = Buffer.from(contents);
    const header = Buffer.alloc(512);
    header.write(path, 0);
    header.write("0000644\0", 100);
    header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("0", 156);
    header.write("ustar\0", 257);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

const packedFiles = [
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
];

function packageTarball(overrides: Record<string, string> = {}): Buffer {
  return tarball({
    ...Object.fromEntries(packedFiles.map((path) => [path, `fixture ${path}`])),
    "package/package.json": JSON.stringify({ name: "unslide", version, private: true }),
    ...overrides,
  });
}

/** Writes a complete bundle fixture and returns its files by name. */
function createBundle(directory: string, packed = packageTarball()): Map<string, Buffer> {
  const sha256 = digest(packed);
  const files = new Map<string, Buffer>([
    [tarballName, packed],
    ["SHA256SUMS", Buffer.from(`${sha256}  ${tarballName}\n`)],
    [
      "release-manifest.json",
      Buffer.from(
        JSON.stringify({
          name: "unslide",
          version,
          tag: `v${version}`,
          sourceRevision: sourceSha,
          package: { file: tarballName, sha256, size: packed.length },
        }),
      ),
    ],
  ]);
  for (const [name, bytes] of files) writeFileSync(join(directory, name), bytes);
  return files;
}

function withDirectory(check: (directory: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), "unslide-release-test-"));
  try {
    check(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("release bundle names derive from package.json", () => {
  const manifest = JSON.parse(read("package.json")) as Record<string, unknown>;
  assert.equal(tarballName, `unslide-${manifest.version}.tgz`);
  assert.deepEqual(bundleFiles, [tarballName, "SHA256SUMS", "release-manifest.json"]);
  assert.equal(
    releaseAssetUrl(tarballName),
    `https://github.com/cpaikr/unslide/releases/download/v${version}/${tarballName}`,
  );
});

test("tarball reader returns regular files from a gzipped ustar archive", () => {
  const files = readTarball(
    tarball({ "package/a.txt": "alpha", "package/b/c.txt": "x".repeat(600) }),
  );
  assert.deepEqual([...files.keys()], ["package/a.txt", "package/b/c.txt"]);
  assert.equal(files.get("package/b/c.txt")?.length, 600);
});

test("bundle verification accepts the complete bundle and rejects any deviation", () => {
  withDirectory((directory) => {
    createBundle(directory);
    assert.deepEqual(verifyBundle(directory, sourceSha).files, bundleFiles);
    assert.throws(() => verifyBundle(directory, "b".repeat(40)), /source revision differs/);
  });
  withDirectory((directory) => {
    createBundle(directory);
    writeFileSync(join(directory, tarballName), packageTarball({ "package/README.md": "changed" }));
    assert.throws(() => verifyBundle(directory, sourceSha), /checksum mismatch/);
  });
  withDirectory((directory) => {
    createBundle(directory);
    writeFileSync(join(directory, "extra.txt"), "unexpected");
    assert.throws(() => verifyBundle(directory, sourceSha), /missing or unexpected files/);
  });
  withDirectory((directory) => {
    createBundle(directory, packageTarball({ "package/src/cli.ts": "source" }));
    assert.throws(() => verifyBundle(directory, sourceSha), /repository-only files/);
  });
  withDirectory((directory) => {
    createBundle(
      directory,
      packageTarball({ "package/package.json": JSON.stringify({ name: "unslide", version }) }),
    );
    assert.throws(() => verifyBundle(directory, sourceSha), /unpublishable/);
  });
  withDirectory((directory) => {
    createBundle(
      directory,
      packageTarball({
        "package/package.json": JSON.stringify({
          name: "unslide",
          version: "0.0.0",
          private: true,
        }),
      }),
    );
    assert.throws(() => verifyBundle(directory, sourceSha), /version differs/);
  });
});

type Mode = "absent" | "partial" | "published";
interface FixtureState {
  exists: boolean;
  draft: boolean;
  failUpload: boolean;
  corruptDownload: boolean;
  uncertain: boolean;
  movedTag: boolean;
}

function fixture(
  mode: Mode,
  check: (context: {
    run: () => ReturnType<typeof completeGitHubRelease>;
    calls: string[][];
    assets: Map<string, Buffer>;
    local: Map<string, Buffer>;
    state: FixtureState;
  }) => void,
) {
  withDirectory((directory) => {
    const local = createBundle(directory);
    const assets = mode === "published" ? new Map(local) : new Map<string, Buffer>();
    if (mode === "partial") {
      const [first] = [...local];
      assets.set(first![0], first![1]);
    }
    const state: FixtureState = {
      exists: mode !== "absent",
      draft: mode !== "published",
      failUpload: false,
      corruptDownload: false,
      uncertain: false,
      movedTag: false,
    };
    const calls: string[][] = [];
    const success = (stdout = ""): GhResult => ({ status: 0, stdout, stderr: "" });
    const failure = (stderr: string): GhResult => ({ status: 1, stdout: "", stderr });
    const runGh = (args: string[]): GhResult => {
      calls.push(args);
      if (args[0] === "api") return success(state.movedTag ? "b".repeat(40) : sourceSha);
      if (args[1] === "view") {
        if (state.uncertain) return failure("HTTP 401: authentication failed");
        if (!state.exists) return failure("release not found");
        return success(
          JSON.stringify({
            tagName: `v${version}`,
            isDraft: state.draft,
            isPrerelease: false,
            name: `v${version}`,
            body: "Release notes",
            url: `https://github.com/cpaikr/unslide/releases/tag/v${version}`,
            assets: [...assets.keys()].map((name) => ({ name })),
          }),
        );
      }
      if (args[1] === "create") {
        state.exists = true;
        state.draft = true;
        return success();
      }
      if (args[1] === "upload") {
        for (const path of args.slice(5)) {
          if (assets.has(basename(path))) throw new Error("Attempted asset overwrite");
          assets.set(basename(path), readFileSync(path));
          if (state.failUpload) return failure("upload interrupted");
        }
        return success();
      }
      if (args[1] === "download") {
        const destination = args[args.indexOf("--dir") + 1]!;
        for (const [name, bytes] of assets) {
          writeFileSync(join(destination, name), state.corruptDownload ? "corrupt" : bytes);
        }
        return success();
      }
      if (args[1] === "edit") {
        state.draft = false;
        return success();
      }
      throw new Error(`Unexpected gh call ${args.join(" ")}`);
    };
    check({
      run: () =>
        completeGitHubRelease(
          { repository: "cpaikr/unslide", sourceTag: `v${version}`, sourceSha, directory },
          runGh,
        ),
      calls,
      assets,
      local,
      state,
    });
  });
}

const callIndex = (calls: string[][], command: string) =>
  calls.findIndex((args) => args[1] === command);

test("publication uploads and downloads every asset before publishing the draft", () => {
  fixture("absent", ({ run, calls, assets, local, state }) => {
    assert.equal(run().disposition, "published");
    assert.equal(state.draft, false);
    assert.deepEqual([...assets.keys()].sort(), [...local.keys()].sort());
    assert.ok(calls.find((args) => args[1] === "create")?.includes("--draft"));
    assert.ok(callIndex(calls, "download") < callIndex(calls, "edit"));
    assert.equal(calls.flat().includes("--clobber"), false);
  });
});

test("publication resumes an interrupted upload without replacing existing assets", () => {
  fixture("partial", ({ run, calls, state, assets, local }) => {
    state.failUpload = true;
    assert.throws(run, /upload interrupted/);
    assert.equal(state.draft, true);
    const existing = [...assets.keys()];
    state.failUpload = false;
    calls.length = 0;
    run();
    assert.equal(state.draft, false);
    assert.equal(assets.size, local.size);
    const uploaded = calls
      .find((args) => args[1] === "upload")!
      .slice(5)
      .map((path) => basename(path));
    for (const name of existing) assert.equal(uploaded.includes(name), false);
  });
});

test("publication verifies a published release without any mutation", () => {
  fixture("published", ({ run, calls }) => {
    assert.equal(run().disposition, "verified-or-resumed");
    assert.equal(
      calls.some((args) => ["create", "edit", "upload"].includes(args[1]!)),
      false,
    );
  });
});

test("publication rejects differing remote bytes and preserves the draft", () => {
  fixture("partial", ({ run, state, calls }) => {
    state.corruptDownload = true;
    assert.throws(run, /differs from the certified bundle/);
    assert.equal(state.draft, true);
    assert.equal(
      calls.some((args) => ["edit", "upload"].includes(args[1]!)),
      false,
    );
  });
});

test("publication does not repair an incomplete published release", () => {
  fixture("partial", ({ run, state, calls }) => {
    state.draft = false;
    assert.throws(run, /missing required assets/);
    assert.equal(
      calls.some((args) => ["edit", "upload"].includes(args[1]!)),
      false,
    );
  });
});

test("publication rejects unexpected assets without changing them", () => {
  fixture("partial", ({ run, assets }) => {
    assets.set("unexpected.txt", Buffer.from("keep"));
    assert.throws(run, /Unexpected release assets/);
    assert.equal(assets.get("unexpected.txt")?.toString(), "keep");
  });
});

test("publication fails closed on an uncertain lookup", () => {
  fixture("absent", ({ run, state, calls }) => {
    state.uncertain = true;
    assert.throws(run, /Could not inspect/);
    assert.equal(
      calls.some((args) => args[1] === "create"),
      false,
    );
  });
});

test("publication rejects a moved tag before release creation", () => {
  fixture("absent", ({ run, state, calls }) => {
    state.movedTag = true;
    assert.throws(run, /no longer identifies/);
    assert.equal(calls.length, 1);
  });
});

test("release authority is GitHub Releases only, by manual dispatch", () => {
  for (const path of [
    ".github/workflows/release-please.yml",
    ".release-please-manifest.json",
    "release-please-config.json",
  ]) {
    assert.equal(existsSync(resolve(repositoryRoot, path)), false, `${path} must be removed`);
  }
  const manifest = JSON.parse(read("package.json")) as Record<string, unknown>;
  assert.equal(manifest.private, true);
  assert.equal(manifest.publishConfig, undefined);

  const workflow = read(".github/workflows/release.yml");
  assert.doesNotMatch(workflow, /npm publish|id-token: write|registry-url|NPM_TOKEN/);
  assert.doesNotMatch(workflow, /^\s+(?:push|pull_request|schedule|release):/m);
  assert.match(workflow, /^on:\n {2}workflow_dispatch:\n/m);
  const jobs = workflow
    .slice(workflow.indexOf("\njobs:\n"))
    .split(/\n {2}(?=[a-z_]+:\n)/)
    .slice(1);
  assert.deepEqual(
    jobs.map((job) => job.slice(0, job.indexOf(":"))),
    ["metadata", "bundle", "certify", "github_release", "published"],
  );
  for (const job of jobs) {
    assert.match(
      job,
      /if: github\.event_name == 'workflow_dispatch' && github\.actor == 'sjunepark' && github\.triggering_actor == 'sjunepark'/,
      `Every release job must be maintainer-gated:\n${job.slice(0, 40)}`,
    );
  }
  assert.equal(workflow.match(/contents: write/g)?.length, 1);
  const finalJob = workflow.slice(workflow.indexOf("\n  github_release:"));
  assert.match(finalJob, /contents: write/);
  assert.match(finalJob, /needs\.metadata\.outputs\.source_tag != ''/);
  assert.match(finalJob, /Recheck source tag immediately before release completion/);
  assert.match(finalJob, /node scripts\/complete-github-release\.mjs/);
  assert.match(
    workflow,
    /Require successful CI for exact source commit[\s\S]*event=push[\s\S]*head_branch == \\"main\\"/,
  );
  for (const uses of workflow.match(/uses: \S+/g) ?? []) {
    assert.match(uses, /@[0-9a-f]{40}$/, `${uses} must be pinned by commit SHA`);
  }
});
