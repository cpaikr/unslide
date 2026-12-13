import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { validateProjectConfigContents } from "../src/unslide/config.js";
import {
  createExecutionEvidence,
  encodeEnvelope,
  successEnvelope,
  toolVersion,
} from "../src/unslide/results.js";
import { runUnslide } from "./runtime.js";

test("results encode as one compact JSON line", () => {
  const envelope = successEnvelope(
    "build",
    {
      kind: "build",
      report: "quarterly-review",
      html: { path: "/reports/quarterly-review.html", bytes: 42, sha256: "a".repeat(64) },
    },
    createExecutionEvidence(),
  );
  assert.equal(
    encodeEnvelope(envelope),
    `{"resultSchemaVersion":1,"toolVersion":${JSON.stringify(toolVersion)},"command":"build","status":"ok","result":{"kind":"build","report":"quarterly-review","html":{"path":"/reports/quarterly-review.html","bytes":42,"sha256":"${"a".repeat(64)}"}},"warnings":[],"timings":[],"help":[]}\n`,
  );
});

test("loaded configuration skips a manifest candidate that aliases an existing output", async () => {
  const projectRoot = await mkdtemp(resolve(tmpdir(), "unslide-manifest-alias-"));
  const configPath = resolve(projectRoot, "unslide.json");
  try {
    await mkdir(resolve(projectRoot, "artifacts"));
    await writeFile(resolve(projectRoot, "report.tsx"), "export default null;\n");
    await writeFile(resolve(projectRoot, "artifacts", "report.pdf"), "existing output");
    await symlink("report.pdf", resolve(projectRoot, "artifacts", "report.review.json"));
    const configText = JSON.stringify({
      version: 1,
      reports: { report: { source: "report.tsx" } },
    });

    const config = await runUnslide(validateProjectConfigContents(configPath, configText));
    assert.equal(
      config.reports.report?.manifestPath,
      resolve(projectRoot, "artifacts", "report.review-2.json"),
    );
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

test("loaded configuration skips a derived manifest candidate that resolves outside the project", async () => {
  const projectRoot = await mkdtemp(resolve(tmpdir(), "unslide-manifest-outside-"));
  const outsideRoot = await mkdtemp(resolve(tmpdir(), "unslide-manifest-target-"));
  const configPath = resolve(projectRoot, "unslide.json");
  try {
    await mkdir(resolve(projectRoot, "artifacts"));
    await writeFile(resolve(projectRoot, "report.tsx"), "export default null;\n");
    await writeFile(resolve(outsideRoot, "manifest.json"), "outside");
    await symlink(
      resolve(outsideRoot, "manifest.json"),
      resolve(projectRoot, "artifacts", "report.review.json"),
    );
    const configText = JSON.stringify({
      version: 1,
      reports: { report: { source: "report.tsx" } },
    });

    const config = await runUnslide(validateProjectConfigContents(configPath, configText));
    assert.equal(
      config.reports.report?.manifestPath,
      resolve(projectRoot, "artifacts", "report.review-2.json"),
    );
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
    await rm(outsideRoot, { recursive: true, force: true });
  }
});
