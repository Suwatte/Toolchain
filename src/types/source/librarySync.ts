import type { Item } from "./item";
import type { TrackStatus } from "./content";

/**
 * A stable, opaque identifier for the authenticated remote tracker account.
 * For an adapter that has verified a shared server library, this identifies
 * that remote library. The app scopes it by the source and its local library.
 * It must survive reauthentication to the same account. Never use an access token,
 * display name, server URL alone, or local source installation ID here.
 */
export type LibrarySyncIdentity = string;

/**
 * A tracker catalog ID. An ID in a pull request may be a trusted endpoint
 * alias. An ID used for a write must be the canonical ID returned by the
 * tracker, or an exact canonical ID the app already verified for the source.
 */
export type LibrarySyncTrackerID = string;

/**
 * A finite, nonnegative chapter count in the tracker's numbering.
 * Zero is a known absence of recorded chapters. An omitted chapter is
 * unknown or unsupported. Suwatte compares whole chapters in the first
 * version and only compares compatible numbering.
 */
export type LibrarySyncChapter = number;

/**
 * A normalized reading status suitable for writing to a tracker.
 * UNTRACKED is excluded because library sync has no clear or remove action.
 * Omitting the status affects only the creation policy or field selection.
 */
export type LibrarySyncStatus = Exclude<TrackStatus, TrackStatus.UNTRACKED>;

/**
 * Opaque comparison evidence issued by the source for the observed status
 * of one canonical ID, field, and account. It may encode the provider's raw
 * value or a provider-supported precondition. App code never synthesizes it
 * from the normalized status or display label.
 */
export type LibrarySyncStatusEvidence = string;

/** One status observation returned by a pull or confirmed after a push. */
export interface LibrarySyncStatusObservation {
  /** Normalized status, when the provider maps its value to a Suwatte flag. */
  value?: LibrarySyncStatus;
  /** Human-readable tracker status, including provider-specific labels. */
  label?: string;
  /**
   * Include when the provider can attest to the observed state for a later
   * conditional write. A known unset status may carry evidence even when
   * there is no normalized value. Missing evidence cannot authorize a write.
   */
  evidence?: LibrarySyncStatusEvidence;
}

/** A title that exists in the authenticated account's tracker library. */
export interface LibrarySyncEntry {
  /** Existing SDK Item with the tracker's canonical ID in item.id. */
  item: Item;
  /** Omitted when no status observation is available. */
  status?: LibrarySyncStatusObservation;
  /** Highest observed chapter in the tracker. Omitted when unknown. */
  chapter?: LibrarySyncChapter;
  /** Trusted external IDs used to match equivalent catalog titles. */
  aliases?: readonly string[];
  /** Other names for suggestions in manual review. */
  otherTitles?: readonly string[];
}

/**
 * Advertised support. The two delegate methods expose multiple scopes and
 * write operations through data. A source can support a subset, such as
 * full-library pull only or bounded pull plus private creation.
 */
export interface LibrarySyncCapabilities {
  /** Scopes the provider can answer without falling back to another scope. */
  pullScopes: readonly LibrarySyncPullRequest["scope"][];
  /** Operations the provider can perform with the guarantees below. */
  writes: readonly ("create" | "status" | "progress")[];
  /** Optional positive provider limit for one ID pull. The app can use less. */
  maxIDsPerPull?: number;
}

/** The caller explicitly chooses the amount of data to read. */
export type LibrarySyncPullRequest =
  /** Identify the account before configuring sync, even on an empty library. */
  | { scope: "account" }
  /** Read the whole tracker library for review. The source can page internally. */
  | { scope: "library" }
  /** Read a bounded list of unique IDs. Reject empty lists and duplicates. */
  | {
      scope: "ids";
      ids: readonly [LibrarySyncTrackerID, ...LibrarySyncTrackerID[]];
    };

/** The response scope must match the request scope. */
export type LibrarySyncPullResult =
  | {
      scope: "account";
      /** Resolved from the provider's authenticated session. */
      libraryIdentity: LibrarySyncIdentity;
    }
  | {
      scope: "library";
      /** All entries and observations belong to this account. */
      libraryIdentity: LibrarySyncIdentity;
      /**
       * True only when no part of the remote library was omitted. A provider
       * filter or an incomplete pagination run requires false. Entries from
       * partial results are usable, but omissions cannot establish absence.
       */
      complete: boolean;
      /** Confirmed entries returned by the provider. */
      entries: readonly LibrarySyncEntry[];
    }
  | {
      scope: "ids";
      /** All lookup results belong to this account. */
      libraryIdentity: LibrarySyncIdentity;
      /**
       * Exactly one result per requested ID, correlated by requestedID.
       * Omitted, duplicate, or foreign rows never establish absence.
       */
      results: readonly LibrarySyncLookupResult[];
    };

