import { createHmac } from "crypto";
import { z } from "zod";

/**
 * 3: TLS with a pinned certificate, pairing proofs that cover its
 * fingerprint, per-device tokens after the first pairing, call deadlines,
 * cancel frames, unload and page probes.
 */
export const DEVICE_PROTOCOL_VERSION = 3;
export const DEVICE_SERVICE_TYPE = "suwatte-dev";
export const MAX_DEVICE_MESSAGE_BYTES = 16 * 1024 * 1024;
/** Sources the device works on at once; it refuses more. */
export const DEVICE_PARALLEL_SOURCES = 3;
/** The app's availability check stops a source at 300 s. */
export const CHECK_TIMEOUT_MS = 330_000;
/**
 * The most sources one run can plan: small enough that the largest plan
 * (every ID and name at its limit, all escaped characters) fits in one
 * message.
 */
export const MAX_PLANNED_SOURCES = 5_000;
/** Limits on `device-tests.json` hints, as the device accepts them. */
export const HINT_QUERY_MAX = 200;
export const HINT_CONTENT_ID_MAX = 2048;

const loneSurrogate =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Cuts text to `max` UTF-16 units without splitting a character: the app
 * can't read half of an emoji's surrogate pair.
 */
export function clipText(text: string, max: number) {
  const clipped = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(clipped) ? clipped.slice(0, -1) : clipped;
}

/** Replaces lone surrogates, which the app's JSON decoder rejects. */
export function wellFormed(text: string) {
  return text.replace(loneSurrogate, "\uFFFD");
}

/**
 * JSON for the app, which can't read malformed text: strings are made
 * well-formed, and a malformed key, which can't be fixed without changing
 * what the request means, throws.
 */
export function encodeDeviceFrame(frame: unknown) {
  const clean = (value: unknown): unknown => {
    if (typeof value === "string") return wellFormed(value);
    if (Array.isArray(value)) return value.map(clean);
    if (value && typeof value === "object")
      // `fromEntries` defines keys, so one named `__proto__` is kept.
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => {
          if (wellFormed(key) !== key)
            throw new Error("A key in the request isn't valid text");
          return [key, clean(item)];
        }),
      );
    return value;
  };
  return JSON.stringify(clean(frame));
}

/** Source methods a test can call on the device, with their argument counts. */
export const deviceMethodArity = {
  getConfiguration: 0,
  getHomePage: 0,
  getCustomFeeds: 0,
  getSearchResults: 2,
  getSortOptions: 0,
  getSearchFilters: 0,
  getSearchScopes: 0,
  getSearchOptions: 1,
  getSettingsPage: 0,
  getSetupState: 0,
  getItemList: 2,
  getItemPage: 2,
  getPageSectionItems: 2,
  getContent: 1,
  getChapters: 1,
  getChapterPages: 2,
  getChapterText: 2,
  willRequestImage: 1,
  redrawImage: 1,
  onFormSubmitted: 2,
  onFormAction: 3,
  handleOAuthCallback: 1,
  clearAuthentication: 0,
  handleURL: 1,
  getContentActions: 1,
  onContentAction: 2,
} as const;
export type DeviceMethod = keyof typeof deviceMethodArity;
export const deviceMethods = Object.keys(deviceMethodArity) as DeviceMethod[];

/**
 * Both sides prove they hold the pairing secret (the 6-digit code the first
 * time, the device's token after that) without sending it. Each proof covers
 * both nonces and the server certificate's fingerprint, so a proof made for
 * one TLS connection is useless on another.
 */
export function pairingProof(
  secret: string,
  role: "device" | "server",
  serverNonce: string,
  deviceNonce: string,
  fingerprint: string,
): string {
  return createHmac("sha256", secret)
    .update(
      `suwatte-dev/3|${role}|${serverNonce}|${deviceNonce}|${fingerprint}`,
    )
    .digest("hex");
}

const hex64 = z.string().regex(/^[a-f0-9]{64}$/);
const runId = z.string().uuid();
const sourceId = z.string().min(1).max(256);
/** Per-call deadline; the device cancels the call when it passes. */
const timeoutMs = z.number().int().min(1000).max(600_000).optional();

