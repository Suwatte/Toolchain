import type { CatalogSource } from "../pipeline/types";

/**
 * Picks sources with filter strings, like a search box:
 *
 *   mangadex            id, folder or name contains it (any case)
 *   madara*  *scan      `*` matches anything; the whole id, folder or name must match
 *   lang:en  env:webkit rating:mature  cap:librarySync
 *   !webtoons !lang:en  a leading `!` excludes
 *   a,b                 a comma lists alternatives
 *
 * Names are alternatives (`mangadex anilist` runs both). Different fields
 * must all match (`lang:en env:jsc` is English JavaScriptCore sources), and
 * values of one field are alternatives (`lang:en lang:fr`).
 */
export class FilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FilterError";
  }
}

type Entry = Pick<CatalogSource, "id" | "name" | "path"> &
  Partial<CatalogSource> & { sourceId?: string };
type Term = {
  raw: string;
  key: string;
  exclude: boolean;
  test: (entry: Entry) => boolean;
};

const RATINGS: Record<string, number> = {
  everyone: 0,
  safe: 0,
  suggestive: 1,
  mature: 2,
  unknown: 3,
};

const FIELDS: Record<string, (entry: Entry) => string[]> = {
  lang: (entry) => entry.languages ?? [],
  env: (entry) => (entry.environment ? [entry.environment] : []),
  rating: (entry) =>
    entry.rating === undefined ? [] : [String(entry.rating)],
  cap: (entry) => entry.capabilities ?? [],
};

export const FILTER_FIELDS = Object.keys(FIELDS);

function parseTerm(raw: string): Term {
  const exclude = raw.startsWith("!");
  const text = (exclude ? raw.slice(1) : raw).trim().toLowerCase();
  if (!text) throw new FilterError(`Empty filter in "${raw}"`);
  const field = /^([a-z]+):(.*)$/.exec(text);
  if (field) {
    const [, key, rawValue] = field;
    if (!Object.prototype.hasOwnProperty.call(FIELDS, key))
      throw new FilterError(
        `Unknown field "${key}:"; use ${FILTER_FIELDS.join(", ")}`,
      );
    if (!rawValue) throw new FilterError(`"${raw}" needs a value`);
    const value =
      key === "rating" && rawValue in RATINGS
        ? String(RATINGS[rawValue])
        : rawValue;
    const read = FIELDS[key];
    return {
      raw,
      key,
      exclude,
      test: (entry) => read(entry).some((v) => v.toLowerCase() === value),
    };
  }
  const names = (entry: Entry) =>
    [entry.id, entry.path, entry.sourceId, entry.name]
      .filter((value): value is string => typeof value === "string")
      .map((value) => value.toLowerCase());
  if (text.includes("*")) {
    const pattern = new RegExp(
      "^" +
        text
          .split("*")
          .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
          .join(".*") +
        "$",
    );
    return {
      raw,
      key: "name",
      exclude,
      test: (entry) => names(entry).some((value) => pattern.test(value)),
    };
  }
  return {
    raw,
    key: "name",
    exclude,
    test: (entry) => names(entry).some((value) => value.includes(text)),
  };
}

export function parseFilters(args: string[]) {
  return args
    .flatMap((arg) => arg.split(","))
    .map((part) => part.trim())
    .map((part) => {
      if (!part) throw new FilterError("Empty filter between commas");
      return parseTerm(part);
    });
}

/**
 * The sources the filters pick, in catalog order. Throws when an include
 * matches no source on its own, since that's almost always a typo.
 */
export function selectSources<T extends Entry>(catalog: T[], args: string[]) {
  const terms = parseFilters(args);
  const unmatched = terms
    .filter((term) => !term.exclude && !catalog.some(term.test))
    .map((term) => term.raw);
  if (unmatched.length)
    throw new FilterError(`Matches no built source: ${unmatched.join(", ")}`);
  const groups = new Map<string, Term[]>();
  for (const term of terms.filter((item) => !item.exclude))
    groups.set(term.key, [...(groups.get(term.key) ?? []), term]);
  const excludes = terms.filter((term) => term.exclude);
  return catalog.filter(
    (entry) =>
      [...groups.values()].every((group) =>
        group.some((term) => term.test(entry)),
      ) && !excludes.some((term) => term.test(entry)),
  );
}
