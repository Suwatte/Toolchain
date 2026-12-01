import { createHmac } from "crypto";
import { z } from "zod";

export const DEVICE_PROTOCOL_VERSION = 2;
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
 * Both sides prove they know the pairing code without sending it: the device
 * answers the server's nonce, then the server answers the device's.
 */
export function pairingProof(
  code: string,
  role: "device" | "server",
  serverNonce: string,
  deviceNonce: string,
): string {
  return createHmac("sha256", code)
    .update(`suwatte-dev|${role}|${serverNonce}|${deviceNonce}`)
    .digest("hex");
}

const hex64 = z.string().regex(/^[a-f0-9]{64}$/);

export const controlRequestSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("beginRun"), runId: z.string().uuid() }),
  z.object({ operation: z.literal("endRun"), runId: z.string().uuid() }),
  z.object({
    operation: z.literal("load"),
    runId: z.string().uuid(),
    sourceId: z.string().min(1).max(256),
  }),
  z.object({
    operation: z.literal("configure"),
    runId: z.string().uuid(),
    sourceId: z.string().min(1).max(256),
    hash: hex64,
  }),
  z.object({
    operation: z.literal("call"),
    runId: z.string().uuid(),
    sourceId: z.string().min(1).max(256),
    hash: hex64,
    method: z.enum(deviceMethods as [DeviceMethod, ...DeviceMethod[]]),
    arguments: z.array(z.unknown()).max(4),
  }),
]);

export const deviceFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    protocolVersion: z.literal(DEVICE_PROTOCOL_VERSION),
    deviceName: z.string().max(128),
    appVersion: z.string().max(64),
    environments: z.array(z.enum(["jsc", "webkit"])).max(2),
    deviceNonce: hex64,
    proof: hex64,
  }),
  z.object({
    type: z.literal("reply"),
    id: z.string().uuid(),
    result: z.unknown().optional(),
    error: z.object({ name: z.string(), message: z.string() }).optional(),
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
  "proof" | "deviceNonce"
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

export class DeviceTestError extends Error {
  constructor(
    message: string,
    readonly code: string = "DeviceTestError",
  ) {
    super(message);
    this.name = code;
  }
}
