import fs from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import { request as httpRequest } from "http";
import { z } from "zod";
import { Delegate } from "../types";
import {
  CHECK_TIMEOUT_MS,
  clipText,
  DEVICE_PARALLEL_SOURCES,
  DeviceAvailabilityReport,
  DeviceCallResult,
  DeviceLog,
  DevicePageProbe,
  DeviceTestError,
  LoadedDeviceSource,
  deviceMethods,
  MAX_DEVICE_MESSAGE_BYTES,
  readCheckReport,
} from "./protocol";
import type { DeviceCatalogEntry } from "./server";

export { DeviceTestError } from "./protocol";
export { DEVICE_PARALLEL_SOURCES, MAX_PLANNED_SOURCES } from "./protocol";
export type {
  DeviceAvailabilityReport,
  DeviceCallResult,
  DeviceLog,
  DeviceHello,
  DevicePageProbe,
  LoadedDeviceSource,
} from "./protocol";
export type { DeviceCatalogEntry } from "./server";
export type DeviceDelegate = {
  [K in keyof Delegate]: Delegate[K] extends (...args: infer A) => infer R
    ? (...args: A) => Promise<Awaited<R>>
    : NonNullable<Delegate[K]> extends (...args: infer A) => infer R
      ? (...args: A) => Promise<Awaited<R>>
      : never;
};

export type DeviceSessionOptions = {
  root?: string;
  /** Deadline for each call on the device. */
  timeoutMs?: number;
  /** Rebuild before the run's snapshot (default true). */
  rebuild?: boolean;
  /** Clear developer sources' saved settings and stored logins first. Site cookies are shared with the app and stay. */
  clean?: boolean;
  /** Take over a run another runner still holds. */
  takeover?: boolean;
  /** Start only if this simulator (its UDID) is the connected device. */
  simulatorId?: string;
};

/** Hints from `device-tests.json` for the app's availability check. */
export type DeviceCheckHints = { searchTerms?: string[]; contentId?: string };

/**
 * Owns one test run. Close it in `finally` or an `after` hook. A run that
 * stops sending requests can be taken over after two minutes; before that,
 * pass `takeover` to replace it.
 *
 * Up to `DEVICE_PARALLEL_SOURCES` sources are worked on at once, one request
 * per source at a time; the session queues anything beyond that.
 */
export class DeviceTestSession {
  private readonly runId = randomUUID();
  private ended = false;
  /** Each source's latest request, so the next waits for it. */
  private readonly sourceQueues = new Map<string, Promise<unknown>>();
  private freeSlots = DEVICE_PARALLEL_SOURCES;
  private readonly slotWaiters: (() => void)[] = [];
  /** The latest run-level request; later requests wait for it. */
  private runBarrier: Promise<unknown> = Promise.resolve();
  private closing?: Promise<void>;
  /** Every built source in this run's snapshot. */
  catalog: DeviceCatalogEntry[] = [];