/** Catalog identity and account membership are reported separately. */
export type LibrarySyncLookupResult =
  | {
      requestedID: LibrarySyncTrackerID;
      /** Verified catalog title with an entry for this account. */
      state: "present";
      entry: LibrarySyncEntry;
    }
  | {
      requestedID: LibrarySyncTrackerID;
      /**
       * Verified catalog title with confirmed nonmembership for this account.
       * This can qualify for creation after Suwatte checks prior removals and
       * its other rules. The canonical ID is item.id.
       */
      state: "absent";
      item: Item;
    }
  | {
      requestedID: LibrarySyncTrackerID;
      /**
       * Unresolved means no verified identity. Ambiguous means several
       * identities qualify. Unavailable covers filtered, hidden, or
       * inconclusive results. These outcomes expose no title metadata and
       * cannot justify a create or removal.
       */
      state: "unresolved" | "ambiguous" | "unavailable";
    };

/** The account check applies to every change in the request. */
export interface LibrarySyncPushRequest {
  /** The remote library from the pull that supplied the observations. */
  expectedLibraryIdentity: LibrarySyncIdentity;
  /** One change per canonical ID. Reject duplicates before any write. */
  changes: readonly LibrarySyncChange[];
}

/** The only remote mutations available through Library Sync. */
export type LibrarySyncChange = LibrarySyncCreate | LibrarySyncUpdate;

/**
 * Creation is private and insert-only. If the provider cannot guarantee
 * privacy or honor all requested initial fields, it reports unsupported
 * before insertion. An existing entry stays untouched.
 */
export interface LibrarySyncCreate {
  kind: "create";
  /** Verified canonical catalog ID. */
  canonicalID: LibrarySyncTrackerID;
  /** Omit only when the policy calls for the tracker's own default status. */
  status?: LibrarySyncStatus;
  /** Optional initial chapter. Omission leaves the initial chapter unspecified. */
  initialChapter?: LibrarySyncChapter;
}

/** A change to an existing entry with an explicit observation per field. */
export type LibrarySyncUpdate = {
  kind: "update";
  canonicalID: LibrarySyncTrackerID;
} & (
  /** A status update with optional independent progress. */
  | { status: LibrarySyncStatusUpdate; progress?: LibrarySyncProgressUpdate }
  /** A progress-only update. */
  | { status?: never; progress: LibrarySyncProgressUpdate }
);

export interface LibrarySyncStatusUpdate {
  /** The new status Suwatte has chosen under the sync policy. */
  value: LibrarySyncStatus;
  /**
   * Evidence from a pull for this exact account, title, and field.
   * A mismatch results in conflict.
   */
  ifObserved: LibrarySyncStatusEvidence;
}

export interface LibrarySyncProgressUpdate {
  /** A floor to advance toward. A higher remote chapter remains higher. */
  atLeast: LibrarySyncChapter;
  /**
   * A known chapter from the pull. A lower chapter at write time means that
   * a reset may have occurred and must be reported as a conflict. The source
   * must enforce the conditions at write time, including against other
   * writers. If the provider cannot enforce them, report unsupported.
   */
  observedChapter: LibrarySyncChapter;
}

/** One outcome for every requested canonical ID. */
export interface LibrarySyncPushResult {
  outcomes: readonly LibrarySyncPushOutcome[];
}

export type LibrarySyncPushOutcome =
  | {
      kind: "create";
      canonicalID: LibrarySyncTrackerID;
      /**
       * Created confirms a private entry with every requested initial field.
       * Already exists confirms the insert did not change the existing entry.
       * Unsupported confirms the operation was declined before insertion.
       * Unconfirmed means a fresh pull is needed to reconcile the result.
       */
      result: "created" | "alreadyExists" | "unsupported" | "unconfirmed";
    }
  | {
      kind: "update";
      canonicalID: LibrarySyncTrackerID;
      /**
       * Missing means the provider confirmed the target entry is absent.
       * An update never falls back to create. Unconfirmed means the effect or
       * current membership is uncertain and needs a fresh pull.
       */
      result: "missing" | "unconfirmed";
    }
  | {
      kind: "update";
      canonicalID: LibrarySyncTrackerID;
      result: "fields";
      /** Required when requested. Status never blocks an independent progress result. */
      status?: LibrarySyncFieldOutcome<LibrarySyncStatusObservation>;
      /** Required when requested. Reports the confirmed chapter on success. */
      progress?: LibrarySyncFieldOutcome<LibrarySyncChapter>;
    };

/** A field can succeed independently of other fields in the same update. */
export type LibrarySyncFieldOutcome<Value> =
  | {
      /** Applied confirms a write. Unchanged means the requirement was met already. */
      result: "applied" | "unchanged";
      /** A confirmed value. Status may include fresh evidence for a later write. */
      value: Value;
    }
  | {
      /**
       * Conflict means observed state no longer holds. Unsupported means the
       * provider cannot enforce the operation. Unconfirmed means the caller
       * cannot rely on what happened.
       */
      result: "conflict" | "unsupported" | "unconfirmed";
    };
