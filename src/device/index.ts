import fs from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import { z } from "zod";
import { Delegate } from "../types";
import {
  DeviceCallResult,
  DeviceTestError,
  LoadedDeviceSource,
  deviceMethods,
} from "./protocol";

export { DeviceTestError } from "./protocol";
export type {
  DeviceCallResult,
  DeviceLog,
  DeviceHello,
  LoadedDeviceSource,
} from "./protocol";
export type DeviceDelegate = {
  [K in keyof Delegate]: Delegate[K] extends (...args: infer A) => infer R
    ? (...args: A) => Promise<Awaited<R>>
    : NonNullable<Delegate[K]> extends (...args: infer A) => infer R
      ? (...args: A) => Promise<Awaited<R>>
      : never;
};

/**
 * Owns one test run. Close it in `finally` or an `after` hook. Starting a
 * new run takes the session over, so a crashed runner never blocks the next.
 */
export class DeviceTestSession {
  private readonly runId = randomUUID();
  private ended = false;
  private queue: Promise<unknown> = Promise.resolve();
  private constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly timeoutMs: number,
  ) {}

  static async connect(options: { root?: string; timeoutMs?: number } = {}) {
    const file = path.join(
      options.root ?? process.cwd(),
      ".suwatte",
      "device-session.json",
    );
    const info = z
      .object({
        url: z.string().url(),
        token: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .parse(JSON.parse(await fs.readFile(file, "utf8")));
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
      options.timeoutMs ?? 370000,
    );
    await session.request({ operation: "beginRun" });
    return session;
  }

  async loadSource(
    sourceId: string,
    options: { configure?: boolean } = {},
  ): Promise<{
    delegate: DeviceDelegate;
    source: LoadedDeviceSource;
    call: (method: string, args?: unknown[]) => Promise<DeviceCallResult>;
  }> {
    const ready = z
      .object({
        sourceId: z.string(),
        hash: z.string(),
        methods: z.array(z.string()),
      })
      .parse((await this.request({ operation: "load", sourceId })).value);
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
      }).then((result) => ({
        ...result,
        value: decodeDeviceResult(method, result.value),
      })) as Promise<DeviceCallResult>;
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
    return { source: ready, delegate: delegate as DeviceDelegate, call };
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
  ): Promise<{ value: unknown; durationMs?: number; logs?: unknown[] }> {
    const work = this.queue.then(async () => {
      if (this.ended)
        throw new DeviceTestError("The test session is closed", "InvalidRun");
      const response = await fetch(`${this.url}/command`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ...payload, runId: this.runId }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const body = (await response.json()) as {
        value: unknown;
        error?: string;
        name?: string;
      };
      if (!response.ok)
        throw new DeviceTestError(
          body.error ?? "Device request failed",
          body.name,
        );
      return body;
    });
    this.queue = work.catch(() => undefined);
    return work;
  }
}

/** The app's Codable models use ISO dates and base64 Data on the wire. Restore
 * only known contract fields; arbitrary source context dictionaries stay intact. */
function decodeDeviceResult(method: string, value: unknown): unknown {
  const pages = (items: any[]) =>
    items.map((page) => {
      if (typeof page.raw !== "string") return page;
      const bytes = Uint8Array.from(Buffer.from(page.raw, "base64"));
      return { ...page, raw: bytes.buffer };
    });
  const chapters = (items: any[]) =>
    items.map((chapter) => ({
      ...chapter,
      ...(typeof chapter.date === "string"
        ? { date: new Date(chapter.date) }
        : {}),
      ...(chapter.data?.pages
        ? { data: { ...chapter.data, pages: pages(chapter.data.pages) } }
        : {}),
    }));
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
