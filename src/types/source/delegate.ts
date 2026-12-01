import {
  Item,
  ItemListRequest,
  PagedItemList,
  SearchRequest,
  SortOptions,
} from "./item";
import { Content, TrackStatus } from "./content";
import {
  AcquisitionRequest,
  AcquisitionTarget,
  Chapter,
  ChapterPage,
  SourceChapterText,
} from "./chapter";
import { HomePage, ItemPageResponse, SourceFeed } from "./page";
import { SourceConfiguration } from "./configuration";
import { SearchFilter } from "./filter";
import { SearchOptions, SearchScopes } from "./search";
import { PopulatedForm, UIForm as UIForm, UIFormActionResult, UISection } from "./form";
import { Redraw, RedrawImageRequest } from "./image";
import { Destination } from "./destination";
import { NetworkRequest } from "../networking";

/**
 * Whether the source has what it needs to browse, such as a server address,
 * an API key or a sign-in.
 */
export type SetupState = {
  /** Only `false` holds the source back; the app treats anything else as ready. */
  ready: boolean;
  /** What's missing, in the source's own words. Shown as is. */
  message?: string;
};

export type ContentProgressData = {
  status?: TrackStatus;
  /**
   * Preferred when read state is sparse or non-contiguous.
   * When present and non-empty, this field is authoritative over `progress`.
   */
  readChapters?: number[] | Set<number>;
  /**
   * Preferred when read state is contiguous up to a max chapter number.
   * Used when `readChapters` is missing or empty.
   */
  progress?: number;
  lastReadDate?: Date;
};

export type LibrarySyncResponse = {
  full: Item[];
};

/** One title in the user's tracker library, for a reviewed Library Sync. */
export type LibrarySyncEntry = {
  item: Item;
  /** Leave it out when the tracker's status has no `TrackStatus`; the app then never changes the title's flag for it. */
  status?: TrackStatus;
  /** The tracker's own name for the status, such as "Considering". */
  statusLabel?: string;
  /** IDs the title has elsewhere, in the form other sources put in their endpoints, such as `anilist:42`. */
  otherIds?: string[];
  /** Other names of the title, used to suggest matches. */
  otherTitles?: string[];
  /** The last chapter read on the tracker. Leave it out, or send 0, when none is recorded. */
  lastReadChapter?: number;
};

export type LibrarySyncEntries = {
  entries: LibrarySyncEntry[];
  /**
   * False when entries were left out, such as titles a source setting hides.
   * The app then never treats a missing title as removed from the tracker.
   */
  isComplete?: boolean;
  /**
   * True when entries carry `lastReadChapter` and changes can move it. The app then offers to move
   * the side that's behind forward: it marks chapters read, or asks the source to raise the tracker's.
   */
  tracksProgress?: boolean;
};

/** A status the app asks the source to write for one title. */
export type LibrarySyncChange = {
  id: string;
  /** Left out when the change only moves progress; keep the tracker's status. */
  status?: TrackStatus;
  /**
   * Raise the tracker's progress to this chapter. Only sent to sources with `tracksProgress`.
   * Never lower progress that is already further along.
   */
  lastReadChapter?: number;
  /** Add the title to the tracker library when it isn't there; otherwise report it as failed. */
  create: boolean;
  /** Keep titles this adds private, where the tracker supports that. */
  isPrivate: boolean;
};

export type LibrarySyncChangeResult = {
  /** The IDs the tracker confirmed. */
  applied: string[];
  failed?: { id: string; reason?: string }[];
};

export interface Delegate {
  getConfiguration?(): SourceConfiguration;
  getHomePage?(): Promise<HomePage>;

