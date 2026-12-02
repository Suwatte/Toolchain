import fs from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import { z } from "zod";
import { Delegate } from "../types";
import {
  DeviceCallResult,
  DeviceLog,
  DevicePageProbe,
  DeviceTestError,
  LoadedDeviceSource,
  deviceMethods,
} from "./protocol";
import type { DeviceCatalogEntry } from "./server";

export { DeviceTestError } from "./protocol";
export type {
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

/**
 * Owns one test run. Close it in `finally` or an `after` hook. A run that
 * stops sending requests can be taken over after two minutes; before that,
 * pass `takeover` to replace it.
 */
export class DeviceTestSession {
  private readonly runId = randomUUID();
  private ended = false;
  private queue: Promise<unknown> = Promise.resolve();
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
      .object({ catalog: z.array(z.record(z.unknown())) })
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
    };
  }

  /** Releases a source on the device, so long runs don't pile them up. */
  async unloadSource(sourceId: string) {
    await this.request({ operation: "unload", sourceId });
  }

  async close() {
    if (this.ended) return;
    try {
      await this.request({ operation: "endRun" });
    } finally {
      this.ended = true;
    }
  }

  private request(
    payload: Record<string, unknown>,
    deadlineMs?: number,
  ): Promise<{ value: unknown; durationMs?: number; logs?: DeviceLog[] }> {
    // The server allows the call's own deadline plus a short grace period.
    const wait = (deadlineMs ?? this.timeoutMs) + 20_000;
    const work = this.queue.then(async () => {
      if (this.ended)
        throw new DeviceTestError("The test session is closed", "InvalidRun");
      let response: Response;
      try {
        response = await fetch(`${this.url}/command`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ ...payload, runId: this.runId }),
          signal: AbortSignal.timeout(wait),
        });
      } catch (error) {
        throw new DeviceTestError(
          `Development server unreachable: ${error instanceof Error ? error.message : String(error)}`,
          "ServerUnreachable",
        );
      }
      const body = (await response.json()) as {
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
    });
    this.queue = work.catch(() => undefined);
    return work;
  }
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
