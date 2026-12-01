/**
 * What went wrong, so the app can offer the right next step:
 *
 * - `authRequired`: the reader must log in, or log in again. The app first
 *   calls `refreshSession` if the source has it, then offers "Log In", which
 *   opens the source's settings.
 * - `rateLimited`: too many requests. Set `retryAfter` in seconds; downloads
 *   wait that long (up to an hour) before trying again.
 * - `notFound`: the title or chapter is gone from the source.
 * - `regionBlocked`: the source doesn't serve the reader's region.
 * - `unavailable`: the site is down or under maintenance.
 */
export type SourceErrorKind = "authRequired" | "rateLimited" | "notFound" | "regionBlocked" | "unavailable";

export type SourceErrorOptions = {
  /** Seconds to wait before trying again, for `rateLimited` and `unavailable`. */
  retryAfter?: number;
};

/**
 * An error the app understands. Throw it from any source method:
 *
 * ```ts
 * if (response.status === 401) throw new SourceError("authRequired", "Log in to read this chapter.");
 * if (response.status === 429) throw new SourceError("rateLimited", undefined, { retryAfter: 30 });
 * ```
 *
 * Apps from before typed errors show the message as a plain error.
 */
export class SourceError extends Error {
  readonly kind: SourceErrorKind;
  readonly retryAfter?: number;

  constructor(kind: SourceErrorKind, message?: string, options: SourceErrorOptions = {}) {
    super(message ?? "");
    this.name = "SourceError";
    this.kind = kind;
    if (options.retryAfter !== undefined) this.retryAfter = options.retryAfter;
  }
}