  getSearchResults(
    request: SearchRequest,
    page: number,
  ): Promise<PagedItemList>;
  /** Sorts for search and lists. Apps that support scopes use `getSearchOptions` for search instead. */
  getSortOptions?(): Promise<SortOptions>;
  /** Search filters. Apps that support scopes use `getSearchOptions` instead. */
  getSearchFilters?(): Promise<SearchFilter[]>;
  /**
   * The places the source can search, such as series and stacks. Keep it
   * quick: the app calls it when search opens, before any options load.
   * Older app versions never call it and always search the default scope, so
   * keep `getSearchFilters` and `getSortOptions` for them.
   */
  getSearchScopes?(): Promise<SearchScopes>;
  /** The filters and sorts of one scope, loaded when that scope is first used. */
  getSearchOptions?(scopeId: string): Promise<SearchOptions>;
  getCustomFeeds?(): Promise<SourceFeed[]>;
  getSettingsPage?(): Promise<UIForm | null>;
  onFormSubmitted?(id: string, data: PopulatedForm): Promise<void>;
  /**
   * A `UIButton` was pressed. `formId` is the id the form is submitted under
   * ("settings", or a track entry's id) and `data` holds the values on screen,
   * saved or not. Return what the app should do next, if anything.
   */
  onFormAction?(formId: string, actionId: string, data: PopulatedForm): Promise<UIFormActionResult | void>;
  handleOAuthCallback?(response: string): Promise<void>;
  clearAuthentication?(): Promise<void>;
  /**
   * Called when a method throws `new SourceError("authRequired")`, such as
   * with an expired token. Refresh the login and return true, and the app
   * runs the failed method once more; return false to show "Log In". Calls
   * that fail together share one refresh. It's never called for itself,
   * `handleOAuthCallback`, `clearAuthentication`, `getSettingsPage` or
   * `getSetupState`.
   */
  refreshSession?(): Promise<boolean>;
  /**
   * Where a link to the source's website leads, such as a title or chapter,
   * or null when it doesn't know. The app asks only for links to the hosts in
   * `getConfiguration().urlHosts`: from a link pasted into search, and from
   * `suwatte://open?url=<link>`. A `url` destination is ignored, so a link
   * can't open another web page.
   */
  handleURL?(url: string): Promise<Destination | null>;
  /**
   * The source's own actions for a title, such as "Follow on Site" or "Rate",
   * shown in the title's Actions menu. Return sections of `UIButton`s; a
   * section's header names its group, and other views are left out. It's
   * called each time the menu opens, so keep it quick and local, and use a
   * button's `state` for a checkmark.
   */
  getContentActions?(contentId: string): Promise<UISection[] | null>;
  /**
   * A title action was chosen. `reload` reloads the title page, and `form`
   * opens a form whose submits reach `onFormSubmitted` under its id.
   */
  onContentAction?(contentId: string, actionId: string): Promise<UIFormActionResult | void>;
  /**
   * Called before the app browses or searches the source. While it returns
   * `{ ready: false }`, the source's home shows "Finish Setup" (with a link to
   * `getSettingsPage` when the source has one), and search and global search
   * report the source as not set up. Keep it quick and local, such as checking
   * stored settings: if it throws or takes more than about 5 seconds, the app
   * treats the source as ready. Older app versions never call it.
   */
  getSetupState?(): Promise<SetupState>;

  /**
   * fetches a paged list of items based of a provided request
   * @param request
   */
  getItemList(request: ItemListRequest, page: number): Promise<PagedItemList>;

  /**
   * fetches a custom item page for a provided request
   * @param request
   */
  getItemPage?(key: string, page: number): Promise<ItemPageResponse>;

  /**
   * called to resolve a specific section on a page if not pre-resolved
   * @param section
   */
  getPageSectionItems?(sectionKey: string, pageKey: string): Promise<Item[]>;

  // Content
  getContent(contentId: string): Promise<Content>;
  getChapters?(contentId: string): Promise<Chapter[]>;
  getChapterPages?(
    contentId: string,
    chapterId: string,
  ): Promise<ChapterPage[]>;
  /**
   * Returns semantic HTML or literal plain text for ContentType.NOVEL titles.
   * A source containing both novels and image-based titles implements both
   * chapter methods; the title's contentType selects the method.
   * The app never falls back to getChapterPages when this method fails.
   */
  getChapterText?(
    contentId: string,
    chapterId: string,
  ): Promise<SourceChapterText>;
  willRequestImage?(request: NetworkRequest): Promise<NetworkRequest>;
  redrawImage?(request: RedrawImageRequest): Promise<Redraw | null>;
  /**
   * Returns a fresh request for an acquisition marked `resolveBeforeDownload`,
   * just before the app downloads it. Required when any acquisition sets that
   * flag. The app never stores the result.
   */
  resolveAcquisition?(target: AcquisitionTarget): Promise<AcquisitionRequest>;

  synchronizeLibrary?(
    since: Date | string,
    added: string[],
    removed: string[],
  ): Promise<LibrarySyncResponse | null>;
  /**
   * The user's whole tracker library, read without changing anything. Apps
   * that support it show a review of every difference before anything is
   * written, and use it instead of `synchronizeLibrary`.
   */
  getLibrarySyncEntries?(): Promise<LibrarySyncEntries>;
  /**
   * Writes the statuses the user approved in a Library Sync review, reporting
   * each title. Never delete tracker entries here.
   */
  applyLibrarySyncChanges?(
    changes: LibrarySyncChange[],
  ): Promise<LibrarySyncChangeResult>;

  // Events
  onContentsAddedToLibrary?(ids: string[]): Promise<void>;
  onContentsRemovedFromLibrary?(ids: string[]): Promise<void>;
  onChaptersMarked?(
    id: string,
    chapters: number[],
    isRead: boolean,
  ): Promise<void>;
  onPageRead?(
    contentId: string,
    chapterId: string,
    page: number,
  ): Promise<void>;
  /** Optional finite chapter-local progression callback, normalized to 0...1. */
  onChapterProgress?(
    contentId: string,
    chapterId: string,
    progression: number,
  ): Promise<void>;

  // Trackers
  getTrackEntryPage?(id: string): Promise<UIForm>;
  getContentProgress?(id: string): Promise<ContentProgressData | null>;
}
