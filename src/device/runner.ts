import fs from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import { z } from "zod";
import {
  DelegateValidationError,
  DelegateValidationMethod,
  validateDelegateMethodResult,
} from "../validate";
import { DeviceTestSession, DeviceCatalogEntry } from "./index";
import {
  clipText,
  DeviceAvailabilityReport,
  DeviceLog,
  DeviceTestError,
  HINT_CONTENT_ID_MAX,
  HINT_QUERY_MAX,
} from "./protocol";

const MAX_RETRY_WAIT_MS = 30_000;

/** Why a step failed, so a dead site isn't mistaken for a broken source. */
export type FailureCategory =
  | "source" // the source threw or returned nothing usable
  | "contract" // a result doesn't match the toolchain's types
  | "build" // the bundle couldn't be built or loaded
  | "login" // the source needs a login
  | "rateLimited"
  | "cloudflare"
  | "blocked" // HTTP 401/403 without a Cloudflare challenge
  | "siteDown" // 5xx, unreachable, or the source says it's unavailable
  | "regionBlocked"
  | "timeout"
  | "infrastructure"; // the device, server or connection, not the source

export type StepResult = {
  name: string;
  ok: boolean;
  /** Passed, with something worth a look. */
  warning?: boolean;
  ms: number;
  note?: string;
  error?: string;
  category?: FailureCategory;
  attempts?: number;
};

export type SourceTestResult = {
  id: string;
  name: string;
  hash?: string;
  /** partial: passed, but a step couldn't be checked (noted on the step). */
  status: "passed" | "partial" | "failed" | "skipped" | "notRun";
  failedStep?: string;
  category?: FailureCategory;
  error?: string;
  note?: string;
  ms: number;
  steps: StepResult[];
  /** Checks that passed with something worth a look. */
  warnings?: number;
  /** The app's full availability report. */
  availability?: DeviceAvailabilityReport;
  logs?: DeviceLog[];
};

export type DeviceTestReport = {
  version: 1;
  runId: string;
  startedAt: string;
  finishedAt?: string;
  /** False while running, or when the run broke off. */
  complete: boolean;
  device?: { deviceName: string; appVersion: string };
  filters: string[];
  results: SourceTestResult[];
};

/** Per-source inputs in `device-tests.json` at the project root. */
const inputsSchema = z.object({
  sources: z
    .record(
      z.string(),
      z
        .object({
          /** Why this source can't be tested unattended; it's skipped. */
          skip: z.string().optional(),
          /** Search words that find titles on this source. */
          query: z.string().min(1).max(HINT_QUERY_MAX).optional(),
          /** A title to open first. */
          contentId: z.string().min(1).max(HINT_CONTENT_ID_MAX).optional(),
        })
        .strict(),
    )
    .default({}),
});
export type SourceTestInputs = z.infer<typeof inputsSchema>["sources"][string];