  private constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly timeoutMs: number,
  ) {}

  static async connect(options: DeviceSessionOptions = {}) {
    const file = path.join(
      options.root ?? process.cwd(),
      ".suwatte",
      "device-session.json",
    );
    let raw: string;
    try {
      raw = await fs.readFile(file, "utf8");
    } catch {
      throw new DeviceTestError(
        "No development server for this project; run `suwatte dev` first",
        "ServerNotRunning",
      );
    }
    const info = z
      .object({
        url: z.string().url(),
        token: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .parse(JSON.parse(raw));
    const url = new URL(info.url);
    if (
      url.protocol !== "http:" ||
      url.hostname !== "127.0.0.1" ||
      url.username ||
      url.password
    )
      throw new Error("Device control must use the loopback server");
    const session = new DeviceTestSession(
      info.url,
      info.token,
      options.timeoutMs ?? 90_000,
    );
    const begun = z
      .object({ catalog: z.array(z.record(z.string(), z.unknown())) })
      .passthrough()
      .parse(
        (
          await session.request(
            {
              operation: "beginRun",
              rebuild: options.rebuild,
              clean: options.clean,
              takeover: options.takeover,
              simulatorId: options.simulatorId,
            },
            // A run starts with a full build.
            Math.max(session.timeoutMs, 600_000),
          )
        ).value,
      );
    session.catalog = begun.catalog as DeviceCatalogEntry[];
    return session;
  }

  /** The server's status, without starting a run. */
  static async status(root = process.cwd()) {
    const info = JSON.parse(
      await fs.readFile(
        path.join(root, ".suwatte", "device-session.json"),
        "utf8",
      ),
    ) as { url: string; token: string };
    const response = await fetch(`${info.url}/status`, {
      headers: { Authorization: `Bearer ${info.token}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("Development server refused the request");
    return (await response.json()) as {
      device: { deviceName: string; appVersion: string } | null;
      projectName: string;
      run: { idleMs: number } | null;
    };
  }

  async loadSource(
    sourceId: string,
    options: { configure?: boolean } = {},
  ): Promise<{
    delegate: DeviceDelegate;
    source: LoadedDeviceSource;
    call: (method: string, args?: unknown[]) => Promise<DeviceCallResult>;
    probePage: (page: Record<string, unknown>) => Promise<DevicePageProbe>;
    /** Runs the app's availability check, as Source Lists do, on this source. */
    check: (hints?: DeviceCheckHints) => Promise<DeviceAvailabilityReport>;
  }> {
    const ready = z
      .object({
        sourceId: z.string(),
        hash: z.string(),
        methods: z.array(z.string()),
      })
      .parse(
        (
          await this.request({
            operation: "load",
            sourceId,
            timeoutMs: this.timeoutMs,
          })
        ).value,
      );
    const call = (method: string, args: unknown[] = []) => {
      if (!ready.methods.includes(method))
        return Promise.reject(
          new DeviceTestError(
            `Source does not implement ${method}`,
            "MethodNotFound",
          ),
        );
      return this.request({
        operation: "call",
        sourceId,
        hash: ready.hash,
        method,
        arguments: args,
        timeoutMs: this.timeoutMs,
      }).then((result) => ({
        ...result,
        value: decodeDeviceResult(method, result.value),
      })) as Promise<DeviceCallResult>;
    };
    const probePage = async (page: Record<string, unknown>) =>
      z
        .object({
          width: z.number(),
          height: z.number(),
          route: z.enum(["inline", "client", "request"]),
          redrawn: z.boolean(),
        })
        .parse(
          (
            await this.request({
              operation: "probePage",
              sourceId,
              hash: ready.hash,
              page: encodePage(page),
              timeoutMs: this.timeoutMs,
            })
          ).value,
        );
    const check = async (hints?: DeviceCheckHints) => {
      const reply = await this.request(
        {
          operation: "check",
          sourceId,
          hash: ready.hash,
          ...(hints ? { hints } : {}),
          timeoutMs: CHECK_TIMEOUT_MS,
        },
        CHECK_TIMEOUT_MS,
      );
      const read = readCheckReport(reply.value, sourceId);
      if ("invalid" in read)
        throw new DeviceTestError(
          `Suwatte sent a report that can't decide the source: ${read.invalid}`,
          "InvalidReply",
        );
      return read.report;
    };
    const delegate: Record<string, unknown> = {};
    for (const method of deviceMethods) {
      if (ready.methods.includes(method))
        delegate[method] = async (...args: unknown[]) =>
          (await call(method, args)).value;
    }
    if (options.configure)
      await this.request({
        operation: "configure",
        sourceId,
        hash: ready.hash,
      });
    return {
      source: ready,
      delegate: delegate as DeviceDelegate,
      call,
      probePage,
      check,
    };
  }

  /** Tells the app which sources this run will test, in order. */
  async plan(sources: { id: string; name: string }[]) {
    await this.request({
      operation: "plan",
      sources: sources.map(({ id, name }) => ({
        id,
        name: clipText(name, 128),
      })),
    });
  }

  /**
   * Shows the runner's verdict on a source in the app. `timeoutMs` bounds
   * the wait for the device (at least 1 s).
   */
  async reportResult(
    result: {
      sourceId: string;
      name?: string;
      status: "passed" | "partial" | "failed" | "skipped";
      summary: string;
    },
    timeoutMs?: number,
  ) {
    // The limit runs from now, waiting behind the source's other requests
    // included.
    await this.request(
      {
        operation: "sourceResult",
        ...result,
        name:
          result.name === undefined ? undefined : clipText(result.name, 128),
        summary: clipText(result.summary, 500),
      },
      undefined,
      timeoutMs === undefined
        ? undefined
        : { endsAt: performance.now() + timeoutMs, expired: false },
    );
  }

  /** Releases a source on the device, so long runs don't pile them up. */
  async unloadSource(sourceId: string) {
    await this.request({ operation: "unload", sourceId });
  }

  /**
   * Ends the run once, however many callers close it. If the device is busy,
   * say with a settings sheet open, closing again later retries. Pass
   * `savedReport` when the run's report is saved on this computer, so the
   * app can point to it.
   */
  close(options: { savedReport?: boolean } = {}) {
    this.closing ??= (async () => {
      if (this.ended) return;
      try {
        await this.request({
          operation: "endRun",
          ...(options.savedReport ? { savedReport: true } : {}),
        });
      } catch (error) {
        if (error instanceof DeviceTestError && error.name === "DeviceBusy") {
          this.closing = undefined;
          throw error;
        }
        this.ended = true;
        throw error;
      }
      this.ended = true;
    })();
    return this.closing;
  }

  /**
   * A source's requests run in order, at most DEVICE_PARALLEL_SOURCES sources
   * at a time; a run's own requests wait for every source's to finish, and
   * requests made after one wait for it. A verdict keeps its source's order
   * but takes no place, since it touches nothing running.
   */
  private request(
    payload: Record<string, unknown>,
    deadlineMs?: number,
    limit?: Limit,
  ): Promise<{ value: unknown; durationMs?: number; logs?: DeviceLog[] }> {
    const work = this.enqueue(payload, deadlineMs, limit);
    if (!limit) return work;
    // The caller hears at the limit, even while the request still waits its
    // turn; it then isn't sent at all.
    let timer: NodeJS.Timeout | undefined;
    const expiry = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => {
          limit.expired = true;
          reject(expired());
        },
        Math.max(limit.endsAt - performance.now(), 0),
      );
      timer.unref();
    });
    return Promise.race([work, expiry]).finally(() => clearTimeout(timer));
  }

  private enqueue(
    payload: Record<string, unknown>,
    deadlineMs?: number,
    limit?: Limit,
  ): Promise<{ value: unknown; durationMs?: number; logs?: DeviceLog[] }> {
    const sourceId =
      typeof payload.sourceId === "string" ? payload.sourceId : undefined;
    if (!sourceId) {
      const work = Promise.allSettled([
        ...this.sourceQueues.values(),
        this.runBarrier,
      ]).then(() => this.send(payload, deadlineMs, limit));
      this.runBarrier = work.catch(() => undefined);
      return work;
    }
    const holdsPlace = payload.operation !== "sourceResult";
    const previous = Promise.all([
      this.sourceQueues.get(sourceId),
      this.runBarrier,
    ]);
    const work = previous.then(async () => {
      if (!holdsPlace) return this.send(payload, deadlineMs, limit);
      await this.takeSlot();
      try {
        return await this.send(payload, deadlineMs, limit);
      } finally {
        this.releaseSlot();
      }
    });
    const settled = work.catch(() => undefined);
    this.sourceQueues.set(sourceId, settled);
    void settled.then(() => {
      if (this.sourceQueues.get(sourceId) === settled)
        this.sourceQueues.delete(sourceId);
    });
    return work;
  }

  private async takeSlot() {
    if (this.freeSlots > 0) {
      this.freeSlots -= 1;
      return;
    }
    await new Promise<void>((resolve) => this.slotWaiters.push(resolve));
  }

  private releaseSlot() {
    const next = this.slotWaiters.shift();
    if (next) next();
    else this.freeSlots += 1;
  }

  private send(
    payload: Record<string, unknown>,
    deadlineMs?: number,
    limit?: Limit,
  ): Promise<{ value: unknown; durationMs?: number; logs?: DeviceLog[] }> {
    const work = (async () => {
      if (this.ended)
        throw new DeviceTestError("The test session is closed", "InvalidRun");
      // The server allows the call's own deadline plus a short grace period,
      // unless the caller has a firm limit of its own.
      let wait = (deadlineMs ?? this.timeoutMs) + 20_000;
      let sent = payload;
      if (limit) {
        // A steady clock, so changing the computer's time can't revive it.
        const left = Math.ceil(limit.endsAt - performance.now());
        if (limit.expired || left <= 0) throw expired();
        wait = left;
        // The device takes no less than a second; the wait still ends on time.
        sent = { ...payload, timeoutMs: Math.max(1000, left) };
      }
      const encoded = JSON.stringify({ ...sent, runId: this.runId });
      if (Buffer.byteLength(encoded) > MAX_DEVICE_MESSAGE_BYTES)
        throw new DeviceTestError(
          "The request is too large to send to the device",
          "RequestTooLarge",
        );
      let response: { ok: boolean; body: unknown };
      try {
        response = await postJSON(
          `${this.url}/command`,
          this.token,
          encoded,
          wait,
        );
      } catch (error) {
        if (error instanceof DeviceTestError) throw error;
        throw new DeviceTestError(
          `Development server unreachable: ${error instanceof Error ? error.message : String(error)}`,
          "ServerUnreachable",
        );
      }
      const body = response.body as {
        value: unknown;
        error?: string;
        name?: string;
        kind?: string;
        retryAfter?: number;
        status?: number;
        logs?: DeviceLog[];
      };
      if (!response.ok)
        throw new DeviceTestError(
          body.error ?? "Device request failed",
          body.name,
          {
            kind: body.kind,
            retryAfter: body.retryAfter,
            status: body.status,
            logs: body.logs,
          },
        );
      return body;
    })();
    return work;
  }
}

