import { JsonObject } from "./utils";

/**
 * Methods that exist on the StoreHandler Class
 */
export declare class STTStore {
  /**
   * retrieves a value from the store
   * @param k The key of the KV Pair
   */
  get(k: string): Promise<unknown | null>;
  /**
   * sets a value to the store
   * @param k The Key of the Pair
   * @param v The Value of the pair
   */
  set(k: string, v: any): Promise<void>;
  remove(k: string): Promise<void>;

  // Helpers
  /**
   * @param k The key of the KV Pair
   * @returns null if the value is not stored but will throw an error if the corresponding value is not a string
   */
  string(k: string): Promise<string | null>;
  /**
   * @param k The key of the KV Pair
   * @returns null if the value is not stored but will throw an error if the corresponding value is not a boolean
   */
  boolean(k: string): Promise<boolean | null>;
  /**
   * @param k The key of the KV Pair
   * @returns null if the value is not stored but will throw an error if the corresponding value is not a number
   */
  number(k: string): Promise<number | null>;
  /**
   * @param k The key of the KV Pair
   * @returns null if the value is not stored but will throw an error if the corresponding value is not an array in which each element is a string
   */
  stringArray(k: string): Promise<string[] | null>;

  /**
   * @param k The key of the KV Pair
   * @returns null if the value is not stored but will throw an error if the corresponding value is not an array in which each element is a json object
   */
  object(k: string): Promise<JsonObject | null>;
}

/**
 * What the reader wants to see, for sources that can filter on their own server.
 * It carries only whether Safe Mode is on, never what the app hid or how much.
 */
export type ContentIntent = {
  /** Safe Mode is on, so the app hides mature and adult titles. */
  isSafeModeEnabled: boolean;
};

/**
 * Facts about the app a source may act on.
 *
 * Added in Suwatte 7.2.1 (build 12). On older apps `Application` doesn't
 * exist, so a source that supports them checks first:
 * `typeof Application !== "undefined"`, and treats Safe Mode as on otherwise.
 */
export declare class STTApplication {
  /**
   * What the reader wants to see right now. It can change between calls,
   * for example when a Safe Mode schedule starts, so ask per request.
   */
  getContentIntent(): Promise<ContentIntent>;

  /**
   * The app's version, platform and the source API features it supports.
   * Added after `getContentIntent`, so prefer `appSupports(feature)`, which
   * answers false on apps without it.
   */
  getAppInfo?(): Promise<AppInfo>;

  /** Whether this app supports a feature. Prefer `appSupports(feature)`. */
  supports?(feature: AppFeature): Promise<boolean>;

  /** The reader's languages, most preferred first, such as ["en-CA", "fr-CA"]. */
  getPreferredLanguages?(): Promise<string[]>;

  /** Whether the reader is on Low Data Mode or a cellular connection. */
  getNetworkState?(): Promise<NetworkState>;
}

/**
 * Source API features an app can report. A source checks one with
 * `appSupports` before using a view or method older apps don't have.
 */
export type AppFeature =
  | "contentIntent"
  | "setupState"
  | "searchScopes"
  | "librarySync"
  | "librarySyncProgress"
  | "formSlider"
  | "formButton"
  | "formText"
  | "formSubtitle"
  | "formSegmentedPicker"
  | "formSkipsUnknownViews"
  | "appInfo"
  | "preferredLanguages"
  | "networkState"
  /** `SourceError` kinds get their own screens, such as Log In. */
  | "sourceErrors"
  /** `refreshSession` runs before an `authRequired` error is shown. */
  | "sessionRefresh"
  /** `handleURL` opens links to the hosts in `urlHosts`. */
  | "urlHandling"
  /** `getContentActions` adds buttons to a title's menu. */
  | "contentActions"
  /** A form action's `form` result opens that form. */
  | "formPresentation"
  | (string & {});

export type AppInfo = {
  version: string;
  build: number;
  platform: "iOS" | "iPadOS" | "macOS";
  deviceClass: "phone" | "tablet" | "desktop";
  features: AppFeature[];
};

export type NetworkState = {
  /** Low Data Mode is on: skip prefetching and large images where you can. */
  isConstrained: boolean;
  /** Cellular or a personal hotspot. */
  isExpensive: boolean;
};

/**
 * Whether the app running the source supports `feature`. It's false on apps
 * that predate `Application` or `getAppInfo`, and never throws.
 *
 * ```ts
 * if (await appSupports("formButton")) views.push(UIButton({ id: "logout", title: "Log Out" }));
 * ```
 */
export async function appSupports(feature: AppFeature): Promise<boolean> {
  try {
    if (typeof Application === "undefined" || typeof Application.getAppInfo !== "function") return false;
    const info = await Application.getAppInfo();
    return Array.isArray(info?.features) && info.features.includes(feature);
  } catch {
    return false;
  }
}
