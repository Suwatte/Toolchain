/**
 * Suwatte Hosted API, v1 — DRAFT, parked.
 *
 * A website or self-hosted app serves its own catalog over HTTP, and Suwatte
 * adds it like a source with no JavaScript installed (modelled on Komga's
 * OPDS endpoint). Response bodies reuse the source types, so a server returns
 * the same JSON a JavaScript source already returns.
 *
 * Not exported from the package yet: nothing in the app reads it, and every
 * name here may change before it ships.
 *
 * Summary:
 * - The reader pastes a base URL. `GET <base>/source` returns a
 *   {@link HostedSourceDescription}; every other route sits beside it
 *   ({@link HostedRoutes}). No `.well-known`. An HTML page can point at the
 *   base with `<link rel="suwatte" href="<base>">`, and a site can link to
 *   `suwatte://add?url=<base>` (the app always asks first).
 * - Requests carry `Suwatte-API-Version: 1`, `User-Agent: Suwatte/<version>`,
 *   `Accept-Language`, `Suwatte-Safe-Mode: on|off` and, in Low Data Mode,
 *   `Save-Data: on`. New fields don't bump the version; unknown ones are ignored.
 * - JSON in UTF-8, numeric enums, ISO 8601 dates, opaque IDs encoded in the
 *   path, `?page=1…` paging with `isLastPage`. `Cache-Control` and `ETag` are
 *   honoured on GETs. Bodies up to 8 MB; 30 s timeout (60 s for chapter text).
 * - HTTPS, except local addresses (private IPs, `.local`). Credentials go only
 *   to the base URL's origin; a redirect or image elsewhere drops them.
 * - Errors are `application/problem+json` (RFC 9457) with a `kind`
 *   ({@link HostedProblem}). Without a body the status decides: 401
 *   authRequired, 404 notFound, 429 rateLimited, 451 regionBlocked,
 *   503 unavailable.
 * - Rate limiting, three layers: (1) required — 429/503 with `Retry-After`;
 *   (2) optional `limits` in `/source`, with separate request and image
 *   budgets (default 4 concurrent, no per-second cap); (3) optional IETF
 *   `RateLimit` / `RateLimit-Policy` headers, which slow the app as the
 *   budget runs out.
 * - Safe Mode: every `Item` and `Content` has a `rating`; servers should drop
 *   Mature titles when `Suwatte-Safe-Mode: on`, and the app filters again
 *   regardless. The description's `rating` gates the whole server.
 *
 * Open questions: header vs `/v1` path versioning; how much ships in v1
 * (progress and library sync could wait for 1.1); whether
 * `createHostedHandler(delegate)` ships in the first release; whether a bare
 * domain should be enough to add a server.
 */

import type {
  Chapter,
  ChapterPage,
  Content,
  ContentProgressData,
  ContentRating,
  Destination,
  GroupedUpdateResponse,
  HomePage,
  ItemListRequest,
  ItemPageResponse,
  Item,
  LibrarySyncPullRequest,
  LibrarySyncPullResult,
  LibrarySyncPushRequest,
  LibrarySyncPushResult,
  PagedItemList,
  PopulatedForm,
  SearchOptions,
  SearchRequest,
  SearchScopes,
  SetupState,
  SourceChapterText,
  SourceErrorKind,
  UIForm,
  UIFormActionResult,
  UISection,
} from "../types";

export const HOSTED_API_VERSION = 1;

/** Request headers the app sends with every call. */
export const HostedHeaders = {
  apiVersion: "Suwatte-API-Version",
  safeMode: "Suwatte-Safe-Mode",
} as const;

/**
 * Optional routes the server serves. `GET /content/{id}`, `POST /search` and
 * at least one of `pages`, `text` or `files` are always required.
 */
export type HostedFeature =
  | "home"
  | "search" // required, listed for clarity
  | "searchOptions"
  | "chapters"
  | "pages"
  | "text"
  | "files"
  | "settings"
  | "setup"
  | "contentActions"
  | "resolve"
  | "updates"
  | "progress"
  | "librarySync";

export type HostedAuth =
  | { type: "none" }
  /** The reader pastes a key; sent in `header` (default `X-API-Key`), as in Komga. */
  | { type: "apiKey"; header?: string }
  | { type: "basic" }
  /** OAuth 2 with PKCE and refresh tokens; the app refreshes before asking the reader to log in again. */
  | {
      type: "oauth";
      authorizationEndpoint: string;
      tokenEndpoint: string;
      clientId: string;
      scopes?: string[];
    };