/**
 * POSTs to the loopback control server. Not `fetch`: it gives up on a reply's
 * headers after five minutes, and a build or availability check can take
 * longer.
 */
function postJSON(
  url: string,
  token: string,
  body: string,
  timeoutMs: number,
): Promise<{ ok: boolean; body: unknown }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      url,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("error", fail);
        response.on("end", () => {
          clearTimeout(timer);
          const status = response.statusCode ?? 0;
          try {
            resolve({
              ok: status >= 200 && status < 300,
              body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
            });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    // Slow, not gone: the server took the request but the device hasn't
    // answered in time.
    const timer = setTimeout(
      () =>
        request.destroy(
          new DeviceTestError(
            `Suwatte didn't answer within ${Math.round(timeoutMs / 1000)}s`,
            "DeviceTimeout",
          ),
        ),
      timeoutMs,
    );
    function fail(error: Error) {
      clearTimeout(timer);
      reject(error);
    }
    request.on("error", fail);
    request.end(body);
  });
}

/** A request's firm limit, on the steady clock. */
type Limit = { endsAt: number; expired: boolean };

function expired() {
  return new DeviceTestError(
    "Suwatte didn't take the request in time",
    "DeviceTimeout",
  );
}

/** Raw page bytes travel as base64, as the app's Codable models expect. */
function encodePage(page: Record<string, unknown>) {
  const raw = page.raw;
  if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) {
    const bytes =
      raw instanceof ArrayBuffer
        ? Buffer.from(raw)
        : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    return { ...page, raw: bytes.toString("base64") };
  }
  return page;
}

