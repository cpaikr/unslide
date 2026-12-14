#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { accessSync, constants, realpathSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import { Cause, Effect, Exit } from "effect";
import { buildReport } from "./unslide/build.js";
import { captureHtmlPages } from "./unslide/capture.js";
import {
  type CommandName,
  parseCommand,
  parseGlobalOptions,
  parsedCommandName,
  topHelp,
  type ParsedCommand,
} from "./unslide/cli-command.js";
import { getReport, loadProjectConfig } from "./unslide/config.js";
import { readEmbeddedNotes } from "./unslide/embedded-notes.js";
import {
  combineCliFailures,
  commandFailure,
  type CliFailure,
  type CommandFailure,
} from "./unslide/failures.js";
import { addReport, initializeProject, type InitResult } from "./unslide/init.js";
import { inspectHtmlArtifact } from "./unslide/inspect.js";
import { provideCliLogging, withLogPhase } from "./unslide/logging.js";
import type { ArtifactDiagnostic } from "./unslide/protocol.js";
import {
  createExecutionEvidence,
  encodeEnvelope,
  errorEnvelope,
  fileEvidence,
  pathState,
  reportState,
  successEnvelope,
  toolName,
  toolVersion,
  type CommandResult,
  type DiagnosticSummary,
  type ExecutionEvidence,
  type ProjectChangeFailure,
  type ProjectChangeResult,
  type PartialCommandResult,
  type ReviewSummary,
  type ResultEnvelope,
  type ResultError,
  withStepTiming,
} from "./unslide/results.js";
import { applicationLayer } from "./unslide/runtime.js";
import { reviewReport } from "./unslide/review.js";

const LOG_LEVEL_ENV = "UNSLIDE_LOG_LEVEL";
const DEFAULT_DIAGNOSTIC_LIMIT = 10;
const DEFAULT_DIAGNOSTIC_TEXT_LIMIT = 1_000;

interface CommandOutcome {
  readonly command: CommandName;
  readonly exitCode: 0 | 1 | 2;
  readonly result?: CommandResult | PartialCommandResult;
  readonly error?: ResultError;
  readonly help: readonly string[];
}

interface InvocationOutput {
  readonly exitCode: 0 | 1 | 2;
  readonly envelope: ResultEnvelope;
}

function executablePath(): string {
  return resolve(process.env.UNSLIDE_BIN ?? process.argv[1] ?? "unslide");
}

