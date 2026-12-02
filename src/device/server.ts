import {
  createHash,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from "crypto";
import fs from "fs/promises";
import http, { IncomingMessage, ServerResponse } from "http";
import https from "https";
import os from "os";
import path from "path";
import { AddressInfo } from "net";
import WebSocket, { WebSocketServer } from "ws";
import { z } from "zod";
import { CatalogManifest, CatalogSource } from "../pipeline/types";
import { readDeviceIdentity } from "./certificate";
import {
  CHECK_TIMEOUT_MS,
  ControlRequest,
  controlRequestSchema,
  DEVICE_PARALLEL_SOURCES,
  deviceFrameSchema,
  DeviceHello,
  DeviceLog,
  DeviceErrorDetails,
  DeviceTestError,
  DEVICE_PROTOCOL_VERSION,
  DEVICE_SERVICE_TYPE,
  MAX_DEVICE_MESSAGE_BYTES,
  pairingProof,
  clipText,
  encodeDeviceFrame,
} from "./protocol";

const artifactSchema = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  environment: z.enum(["jsc", "webkit"]),
});
const MAX_FAILED_PAIRINGS = 5;
const MAX_PENDING_HANDSHAKES = 4;
const HANDSHAKE_TIMEOUT_MS = 10_000;
/** A run that sends nothing for this long can be taken over without asking. */
const RUN_LEASE_MS = 120_000;
/** Extra time past a call's own deadline for the device to report it. */
const DEADLINE_GRACE_MS = 10_000;