/** The app's Codable models use ISO dates and base64 Data on the wire. Restore
 * only known contract fields; a chapter's `data` is the source's own JSON and
 * stays as it is. */
function decodeDeviceResult(method: string, value: unknown): unknown {
  const pages = (items: any[]) =>
    items.map((page) => {
      if (!page || typeof page.raw !== "string") return page;
      const bytes = Uint8Array.from(Buffer.from(page.raw, "base64"));
      return { ...page, raw: bytes.buffer };
    });
  const chapters = (items: any[]) =>
    items.map((chapter) =>
      chapter && typeof chapter.date === "string"
        ? { ...chapter, date: new Date(chapter.date) }
        : chapter,
    );
  if (method === "getChapterPages" && Array.isArray(value)) return pages(value);
  if (method === "getChapters" && Array.isArray(value)) return chapters(value);
  if (method === "getContent" && value && typeof value === "object") {
    const content = value as Record<string, any>;
    return {
      ...content,
      ...(Array.isArray(content.chapters)
        ? { chapters: chapters(content.chapters) }
        : {}),
      ...(content.progress?.currentState?.readDate
        ? {
            progress: {
              ...content.progress,
              currentState: {
                ...content.progress.currentState,
                readDate: new Date(content.progress.currentState.readDate),
              },
            },
          }
        : {}),
    };
  }
  return value;
}
