import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import test from "node:test";
import { decode } from "@toon-format/toon";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { assembleBundle, certifyConsumer, run } from "../scripts/release-bundle.mjs";

const repositoryRoot = resolve(".");
const repositoryManifest = JSON.parse(
  await readFile(resolve(repositoryRoot, "package.json"), "utf8"),
) as {
  name: string;
  version: string;
  dependencies: Record<string, string>;
};

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function decodeConsumerOutput(arguments_: string[], stdout: string) {
  assert.equal(stdout.endsWith("\n"), true);
  assert.equal(stdout.endsWith("\n\n"), false);
  const formatIndex = arguments_.indexOf("--format");
  return (
    formatIndex >= 0 && arguments_[formatIndex + 1] === "json" ? JSON.parse(stdout) : decode(stdout)
  ) as Record<string, unknown>;
}

function runConsumerCli(consumerRoot: string, arguments_: string[]) {
  const result = run("pnpm", ["exec", "unslide", ...arguments_], { cwd: consumerRoot });
  assert.equal(result.status, 0, result.stdout);
  assert.equal(result.stderr, "");
  return decodeConsumerOutput(arguments_, result.stdout);
}

function runConsumerCliFailure(consumerRoot: string, arguments_: string[]) {
  const result = run("pnpm", ["exec", "unslide", ...arguments_], { cwd: consumerRoot });
  assert.equal(result.status, 1, `Expected unslide ${arguments_.join(" ")} to fail`);
  assert.equal(result.stderr, "");
  return decodeConsumerOutput(arguments_, result.stdout);
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function pdfContract(bytes: Uint8Array) {
  const loadingTask = getDocument({ data: bytes });
  try {
    const document = await loadingTask.promise;
    const metadata = await document.getMetadata();
    const info = metadata.info as Record<string, unknown>;
    const page = await document.getPage(1);
    const viewport = page.getViewport({ scale: 1 });
    const textContent = await page.getTextContent();
    const text = textContent.items
      .filter((item): item is typeof item & { str: string } => "str" in item)
      .map((item) => item.str)
      .join(" ");
    const annotations = await page.getAnnotations();
    const outline = await document.getOutline();
    // PDF.js 6.5 resolves MarkInfo as a Map at runtime although its types still
    // declare a plain object; accept both shapes.
    const markInfo: unknown = await document.getMarkInfo();
    const marked =
      markInfo instanceof Map
        ? markInfo.get("Marked")
        : (markInfo as { Marked?: boolean } | null)?.Marked;
    const structure = await page.getStructTree();
    return {
      pageCount: document.numPages,
      widthPoints: viewport.width,
      heightPoints: viewport.height,
      language: info.Language,
      title: info.Title,
      creator: info.Creator,
      producer: info.Producer,
      hasStructTree: (metadata as typeof metadata & { hasStructTree?: boolean }).hasStructTree,
      marked,
      outline: outline?.map((item) => item.title) ?? [],
      text,
      links: annotations.flatMap((annotation) =>
        typeof annotation.url === "string" ? [annotation.url] : [],
      ),
      structure: JSON.stringify(structure),
      hasForms: info.IsAcroFormPresent,
      hasSignatures: info.IsSignaturesPresent,
    };
  } finally {
    await loadingTask.destroy();
  }
}

async function pixelAt(path: string, x: number, y: number): Promise<number[]> {
  const image = await loadImage(path);
  const canvas = createCanvas(image.width, image.height);
  const context = canvas.getContext("2d");
  context.drawImage(image, 0, 0);
  return [...context.getImageData(x, y, 1, 1).data];
}

test(
  "packed tooling initializes and runs from a clean external consumer",
  { timeout: 180_000 },
  async () => {
    const bundleDirectory = await mkdtemp(resolve(tmpdir(), "unslide-adoption-bundle-"));
    const consumerRoot = await mkdtemp(resolve(tmpdir(), "unslide-adoption-consumer-"));

    try {
      const canonicalConsumerRoot = await realpath(consumerRoot);
      // The release workflow runs the same assembly and consumer certification;
      // this test adds the deeper authoring, export, and protocol checks.
      // Local development runs against uncommitted changes; the release
      // workflow assembles from a clean tagged checkout.
      assembleBundle(bundleDirectory, { allowDirty: true });
      const { outputs } = certifyConsumer(bundleDirectory, consumerRoot, {
        // The oldest accepted peer, so the suite covers both ends of the range.
        reactVersion: "19.1.0",
      });

      const commonJsTypecheckRoot = resolve(consumerRoot, "commonjs-typecheck");
      await mkdir(commonJsTypecheckRoot);
      await writeFile(
        resolve(commonJsTypecheckRoot, "package.json"),
        `${JSON.stringify({ private: true }, null, 2)}\n`,
      );
      // `pnpm exec` in a nested package does not see its parent's binaries, so
      // run the installed entry points directly.
      const installedModules = resolve(consumerRoot, "node_modules");
      const commonJsInit = run(
        "node",
        [
          resolve(installedModules, "unslide", "bin", "unslide.mjs"),
          "init",
          "--name",
          "typed-review",
          "--starter",
          "business-report",
          "--yes",
        ],
        { cwd: commonJsTypecheckRoot },
      );
      assert.equal(commonJsInit.status, 0, commonJsInit.stdout);
      const commonJsTypecheck = run(
        "node",
        [
          resolve(installedModules, "typescript", "bin", "tsc"),
          "--noEmit",
          "-p",
          "typed-review/tsconfig.json",
        ],
        { cwd: commonJsTypecheckRoot },
      );
      assert.equal(commonJsTypecheck.status, 0, commonJsTypecheck.stdout);

      const installedPackage = await realpath(resolve(consumerRoot, "node_modules", "unslide"));
      assert.ok(installedPackage.startsWith(await realpath(consumerRoot)));
      await access(resolve(installedPackage, "schema", "unslide.schema.json"));
      await access(resolve(installedPackage, "dist", "cli.js"));
      await assert.rejects(access(resolve(installedPackage, "src")), /ENOENT/);
      const installedManifest = JSON.parse(
        await readFile(resolve(installedPackage, "package.json"), "utf8"),
      ) as {
        version: string;
        engines: { node: string };
        exports: Record<string, unknown>;
        dependencies: Record<string, string>;
        peerDependencies: Record<string, string>;
      };
      assert.equal(installedManifest.version, repositoryManifest.version);
      assert.equal(installedManifest.engines.node, ">=24.15 <25");
      assert.deepEqual(Object.keys(installedManifest.exports).sort(), [
        "./cli.md",
        "./guide.md",
        "./protocol.md",
        "./react",
        "./schema/unslide.json",
        "./support.md",
      ]);
      for (const name of ["pdfjs-dist", "@napi-rs/canvas", "effect"]) {
        assert.ok(repositoryManifest.dependencies[name], `${name} must be pinned in package.json`);
        assert.equal(installedManifest.dependencies[name], repositoryManifest.dependencies[name]);
      }

      assert.equal(installedManifest.dependencies.react, undefined);
      assert.equal(installedManifest.dependencies["react-dom"], undefined);
      assert.equal(installedManifest.peerDependencies.react, ">=19.1.0 <20");
      assert.equal(installedManifest.peerDependencies["react-dom"], ">=19.1.0 <20");
      assert.match(
        await readFile(resolve(installedPackage, "docs", "GUIDE.md"), "utf8"),
        /unslide review quarterly-review --pdf/,
      );
      assert.match(
        await readFile(resolve(installedPackage, "docs", "CLI.md"), "utf8"),
        /Primitive commands consume existing upstream artifacts/,
      );
      const sharedReact = run(
        "node",
        [
          "--input-type=module",
          "--eval",
          'import React from "react"; import UnslideReact from "unslide/react"; if (React !== UnslideReact) process.exit(1);',
        ],
        { cwd: consumerRoot },
      );
      assert.equal(sharedReact.status, 0, sharedReact.stderr);

      // pnpm's bin shim may invoke the package through its virtual-store path;
      // either way the usage must name this consumer's installed executable.
      const helpUsage = String((outputs.help.result as Record<string, unknown>).usage);
      const usagePath = /^'(.+?)' --format json /.exec(helpUsage)?.[1];
      assert.ok(usagePath, `Unexpected usage: ${helpUsage}`);
      assert.ok(helpUsage.startsWith(shellQuote(usagePath)));
      assert.ok(usagePath.startsWith(canonicalConsumerRoot));
      assert.match(usagePath, /[\\/]node_modules[\\/]unslide[\\/]bin[\\/]unslide\.mjs$/);
      assert.equal(
        await realpath(usagePath),
        await realpath(resolve(installedPackage, "bin", "unslide.mjs")),
      );

      const scaffoldSource = await readFile(resolve(consumerRoot, "report.tsx"), "utf8");
      assert.match(scaffoldSource, /from "unslide\/react"/);
      assert.match(scaffoldSource, /<PresentationViewer documentId="[0-9a-f-]{36}" \/>/);
      await assert.rejects(access(resolve(consumerRoot, "src", "unslide")), /ENOENT/);
      await assert.rejects(access(resolve(consumerRoot, "scripts", "capture.ts")), /ENOENT/);

      const businessPlan = runConsumerCli(consumerRoot, [
        "add",
        "business-review",
        "--starter",
        "business-report",
      ]);
      assert.equal((businessPlan.result as Record<string, unknown>).status, "planned");
      await assert.rejects(access(resolve(consumerRoot, "business-review.tsx")), /ENOENT/);
      const businessCreation = runConsumerCli(consumerRoot, [
        "add",
        "business-review",
        "--starter",
        "business-report",
        "--yes",
      ]);
      assert.equal((businessCreation.result as Record<string, unknown>).status, "created");
      const typecheck = run(
        "pnpm",
        ["exec", "tsc", "--noEmit", "-p", "business-review/tsconfig.json"],
        { cwd: consumerRoot },
      );
      assert.equal(typecheck.status, 0, typecheck.stdout);
      const starterElementBuild = runConsumerCli(consumerRoot, ["build", "report"]);
      assert.equal((starterElementBuild.result as Record<string, unknown>).kind, "build");
      const businessBuild = runConsumerCli(consumerRoot, ["build", "business-review"]);
      assert.equal((businessBuild.result as Record<string, unknown>).kind, "build");
      const focusedReview = runConsumerCli(consumerRoot, [
        "review",
        "business-review",
        "--page-id",
        "highlights",
        "--format",
        "json",
      ]);
      const focusedSummary = (
        (focusedReview.result as Record<string, unknown>).reports as Array<Record<string, unknown>>
      )[0];
      assert.ok(focusedSummary);
      assert.equal(focusedSummary.status, "ok");
      assert.deepEqual(focusedSummary.scope, {
        kind: "page",
        id: "highlights",
        number: 3,
      });
      assert.deepEqual(
        (focusedSummary.pages as Array<Record<string, unknown>>)
          .filter((page) => page.selected)
          .map((page) => page.id),
        ["highlights"],
      );

      const completeReview = runConsumerCli(consumerRoot, [
        "review",
        "business-review",
        "--pdf",
        "--format",
        "json",
      ]);
      const completeSummary = (
        (completeReview.result as Record<string, unknown>).reports as Array<Record<string, unknown>>
      )[0];
      assert.ok(completeSummary);
      assert.equal(completeSummary.status, "ok");
      assert.deepEqual(completeSummary.scope, { kind: "all" });
      const completePages = completeSummary.pages as Array<Record<string, unknown>>;
      assert.equal(completePages.length, 3);
      for (const page of completePages) {
        assert.equal(page.selected, true);
        assert.equal(typeof page.htmlCapture, "object");
        assert.equal(typeof page.pdfCapture, "object");
      }
      const manifest = completeSummary.manifest as Record<string, unknown>;
      assert.equal(manifest.status, "published");
      await access(manifest.path as string);

      const businessCapture = runConsumerCli(consumerRoot, ["capture", "business-review"]);
      const businessExport = runConsumerCli(consumerRoot, ["export", "business-review"]);
      const businessPdfInspection = runConsumerCli(consumerRoot, [
        "inspect-pdf",
        "business-review",
      ]);
      for (const result of [businessCapture, businessExport, businessPdfInspection]) {
        const pages = (result.result as Record<string, unknown>).pages as Array<
          Record<string, unknown>
        >;
        assert.equal(pages.length, 3);
      }
      for (const result of [businessCapture, businessPdfInspection]) {
        const pages = (result.result as Record<string, unknown>).pages as Array<
          Record<string, unknown>
        >;
        for (const page of pages) {
          assert.equal(typeof page.path, "string");
          await access(page.path as string);
        }
      }
      const businessExportPages = (businessExport.result as Record<string, unknown>).pages as Array<
        Record<string, unknown>
      >;
      assert.deepEqual(
        businessExportPages.map((page) => page.id),
        ["cover", "contents", "highlights"],
      );

      const fontFixture = await readFile(
        resolve(repositoryRoot, "tests/fixtures/assets/codicon-subset.woff2.b64"),
        "utf8",
      );
      await writeFile(
        resolve(consumerRoot, "report.woff2"),
        Buffer.from(fontFixture.trim(), "base64"),
      );
      await writeFile(
        resolve(consumerRoot, "report.ttf"),
        Buffer.from(fontFixture.trim(), "base64"),
      );
      await writeFile(
        resolve(consumerRoot, "report.otf"),
        Buffer.from(fontFixture.trim(), "base64"),
      );
      await writeFile(
        resolve(consumerRoot, "pixel.png"),
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
          "base64",
        ),
      );
      await writeFile(
        resolve(consumerRoot, "mark.svg"),
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="8" fill="#ff5a3c"/><circle cx="32" cy="32" r="14" fill="#fffdf7"/></svg>',
      );
      await writeFile(
        resolve(consumerRoot, "report.css"),
        `@font-face { font-family: FixtureIcon; src: url(FONT_DATA); }
@font-face { font-family: FixtureTtf; src: url(TTF_DATA); }
@font-face { font-family: FixtureOtf; src: url(OTF_DATA); }
@page { size: 10in 5.625in; margin: 0; }
* { box-sizing: border-box; }
:root { print-color-adjust: exact; -webkit-print-color-adjust: exact; }
body { margin: 0; }
main { width: 960px; height: 540px; padding: 64px; color: #fffdf7; background: #173b2c; font-family: Arial, "Apple SD Gothic Neo", sans-serif; }
h1 { max-width: 760px; margin: 0 0 24px; font-size: 48px; line-height: 1.05; }
p { max-width: 680px; font-size: 20px; line-height: 1.45; }
.assets { display: flex; align-items: center; gap: 20px; margin-top: 28px; }
.assets img { width: 64px; height: 64px; }
.icon { font-family: FixtureIcon; font-size: 34px; }
a { color: #ff8b73; }
`,
      );
      await writeFile(
        resolve(consumerRoot, "report.tsx"),
        `import { useId } from "react";
import React, { inlineAsset, readTextAsset, type ReportComponent } from "unslide/react";

const [styles, font, ttf, otf, raster, mark] = await Promise.all([
  readTextAsset(new URL("./report.css", import.meta.url)),
  inlineAsset(new URL("./report.woff2", import.meta.url)),
  inlineAsset(new URL("./report.ttf", import.meta.url)),
  inlineAsset(new URL("./report.otf", import.meta.url)),
  inlineAsset(new URL("./pixel.png", import.meta.url)),
  inlineAsset(new URL("./mark.svg", import.meta.url)),
]);

const Report: ReportComponent = () => {
  const headingId = useId();
  return (
  <html lang="ko">
    <head>
      <meta charSet="utf-8" />
      <meta name="unslide-protocol" content="1" />
      <title>소비자 전달 보고서 / Consumer Delivery Report</title>
      <style>{styles.replace("FONT_DATA", font).replace("TTF_DATA", ttf).replace("OTF_DATA", otf)}</style>
    </head>
    <body>
      <main data-unslide-page="delivery">
        <h1 id={headingId}>소비자 전달 보고서<br />Consumer delivery report</h1>
        <p>한국어와 English text, local assets, semantic links, and authored print color survive the packaged workflow.</p>
        <div className="assets">
          <img src={raster} alt="Raster fixture" />
          <img src={mark} alt="SVG fixture" />
          <svg width="64" height="64" viewBox="0 0 64 64" role="img" aria-label="Inline SVG"><path fill="#ff8b73" d="M32 2 62 62H2Z" /></svg>
          <span className="icon">{"\\uEA60"}</span>
          <a href="https://example.com/delivery">Delivery link</a>
        </div>
      </main>
    </body>
  </html>
  );
};
export default Report;
console.log("authored consumer output must not escape");
`,
      );

      const build = runConsumerCli(consumerRoot, ["build", "report", "--format", "json"]);
      const buildResult = build.result as Record<string, unknown>;
      assert.equal(buildResult.kind, "build");
      const inspection = runConsumerCli(consumerRoot, ["inspect", "report"]);
      const inspectionResult = inspection.result as Record<string, unknown>;
      assert.equal((inspectionResult.pages as unknown[]).length, 1);
      const capture = runConsumerCli(consumerRoot, ["capture", "report"]);
      const captureResult = capture.result as Record<string, unknown>;
      assert.equal((captureResult.pages as unknown[]).length, 1);
      const exported = runConsumerCli(consumerRoot, ["export", "report"]);
      const exportResult = exported.result as Record<string, unknown>;
      assert.equal((exportResult.pages as unknown[]).length, 1);
      const pdfInspection = runConsumerCli(consumerRoot, ["inspect-pdf", "report"]);
      const pdfInspectionResult = pdfInspection.result as Record<string, unknown>;
      assert.equal((pdfInspectionResult.pages as unknown[]).length, 1);

      const html = await readFile(resolve(consumerRoot, "artifacts", "report.html"), "utf8");
      assert.match(html, /data-unslide-page="delivery"/);
      assert.match(html, /한국어와 English text/);
      assert.match(html, /data:image\/png;base64,/);
      assert.match(html, /data:image\/svg\+xml;base64,/);
      assert.match(html, /data:font\/woff2;base64,/);
      assert.match(html, /data:font\/ttf;base64,/);
      assert.match(html, /data:font\/otf;base64,/);
      assert.match(html, /print-color-adjust:\s*exact/);
      assert.match(html, /<svg[^>]+aria-label="Inline SVG"/);
      assert.match(html, /href="https:\/\/example\.com\/delivery"/);
      assert.doesNotMatch(html, /<script|<link[^>]+stylesheet|(?:src=["']?|url\(["']?)https?:\/\//);
      const png = await readFile(
        resolve(consumerRoot, ".tmp", "captures", "report", "page-01.png"),
      );
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [960, 540]);

      for (const [evidence, bytes] of [
        [buildResult.html, Buffer.from(html)],
        [inspectionResult.html, Buffer.from(html)],
      ] as const) {
        const file = evidence as Record<string, unknown>;
        assert.equal(file.path, resolve(canonicalConsumerRoot, "artifacts", "report.html"));
        assert.equal(file.bytes, bytes.byteLength);
        assert.equal(file.sha256, sha256(bytes));
      }
      const capturedPage = (captureResult.pages as Array<Record<string, unknown>>)[0];
      assert.equal(capturedPage?.number, 1);
      assert.equal(capturedPage?.id, "delivery");
      assert.equal(
        capturedPage?.path,
        resolve(canonicalConsumerRoot, ".tmp/captures/report/page-01.png"),
      );
      assert.equal(capturedPage?.widthPixels, 960);
      assert.equal(capturedPage?.heightPixels, 540);
      assert.equal(capturedPage?.bytes, png.byteLength);
      assert.equal(capturedPage?.sha256, sha256(png));

      const pdfPath = resolve(consumerRoot, "artifacts", "report.pdf");
      const pdfBytes = await readFile(pdfPath);
      assert.equal(pdfBytes.subarray(0, 5).toString(), "%PDF-");
      const pdfEvidence = exportResult.pdf as Record<string, unknown>;
      assert.equal(pdfEvidence.path, resolve(canonicalConsumerRoot, "artifacts", "report.pdf"));
      assert.equal(pdfEvidence.bytes, pdfBytes.byteLength);
      assert.equal(pdfEvidence.sha256, sha256(pdfBytes));
      const exportedPage = (exportResult.pages as Array<Record<string, unknown>>)[0];
      assert.equal(exportedPage?.number, 1);
      assert.equal(exportedPage?.id, "delivery");
      assert.ok(Math.abs(Number(exportedPage?.widthPoints) - 720) <= 1);
      assert.ok(Math.abs(Number(exportedPage?.heightPoints) - 405) <= 1);
      const firstContract = await pdfContract(new Uint8Array(pdfBytes));
      assert.equal(firstContract.pageCount, 1);
      assert.ok(Math.abs(firstContract.widthPoints - 720) <= 1);
      assert.ok(Math.abs(firstContract.heightPoints - 405) <= 1);
      assert.equal(firstContract.language, "ko");
      assert.equal(firstContract.title, "소비자 전달 보고서 / Consumer Delivery Report");
      assert.equal(firstContract.creator, "Chromium");
      assert.match(String(firstContract.producer), /^Skia\/PDF/);
      assert.equal(firstContract.hasStructTree, true);
      assert.equal(firstContract.marked, true);
      assert.equal(firstContract.hasForms, false);
      assert.equal(firstContract.hasSignatures, false);
      assert.match(firstContract.outline.join(" "), /소비자 전달 보고서/);
      assert.match(firstContract.text, /한국어와\s+English text/);
      assert.deepEqual(firstContract.links, ["https://example.com/delivery"]);
      assert.match(firstContract.structure, /"role":"H1"/);

      const pdfPngPath = resolve(consumerRoot, ".tmp", "pdf-captures", "report", "page-01.png");
      const firstPdfPng = await readFile(pdfPngPath);
      assert.deepEqual([firstPdfPng.readUInt32BE(16), firstPdfPng.readUInt32BE(20)], [960, 540]);
      assert.deepEqual(await pixelAt(pdfPngPath, 10, 10), [23, 59, 44, 255]);
      const inspectedPdfPage = (pdfInspectionResult.pages as Array<Record<string, unknown>>)[0];
      assert.equal(inspectedPdfPage?.number, 1);
      assert.equal(
        inspectedPdfPage?.path,
        resolve(canonicalConsumerRoot, ".tmp/pdf-captures/report/page-01.png"),
      );
      assert.equal(inspectedPdfPage?.widthPixels, 960);
      assert.equal(inspectedPdfPage?.heightPixels, 540);
      assert.equal(inspectedPdfPage?.bytes, firstPdfPng.byteLength);
      assert.equal(inspectedPdfPage?.sha256, sha256(firstPdfPng));

      runConsumerCli(consumerRoot, ["export", "report"]);
      runConsumerCli(consumerRoot, ["inspect-pdf", "report"]);
      const secondContract = await pdfContract(new Uint8Array(await readFile(pdfPath)));
      assert.deepEqual(secondContract, firstContract);
      assert.equal(sha256(await readFile(pdfPngPath)), sha256(firstPdfPng));

      for (const format of ["toon", "json"] as const) {
        const failure = runConsumerCliFailure(consumerRoot, [
          "build",
          "missing",
          "--format",
          format,
        ]);
        assert.equal(failure.resultSchemaVersion, 1);
        assert.equal(failure.status, "error");
        assert.equal((failure.error as Record<string, unknown>).code, "report-not-found");
      }

      await writeFile(
        resolve(consumerRoot, "artifacts", "report.html"),
        html.replace('name="unslide-protocol" content="1"', 'name="unslide-protocol" content="2"'),
      );
      const artifactVersion = runConsumerCliFailure(consumerRoot, ["inspect", "report"]);
      assert.match(
        JSON.stringify(artifactVersion),
        /Unsupported artifact protocol version.*automatic migration is not available/,
      );

      const configPath = resolve(consumerRoot, "unslide.json");
      await writeFile(
        configPath,
        (await readFile(configPath, "utf8")).replace('"version": 1', '"version": 2'),
      );
      const configVersion = runConsumerCliFailure(consumerRoot, []);
      assert.match(
        JSON.stringify(configVersion),
        /Unsupported unslide\.json version 2.*automatic migration is not available/,
      );
    } finally {
      await rm(bundleDirectory, { recursive: true, force: true });
      await rm(consumerRoot, { recursive: true, force: true });
    }
  },
);
