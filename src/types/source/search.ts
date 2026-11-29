import type { SearchFilter } from "./filter";
import type { SortOptions } from "./item";
import type { SetupState } from "./delegate";

/** One place a source can search, such as series, stacks or people. */
export type SearchScope = {
  /** Stable across releases: saved searches and history keep it. */
  id: string;
  title: string;
  /** False for a browse-only scope: the app hides the search field and sends no query. Defaults to true. */
  supportsQuery?: boolean;
  /**
   * Whether the scope can be used right now, such as one that needs a sign-in.
   * A scope that isn't ready stays listed with its message; the source still
   * checks again when it searches.
   */
  setupState?: SetupState;
};

export type SearchScopes = {
  /**
   * The scope used when a request has no `scopeId`, which is every request
   * from global search, migration and older app versions. It must support a
   * query, and it should stay the same across releases.
   */
  defaultScopeId: string;
  scopes: SearchScope[];
};

/** The filters and sorts of one scope, loaded when the scope is used. */
export type SearchOptions = {
  filters?: SearchFilter[];
  sortOptions?: SortOptions;
};