export const controlRequestSchema = z.discriminatedUnion("operation", [
  z.object({
    operation: z.literal("beginRun"),
    runId,
    /** Rebuild before snapshotting; off when the caller just built. */
    rebuild: z.boolean().optional(),
    /** Clear developer sources' saved settings and stored logins first. Site cookies are shared with the app and stay. */
    clean: z.boolean().optional(),
    /** Take over a run another runner still holds. */
    takeover: z.boolean().optional(),
    /** Start only on this simulator (its UDID). */
    simulatorId: z.string().uuid().optional(),
  }),
  z.object({
    operation: z.literal("endRun"),
    runId,
    /** The runner saved a report on the computer, so the app can say so. */
    savedReport: z.boolean().optional(),
  }),
  z.object({ operation: z.literal("load"), runId, sourceId, timeoutMs }),
  z.object({ operation: z.literal("unload"), runId, sourceId }),
  z.object({
    operation: z.literal("configure"),
    runId,
    sourceId,
    hash: hex64,
  }),
  z.object({
    operation: z.literal("call"),
    runId,
    sourceId,
    hash: hex64,
    method: z.enum(deviceMethods as [DeviceMethod, ...DeviceMethod[]]),
    arguments: z.array(z.unknown()).max(4),
    timeoutMs,
  }),
  z.object({
    operation: z.literal("probePage"),
    runId,
    sourceId,
    hash: hex64,
    page: z.record(z.string(), z.unknown()),
    timeoutMs,
  }),
  /** The sources this run will test, in order, for the app's screen. */
  z.object({
    operation: z.literal("plan"),
    runId,
    sources: z
      .array(z.object({ id: sourceId, name: z.string().max(128) }))
      .max(MAX_PLANNED_SOURCES),
  }),
  /** Runs the app's availability check on a loaded source. */
  z.object({
    operation: z.literal("check"),
    runId,
    sourceId,
    hash: hex64,
    hints: z
      .object({
        searchTerms: z
          .array(z.string().min(1).max(HINT_QUERY_MAX))
          .max(8)
          .optional(),
        contentId: z.string().min(1).max(HINT_CONTENT_ID_MAX).optional(),
      })
      .strict()
      .optional(),
    timeoutMs,
  }),
  /** The runner's verdict on a source, shown in the app. */
  z.object({
    operation: z.literal("sourceResult"),
    runId,
    sourceId,
    name: z.string().max(128).optional(),
    status: z.enum(["passed", "partial", "failed", "skipped"]),
    summary: z.string().max(500),
    timeoutMs,
  }),
]);

const availabilityStatus = z.enum([
  "pending",
  "running",
  "passed",
  "warning",
  "failed",
  "cancelled",
]);
const availabilityDiagnostic = z
  .object({
    phase: z.string(),
    operation: z.string(),
    message: z.string(),
    detail: z.string().optional(),
    errorKind: z.string().optional(),
    contentID: z.string().optional(),
    chapterID: z.string().optional(),
    url: z.string().optional(),
    httpStatus: z.number().int().optional(),
  })
  .passthrough();
const availabilityImage = z
  .object({
    kind: z.string(),
    status: availabilityStatus,
    message: z.string(),
    url: z.string().optional(),
    width: z.number().int().optional(),
    height: z.number().int().optional(),
    diagnostics: z.array(availabilityDiagnostic).default([]),
  })
  .passthrough();

/**
 * The app's availability report on one source. Step names are in the
 * device's language; statuses, counts and diagnostics are not.
 */
export const availabilityReportSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    status: availabilityStatus,
    startedAt: z.string(),
    finishedAt: z.string().optional(),
    steps: z.array(
      z
        .object({
          category: z.string(),
          name: z.string(),
          status: availabilityStatus,
          message: z.string(),
          startedAt: z.string(),
          finishedAt: z.string(),
          detail: z.string().optional(),
          itemCount: z.number().int().optional(),
          diagnostics: z.array(availabilityDiagnostic).default([]),
          /** `pipeline` for the sampled-titles check. */
          code: z.string().optional(),
        })
        .passthrough(),
    ),
    sampledTitles: z.array(
      z
        .object({
          id: z.string(),
          title: z.string(),
          cover: availabilityImage.optional(),
          chaptersChecked: z.number().int(),
          chapterContentsChecked: z.number().int(),
          chapterFilesFound: z.number().int().default(0),
          pageSamples: z.array(availabilityImage).default([]),
          diagnostics: z.array(availabilityDiagnostic).default([]),
        })
        .passthrough(),
    ),
  })
  .passthrough();
