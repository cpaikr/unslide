import { pathToFileURL } from "node:url";
import { isValidElement } from "react";
import { tsImport } from "tsx/esm/api";
import { Effect } from "effect";
import type { ReportConfig } from "./config.js";
import { commandFailure } from "./failures.js";
import { withLogPhase } from "./logging.js";
import { writeReportHtml } from "./render.js";

export interface BuildResult {
  name: string;
  htmlPath: string;
}

export const buildReport = Effect.fn("build.buildReport")(function* (report: ReportConfig) {
  const context = { command: "build", path: report.sourcePath, report: report.name } as const;
  const entryModule = yield* withLogPhase(
    Effect.tryPromise({
      // A bare absolute path is not a portable ESM specifier: Windows drive letters parse as a URL
      // scheme and "#" or "%" in a directory name are read as URL syntax.
      try: () =>
        tsImport(pathToFileURL(report.sourcePath).href, import.meta.url) as Promise<
          Record<string, unknown>
        >,
      catch: (cause) =>
        commandFailure(
          cause,
          context,
          `Cannot load source for report "${report.name}": ${cause instanceof Error ? cause.message : String(cause)}`,
        ),
    }),
    "source.load",
    { path: report.sourcePath, report: report.name },
  );

  if (!isValidElement(entryModule.default)) {
    return yield* commandFailure(
      new Error("Invalid report source export"),
      context,
      `Report "${report.name}" source must export one complete React document as its default export.`,
    );
  }

  yield* writeReportHtml({ document: entryModule.default, outputPath: report.htmlPath }).pipe(
    Effect.mapError((cause) => commandFailure(cause, context)),
  );
  return { name: report.name, htmlPath: report.htmlPath };
});
