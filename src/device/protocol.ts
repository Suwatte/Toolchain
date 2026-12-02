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
  z.object({ operation: z.literal("endRun"), runId }),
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
    page: z.record(z.unknown()),
    timeoutMs,
  }),
]);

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
    requestId: z.string().uuid().nullable(),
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