function canonicalExecutable(path: string): string | undefined {
  try {
    accessSync(path, constants.X_OK);
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function pathResolvesToCurrentExecutable(executable: string): boolean {
  const current = canonicalExecutable(executable);
  if (!current) return false;
  return (process.env.PATH ?? "").split(delimiter).some((entry) => {
    const candidate = resolve(entry || ".", "unslide");
    return canonicalExecutable(candidate) === current;
  });
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function commandInvocation(): string {
  if (process.env.UNSLIDE_INVOCATION) return process.env.UNSLIDE_INVOCATION;
  if (process.env.npm_lifecycle_event === "unslide") {
    const packageManager = process.env.npm_config_user_agent?.split("/")[0];
    if (packageManager === "npm") return "npm --silent run unslide";
    if (packageManager === "yarn") return "yarn --silent run unslide";
    return "pnpm --silent run unslide";
  }
  const executable = executablePath();
  return pathResolvesToCurrentExecutable(executable) ? "unslide" : shellQuote(executable);
}

const CLI_INVOCATION = commandInvocation();

function recoveryCommand(command: string, value?: string): string {
  return `Run ${CLI_INVOCATION} ${command}${value ? ` ${value}` : ""}`;
}

function shellArgument(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : shellQuote(value);
}

function fullDiagnosticCommand(rawArguments: readonly string[]): string {
  const commandArguments: string[] = [];
  for (let index = 0; index < rawArguments.length; index += 1) {
    const argument = rawArguments[index] as string;
    if (argument === "--log-level") {
      index += 1;
      continue;
    }
    if (argument !== "--full") commandArguments.push(argument);
  }
  return `Run ${CLI_INVOCATION} ${commandArguments.map(shellArgument).join(" ")} --full`;
}

function withoutPageSelectorCommand(rawArguments: readonly string[]): string {
  const commandArguments: string[] = [];
  for (let index = 0; index < rawArguments.length; index += 1) {
    const argument = rawArguments[index] as string;
    if (argument === "--log-level" || argument === "--page-id" || argument === "--page-number") {
      index += 1;
      continue;
    }
    commandArguments.push(argument);
  }
  return `Run ${CLI_INVOCATION} ${commandArguments.map(shellArgument).join(" ")}`;
}

function truncateText(value: string): { readonly text: string; readonly totalChars?: number } {
  const characters = [...value];
  if (characters.length <= DEFAULT_DIAGNOSTIC_TEXT_LIMIT) return { text: value };
  return {
    text: `${characters.slice(0, DEFAULT_DIAGNOSTIC_TEXT_LIMIT - 1).join("")}…`,
    totalChars: characters.length,
  };
}

function diagnosticSummary(
  issues: readonly ArtifactDiagnostic[],
  full: boolean,
): DiagnosticSummary {
  const selected = full ? issues : issues.slice(0, DEFAULT_DIAGNOSTIC_LIMIT);
  let textTruncated = false;
  const rows = selected.map((issue) => {
    const message = full ? { text: issue.message } : truncateText(issue.message);
    const resource =
      issue.resource === undefined
        ? undefined
        : full
          ? { text: issue.resource }
          : truncateText(issue.resource);
    textTruncated ||= message.totalChars !== undefined || resource?.totalChars !== undefined;
    return {
      source: issue.source,
      code: issue.code,
      message: message.text,
      ...(message.totalChars === undefined ? {} : { messageTotalChars: message.totalChars }),
      ...(issue.pageId === undefined ? {} : { pageId: issue.pageId }),
      ...(resource === undefined ? {} : { resource: resource.text }),
      ...(resource?.totalChars === undefined ? {} : { resourceTotalChars: resource.totalChars }),
    };
  });
  return {
    shown: selected.length,
    total: issues.length,
    truncated: !full && (selected.length < issues.length || textTruncated),
    issues: rows,
  };
}

function authorDetail(value: string): string {
  return truncateText(value).text;
}

function commandFailureResult(
  failure: CommandFailure,
  rawArguments: readonly string[],
): { readonly error: ResultError; readonly help: readonly string[] } {
  const full = rawArguments.includes("--full");
  const artifact = failure.artifact === "pdf" || failure.command === "inspect-pdf" ? "PDF" : "HTML";
  const context = {
    ...(failure.path ? { path: resolve(failure.path) } : {}),
    ...(failure.report ? { report: failure.report } : {}),
  };
  if (failure.code === "usage") {
    return {
      error: {
        code: "usage",
        message: failure.message,
        ...context,
      },
      help: [withoutPageSelectorCommand(rawArguments)],
    };
  }
  if (failure.code === "artifact-not-found") {
    return {
      error: { code: failure.code, message: `${artifact} artifact was not found.`, ...context },
      help: failure.report
        ? [recoveryCommand(artifact === "PDF" ? "export" : "build", failure.report)]
        : [],
    };
  }
  if (failure.code === "artifact-invalid") {
    const diagnostics =
      failure.issues && failure.issues.length > 0
        ? diagnosticSummary(failure.issues, full)
        : undefined;
    return {
      error: {
        code: failure.code,
        message: `${artifact} artifact is invalid.`,
        ...context,
        ...(failure.message ? { detail: authorDetail(failure.message) } : {}),
        ...(diagnostics ? { diagnostics } : {}),
      },
      help: [
        // A rebuild would replace the file and lose the notes that could not be read.
        ...(failure.report && failure.command !== "notes"
          ? [recoveryCommand(artifact === "PDF" ? "export" : "build", failure.report)]
          : []),
        ...(diagnostics?.truncated ? [fullDiagnosticCommand(rawArguments)] : []),
      ],
    };
  }
  if (failure.code === "browser-not-installed") {
    return {
      error: {
        code: failure.code,
        message: "The canonical Chromium browser is not installed.",
      },
      help: ["Run pnpm dlx playwright@1.65.2 install chromium"],
    };
  }
  if (failure.code === "source-not-found") {
    return {
      error: {
        code: failure.code,
        message: "Report source was not found.",
        ...context,
        ...(failure.message ? { detail: authorDetail(failure.message) } : {}),
      },
      help: [],
    };
  }
  return {
    error: {
      code: "command-failed",
      message: `${failure.command === "home" ? "Project discovery" : failure.command} failed.`,
      ...context,
      ...(failure.message ? { detail: authorDetail(failure.message) } : {}),
    },
    help: [],
  };
}

function cliFailureResult(
  failure: CliFailure,
  command: CommandName,
  rawArguments: readonly string[],
): CommandOutcome {
  if (failure._tag === "ProjectNotFound") {
    return {
      command,
      exitCode: 1,
      error: {
        code: "project-not-found",
        message: `No unslide.json project configuration was found from ${failure.startDirectory}.`,
      },
      help: [recoveryCommand("init")],
    };
  }
  if (failure._tag === "ProjectConfigFailure") {
    const code =
      failure.code ??
      (failure.phase === "read" ? "project-config-unreadable" : "project-config-invalid");
    const detail = failure.detail ?? failure.message;
    return {
      command,
      exitCode: 1,
      error: {
        code,
        message:
          code === "command-failed"
            ? "Project configuration loading failed."
            : code === "project-config-unreadable"
              ? "Project configuration cannot be read."
              : "Project configuration is invalid.",
        ...(code === "command-failed" ? {} : { path: resolve(failure.path) }),
        detail: authorDetail(detail),
      },
      help: [],
    };
  }
  if (failure._tag === "ReportNotFound") {
    return {
      command,
      exitCode: 1,
      error: {
        code: "report-not-found",
        message: `Report ${JSON.stringify(failure.report)} is not configured.`,
        availableReports: [...failure.availableReports],
      },
      help: [recoveryCommand(command === "unknown" ? "build" : command, "<name>")],
    };
  }
  if (failure._tag === "InitOperationFailure") {
    return {
      command,
      exitCode: 1,
      error: {
        code: "command-failed",
        message: "Initialization failed after completing some file work.",
        detail: authorDetail(failure.message),
        path: resolve(failure.projectRoot),
        report: failure.reportName,
      },
      result: {
        kind: "project-change",
        operation: "init",
        projectRoot: resolve(failure.projectRoot),
        report: failure.reportName,
        starter: failure.starter,
        status: "failed",
        files: failure.files.map((file) => ({
          path: resolve(file.path),
          status: file.state,
        })),
      },
      help: [
        recoveryCommand(
          "init",
          `--name ${shellArgument(failure.reportName)}${failure.starter === "minimal" ? "" : ` --starter ${failure.starter}`} --yes`,
        ),
      ],
    };
  }
  const presented = commandFailureResult(failure, rawArguments);
  return { command, exitCode: failure.code === "usage" ? 2 : 1, ...presented };
}

function projectChange(result: InitResult): ProjectChangeResult {
  const base = {
    kind: "project-change",
    operation: result.operation,
    projectRoot: resolve(result.projectRoot),
    report: result.reportName,
    starter: result.starter,
  } as const;
  if (result.status === "planned") {
    return {
      ...base,
      status: result.status,
      files: result.files.map((file) => ({
        path: resolve(file.path),
        status: file.state as "create" | "unchanged",
      })),
    };
  }
  if (result.status === "created") {
    return {
      ...base,
      status: result.status,
      files: result.files.map((file) => ({
        path: resolve(file.path),
        status: file.state as "created" | "unchanged",
      })),
    };
  }
  return {
    ...base,
    status: "unchanged",
    files: result.files.map((file) => ({ path: resolve(file.path), status: "unchanged" })),
  };
}

const executeNotes = Effect.fn("cli.executeNotes")(function* (
  htmlPath: string,
  evidence: ExecutionEvidence,
  report?: string,
) {
  const saved = yield* withStepTiming(
    readEmbeddedNotes(htmlPath).pipe(
      Effect.mapError((cause) =>
        commandFailure(cause, { command: "notes", ...(report ? { report } : {}) }),
      ),
    ),
    "notes.read",
    evidence,
  );
  if (saved.dropped > 0) {
    evidence.warnings.push({
      code: "notes-entries-ignored",
      message: `${saved.dropped} embedded note entries do not match notes format v1 and were left out.`,
      path: saved.inputPath,
    });
  }
  return {
    command: "notes",
    exitCode: 0,
    result: {
      kind: "notes",
      ...(report ? { report } : {}),
      html: yield* fileEvidence(saved.inputPath),
      ...(saved.documentId === undefined ? {} : { documentId: saved.documentId }),
      pages: saved.pages,
    },
    help: [],
  } satisfies CommandOutcome;
});

const executeCommand = Effect.fn("cli.executeCommand")(function* (
  parsed: ParsedCommand,
  evidence: ExecutionEvidence,
  rawArguments: readonly string[],
) {
  const command = parsedCommandName(parsed);
  if (parsed.kind === "help") {
    return { command, exitCode: 0, result: parsed.help, help: [] } satisfies CommandOutcome;
  }
  if (parsed.kind === "version") {
    return {
      command,
      exitCode: 0,
      result: { kind: "version", name: toolName, version: toolVersion },
      help: [],
    } satisfies CommandOutcome;
  }
  if (parsed.kind === "home") {
    const config = yield* withStepTiming(
      withLogPhase(loadProjectConfig(), "project.load"),
      "project.load",
      evidence,
    );
    const reports = yield* withStepTiming(
      Effect.all(Object.values(config.reports).map((report) => reportState(report))),
      "reports.scan",
      evidence,
    );
    const missingHtml = reports.some((report) => !report.html.exists);
    const presentHtml = reports.some((report) => report.html.exists);
    return {
      command,
      exitCode: 0,
      result: { kind: "home", projectRoot: config.projectRoot, reports },
      help: [
        ...(missingHtml ? [recoveryCommand("build", "<name>")] : []),
        ...(presentHtml
          ? [recoveryCommand("inspect", "<name>"), recoveryCommand("capture", "<name>")]
          : []),
        ...(!presentHtml ? [recoveryCommand("--help")] : []),
      ],
    } satisfies CommandOutcome;
  }
  if (parsed.kind === "init" || parsed.kind === "add") {
    const change = Effect.gen(function* () {
      if (parsed.kind === "init") {
        return yield* initializeProject(process.cwd(), parsed.name, parsed.write, parsed.starter);
      }
      const project = yield* loadProjectConfig();
      return yield* addReport(project, parsed.name, parsed.write, parsed.starter);
    });
    const init = yield* withStepTiming(
      withLogPhase(change, parsed.write ? `project.${parsed.kind}` : "project.plan", {
        report: parsed.name,
      }),
      parsed.write ? `project.${parsed.kind}` : "project.plan",
      evidence,
    );
    if (!init.sensitiveOutputsIgnored) {
      evidence.warnings.push({
        code: "sensitive-output-not-ignored",
        message: "Conventional report outputs are not covered by the existing .gitignore.",
        path: resolve(init.projectRoot, ".gitignore"),
      });
    }
    const name =
      parsed.kind === "init" && parsed.nameWasExplicit
        ? ` --name ${shellArgument(parsed.name)}`
        : "";
    const retryCommand = `${CLI_INVOCATION} ${
      parsed.kind === "init" ? `init${name}` : `add ${shellArgument(parsed.name)}`
    }${parsed.starter === "minimal" ? "" : ` --starter ${parsed.starter}`} --yes`;
    if (init.status === "conflict") {
      const result = {
        kind: "project-change",
        operation: init.operation,
        projectRoot: resolve(init.projectRoot),
        report: init.reportName,
        starter: init.starter,
        status: "conflict",
        files: init.files.map((file) => ({
          path: resolve(file.path),
          status: file.state as "create" | "unchanged" | "conflict",
        })),
      } satisfies ProjectChangeFailure;
      return {
        command,
        exitCode: 1,
        result,
        error: {
          code: "command-failed",
          message: `${parsed.kind === "init" ? "Initialization" : "Addition"} would overwrite files with different contents.`,
        },
        help: [`Run ${retryCommand} after reconciling the conflicting files`],
      } satisfies CommandOutcome;
    }
    const result = projectChange(init as InitResult);
    return {
      command,
      exitCode: 0,
      result,
      help: init.status === "planned" ? [`Run ${retryCommand} to create these files`] : [],
    } satisfies CommandOutcome;
  }

  if (parsed.kind === "inspect" && parsed.target.kind === "artifact") {
    const inspection = yield* withStepTiming(
      inspectHtmlArtifact(parsed.target.path),
      "html.inspect",
      evidence,
    );
    const html = yield* fileEvidence(inspection.inputPath);
    return {
      command,
      exitCode: 0,
      result: {
        kind: "inspect",
        html,
        pages: inspection.pages.map((page) => ({
          id: page.id,
          number: page.index + 1,
          element: page.tagName,
        })),
      },
      help: [],
    } satisfies CommandOutcome;
  }

  if (parsed.kind === "notes" && parsed.target.kind === "artifact") {
    return yield* executeNotes(parsed.target.path, evidence);
  }

  if (parsed.kind === "capture" && parsed.target.kind === "artifact") {
    const capture = yield* withStepTiming(
      captureHtmlPages(parsed.target.path, parsed.target.output, parsed.selector),
      "html.capture",
      evidence,
    );
    const pages = yield* Effect.forEach(capture.pages, (page) =>
      fileEvidence(page.outputPath).pipe(
        Effect.map((file) => ({
          id: page.id,
          number: page.index + 1,
          path: file.path,
          widthPixels: page.width,
          heightPixels: page.height,
          bytes: file.bytes,
          sha256: file.sha256,
        })),
      ),
    );
    const selected = pages[0];
    return {
      command,
      exitCode: 0,
      result: {
        kind: "capture",
        html: yield* fileEvidence(capture.inputPath),
        scope:
          parsed.selector && selected
            ? { kind: "page", id: selected.id, number: selected.number }
            : { kind: "all" },
        output: yield* pathState(capture.outputDirectory, "directory"),
        pages,
      },
      help: [],
    } satisfies CommandOutcome;
  }

  if (parsed.kind === "export" && parsed.target.kind === "artifact") {
    const target = parsed.target;
    const { exportHtmlPdf } = yield* Effect.tryPromise({
      try: () => import("./unslide/pdf.js"),
      catch: (cause) => commandFailure(cause, { command: "export", path: resolve(target.path) }),
    });
    const exported = yield* withStepTiming(
      exportHtmlPdf(target.path, target.output),
      "pdf.export",
      evidence,
    );
    return {
      command,
      exitCode: 0,
      result: {
        kind: "export",
        html: yield* fileEvidence(exported.inputPath),
        pdf: yield* fileEvidence(exported.outputPath),
        pages: exported.pages.map((page) => ({
          number: page.index,
          id: page.id,
          widthPoints: page.widthPoints,
          heightPoints: page.heightPoints,
        })),
      },
      help: [],
    } satisfies CommandOutcome;
  }

  if (parsed.kind === "inspect-pdf" && parsed.target.kind === "artifact") {
    const target = parsed.target;
    const { inspectPdfPages } = yield* Effect.tryPromise({
      try: () => import("./unslide/pdf-inspection.js"),
      catch: (cause) =>
        commandFailure(cause, {
          command: "inspect-pdf",
          path: resolve(target.path),
        }),
    });
    const inspection = yield* withStepTiming(
      inspectPdfPages(target.path, target.output, parsed.pageNumber),
      "pdf.inspect",
      evidence,
    );
    const pdf = yield* fileEvidence(inspection.inputPath);
    const pages = yield* Effect.forEach(inspection.pages, (page) =>
      fileEvidence(page.outputPath).pipe(
        Effect.map((file) => ({
          number: page.index,
          path: file.path,
          widthPixels: page.width,
          heightPixels: page.height,
          bytes: file.bytes,
          sha256: file.sha256,
        })),
      ),
    );
    return {
      command,
      exitCode: 0,
      result: {
        kind: "inspect-pdf",
        pdf,
        scope:
          parsed.pageNumber === undefined
            ? { kind: "all" }
            : { kind: "page", number: parsed.pageNumber },
        output: yield* pathState(inspection.outputDirectory, "directory"),
        pages,
      },
      help: [],
    } satisfies CommandOutcome;
  }

  const config = yield* withStepTiming(
    withLogPhase(loadProjectConfig(), "project.load"),
    "project.load",
    evidence,
  );
  if (parsed.kind === "review") {
    const reports =
      parsed.target.kind === "all"
        ? [...Object.values(config.reports)].sort((left, right) =>
            left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
          )
        : [yield* getReport(config, parsed.target.report)];
    const summaries: ReviewSummary[] = [];
    const reviewHelp = new Set<string>();
    let reviewExitCode: 0 | 1 | 2 = 0;
    let hasCommandFailure = false;
    for (const report of reports) {
      const attempt = yield* reviewReport(report, {
        pdf: parsed.pdf,
        ...(parsed.target.kind === "report" && parsed.target.selector
          ? { selector: parsed.target.selector }
          : {}),
      });
      if (attempt.status === "ok") {
        summaries.push({
          status: "ok",
          report: attempt.report,
          requestedScope: attempt.requestedScope,
          scope: attempt.scope,
          html: attempt.html,
          ...(attempt.pdf ? { pdf: attempt.pdf } : {}),
          pages: attempt.pages,
          steps: attempt.steps,
          warnings: attempt.evidence.warnings,
          timings: attempt.evidence.timings,
          manifest: { status: "published", ...attempt.manifest },
        });
        continue;
      }
      const failure = cliFailureResult(attempt.failure, "review", rawArguments);
      for (const help of failure.help) reviewHelp.add(help);
      hasCommandFailure ||= failure.exitCode === 1;
      reviewExitCode = failure.exitCode === 2 ? 2 : (Math.max(reviewExitCode, 1) as 1 | 2);
      summaries.push({
        status: "error",
        report: attempt.report,
        requestedScope: attempt.requestedScope,
        ...(attempt.scope ? { scope: attempt.scope } : {}),
        ...(attempt.html ? { html: attempt.html } : {}),
        ...(attempt.pdf ? { pdf: attempt.pdf } : {}),
        pages: attempt.pages,
        steps: attempt.steps,
        warnings: attempt.evidence.warnings,
        timings: attempt.evidence.timings,
        manifest: { status: "unchanged", state: attempt.manifestState },
        error: failure.error as ResultError,
      });
    }
    const result = { kind: "review", reports: summaries } as const;
    if (reviewExitCode !== 0) {
      return {
        command,
        exitCode: reviewExitCode,
        result,
        error: {
          code: reviewExitCode === 2 ? "usage" : "command-failed",
          message:
            reviewExitCode === 2
              ? hasCommandFailure
                ? "One or more reports were rejected by invalid review input, and one or more reports failed review."
                : "One or more reports were rejected by invalid review input."
              : "One or more reports failed review.",
        },
        help: [...reviewHelp],
      } satisfies CommandOutcome;
    }
    return { command, exitCode: 0, result, help: [] } satisfies CommandOutcome;
  }

  if (parsed.kind === "notes") {
    if (parsed.target.kind !== "report") return yield* Effect.die("Artifact notes already handled");
    const report = yield* getReport(config, parsed.target.report);
    return yield* executeNotes(report.htmlPath, evidence, report.name);
  }

  const reportName =
    parsed.kind === "report" || parsed.kind === "build"
      ? parsed.report
      : parsed.kind === "inspect"
        ? parsed.target.kind === "report"
          ? parsed.target.report
          : yield* Effect.die("Artifact inspection already handled")
        : parsed.kind === "capture" || parsed.kind === "export"
          ? parsed.target.kind === "report"
            ? parsed.target.report
            : yield* Effect.die("Artifact workflow already handled")
          : parsed.kind === "inspect-pdf"
            ? parsed.target.kind === "report"
              ? parsed.target.report
              : yield* Effect.die("Artifact PDF inspection already handled")
            : yield* Effect.die("Command does not select a report");
  const report = yield* getReport(config, reportName);

  if (parsed.kind === "report") {
    return {
      command,
      exitCode: 0,
      result: { kind: "report", report: yield* reportState(report) },
      help: [],
    } satisfies CommandOutcome;
  }

  if (parsed.kind === "build") {
    const built = yield* withStepTiming(buildReport(report), "report.build", evidence);
    return {
      command,
      exitCode: 0,
      result: { kind: "build", report: report.name, html: yield* fileEvidence(built.htmlPath) },
      help: [recoveryCommand("inspect", report.name), recoveryCommand("capture", report.name)],
    } satisfies CommandOutcome;
  }
  if (parsed.kind === "inspect") {
    const inspection = yield* withStepTiming(
      inspectHtmlArtifact(report.htmlPath).pipe(
        Effect.mapError((cause) =>
          commandFailure(cause, {
            command: "inspect",
            path: report.htmlPath,
            report: report.name,
          }),
        ),
      ),
      "html.inspect",
      evidence,
    );
    return {
      command,
      exitCode: 0,
      result: {
        kind: "inspect",
        html: yield* fileEvidence(inspection.inputPath),
        pages: inspection.pages.map((page) => ({
          id: page.id,
          number: page.index + 1,
          element: page.tagName,
        })),
      },
      help: [],
    } satisfies CommandOutcome;
  }
  if (parsed.kind === "capture") {
    const capture = yield* withStepTiming(
      captureHtmlPages(report.htmlPath, report.captureDirectory, parsed.selector).pipe(
        Effect.mapError((cause) =>
          commandFailure(cause, {
            command: "capture",
            path: report.htmlPath,
            report: report.name,
          }),
        ),
      ),
      "html.capture",
      evidence,
    );
    const pages = yield* Effect.forEach(capture.pages, (page) =>
      fileEvidence(page.outputPath).pipe(
        Effect.map((file) => ({
          id: page.id,
          number: page.index + 1,
          path: file.path,
          widthPixels: page.width,
          heightPixels: page.height,
          bytes: file.bytes,
          sha256: file.sha256,
        })),
      ),
    );
    const selected = pages[0];
    return {
      command,
      exitCode: 0,
      result: {
        kind: "capture",
        report: report.name,
        html: yield* fileEvidence(capture.inputPath),
        scope:
          parsed.selector && selected
            ? { kind: "page", id: selected.id, number: selected.number }
            : { kind: "all" },
        output: yield* pathState(capture.outputDirectory, "directory"),
        pages,
      },
      help: [],
    } satisfies CommandOutcome;
  }
  if (parsed.kind === "export") {
    const { exportHtmlPdf } = yield* Effect.tryPromise({
      try: () => import("./unslide/pdf.js"),
      catch: (cause) =>
        commandFailure(cause, {
          command: "export",
          path: report.htmlPath,
          report: report.name,
        }),
    });
    const exported = yield* withStepTiming(
      exportHtmlPdf(report.htmlPath, report.pdfPath).pipe(
        Effect.mapError((cause) =>
          commandFailure(cause, { command: "export", report: report.name }),
        ),
      ),
      "pdf.export",
      evidence,
    );
    return {
      command,
      exitCode: 0,
      result: {
        kind: "export",
        report: report.name,
        html: yield* fileEvidence(exported.inputPath),
        pdf: yield* fileEvidence(exported.outputPath),
        pages: exported.pages.map((page) => ({
          number: page.index,
          id: page.id,
          widthPoints: page.widthPoints,
          heightPoints: page.heightPoints,
        })),
      },
      help: [recoveryCommand("inspect-pdf", report.name)],
    } satisfies CommandOutcome;
  }

  const { inspectPdfPages } = yield* Effect.tryPromise({
    try: () => import("./unslide/pdf-inspection.js"),
    catch: (cause) =>
      commandFailure(cause, {
        command: "inspect-pdf",
        path: report.pdfPath,
        report: report.name,
      }),
  });
  const inspection = yield* withStepTiming(
    inspectPdfPages(report.pdfPath, report.pdfCaptureDirectory, parsed.pageNumber).pipe(
      Effect.mapError((cause) =>
        commandFailure(cause, {
          command: "inspect-pdf",
          path: report.pdfPath,
          report: report.name,
        }),
      ),
    ),
    "pdf.inspect",
    evidence,
  );
  const pages = yield* Effect.forEach(inspection.pages, (page) =>
    fileEvidence(page.outputPath).pipe(
      Effect.map((file) => ({
        number: page.index,
        path: file.path,
        widthPixels: page.width,
        heightPixels: page.height,
        bytes: file.bytes,
        sha256: file.sha256,
      })),
    ),
  );
  return {
    command,
    exitCode: 0,
    result: {
      kind: "inspect-pdf",
      report: report.name,
      pdf: yield* fileEvidence(inspection.inputPath),
      scope:
        parsed.pageNumber === undefined
          ? { kind: "all" }
          : { kind: "page", number: parsed.pageNumber },
      output: yield* pathState(inspection.outputDirectory, "directory"),
      pages,
    },
    help: [],
  } satisfies CommandOutcome;
});

function failureLogAnnotations(cause: Cause.Cause<unknown>): Record<string, unknown> {
  const primary = cause.reasons[0];
  let errorTag = "Unknown";
  if (primary?._tag === "Fail") {
    const error = primary.error;
    errorTag =
      typeof error === "object" &&
      error !== null &&
      "_tag" in error &&
      typeof error._tag === "string"
        ? error._tag
        : "Failure";
  } else if (primary?._tag === "Die") {
    errorTag = "Defect";
  } else if (primary?._tag === "Interrupt") {
    errorTag = "Interrupt";
  }
  const errorMessage =
    {
      CommandFailure: "Command operation failed.",
      Defect: "Unexpected defect.",
      Failure: "Operation failed.",
      Interrupt: "Operation interrupted.",
      ProjectConfigFailure: "Project configuration failed.",
      ProjectNotFound: "Project discovery failed.",
      ReportNotFound: "Report lookup failed.",
      InitOperationFailure: "Project initialization failed.",
      Unknown: "Operation failed.",
    }[errorTag] ?? "Operation failed.";
  return { errorMessage, errorTag };
}

function instrumentInvocation<E, R>(
  effect: Effect.Effect<CommandOutcome, E, R>,
  command: CommandName,
): Effect.Effect<CommandOutcome, E, R> {
  return Effect.gen(function* () {
    yield* Effect.logInfo("invocation.started");
    return yield* effect.pipe(
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          if (Exit.isFailure(exit)) {
            yield* Effect.logError("invocation.failed").pipe(
              Effect.annotateLogs(failureLogAnnotations(exit.cause)),
            );
            yield* Effect.logDebug("failure.cause", exit.cause);
          } else if (exit.value.exitCode === 0) {
            yield* Effect.logInfo("invocation.completed").pipe(Effect.annotateLogs("exitCode", 0));
          } else if (exit.value.exitCode === 2) {
            yield* Effect.logWarning("invocation.rejected").pipe(
              Effect.annotateLogs("exitCode", 2),
            );
          } else {
            yield* Effect.logError("invocation.failed").pipe(
              Effect.annotateLogs("exitCode", exit.value.exitCode),
            );
          }
        }),
      ),
    );
  }).pipe(
    Effect.annotateLogs({ command, invocationId: randomUUID() }),
    Effect.withLogSpan("invocation"),
  );
}

