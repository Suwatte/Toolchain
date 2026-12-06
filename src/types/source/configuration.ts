import type { LibrarySyncCapabilities } from "./librarySync";

/**
 * App capability flags such as `contentProgressProviding`, `librarySyncProviding`,
 * and `progressEventsProviding` are derived from delegate method presence.
 * Do not provide those flags in getConfiguration().
 */
export type SourceConfiguration = {
  imageReferer?: string;
  endpoint?: string[];
  /** The scopes and safe writes implemented by the library sync delegate. */
  librarySync?: LibrarySyncCapabilities;
  /** Route source images through SourceObject.client (JSC/API v5 only). */
  useClientForImageRequests?: boolean;
  /**
   * Website hosts whose links `handleURL` opens, such as `["mangadex.org"]`.
   * Subdomains and "www." match too. Without them, `handleURL` is never called.
   */
  urlHosts?: string[];
};
