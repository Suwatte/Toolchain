import {
  createHash,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from "crypto";
import fs from "fs/promises";
import http, { IncomingMessage, ServerResponse } from "http";
import os from "os";
import path from "path";
import { AddressInfo } from "net";
import WebSocket, { WebSocketServer } from "ws";
import { z } from "zod";
import { CatalogManifest } from "../pipeline/types";
import {
  controlRequestSchema,
  deviceFrameSchema,
  DeviceHello,
  DeviceLog,
  DeviceTestError,
  DEVICE_PROTOCOL_VERSION,
  DEVICE_SERVICE_TYPE,
  MAX_DEVICE_MESSAGE_BYTES,
  pairingProof,
} from "./protocol";

const artifactSchema = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  environment: z.enum(["jsc", "webkit"]),
});
const MAX_FAILED_PAIRINGS = 5;

/** Constant-time comparison of two equal-format strings. */
export function safeEqual(actual: string | undefined, expected: string) {
  const a = Buffer.from(actual ?? "");
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function newPairingCode() {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

/** The project's pairing code, kept between runs so the app reconnects without retyping it. */
export async function readPairingCode(root: string, renew = false) {
  const directory = path.join(root, ".suwatte");
  const file = path.join(directory, "device.json");
  await fs.mkdir(directory, { recursive: true });
  if (!renew) {
    try {
      const stored = JSON.parse(await fs.readFile(file, "utf8"));
      if (typeof stored.code === "string" && /^\d{6}$/.test(stored.code))
        return stored.code as string;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const code = newPairingCode();
  await fs.writeFile(file, JSON.stringify({ code }, null, 2) + "\n", {
    mode: 0o600,
  });
  return code;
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
  /** The pairing code; read from or saved to `.suwatte/device.json` when omitted. */
  code?: string;
  /** Announces the server over Bonjour so Suwatte lists it. */
  advertise?: boolean;
  timeoutMs?: number;
  rebuild?: () => Promise<void>;
  onLog?: (log: DeviceLog) => void;
  onDevice?: (hello: DeviceHello | undefined) => void;
  onCodeChanged?: (code: string) => void;
};

/**
 * Suwatte connects over the local network with a plain WebSocket, after both
 * sides prove they know the pairing code. Test runners talk to a separate
 * token-protected endpoint that only listens on loopback.
 */
export async function startDeviceServer(options: DeviceServerOptions) {
  await fs.mkdir(path.join(options.root, ".suwatte"), { recursive: true });
  const projectName = await readProjectName(options.root);
  let code = options.code ?? (await readPairingCode(options.root));
  let failedPairings = 0;
  const timeoutMs = options.timeoutMs ?? 360000;
  const controlToken = randomBytes(32).toString("hex");
  const sessionId = randomUUID();
  const lan = http.createServer((_, response) => {
    response.writeHead(404).end();
  });
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_DEVICE_MESSAGE_BYTES,
  });
  let device: WebSocket | undefined;
  let hello: DeviceHello | undefined;
  let activeRun: string | undefined;
  let busy = false;
  let closed = false;
  const pending = new Map<string, PendingCall>();
  // A run's snapshot: rebuilding mid-run can't change a loaded bundle.
  const artifacts = new Map<
    string,
    { script: string; hash: string; name: string; environment: string }
  >();
  const loaded = new Map<string, { hash: string; methods: string[] }>();

  function failPending(error: Error) {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
    loaded.clear();
  }

  function command(
    operation: string,
    payload: Record<string, unknown>,
  ): Promise<unknown> {
    if (!device || device.readyState !== WebSocket.OPEN || !hello)
      return Promise.reject(
        new DeviceTestError(
          "Connect Suwatte from Settings → Advanced → Developer first",
          "DeviceDisconnected",
        ),
      );
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        failPending(
          new DeviceTestError(
            "Device operation timed out; reconnect before starting another run",
            "DeviceTimeout",
          ),
        );
        device?.close(1011, "Operation timed out");
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, logs: [] });
      device!.send(
        JSON.stringify({ type: "request", id, operation, payload }),
        (error) => {
          if (error) {
            clearTimeout(timer);
            pending.delete(id);
            reject(error);
          }
        },
      );
    });
  }

  function rejectPairing(ws: WebSocket) {
    failedPairings += 1;
    // A wrong code a few times in a row retires the code, so it can't be guessed.
    if (failedPairings >= MAX_FAILED_PAIRINGS && !options.code) {
      failedPairings = 0;
      void readPairingCode(options.root, true).then((renewed) => {
        code = renewed;
        options.onCodeChanged?.(renewed);
      });
    }
    ws.close(4001, "Wrong pairing code");
  }

  lan.on("upgrade", (request, socket, head) => {
    if (
      closed ||
      request.url !== "/device" ||
      request.headers.origin ||
      device
    ) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    sockets.handleUpgrade(request, socket, head, (ws) => {
      device = ws;
      const serverNonce = randomBytes(32).toString("hex");
      let alive = true;
      const handshake = setTimeout(
        () => ws.close(1008, "Handshake required"),
        30000,
      );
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
        JSON.stringify({
          type: "challenge",
          protocolVersion: DEVICE_PROTOCOL_VERSION,
          nonce: serverNonce,
        }),
      );
      ws.on("message", (data) => {
        try {
          const frame = deviceFrameSchema.parse(JSON.parse(data.toString()));
          if (!hello) {
            if (frame.type !== "hello") throw new Error("Expected hello");
            const expected = pairingProof(
              code,
              "device",
              serverNonce,
              frame.deviceNonce,
            );
            if (!safeEqual(frame.proof, expected)) {
              rejectPairing(ws);
              return;
            }
            failedPairings = 0;
            const { proof: _proof, deviceNonce, ...rest } = frame;
            hello = rest;
            clearTimeout(handshake);
            ws.send(
              JSON.stringify({
                type: "welcome",
                protocolVersion: DEVICE_PROTOCOL_VERSION,
                sessionId,
                projectName,
                proof: pairingProof(code, "server", serverNonce, deviceNonce),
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
            if (frame.error)
              entry.reject(
                new DeviceTestError(frame.error.message, frame.error.name),
              );
            else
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

  async function snapshotCatalog() {
    await options.rebuild?.();
    const manifest = JSON.parse(
      await fs.readFile(path.join(options.output, "sources.json"), "utf8"),
    ) as CatalogManifest;
    artifacts.clear();
    for (const value of manifest.sources) {
      const source = artifactSchema.parse(value);
      // Catalog paths are artifact IDs; the compiler writes sources/<id>.stt.
      const file = path.resolve(options.output, "sources", `${source.path}.stt`);
      const relative = path.relative(path.resolve(options.output), file);
      if (relative.startsWith("..") || path.isAbsolute(relative))
        throw new Error("Source artifact is outside build output");
      const bytes = await fs.readFile(file);
      if (bytes.length > MAX_DEVICE_MESSAGE_BYTES / 2)
        throw new Error(`Source ${source.id} is too large for device testing`);
      const script = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      artifacts.set(source.id, {
        script,
        hash: createHash("sha256").update(bytes).digest("hex"),
        name: source.name,
        environment: source.environment,
      });
    }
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
      respond(response, 200, { device: hello ?? null, projectName });
      return;
    }
    if (request.method !== "POST" || request.url !== "/command") {
      respond(response, 404, { error: "Not found" });
      return;
    }
    if (busy) {
      respond(response, 409, {
        error: "A device operation is already running",
      });
      return;
    }
    busy = true;
    try {
      const input = controlRequestSchema.parse(await readJSON(request));
      if (input.operation === "beginRun") {
        if (!hello)
          throw new DeviceTestError(
            "Connect Suwatte before starting tests",
            "DeviceDisconnected",
          );
        // A new run takes over, so a runner that died mid-run never locks
        // the session; the old run's calls are refused from here on.
        await snapshotCatalog();
        await command("beginRun", {});
        activeRun = input.runId;
        loaded.clear();
        respond(response, 200, {
          value: { device: hello, sources: [...artifacts.keys()] },
        });
      } else {
        if (activeRun !== input.runId)
          throw new DeviceTestError(
            "This test run no longer owns the session",
            "InvalidRun",
          );
        if (input.operation === "endRun") {
          await command("endRun", {});
          activeRun = undefined;
          loaded.clear();
          artifacts.clear();
          respond(response, 200, { value: null });
        } else if (input.operation === "load") {
          const artifact = artifacts.get(input.sourceId);
          if (!artifact)
            throw new Error(
              `Source ${input.sourceId} is absent from the compiled catalog`,
            );
          if (
            !hello!.environments.includes(
              artifact.environment as "jsc" | "webkit",
            )
          )
            throw new Error(
              "The device does not support this source environment",
            );
          const result = (await command("load", {
            sourceId: input.sourceId,
            ...artifact,
          })) as { value: unknown };
          const ready = z
            .object({
              sourceId: z.literal(input.sourceId),
              hash: z.literal(artifact.hash),
              methods: z.array(z.string()),
            })
            .parse(result.value);
          loaded.set(input.sourceId, ready);
          respond(response, 200, { value: ready });
        } else {
          const source = loaded.get(input.sourceId);
          if (!source || source.hash !== input.hash)
            throw new Error("Load the source for this run before calling it");
          if (input.operation === "configure") {
            respond(
              response,
              200,
              await command("configure", {
                sourceId: input.sourceId,
                hash: input.hash,
              }),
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
              await command("call", {
                sourceId: input.sourceId,
                hash: input.hash,
                method: input.method,
                arguments: input.arguments,
              }),
            );
          }
        }
      }
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      respond(response, 400, { error: failure.message, name: failure.name });
    } finally {
      busy = false;
    }
  });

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
    device?.terminate();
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
    await listen(lan, options.port ?? 8765, "0.0.0.0");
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
    if (options.advertise) advertiser = advertise(serviceName, port);
    return {
      get code() {
        return code;
      },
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
  const { Bonjour } = require("bonjour-service") as typeof import("bonjour-service");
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
      return json.name.trim().slice(0, 64) as string;
  } catch {
    // Fall back to the folder name.
  }
  return path.basename(root).slice(0, 64);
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
    if (size > 1024 * 1024) throw new Error("Control request is too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
function listen(server: http.Server, port: number, host: string) {
  return new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}
