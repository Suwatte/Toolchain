const test = require("node:test");
const assert = require("node:assert/strict");
const { validateDelegateMethodResult, DestinationSchema } = require("../dist/validate");
const { SearchDestination, SelectFilter } = require("../dist/types");

const issues = (method, value) => {
  try {
    validateDelegateMethodResult(method, value, "test");
    return [];
  } catch (error) {
    return error.zodError.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  }
};

test("scopes need a default that exists and takes a query, with unique ids", () => {
  const scopes = [
    { id: "series", title: "Series" },
    { id: "stacks", title: "Stacks" },
    { id: "library", title: "Your Library", supportsQuery: false, setupState: { ready: false, message: "Sign in" } },
  ];
  assert.deepEqual(issues("getSearchScopes", { defaultScopeId: "series", scopes }), []);
  assert.deepEqual(issues("getSearchScopes", { defaultScopeId: "missing", scopes }), [
    "defaultScopeId: defaultScopeId must name one of the scopes",
  ]);
  assert.deepEqual(issues("getSearchScopes", { defaultScopeId: "library", scopes }), [
    "defaultScopeId: The default scope must support a query",
  ]);
  assert.deepEqual(issues("getSearchScopes", { defaultScopeId: "series", scopes: [...scopes, { id: "stacks", title: "Again" }] }), [
    'scopes.3.id: Duplicate scope id "stacks"',
  ]);
  assert.equal(issues("getSearchScopes", { defaultScopeId: "series", scopes: [] }).length > 0, true);
});

test("a scope's options may be empty but never repeat filter, option or sort ids", () => {
  assert.deepEqual(issues("getSearchOptions", {}), []);
  const genre = { id: "genre", title: "Genre", kind: SelectFilter([{ id: "a", title: "Action" }, { id: "a", title: "Again" }], true) };
  assert.deepEqual(
    issues("getSearchOptions", {
      filters: [genre, { ...genre, kind: SelectFilter([{ id: "b", title: "Drama" }]) }],
      sortOptions: { options: [{ id: "new", title: "New" }, { id: "new", title: "Newest" }] },
    }),
    [
      'filters.1.id: Duplicate filter id "genre"',
      'filters.0.kind.options.1: Duplicate option id "a"',
      'sortOptions.options.1.id: Duplicate sort option id "new"',
    ],
  );
});

test("a search destination carries its scope and decodes like the app's", () => {
  const destination = SearchDestination({ query: "", scopeId: "stacks", filters: { kind: "community" } }, "Community Stacks");
  assert.deepEqual(destination, {
    search: { props: { query: "", scopeId: "stacks", filters: { kind: "community" } }, title: "Community Stacks" },
  });
  assert.equal(DestinationSchema.safeParse(destination).success, true);
});
