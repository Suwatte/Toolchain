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
import { DeviceLog, DeviceTestError } from "./protocol";

/** ContentType.NOVEL: chapters are text from getChapterText. */
const NOVEL = 4;
const DEFAULT_QUERIES = ["the", "love", "a"];
const TITLES_TO_TRY = 3;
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
      z
        .object({
          /** Why this source can't be tested unattended; it's skipped. */
          skip: z.string().optional(),
          /** Search words that find titles on this source. */
          query: z.string().optional(),
          /** A title to open instead of searching. */
          contentId: z.string().optional(),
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
  return text.replace(/\s+/g, " ").slice(0, 500);
}

function validate<T>(method: DelegateValidationMethod, value: unknown, id: string) {
  return validateDelegateMethodResult<T>(method, value, id);
}

type Loaded = Awaited<ReturnType<DeviceTestSession["loadSource"]>>;
type Item = { id: string; title?: string };
type Chapter = {
  id: string;
  isLocked?: boolean;
  acquisitions?: unknown[];
};

/** Tests one source: load, setup, browse, a title, and one readable chapter. */
export async function testSource(
  session: DeviceTestSession,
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
    if (entry.error)
      throw new StepFailure("build", "build", entry.error);
    const source = await step(result, "load", () => session.loadSource(entry.id));
    loaded = true;
    await checkSource(source, entry, inputs, result);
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

async function checkSource(
  source: Loaded,
  entry: DeviceCatalogEntry,
  inputs: SourceTestInputs,
  result: SourceTestResult,
) {
  const has = (method: string) => source.source.methods.includes(method);
  const call = async <T>(method: string, args: unknown[] = []) =>
    (await source.call(method, args)).value as T;

  if (has("getSetupState")) {
    const state = await step(result, "setup", async () =>
      validate<{ ready: boolean; message?: string }>(
        "getSetupState",
        await call("getSetupState"),
        entry.id,
      ),
    );
    if (state.ready === false)
      throw new Skip(`setup: ${state.message ?? "not ready"}`);
  }

  // Titles to open: a declared one, else search or browse results, else the
  // titles in the first home feed.
  type Paged = { items?: Item[] };
  const listed = (method: "getSearchResults" | "getItemList", value: unknown) => {
    // An empty page is a valid answer; the schema only describes full ones.
    const items = (value as Paged | null)?.items;
    return items?.length ? validate<Paged>(method, value, entry.id).items ?? [] : [];
  };
  let candidates: Item[] = [];
  if (inputs.contentId) {
    candidates = [{ id: inputs.contentId }];
  } else {
    let feedItems: Item[] = [];
    if (has("getHomePage")) {
      const home = await step(
        result,
        "home",
        async () =>
          validate<{ feeds: { id: string; content: { page?: string; list?: unknown } }[] }>(
            "getHomePage",
            await call("getHomePage"),
            entry.id,
          ),
        (value) => `${value.feeds.length} feeds`,
      );
      // Open the first feed the way the home screen does.
      const feed = home.feeds.find(
        (item) =>
          (item.content.list && has("getItemList")) ||
          (item.content.page && has("getItemPage")),
      );
      if (feed?.content.list) {
        feedItems = await step(
          result,
          "feed",
          async () => listed("getItemList", await call("getItemList", [feed.content.list, 1])),
          (items) => `${items.length} titles in "${feed.id}"`,
        );
      } else if (feed?.content.page) {
        await step(
          result,
          "feed",
          async () =>
            validate("getItemPage", await call("getItemPage", [feed.content.page, 1]), entry.id),
          () => `page "${feed.id}"`,
        );
      }
    }
    if (has("getSearchResults")) {
      // A bare request browses everything; words are the fallback.
      const requests = inputs.query
        ? [{ query: inputs.query }]
        : [{}, ...DEFAULT_QUERIES.map((query) => ({ query }))];
      candidates = await step(
        result,
        "search",
        async () => {
          for (const request of requests) {
            const items = listed("getSearchResults", await call("getSearchResults", [request, 1]));
            if (items.length) return items;
          }
          if (feedItems.length) return feedItems;
          throw new StepFailure(
            "search",
            "source",
            "browsing and searching returned no titles",
          );
        },
        (items) => `${items.length} results`,
      );
    } else if (feedItems.length) {
      candidates = feedItems;
    } else {
      throw new StepFailure(
        "browse",
        "source",
        "neither search nor the home page returned a title",
      );
    }
  }

  // The first title with an unlocked chapter.
  const failures: string[] = [];
  for (const candidate of candidates.slice(0, TITLES_TO_TRY)) {
    const content = await step(
      result,
      "content",
      async () =>
        validate<{
          title: string;
          contentType?: number;
          chapters?: Chapter[];
        }>("getContent", await call("getContent", [candidate.id]), entry.id),
      (value) => value.title,
    );
    const listsChapters = has("getChapters") || content.chapters !== undefined;
    if (!listsChapters) {
      result.note = "metadata only: no chapters to read";
      return;
    }
    const chapters =
      content.chapters ??
      (await step(
        result,
        "chapters",
        async () => {
          const value = await call<Chapter[]>("getChapters", [candidate.id]);
          return value.length ? validate<Chapter[]>("getChapters", value, entry.id) : [];
        },
        (value) => `${value.length} chapters`,
      ));
    const chapter = chapters.find((item) => !item.isLocked);
    if (!chapter) {
      failures.push(
        `${candidate.id}: ${chapters.length ? "every chapter is locked" : "no chapters"}`,
      );
      continue;
    }
    await read(source, entry, candidate.id, chapter, content.contentType, result);
    return;
  }
  throw new StepFailure(
    "chapters",
    "source",
    `no readable chapter in the first ${Math.min(candidates.length, TITLES_TO_TRY)} titles (${failures.join("; ")})`,
  );
}

/** Opens the chapter the way the reader would for this kind of title. */
async function read(
  source: Loaded,
  entry: DeviceCatalogEntry,
  contentId: string,
  chapter: Chapter,
  contentType: number | undefined,
  result: SourceTestResult,
) {
  const has = (method: string) => source.source.methods.includes(method);
  const novel = contentType === NOVEL;
  const hook = novel ? "getChapterText" : "getChapterPages";
  if (!has(hook)) {
    if (chapter.acquisitions?.length) {
      result.status = "partial";
      result.note = "download-only chapter: its file wasn't fetched";
      result.steps.push({ name: "read", ok: true, ms: 0, note: result.note });
      return;
    }
    throw new StepFailure(
      "read",
      "contract",
      `${novel ? "a novel" : "an image title"} needs ${hook} or chapter acquisitions`,
    );
  }
  if (novel) {
    await step(
      result,
      "text",
      async () => {
        const text = validate<{ body: string }>(
          "getChapterText",
          (await source.call("getChapterText", [contentId, chapter.id])).value,
          entry.id,
        );
        if (!text.body?.trim())
          throw new StepFailure("text", "source", "chapter text is empty");
        return text;
      },
      (text) => `${text.body.length} characters`,
    );
    return;
  }
  const pages = await step(
    result,
    "pages",
    async () =>
      validate<Record<string, unknown>[]>(
        "getChapterPages",
        (await source.call("getChapterPages", [contentId, chapter.id])).value,
        entry.id,
      ),
    (value) => `${value.length} pages`,
  );
  const first = pages[0];
  if (!first.url && !first.b64 && !first.raw)
    throw new StepFailure("pages", "contract", "the first page has no url, b64 or raw bytes");
  await step(
    result,
    "image",
    () => source.probePage(first),
    (probe) =>
      `${probe.width}×${probe.height} via ${probe.route}${probe.redrawn ? ", redrawn" : ""}`,
  );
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