export async function readTestInputs(root: string) {
  try {
    const raw = await fs.readFile(path.join(root, "device-tests.json"), "utf8");
    return inputsSchema.parse(JSON.parse(raw)).sources;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(
      `device-tests.json is invalid: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

class StepFailure extends Error {
  constructor(
    readonly step: string,
    readonly category: FailureCategory,
    message: string,
    readonly logs: DeviceLog[] = [],
  ) {
    super(message);
  }
}

class Skip extends Error {}

export function classifyFailure(error: unknown): FailureCategory {
  if (error instanceof DelegateValidationError) return "contract";
  if (!(error instanceof Error)) return "source";
  const name = error.name;
  if (
    [
      "DeviceDisconnected",
      "ServerUnreachable",
      "ServerNotRunning",
      "InvalidRun",
      "RunInProgress",
      "DeviceBusy",
      "Cancelled",
      // The app answered with something it shouldn't have: not the source.
      "InvalidReply",
    ].includes(name)
  )
    return "infrastructure";
  if (name === "BuildFailed" || name === "ArtifactError") return "build";
  const details = error as DeviceTestError;
  switch (details.kind) {
    case "authRequired":
      return "login";
    case "rateLimited":
      return "rateLimited";
    case "unavailable":
      return "siteDown";
    case "regionBlocked":
      return "regionBlocked";
  }
  if (/cloudflare/i.test(name) || /cloudflare/i.test(error.message))
    return "cloudflare";
  if (name === "DeviceTimeout" || name === "SourceTimeout") return "timeout";
  const status = details.status;
  if (status === 429) return "rateLimited";
  if (status === 401 || status === 403) return "blocked";
  if (status !== undefined && status >= 500) return "siteDown";
  if (name === "NetworkUnreachable") return "siteDown";
  return "source";
}

const TRANSIENT: FailureCategory[] = ["rateLimited", "siteDown", "timeout"];

/** Runs one step; a transient failure is retried once, honoring retryAfter. */
async function step<T>(
  result: SourceTestResult,
  name: string,
  run: () => Promise<T>,
  note?: (value: T) => string | undefined,
): Promise<T> {
  const started = Date.now();
  let attempts = 0;
  for (;;) {
    attempts += 1;
    try {
      const value = await run();
      result.steps.push({
        name,
        ok: true,
        ms: Date.now() - started,
        note: note?.(value),
        ...(attempts > 1 ? { attempts } : {}),
      });
      return value;
    } catch (error) {
      if (error instanceof Skip) throw error;
      const category =
        error instanceof StepFailure ? error.category : classifyFailure(error);
      if (attempts === 1 && TRANSIENT.includes(category)) {
        const wait = Math.min(
          ((error as DeviceTestError).retryAfter ?? 3) * 1000,
          MAX_RETRY_WAIT_MS,
        );
        await new Promise((resolve) => setTimeout(resolve, wait));
        continue;
      }
      const message = describe(error);
      result.steps.push({
        name,
        ok: false,
        ms: Date.now() - started,
        error: message,
        category,
        ...(attempts > 1 ? { attempts } : {}),
      });
      throw new StepFailure(
        name,
        category,
        message,
        (error as DeviceTestError).logs ?? [],
      );
    }
  }
}

function describe(error: unknown) {
  if (error instanceof DelegateValidationError) {
    const issue = error.zodError.issues[0];
    return `${error.method} returned an invalid result at ${issue?.path.join(".") || "(root)"}: ${issue?.message}`;
  }
  const text = error instanceof Error ? error.message : String(error);
  return clipText(text.replace(/\s+/g, " "), 500);
}

function validate<T>(
  method: DelegateValidationMethod,
  value: unknown,
  id: string,
) {
  return validateDelegateMethodResult<T>(method, value, id);
}

/** Tests one source: load, setup, then the app's availability check. */
export async function testSource(
  session: Pick<DeviceTestSession, "loadSource" | "unloadSource">,
  entry: DeviceCatalogEntry,
  inputs: SourceTestInputs = {},
): Promise<SourceTestResult> {
  const result: SourceTestResult = {
    id: entry.id,
    name: entry.name,
    hash: entry.hash,
    status: "passed",
    ms: 0,
    steps: [],
  };
  const started = Date.now();
  let loaded = false;
  try {
    if (inputs.skip) throw new Skip(inputs.skip);
    if (entry.error) throw new StepFailure("build", "build", entry.error);
    const source = await step(result, "load", () =>
      session.loadSource(entry.id),
    );
    loaded = true;
    if (source.source.methods.includes("getSetupState")) {
      const state = await step(result, "setup", async () =>
        validate<{ ready: boolean; message?: string }>(
          "getSetupState",
          (await source.call("getSetupState")).value,
          entry.id,
        ),
      );
      if (state.ready === false)
        throw new Skip(`setup: ${state.message ?? "not ready"}`);
    }
    // Minutes long and thorough, so a transient failure isn't retried.
    const checkStarted = Date.now();
    let report: DeviceAvailabilityReport;
    try {
      report = await source.check(hintsFor(inputs));
    } catch (error) {
      const message = describe(error);
      const category = classifyFailure(error);
      result.steps.push({
        name: "check",
        ok: false,
        ms: Date.now() - checkStarted,
        error: message,
        category,
      });
      throw new StepFailure(
        "check",
        category,
        message,
        (error as DeviceTestError).logs ?? [],
      );
    }
    applyReport(result, report);
  } catch (error) {
    if (error instanceof Skip) {
      result.status = "skipped";
      result.note = error.message;
    } else if (error instanceof StepFailure) {
      result.status = "failed";
      result.failedStep = error.step;
      result.category = error.category;
      result.error = error.message;
      if (error.logs.length) result.logs = error.logs.slice(-30);
      if (!result.steps.some((item) => item.name === error.step))
        result.steps.push({
          name: error.step,
          ok: false,
          ms: 0,
          error: error.message,
          category: error.category,
        });
    } else {
      result.status = "failed";
      result.failedStep = "runner";
      result.category = classifyFailure(error);
      result.error = describe(error);
    }
  } finally {
    if (loaded) {
      try {
        await session.unloadSource(entry.id);
      } catch (error) {
        // A source that can't be released leaves the device in an unknown state.
        result.status = "failed";
        result.failedStep ??= "unload";
        result.category ??= "infrastructure";
        result.error ??= describe(error);
      }
    }
    result.ms = Date.now() - started;
  }
  return result;
}

function hintsFor(inputs: SourceTestInputs) {
  const hints = {
    ...(inputs.query ? { searchTerms: [inputs.query] } : {}),
    ...(inputs.contentId ? { contentId: inputs.contentId } : {}),
  };
  return Object.keys(hints).length ? hints : undefined;
}

/** Folds the app's report into the result; a failed check fails the source. */
function applyReport(
  result: SourceTestResult,
  report: DeviceAvailabilityReport,
) {
  result.availability = report;
  for (const item of report.steps) {
    const failed = item.status === "failed" || item.status === "cancelled";
    result.steps.push({
      name: `${item.category} · ${item.name}`,
      ok: !failed,
      ms:
        Math.max(Date.parse(item.finishedAt) - Date.parse(item.startedAt), 0) ||
        0,
      ...(failed
        ? {
            error: describeFailure(item, report),
            category: categorize(item, report),
          }
        : { note: item.message }),
      ...(item.status === "warning" ? { warning: true } : {}),
    });
  }
  const warnings = report.steps.filter((item) => item.status === "warning");
  if (warnings.length) result.warnings = warnings.length;
  if (report.status !== "failed" && report.status !== "cancelled") return;
  // The step behind the report's own status: a check cancelled after a
  // failed search was cancelled, not failed.
  const failure = report.steps.find((item) => item.status === report.status);
  throw new StepFailure(
    failure ? `${failure.category} · ${failure.name}` : "check",
    failure ? categorize(failure, report) : "source",
    failure
      ? describeFailure(failure, report)
      : "The availability check failed",
  );
}

type ReportStep = DeviceAvailabilityReport["steps"][number];
type ReportDiagnostic = ReportStep["diagnostics"][number];

/**
 * What went wrong in a failed check. The sampled-titles check records its
 * causes on the titles, covers and pages it sampled rather than on itself.
 */
function causes(
  item: ReportStep,
  report: DeviceAvailabilityReport,
): ReportDiagnostic[] {
  if (item.diagnostics.length || item.code !== "pipeline")
    return item.diagnostics;
  return report.sampledTitles.flatMap((title) => [
    ...(title.diagnostics ?? []),
    ...(title.cover?.status === "failed"
      ? (title.cover.diagnostics ?? [])
      : []),
    ...(title.pageSamples ?? [])
      .filter((page) => page.status === "failed")
      .flatMap((page) => page.diagnostics ?? []),
  ]);
}

function primaryCause(item: ReportStep, report: DeviceAvailabilityReport) {
  const found = causes(item, report);
  return found.find((entry) => entry.errorKind || entry.httpStatus) ?? found[0];
}

/** The check's message, with its first cause when that says more. */
function describeFailure(item: ReportStep, report: DeviceAvailabilityReport) {
  const cause = item.diagnostics.length
    ? undefined
    : primaryCause(item, report);
  return cause
    ? `${item.message} (${cause.operation}: ${cause.message})`
    : item.message;
}

/** A failed check's cause, from the error kind and HTTP status it recorded. */
function categorize(
  item: ReportStep,
  report: DeviceAvailabilityReport,
): FailureCategory {
  if (item.status === "cancelled") return "infrastructure";
  const diagnostic = primaryCause(item, report);
  switch (diagnostic?.errorKind) {
    case "authRequired":
      return "login";
    case "rateLimited":
      return "rateLimited";
    case "unavailable":
      return "siteDown";
    case "regionBlocked":
      return "regionBlocked";
    case "Cloudflare":
      return "cloudflare";
    case "Timeout":
      return "timeout";
  }
  const text = `${item.message} ${diagnostic?.message ?? ""}`;
  const status =
    diagnostic?.httpStatus ?? Number(/\bHTTP (\d{3})\b/.exec(text)?.[1]);
  if (status === 429) return "rateLimited";
  if (status === 401 || status === 403) return "blocked";
  if (status >= 500 && status < 600) return "siteDown";
  if (/cloudflare/i.test(text)) return "cloudflare";
  return "source";
}

/** One line about a result, for the terminal and the app. */
export function summarize(result: SourceTestResult) {
  if (result.status === "skipped") return result.note ?? "skipped";
  if (result.status === "notRun") return "not run";
  if (result.status === "failed")
    return `${result.failedStep}: ${result.error ?? ""}`;
  const report = result.availability;
  if (!report) return result.note ?? "";
  const passed = report.steps.filter((item) => item.status === "passed").length;
  const parts = [
    `${passed} pass${result.warnings ? ` · ${result.warnings} warn` : ""}`,
  ];
  const title = report.sampledTitles[0];
  if (title) parts.push(title.title);
  const pages = report.sampledTitles.flatMap((sample) =>
    sample.pageSamples.filter((page) => page.status === "passed"),
  );
  if (pages.length) {
    parts.push(`${pages.length} page${pages.length === 1 ? "" : "s"}`);
    const first = pages.find((page) => page.width && page.height);
    if (first) parts.push(`${first.width}×${first.height}`);
  } else {
    const read = report.sampledTitles.reduce(
      (sum, sample) => sum + sample.chapterContentsChecked,
      0,
    );
    if (read) parts.push(`${read} chapter${read === 1 ? "" : "s"} read`);
  }
  return parts.join(" · ");
}

/** Writes the report atomically, so an interrupted run keeps what it learned. */
export async function writeReport(directory: string, report: DeviceTestReport) {
  await fs.mkdir(directory, { recursive: true });
  const name = `${report.startedAt.replace(/[:.]/g, "-")}-${report.runId.slice(0, 8)}.json`;
  const body = JSON.stringify(report, null, 2) + "\n";
  for (const file of [name, "latest.json"]) {
    const target = path.join(directory, file);
    const temporary = `${target}.${process.pid}.tmp`;
    await fs.writeFile(temporary, body);
    await fs.rename(temporary, target);
  }
  return path.join(directory, name);
}

export async function readLatestReport(directory: string) {
  try {
    return JSON.parse(
      await fs.readFile(path.join(directory, "latest.json"), "utf8"),
    ) as DeviceTestReport;
  } catch {
    return undefined;
  }
}

/** Sources to rerun from a report: failures, and anything it never reached. */
export function rerunIds(report: DeviceTestReport) {
  return new Set(
    report.results
      .filter((item) => item.status === "failed" || item.status === "notRun")
      .map((item) => item.id),
  );
}

export function newReport(filters: string[]): DeviceTestReport {
  return {
    version: 1,
    runId: randomUUID(),
    startedAt: new Date().toISOString(),
    complete: false,
    filters,
    results: [],
  };
}

/** JUnit XML for CI dashboards: one test case per source. */
export function toJUnit(report: DeviceTestReport) {
  const escape = (text: string) =>
    text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  const failed = report.results.filter((item) => item.status === "failed");
  const skipped = report.results.filter(
    (item) => item.status === "skipped" || item.status === "notRun",
  );
  const cases = report.results.map((item) => {
    const open = `    <testcase classname="sources" name="${escape(item.id)}" time="${(item.ms / 1000).toFixed(3)}"`;
    if (item.status === "failed")
      return `${open}>\n      <failure type="${item.category ?? "source"}" message="${escape(`${item.failedStep}: ${item.error ?? ""}`)}"/>\n    </testcase>`;
    if (item.status === "skipped" || item.status === "notRun")
      return `${open}>\n      <skipped message="${escape(item.note ?? item.status)}"/>\n    </testcase>`;
    return `${open}/>`;
  });
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuites>`,
    `  <testsuite name="suwatte-device" tests="${report.results.length}" failures="${failed.length}" skipped="${skipped.length}">`,
    ...cases,
    `  </testsuite>`,
    `</testsuites>`,
    "",
  ].join("\n");
}