export type DeviceAvailabilityReport = z.infer<typeof availabilityReportSchema>;

/**
 * Reads a check's reply, or says why it can't decide the source: unreadable,
 * for another source, unfinished, or a status its own steps contradict. The
 * app always records the step behind a failure or a cancellation.
 */
export function readCheckReport(
  value: unknown,
  sourceId: string,
): { report: DeviceAvailabilityReport } | { invalid: string } {
  const parsed = availabilityReportSchema.safeParse(value);
  if (!parsed.success)
    return {
      invalid: `unreadable: ${parsed.error.issues[0]?.message ?? "invalid"}`,
    };
  const report = parsed.data;
  if (report.id !== sourceId)
    return { invalid: `for ${report.id}, not ${sourceId}` };
  const has = (status: string) =>
    report.steps.some((step) => step.status === status);
  switch (report.status) {
    case "pending":
    case "running":
      return { invalid: `unfinished (${report.status})` };
    case "failed":
      if (!has("failed")) return { invalid: "failed with no failed step" };
      break;
    case "cancelled":
      if (!has("cancelled"))
        return { invalid: "cancelled with no cancelled step" };
      break;
    default:
      if (has("failed") || has("cancelled"))
        return { invalid: `${report.status} with a failed step` };
  }
  return { report };
}

const errorSchema = z.object({
  name: z.string().max(256),
  message: z.string().max(65536),
  /** A source's typed error: authRequired, rateLimited, notFound, regionBlocked, unavailable. */
  kind: z.string().max(64).optional(),
  retryAfter: z.number().nonnegative().optional(),
  /** The HTTP status behind a network failure. */
  status: z.number().int().optional(),
});

export const deviceFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    protocolVersion: z.literal(DEVICE_PROTOCOL_VERSION),
    deviceName: z.string().max(128),
    appVersion: z.string().max(64),
    environments: z.array(z.enum(["jsc", "webkit"])).max(2),
    deviceNonce: hex64,
    /** Absent on a first pairing; then the code is the secret. */
    deviceId: z.string().uuid().optional(),
    /** The simulator's UDID, when Suwatte runs in one. */
    simulatorId: z.string().uuid().optional(),
    proof: hex64,
  }),
  z.object({
    type: z.literal("reply"),
    id: z.string().uuid(),
    result: z.unknown().optional(),
    error: errorSchema.optional(),
    durationMs: z.number().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("log"),
    sourceId: z.string(),
    // A log between requests belongs to none.
    requestId: z.string().uuid().nullish(),
    level: z.string(),
    message: z.string().max(65536),
    timestamp: z.string(),
  }),
]);

export type DeviceHello = Omit<
  Extract<z.infer<typeof deviceFrameSchema>, { type: "hello" }>,
  "proof" | "deviceNonce" | "deviceId"
>;
export type DeviceLog = Extract<
  z.infer<typeof deviceFrameSchema>,
  { type: "log" }
>;
export type ControlRequest = z.infer<typeof controlRequestSchema>;
export type LoadedDeviceSource = {
  sourceId: string;
  hash: string;
  methods: string[];
};
export type DeviceCallResult = {
  value: unknown;
  durationMs: number;
  logs: DeviceLog[];
};
/** What the device saw loading one page through the reader's image path. */
export type DevicePageProbe = {
  width: number;
  height: number;
  /** inline (raw or base64), client (the source's image client) or request. */
  route: "inline" | "client" | "request";
  redrawn: boolean;
};

export type DeviceErrorDetails = {
  kind?: string;
  retryAfter?: number;
  status?: number;
  logs?: DeviceLog[];
};

export class DeviceTestError extends Error {
  readonly kind?: string;
  readonly retryAfter?: number;
  readonly status?: number;
  readonly logs: DeviceLog[];

  constructor(
    message: string,
    readonly code: string = "DeviceTestError",
    details: DeviceErrorDetails = {},
  ) {
    super(message);
    this.name = code;
    this.kind = details.kind;
    this.retryAfter = details.retryAfter;
    this.status = details.status;
    this.logs = details.logs ?? [];
  }
}