async function main(rawArguments: readonly string[]): Promise<InvocationOutput> {
  const global = parseGlobalOptions(rawArguments, process.env[LOG_LEVEL_ENV]);
  const evidence = createExecutionEvidence();
  if (!global.ok) {
    return {
      exitCode: 2,
      envelope: errorEnvelope(
        global.command,
        { code: "usage", message: global.message },
        evidence,
        [`Run ${topHelp(CLI_INVOCATION).examples[0] as string}`],
      ),
    };
  }

  const parsed = parseCommand(global.value.argv, CLI_INVOCATION);
  if (!parsed.ok) {
    const outcome: CommandOutcome = {
      command: parsed.command,
      exitCode: 2,
      error: { code: "usage", message: parsed.message },
      help: parsed.help,
    };
    const program = provideCliLogging(
      instrumentInvocation(Effect.succeed(outcome), parsed.command),
      global.value.logLevel,
    ).pipe(Effect.provide(applicationLayer));
    const resolved = await Effect.runPromise(program);
    return {
      exitCode: 2,
      envelope: errorEnvelope(
        resolved.command,
        resolved.error as ResultError,
        evidence,
        resolved.help,
      ),
    };
  }

  const command = parsedCommandName(parsed.value);
  const program = provideCliLogging(
    instrumentInvocation(executeCommand(parsed.value, evidence, rawArguments), command),
    global.value.logLevel,
  ).pipe(Effect.provide(applicationLayer));
  const exit = await Effect.runPromiseExit(program);
  let outcome: CommandOutcome;
  if (Exit.isSuccess(exit)) {
    outcome = exit.value;
  } else {
    const failure = combineCliFailures(exit.cause);
    outcome = failure
      ? cliFailureResult(failure, command, rawArguments)
      : {
          command,
          exitCode: 1,
          error: { code: "command-failed", message: "The command failed unexpectedly." },
          help: [],
        };
  }
  return {
    exitCode: outcome.exitCode,
    envelope:
      outcome.exitCode === 0
        ? successEnvelope(outcome.command, outcome.result as CommandResult, evidence, outcome.help)
        : errorEnvelope(
            outcome.command,
            outcome.error as ResultError,
            evidence,
            outcome.help,
            outcome.result as PartialCommandResult | undefined,
          ),
  };
}

const output = await main(process.argv.slice(2));
await new Promise<void>((resolveWrite, rejectWrite) => {
  process.stdout.write(encodeEnvelope(output.envelope), (error) => {
    if (error) rejectWrite(error);
    else resolveWrite();
  });
});
// Report modules are trusted but may leave timers behind. All owned resources
// are closed before presentation, so terminate after result and log streams flush.
await new Promise<void>((resolveWrite, rejectWrite) => {
  process.stderr.write("", (error) => {
    if (error) rejectWrite(error);
    else resolveWrite();
  });
});
process.exit(output.exitCode);