/** Constant-time comparison of two equal-format strings. */
export function safeEqual(actual: string | undefined, expected: string) {
  const a = Buffer.from(actual ?? "");
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function newPairingCode() {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

/** How long an unused QR code can pair. */
export const LINK_LIFETIME_MS = 10 * 60 * 1000;

/** The pairing link's one-time secret: 128 bits, kept in memory only. */
export function newLinkSecret() {
  return randomBytes(16).toString("hex");
}

/** A device that paired with the code and now reconnects with its own token. */
export type PairedDevice = {
  id: string;
  token: string;
  name: string;
  pairedAt: string;
};
export type PairingState = { code: string; devices: PairedDevice[] };

const pairingStateSchema = z.object({
  code: z.string().regex(/^\d{6}$/),
  devices: z
    .array(
      z.object({
        id: z.string().uuid(),
        token: z.string().regex(/^[a-f0-9]{64}$/),
        name: z.string().max(128),
        pairedAt: z.string(),
      }),
    )
    .max(32)
    .default([]),
});

function pairingFile(root: string) {
  return path.join(root, ".suwatte", "device.json");
}

/**
 * The project's pairing code and paired devices. The code only pairs a new
 * device and changes after each use; paired devices reconnect with tokens.
 */
export async function readPairingState(
  root: string,
  options: { renewCode?: boolean; forgetDevices?: boolean } = {},
): Promise<PairingState> {
  await fs.mkdir(path.join(root, ".suwatte"), { recursive: true });
  let state: PairingState | undefined;
  try {
    const parsed = pairingStateSchema.safeParse(
      JSON.parse(await fs.readFile(pairingFile(root), "utf8")),
    );
    if (parsed.success) state = parsed.data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const next: PairingState = {
    code: state && !options.renewCode ? state.code : newPairingCode(),
    devices: options.forgetDevices ? [] : (state?.devices ?? []),
  };
  if (
    !state ||
    next.code !== state.code ||
    next.devices.length !== state.devices.length
  )
    await writePairingState(root, next);
  return next;
}

export async function writePairingState(root: string, state: PairingState) {
  const file = pairingFile(root);
  const temporary = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(state, null, 2) + "\n", {
    mode: 0o600,
  });
  await fs.rename(temporary, file);
}

/** The current pairing code, for callers that only show it. */
export async function readPairingCode(root: string, renew = false) {
  return (await readPairingState(root, { renewCode: renew })).code;
}

type PendingCall = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  logs: DeviceLog[];
};
export type DeviceServerOptions = {
  root: string;
  output: string;
  port?: number;
  /** A fixed first pairing code, for tests; otherwise read from `.suwatte/device.json`. */
  code?: string;
  /** Announces the server over Bonjour so Suwatte lists it. */
  advertise?: boolean;
  /** Deadline for operations that don't set their own. */
  timeoutMs?: number;
  /** Extra time past a call's deadline before giving up on the device. */
  deadlineGraceMs?: number;
  /** Listen on loopback only, as for a simulator on this machine. */
  loopbackOnly?: boolean;
  rebuild?: () => Promise<void>;
  onLog?: (log: DeviceLog) => void;
  onDevice?: (hello: DeviceHello | undefined) => void;
  onCodeChanged?: (code: string) => void;
  /** How long an unused QR code can pair (default 10 minutes). */
  linkLifetimeMs?: number;
};

/** One built source in a run's snapshot, or why it can't be loaded. */
/** Requests about the whole run, which wait for every other to finish. */
const RUN_OPERATIONS = new Set(["beginRun", "endRun", "plan"]);

export type DeviceCatalogEntry = CatalogSource & {
  hash?: string;
  error?: string;
};

/**
 * Suwatte connects over TLS to a self-signed certificate it pins at first
 * pairing, after both sides prove they know the pairing code (first time) or
 * the device's token (after). Test runners talk to a separate
 * token-protected endpoint that only listens on loopback.
 */
export async function startDeviceServer(options: DeviceServerOptions) {
  await fs.mkdir(path.join(options.root, ".suwatte"), { recursive: true });
  const projectName = await readProjectName(options.root);
  const identity = await readDeviceIdentity(options.root);
  let pairing = await readPairingState(options.root);
  if (options.code && options.code !== pairing.code) {
    pairing = { ...pairing, code: options.code };
    await writePairingState(options.root, pairing);
  }
  // A QR code carries this instead of the code; using either retires both,
  // and an unused one lapses, so an old screenshot can't pair.
  let linkSecret = newLinkSecret();
  let linkIssuedAt = Date.now();
  const renewLink = () => {
    linkSecret = newLinkSecret();
    linkIssuedAt = Date.now();
  };
  let failedPairings = 0;
  let lockedUntil = 0;
  let pendingHandshakes = 0;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const controlToken = randomBytes(32).toString("hex");
  const sessionId = randomUUID();
  const lan = https.createServer(
    { key: identity.key, cert: identity.cert, minVersion: "TLSv1.2" },
    (_, response) => {
      response.writeHead(404).end();
    },
  );
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_DEVICE_MESSAGE_BYTES,
  });
  let device: WebSocket | undefined;
  let hello: DeviceHello | undefined;
  let activeRun: { id: string; lastSeen: number } | undefined;
  /** Requests on the device now: a source's ID, or undefined for the run's own. */
  const inFlight = new Map<object, string | undefined>();
  /**
   * Verdicts being shown, by source. They hold none of the places, but their
   * source's next request and a run-level request wait for them.
   */
  const verdicts = new Map<object, string>();
  let closed = false;
  const pending = new Map<string, PendingCall>();
  // A run's snapshot: rebuilding mid-run can't change a loaded bundle.
  const artifacts = new Map<
    string,
    { script: string; hash: string; name: string; environment: string }
  >();
  let catalog: DeviceCatalogEntry[] = [];
  const loaded = new Map<string, { hash: string; methods: string[] }>();

  function failPending(error: Error) {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
    loaded.clear();
  }

  function send(frame: unknown) {
    if (device?.readyState === WebSocket.OPEN)
      device.send(encodeDeviceFrame(frame));
  }

  /** Sends one request; `cancel` tells the device to stop working on it. */
  function command(
    operation: string,
    payload: Record<string, unknown>,
    deadlineMs = timeoutMs,
  ): { promise: Promise<unknown>; cancel: () => void } {
    if (!device || device.readyState !== WebSocket.OPEN || !hello)
      return {
        promise: Promise.reject(
          new DeviceTestError(
            "Connect Suwatte from Settings → Advanced → Developer first",
            "DeviceDisconnected",
          ),
        ),
        cancel: () => undefined,
      };
    const id = randomUUID();
    // Encoded up front, so a request the app couldn't read fails alone
    // instead of breaking the connection every source shares.
    let frame: string;
    try {
      frame = encodeDeviceFrame({
        type: "request",
        id,
        operation,
        payload: { ...payload, timeoutMs: deadlineMs },
      });
    } catch (error) {
      return {
        promise: Promise.reject(
          new DeviceTestError((error as Error).message, "InvalidRequest"),
        ),
        cancel: () => undefined,
      };
    }
    if (Buffer.byteLength(frame) > MAX_DEVICE_MESSAGE_BYTES)
      return {
        promise: Promise.reject(
          new DeviceTestError(
            "The request is too large to send to the device",
            "RequestTooLarge",
          ),
        ),
        cancel: () => undefined,
      };
    const cancel = (error?: Error) => {
      const entry = pending.get(id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(id);
      send({ type: "cancel", id });
      entry.reject(
        error ?? new DeviceTestError("The test runner went away", "Cancelled"),
      );
    };
    const promise = new Promise((resolve, reject) => {
      // The device enforces the deadline itself; this only catches a device
      // that never answers. The connection stays up for the next call.
      const timer = setTimeout(
        () =>
          cancel(
            new DeviceTestError(
              `Device didn't answer ${operation} within ${Math.round(deadlineMs / 1000)}s`,
              "DeviceTimeout",
            ),
          ),
        deadlineMs + (options.deadlineGraceMs ?? DEADLINE_GRACE_MS),
      );
      pending.set(id, { resolve, reject, timer, logs: [] });
      if (device?.readyState === WebSocket.OPEN) device.send(frame);
    });
    return { promise, cancel: () => cancel() };
  }

  async function rejectPairing(ws: WebSocket) {
    failedPairings += 1;
    // Each miss doubles the wait before the next attempt, and a few in a row
    // retire the code, so it can't be guessed online.
    lockedUntil = Date.now() + Math.min(250 * 2 ** failedPairings, 30_000);
    if (failedPairings >= MAX_FAILED_PAIRINGS) {
      failedPairings = 0;
      await renewCode();
    }
    ws.close(4001, "Wrong pairing code");
  }

  async function renewCode() {
    renewLink();
    pairing = { ...pairing, code: newPairingCode() };
    await writePairingState(options.root, pairing);
    options.onCodeChanged?.(pairing.code);
  }

  lan.on("upgrade", (request, socket, head) => {
    const refuse = (status: string) =>
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    if (closed || request.url !== "/device" || request.headers.origin)
      return refuse("403 Forbidden");
    if (Date.now() < lockedUntil) return refuse("429 Too Many Requests");
    if (pendingHandshakes >= MAX_PENDING_HANDSHAKES)
      return refuse("503 Service Unavailable");
    pendingHandshakes += 1;
    sockets.handleUpgrade(request, socket, head, (ws) => {
      const serverNonce = randomBytes(32).toString("hex");
      let authenticated = false;
      let alive = true;
      const settleHandshake = () => {
        if (authenticated) return;
        authenticated = true;
        pendingHandshakes -= 1;
      };
      const handshake = setTimeout(() => {
        ws.close(1008, "Handshake required");
      }, HANDSHAKE_TIMEOUT_MS);
      const heartbeat = setInterval(() => {
        if (!alive) {
          ws.terminate();
          return;
        }
        alive = false;
        ws.ping();
      }, 15000);
      ws.on("pong", () => {
        alive = true;
      });
      ws.on("error", () => ws.terminate());
      ws.send(
        encodeDeviceFrame({
          type: "challenge",
          protocolVersion: DEVICE_PROTOCOL_VERSION,
          nonce: serverNonce,
        }),
      );
      ws.on("message", async (data) => {
        try {
          const frame = deviceFrameSchema.parse(JSON.parse(data.toString()));
          if (device !== ws) {
            if (frame.type !== "hello" || authenticated)
              throw new Error("Expected hello");
            const paired = frame.deviceId
              ? pairing.devices.find((entry) => entry.id === frame.deviceId)
              : undefined;
            if (frame.deviceId && !paired) {
              // This project forgot the device; it has to pair again.
              ws.close(4003, "Pair again");
              return;
            }
            const proves = (candidate: string) =>
              safeEqual(
                frame.proof,
                pairingProof(
                  candidate,
                  "device",
                  serverNonce,
                  frame.deviceNonce,
                  identity.fingerprint,
                ),
              );
            // A paired device proves its token; a new one the code or the
            // pairing link's secret.
            const secret = paired
              ? proves(paired.token)
                ? paired.token
                : undefined
              : [
                  pairing.code,
                  ...(Date.now() - linkIssuedAt <
                  (options.linkLifetimeMs ?? LINK_LIFETIME_MS)
                    ? [linkSecret]
                    : []),
                ].find(proves);
            if (!secret) {
              await rejectPairing(ws);
              return;
            }
            failedPairings = 0;
            settleHandshake();
            clearTimeout(handshake);
            let issued: PairedDevice | undefined;
            if (!paired) {
              issued = {
                id: randomUUID(),
                token: randomBytes(32).toString("hex"),
                name: frame.deviceName,
                pairedAt: new Date().toISOString(),
              };
              renewLink();
              pairing = {
                code: newPairingCode(),
                devices: [...pairing.devices, issued].slice(-32),
              };
              await writePairingState(options.root, pairing);
              options.onCodeChanged?.(pairing.code);
            }
            // A newly proven device replaces a connection that went quiet.
            const previous = device;
            device = ws;
            if (previous && previous !== ws) {
              // The new connection has none of the old run's sources.
              activeRun = undefined;
              artifacts.clear();
              failPending(
                new DeviceTestError(
                  "Suwatte reconnected; start a new run",
                  "DeviceDisconnected",
                ),
              );
              previous.close(4002, "Replaced");
            }
            const {
              proof: _proof,
              deviceNonce,
              deviceId: _id,
              ...rest
            } = frame;
            hello = rest;
            ws.send(
              encodeDeviceFrame({
                type: "welcome",
                protocolVersion: DEVICE_PROTOCOL_VERSION,
                sessionId,
                projectName,
                proof: pairingProof(
                  secret,
                  "server",
                  serverNonce,
                  deviceNonce,
                  identity.fingerprint,
                ),
                ...(issued
                  ? { device: { id: issued.id, token: issued.token } }
                  : {}),
              }),
            );
            options.onDevice?.(hello);
            return;
          }
          if (frame.type === "log") {
            if (frame.requestId) {
              const entry = pending.get(frame.requestId);
              if (entry && entry.logs.length < 200) entry.logs.push(frame);
            }
            options.onLog?.(frame);
          } else if (frame.type === "reply") {
            const entry = pending.get(frame.id);
            if (!entry) return;
            clearTimeout(entry.timer);
            pending.delete(frame.id);
            if (frame.error) {
              const { name, message, ...details } = frame.error;
              entry.reject(
                new DeviceTestError(message, name, {
                  ...details,
                  logs: entry.logs,
                }),
              );
            } else
              entry.resolve({
                value: frame.result ?? null,
                durationMs: frame.durationMs ?? 0,
                logs: entry.logs,
              });
          } else throw new Error("Unexpected hello");
        } catch {
          ws.close(1008, "Invalid protocol message");
        }
      });
      ws.on("close", () => {
        settleHandshake();
        clearTimeout(handshake);
        clearInterval(heartbeat);
        if (device !== ws) return;
        const wasConnected = hello !== undefined;
        device = undefined;
        hello = undefined;
        activeRun = undefined;
        artifacts.clear();
        failPending(
          new DeviceTestError(
            "Suwatte disconnected; pending calls were not replayed",
            "DeviceDisconnected",
          ),
        );
        if (wasConnected) options.onDevice?.(undefined);
      });
    });
  });

  /** Reads every built source once; one broken bundle doesn't block the rest. */
  /**
   * Builds and reads the catalog into a new snapshot. The caller installs
   * it, so a run that fails to start leaves the active run's snapshot alone.
   */
  async function snapshotCatalog(rebuild: boolean) {
    if (rebuild && options.rebuild) {
      try {
        await options.rebuild();
      } catch (error) {
        throw new DeviceTestError(
          `Build failed: ${error instanceof Error ? error.message : String(error)}`,
          "BuildFailed",
        );
      }
    }
    const manifest = JSON.parse(
      await fs.readFile(path.join(options.output, "sources.json"), "utf8"),
    ) as CatalogManifest;
    const next = {
      catalog: [] as DeviceCatalogEntry[],
      artifacts: new Map() as typeof artifacts,
    };
    for (const value of manifest.sources) {
      const entry: DeviceCatalogEntry = { ...value };
      next.catalog.push(entry);
      try {
        const source = artifactSchema.parse(value);
        // Catalog paths are artifact IDs; the compiler writes sources/<id>.stt.
        const file = path.resolve(
          options.output,
          "sources",
          `${source.path}.stt`,
        );
        const relative = path.relative(path.resolve(options.output), file);
        if (relative.startsWith("..") || path.isAbsolute(relative))
          throw new Error("Source artifact is outside build output");
        const bytes = await fs.readFile(file);
        if (bytes.length > MAX_DEVICE_MESSAGE_BYTES / 2)
          throw new Error("Source is too large for device testing");
        const script = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        const hash = createHash("sha256").update(bytes).digest("hex");
        entry.hash = hash;
        next.artifacts.set(source.id, {
          script,
          hash,
          name: source.name,
          environment: source.environment,
        });
      } catch (error) {
        entry.error = error instanceof Error ? error.message : String(error);
      }
    }
    return next;
  }

  const control = http.createServer(async (request, response) => {
    if (
      request.headers.origin ||
      !safeEqual(request.headers.authorization, `Bearer ${controlToken}`)
    ) {
      respond(response, 403, { error: "Unauthorized" });
      return;
    }
    if (request.method === "GET" && request.url === "/status") {
      respond(response, 200, {
        device: hello ?? null,
        projectName,
        // Not idle while one of its requests is still running.
        run: activeRun
          ? {
              idleMs:
                inFlight.size || verdicts.size
                  ? 0
                  : Date.now() - activeRun.lastSeen,
            }
          : null,
      });
      return;
    }
    if (request.method !== "POST" || request.url !== "/command") {
      respond(response, 404, { error: "Not found" });
      return;
    }
    let held: object | undefined;
    let cancel: (() => void) | undefined;
    let abandoned = false;
    let runId: string | undefined;
    // A runner that gives up mid-call stops the work on the device too, and
    // one that gives up before it's sent (say, during a build) sends nothing.
    // A run's start, plan or end, once sent, finishes anyway, so the server
    // and the app agree on who owns the run.
    response.on("close", () => {
      if (response.writableEnded) return;
      abandoned = true;
      cancel?.();
    });
    // A run's start or end the device never answered may have happened
    // there, so no one owns the run until a runner starts a new one.
    const forgetRunIfUnsure = (error: unknown): never => {
      // The server's watchdog, or the app's own deadline.
      const name = (error as Error).name;
      if (name === "DeviceTimeout" || name === "SourceTimeout") {
        activeRun = undefined;
        loaded.clear();
        artifacts.clear();
      }
      throw error;
    };
    const run = (
      operation: string,
      payload: Record<string, unknown>,
      deadline?: number,
    ) => {
      if (abandoned)
        throw new DeviceTestError("The test runner went away", "Cancelled");
      const sent = command(operation, payload, deadline);
      if (!RUN_OPERATIONS.has(operation)) cancel = sent.cancel;
      return sent.promise;
    };
    try {
      const input = controlRequestSchema.parse(await readJSON(request));
      runId = input.runId;
      const refusal = admit(input);
      if (refusal) throw new DeviceTestError(refusal, "DeviceBusy");
      // A verdict touches nothing running, so it holds no place.
      if (input.operation === "sourceResult") {
        held = {};
        verdicts.set(held, input.sourceId);
      } else {
        held = {};
        inFlight.set(
          held,
          RUN_OPERATIONS.has(input.operation)
            ? undefined
            : (input as { sourceId: string }).sourceId,
        );
      }
      if (input.operation === "beginRun") {
        if (!hello)
          throw new DeviceTestError(
            "Connect Suwatte before starting tests",
            "DeviceDisconnected",
          );
        if (
          activeRun &&
          activeRun.id !== input.runId &&
          Date.now() - activeRun.lastSeen < RUN_LEASE_MS &&
          !input.takeover
        )
          throw new DeviceTestError(
            "Another test run is using the device; wait for it or take it over",
            "RunInProgress",
          );
        const snapshot = await snapshotCatalog(input.rebuild !== false);
        // Checked last: another device can take over during the snapshot.
        const connected = hello as DeviceHello | undefined;
        if (!connected)
          throw new DeviceTestError(
            "Connect Suwatte before starting tests",
            "DeviceDisconnected",
          );
        if (
          input.simulatorId &&
          connected.simulatorId?.toUpperCase() !==
            input.simulatorId.toUpperCase()
        )
          throw new DeviceTestError(
            `${connected.deviceName} is connected, not simulator ${input.simulatorId}; close Suwatte there and run again`,
            "WrongDevice",
          );
        await run("beginRun", { clean: input.clean === true }).catch(
          forgetRunIfUnsure,
        );
        catalog = snapshot.catalog;
        artifacts.clear();
        for (const [id, artifact] of snapshot.artifacts)
          artifacts.set(id, artifact);
        activeRun = { id: input.runId, lastSeen: Date.now() };
        loaded.clear();
        respond(response, 200, { value: { device: hello, catalog } });
      } else {
        if (activeRun?.id !== input.runId)
          throw new DeviceTestError(
            "This test run no longer owns the session",
            "InvalidRun",
          );
        activeRun.lastSeen = Date.now();
        if (input.operation === "endRun") {
          await run("endRun", {
            savedReport: input.savedReport === true,
          }).catch(forgetRunIfUnsure);
          activeRun = undefined;
          loaded.clear();
          artifacts.clear();
          respond(response, 200, { value: null });
        } else if (input.operation === "load") {
          const artifact = artifacts.get(input.sourceId);
          if (!artifact) {
            const entry = catalog.find((item) => item.id === input.sourceId);
            throw new DeviceTestError(
              entry?.error ??
                `Source ${input.sourceId} is absent from the compiled catalog`,
              entry ? "ArtifactError" : "NotInCatalog",
            );
          }
          if (
            !hello!.environments.includes(
              artifact.environment as "jsc" | "webkit",
            )
          )
            throw new Error(
              "The device does not support this source environment",
            );
          const result = (await run(
            "load",
            { sourceId: input.sourceId, ...artifact },
            input.timeoutMs,
          )) as { value: unknown };
          const ready = z
            .object({
              sourceId: z.literal(input.sourceId),
              hash: z.literal(artifact.hash),
              methods: z.array(z.string()),
            })
            .parse(result.value);
          loaded.set(input.sourceId, ready);
          respond(response, 200, { value: ready });
        } else if (input.operation === "plan") {
          await run("plan", { sources: input.sources });
          respond(response, 200, { value: null });
        } else if (input.operation === "sourceResult") {
          const {
            operation: _,
            runId: __,
            timeoutMs: deadline,
            ...result
          } = input;
          await run("sourceResult", result, deadline);
          respond(response, 200, { value: null });
        } else if (input.operation === "unload") {
          await run("unload", { sourceId: input.sourceId });
          loaded.delete(input.sourceId);
          respond(response, 200, { value: null });
        } else {
          const source = loaded.get(input.sourceId);
          if (!source || source.hash !== input.hash)
            throw new Error("Load the source for this run before calling it");
          if (input.operation === "configure") {
            respond(
              response,
              200,
              await run("configure", {
                sourceId: input.sourceId,
                hash: input.hash,
              }),
            );
          } else if (input.operation === "check") {
            respond(
              response,
              200,
              await run(
                "check",
                {
                  sourceId: input.sourceId,
                  hash: input.hash,
                  ...(input.hints ? { hints: input.hints } : {}),
                },
                input.timeoutMs ?? CHECK_TIMEOUT_MS,
              ),
            );
          } else if (input.operation === "probePage") {
            respond(
              response,
              200,
              await run(
                "probePage",
                {
                  sourceId: input.sourceId,
                  hash: input.hash,
                  page: input.page,
                },
                input.timeoutMs,
              ),
            );
          } else {
            if (!source.methods.includes(input.method))
              throw new DeviceTestError(
                `Source does not implement ${input.method}`,
                "MethodNotFound",
              );
            respond(
              response,
              200,
              await run(
                "call",
                {
                  sourceId: input.sourceId,
                  hash: input.hash,
                  method: input.method,
                  arguments: input.arguments,
                },
                input.timeoutMs,
              ),
            );
          }
        }
      }
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      const details: DeviceErrorDetails =
        failure instanceof DeviceTestError
          ? {
              kind: failure.kind,
              retryAfter: failure.retryAfter,
              status: failure.status,
              logs: failure.logs,
            }
          : {};
      respond(
        response,
        failure.name === "RunInProgress" || failure.name === "DeviceBusy"
          ? 409
          : 400,
        {
          error: failure.message,
          name: failure.name,
          ...details,
        },
      );
    } finally {
      if (held) {
        inFlight.delete(held);
        verdicts.delete(held);
      }
      // A long check counts as activity until it ends, not from its start.
      if (activeRun && activeRun.id === runId) activeRun.lastSeen = Date.now();
    }
  });

  /**
   * Why a request can't start now, if it can't: a run's start, plan and end
   * run alone, a source has one request at a time, and at most
   * DEVICE_PARALLEL_SOURCES sources are busy at once.
   */
  function admit(input: ControlRequest): string | undefined {
    const active = [...inFlight.values()];
    if (RUN_OPERATIONS.has(input.operation))
      return active.length || verdicts.size
        ? "Wait for the device's running requests to finish"
        : undefined;
    if (active.includes(undefined))
      return "The device is starting or ending a run";
    const sourceId = (input as { sourceId: string }).sourceId;
    // One request per source, a verdict included.
    if (active.includes(sourceId) || [...verdicts.values()].includes(sourceId))
      return `${sourceId} already has a request running on the device`;
    if (input.operation === "sourceResult") return undefined;
    if (new Set(active).size >= DEVICE_PARALLEL_SOURCES)
      return `The device runs at most ${DEVICE_PARALLEL_SOURCES} sources at once`;
    return undefined;
  }

  const sessionFile = path.join(
    options.root,
    ".suwatte",
    "device-session.json",
  );
  let advertiser: { stop: () => Promise<void> } | undefined;
  async function close() {
    if (closed) return;
    closed = true;
    failPending(
      new DeviceTestError("Toolchain server stopped", "DeviceDisconnected"),
    );
    await advertiser?.stop().catch(() => undefined);
    // A proper close tells the app the computer stopped on purpose, so it
    // doesn't report a lost connection. A peer that doesn't answer in a
    // second is cut off.
    const open = [...sockets.clients];
    for (const client of open) client.close(1001, "Server stopped");
    await Promise.race([
      Promise.all(
        open.map(
          (client) =>
            new Promise<void>((resolve) =>
              client.readyState === WebSocket.CLOSED
                ? resolve()
                : client.once("close", () => resolve()),
            ),
        ),
      ),
      new Promise((resolve) => setTimeout(resolve, 1000).unref()),
    ]);
    for (const client of sockets.clients) client.terminate();
    sockets.close();
    lan.closeAllConnections();
    control.closeAllConnections();
    await Promise.all([
      new Promise<void>((resolve) => lan.close(() => resolve())),
      new Promise<void>((resolve) => control.close(() => resolve())),
    ]);
    try {
      const stored = JSON.parse(await fs.readFile(sessionFile, "utf8"));
      if (stored.sessionId === sessionId) await fs.unlink(sessionFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  try {
    await listen(
      lan,
      options.port ?? 8765,
      options.loopbackOnly ? "127.0.0.1" : "0.0.0.0",
    );
    await listen(control, 0, "127.0.0.1");
    const port = (lan.address() as AddressInfo).port;
    const controlURL = `http://127.0.0.1:${(control.address() as AddressInfo).port}`;
    await fs.writeFile(
      sessionFile,
      JSON.stringify({ sessionId, url: controlURL, token: controlToken }),
      { mode: 0o600 },
    );
    await fs.chmod(sessionFile, 0o600);
    const serviceName = `${projectName} on ${os.hostname().replace(/\.local$/, "")}`;
    if (options.advertise && !options.loopbackOnly)
      advertiser = advertise(serviceName, port);
    return {
      get code() {
        return pairing.code;
      },
      get linkSecret() {
        return linkSecret;
      },
      /** A fresh QR secret, for when the shown one lapsed or leaked. */
      renewLink,
      get device() {
        return hello;
      },
      fingerprint: identity.fingerprint,
      serviceName,
      controlURL,
      controlToken,
      port,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Announces `_suwatte-dev._tcp` so Suwatte finds the computer by itself. */
function advertise(name: string, port: number) {
  // Loaded lazily: tests and `--no-bonjour` never touch multicast.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { Bonjour } =
    require("bonjour-service") as typeof import("bonjour-service");
  const bonjour = new Bonjour();
  bonjour.publish({
    name,
    type: DEVICE_SERVICE_TYPE,
    port,
    txt: { v: String(DEVICE_PROTOCOL_VERSION) },
  });
  return {
    stop: () =>
      new Promise<void>((resolve) =>
        bonjour.unpublishAll(() => {
          bonjour.destroy();
          resolve();
        }),
      ),
  };
}

async function readProjectName(root: string) {
  try {
    const json = JSON.parse(
      await fs.readFile(path.join(root, "package.json"), "utf8"),
    );
    if (typeof json.name === "string" && json.name.trim())
      return clipText(json.name.trim(), 64);
  } catch {
    // Fall back to the folder name.
  }
  return clipText(path.basename(root), 64);
}

function respond(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(value));
}
async function readJSON(request: IncomingMessage) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += chunk.length;
    // As large as a frame to the device: a plan of many sources is big.
    // The rest is read but not kept, so the runner gets the answer.
    if (size <= MAX_DEVICE_MESSAGE_BYTES) chunks.push(chunk);
  }
  if (size > MAX_DEVICE_MESSAGE_BYTES)
    throw new DeviceTestError(
      "The request is too large to send to the device",
      "RequestTooLarge",
    );
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
function listen(
  server: http.Server | https.Server,
  port: number,
  host: string,
) {
  return new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}