export type HostedBudget = {
  perSecond?: number;
  concurrent?: number;
};

/** Layer 2 of rate limiting. The app keeps one limiter per server. */
export type HostedLimits = {
  /** JSON routes. Defaults to 4 concurrent and no per-second cap. */
  requests?: HostedBudget;
  /** Covers, pages and files. */
  images?: HostedBudget;
};

/** `GET <base>/source`. Never requires a login. */
export type HostedSourceDescription = {
  apiVersion: typeof HOSTED_API_VERSION;
  /**
   * Stored as `hosted.<id>`. Library entries are keyed by it and by content
   * IDs, so neither may ever change.
   */
  id: string;
  name: string;
  icon?: string;
  website?: string;
  languages?: string[];
  /** Hides the whole server under Safe Mode, like a source list's rating. */
  rating: ContentRating;
  features: HostedFeature[];
  /** Hosts whose links `POST /resolve` turns into destinations. */
  urlHosts?: string[];
  auth: HostedAuth;
  limits?: HostedLimits;
};

/** An `application/problem+json` error body (RFC 9457). */
export type HostedProblem = {
  kind?: SourceErrorKind | "chapterLocked" | "chapterUnavailable";
  type?: string;
  title?: string;
  /** Shown to the reader as written. */
  detail?: string;
  status?: number;
  /** Seconds; the `Retry-After` header wins when both are sent. */
  retryAfter?: number;
};

/** Body of `PUT /content/{id}/progress`. */
export type HostedProgressUpdate =
  | { chapterId: string; progression: number }
  | { chapters: number[]; isRead: boolean };

/** Body of `POST /library/events`. */
export type HostedLibraryEvents = {
  added?: string[];
  removed?: string[];
};

type Route<Body, Response, Feature extends HostedFeature | null> = {
  body: Body;
  response: Response;
  feature: Feature;
};

/**
 * Every route relative to the base URL, with its body, response and the
 * feature that turns it on (`null` = always required). `?page=` is 1-based.
 */
export type HostedRoutes = {
  "GET /source": Route<never, HostedSourceDescription, null>;

  // Browsing
  "GET /home": Route<never, HomePage, "home">;
  "GET /pages/{key}?page=": Route<never, ItemPageResponse, "home">;
  "GET /pages/{key}/sections/{sectionId}": Route<never, Item[], "home">;
  "POST /lists?page=": Route<ItemListRequest, PagedItemList, "home">;
  "POST /search?page=": Route<SearchRequest, PagedItemList, null>;
  "GET /search/options?scope=": Route<never, SearchOptions & { scopes?: SearchScopes }, "searchOptions">;

  // Titles and reading
  "GET /content/{id}": Route<never, Content, null>;
  "GET /content/{id}/chapters": Route<never, Chapter[], "chapters">;
  "GET /content/{id}/chapters/{chapterId}/pages": Route<never, ChapterPage[], "pages">;
  "GET /content/{id}/chapters/{chapterId}/text": Route<never, SourceChapterText, "text">;
  /** Files come from `acquisitions[].request.url`, with credentials only on the base origin. */
  "POST /updates": Route<{ ids: string[]; since: string }, GroupedUpdateResponse, "updates">;

  // Links, settings and actions
  /** 404 when the URL isn't the server's. */
  "POST /resolve": Route<{ url: string }, Destination, "resolve">;
  "GET /setup": Route<never, SetupState, "setup">;
  "GET /settings": Route<never, UIForm, "settings">;
  /** 204 on success. */
  "POST /forms/{formId}": Route<PopulatedForm, void, "settings">;
  "POST /forms/{formId}/actions/{actionId}": Route<PopulatedForm, UIFormActionResult, "settings">;
  "GET /content/{id}/actions": Route<never, UISection[], "contentActions">;
  "POST /content/{id}/actions/{actionId}": Route<never, UIFormActionResult, "contentActions">;

  // Progress and library
  "GET /content/{id}/progress": Route<never, ContentProgressData, "progress">;
  /** 204 on success. */
  "PUT /content/{id}/progress": Route<HostedProgressUpdate, void, "progress">;
  "POST /library/pull": Route<LibrarySyncPullRequest, LibrarySyncPullResult, "librarySync">;
  "POST /library/push": Route<LibrarySyncPushRequest, LibrarySyncPushResult, "librarySync">;
  /** 204 on success. */
  "POST /library/events": Route<HostedLibraryEvents, void, "librarySync">;
};

export type HostedRoute = keyof HostedRoutes;
