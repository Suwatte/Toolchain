const assert = require("node:assert/strict");
const { test } = require("node:test");
const { selectSources, FilterError } = require("../dist/device/filter");
const { testSource, classifyFailure, rerunIds, toJUnit } = require("../dist/device/runner");
const { DeviceTestError } = require("../dist/device/protocol");

const catalog = [
  { id: "aegir.mangadex", name: "MangaDex", path: "mangadex", languages: ["en"], environment: "jsc", rating: 1, capabilities: [] },
  { id: "anilist.co", name: "AniList", path: "anilist", languages: ["en"], environment: "jsc", rating: 1, capabilities: ["librarySync"] },
  { id: "fr.sushiscan.net", name: "Sushi-Scan", path: "sushiscan", languages: ["fr"], environment: "jsc", rating: 2 },
  { id: "pt-br.leemiau.com", name: "Miau Scan", path: "miauscan", languages: ["pt-BR"], environment: "webkit", rating: 0 },
];
const ids = (filters) => selectSources(catalog, filters).map((entry) => entry.id);

test("filters: names are alternatives, fields narrow, ! excludes", () => {
  const cases = [
    [[], catalog.map((entry) => entry.id)],
    [["mangadex", "anilist"], ["aegir.mangadex", "anilist.co"]],
    [["mangadex,anilist"], ["aegir.mangadex", "anilist.co"]],
    [["*scan"], ["fr.sushiscan.net", "pt-br.leemiau.com"]],
    [["*scan", "!lang:fr"], ["pt-br.leemiau.com"]],
    [["lang:en", "cap:librarysync"], ["anilist.co"]],
    [["lang:en", "lang:fr"], ["aegir.mangadex", "anilist.co", "fr.sushiscan.net"]],
    [["rating:mature"], ["fr.sushiscan.net"]],
    [["env:webkit"], ["pt-br.leemiau.com"]],
    // An exclusion that matches nothing is harmless.
    [["!nothing-like-this"], catalog.map((entry) => entry.id)],
    [["aegir.mangadex"], ["aegir.mangadex"]],
    [["MANGADEX"], ["aegir.mangadex"]],
  ];
  for (const [filters, expected] of cases)
    assert.deepEqual(ids(filters), expected, filters.join(" "));
  for (const bad of [["nope"], ["!"], [","], ["a,,b"], ["constructor:x"], ["lang:"], ["aegir?mangadex"]])
    assert.throws(() => ids(bad), FilterError, bad.join(" "));
});

/** A device session whose source answers from a table of methods. */
function fakeSession(methods, options = {}) {
  const calls = [];
  return {
    calls,
    async loadSource(id) {
      if (options.loadError) throw options.loadError;
      const call = async (method, args = []) => {
        calls.push(method);
        const answer = methods[method];
        if (typeof answer === "function") return { value: await answer(...args), durationMs: 1, logs: [] };
        return { value: answer, durationMs: 1, logs: [] };
      };
      return {
        source: { sourceId: id, hash: "h", methods: Object.keys(methods) },
        call,
        delegate: {},
        probePage: async (page) => {
          calls.push("probePage");
          if (options.probeError) throw options.probeError;
          return { width: 800, height: 1200, route: page.url ? "request" : "inline", redrawn: false };
        },
      };
    },
    async unloadSource() {
      calls.push("unload");
    },
  };
}

const entry = { id: "en.fixture", name: "Fixture", path: "fixture", hash: "h" };
const item = (id) => ({ id, title: id, rating: 0, coverImage: "https://example.com/cover.jpg" });
const content = (extra = {}) => ({ title: "Title", rating: 0, coverImage: "https://example.com/cover.jpg", ...extra });
const chapter = (id, extra = {}) => ({ id, number: 1, index: 0, date: new Date(), language: "en", ...extra });

test("the runner reads each kind of title the way the reader does", async () => {
  // An image title: search, details, chapters, pages, then one real image.
  const images = fakeSession({
    getSearchResults: { items: [item("a")], isLastPage: true },
    getContent: content(),
    getChapters: [chapter("c1")],
    getChapterPages: [{ url: "https://example.com/1.jpg" }],
  });
  images.calls.length = 0;
  const imageResult = await testSource(images, entry);
  assert.equal(imageResult.status, "passed", JSON.stringify(imageResult));
  assert.ok(images.calls.includes("probePage"));
  assert.equal(images.calls.at(-1), "unload");

  // A novel must have chapter text; pages alone don't count.
  const novelWithPages = fakeSession({
    getSearchResults: { items: [item("a")], isLastPage: true },
    getContent: content({ contentType: 4 }),
    getChapters: [chapter("c1")],
    getChapterPages: [{ url: "https://example.com/1.jpg" }],
  });
  const novelResult = await testSource(novelWithPages, entry);
  assert.equal(novelResult.status, "failed");
  assert.equal(novelResult.category, "contract");

  const novel = fakeSession({
    getSearchResults: { items: [item("a")], isLastPage: true },
    getContent: content({ contentType: 4 }),
    getChapters: [chapter("c1")],
    getChapterText: { format: "html", body: "" },
  });
  const emptyText = await testSource(novel, entry);
  assert.equal(emptyText.failedStep, "text");

  // Metadata sources pass at details; locked chapters move on to the next title.
  const metadata = fakeSession({
    getSearchResults: { items: [item("a")], isLastPage: true },
    getContent: content(),
  });
  assert.equal((await testSource(metadata, entry)).status, "passed");
  const locked = fakeSession({
    getSearchResults: { items: [item("a"), item("b")], isLastPage: true },
    getContent: content(),
    getChapters: (id) => [chapter(`${id}-1`, { isLocked: id === "a" })],
    getChapterPages: [{ b64: "AAAA" }],
  });
  const lockedResult = await testSource(locked, entry);
  assert.equal(lockedResult.status, "passed", JSON.stringify(lockedResult));
  assert.equal(lockedResult.steps.filter((step) => step.name === "content").length, 2);

  // A download-only chapter is reported as partly checked, not passed.
  const download = fakeSession({
    getSearchResults: { items: [item("a")], isLastPage: true },
    getContent: content(),
    getChapters: [chapter("c1", { acquisitions: [{ id: "cbz", format: "cbz", request: { url: "https://example.com/c1.cbz" } }] })],
  });
  assert.equal((await testSource(download, entry)).status, "partial");

  // A result that breaks the types is a contract failure, named by field.
  const broken = fakeSession({ getSearchResults: { items: [{ title: "no id" }], isLastPage: true } });
  const brokenResult = await testSource(broken, entry);
  assert.equal(brokenResult.category, "contract");
  assert.match(brokenResult.error, /items\.0\.id/);

  // Declared inputs skip a source or replace the search.
  assert.equal((await testSource(fakeSession({}), entry, { skip: "needs a link" })).status, "skipped");
  const declared = fakeSession({ getContent: content(), getChapters: [chapter("c1")], getChapterPages: [{ url: "https://example.com/1.jpg" }] });
  assert.equal((await testSource(declared, entry, { contentId: "known" })).status, "passed");
  assert.ok(!declared.calls.includes("getSearchResults"));
});

test("the home page's first feed is opened, and its titles back up search", async () => {
  const session = fakeSession({
    getHomePage: { feeds: [{ id: "popular", title: "Popular", content: { list: { listId: "popular" } } }] },
    getItemList: { items: [item("from-feed")], isLastPage: true },
    getSearchResults: { items: [], isLastPage: true },
    getContent: content(),
  });
  const result = await testSource(session, entry);
  assert.equal(result.status, "passed", JSON.stringify(result));
  assert.ok(session.calls.includes("getItemList"));
  assert.equal(result.steps.find((step) => step.name === "feed").note, '1 titles in "popular"');
});

test("failures are sorted by cause, and transient ones get one retry", async () => {
  const cases = [
    [new DeviceTestError("x", "SourceError", { kind: "authRequired" }), "login"],
    [new DeviceTestError("x", "SourceError", { kind: "rateLimited" }), "rateLimited"],
    [new DeviceTestError("Cloudflare challenge", "NetworkErrorCloudflareProtected"), "cloudflare"],
    [new DeviceTestError("Forbidden", "NetworkError", { status: 403 }), "blocked"],
    [new DeviceTestError("Bad Gateway", "NetworkError", { status: 502 }), "siteDown"],
    [new DeviceTestError("gone", "DeviceDisconnected"), "infrastructure"],
    [new Error("boom"), "source"],
  ];
  for (const [error, category] of cases) assert.equal(classifyFailure(error), category, error.message);

  let attempts = 0;
  const flaky = fakeSession({
    getSearchResults: () => {
      attempts += 1;
      if (attempts === 1) throw new DeviceTestError("slow down", "SourceError", { kind: "rateLimited", retryAfter: 0.01 });
      return { items: [item("a")], isLastPage: true };
    },
    getContent: content(),
  });
  const result = await testSource(flaky, entry);
  assert.equal(result.status, "passed");
  assert.equal(result.steps.find((step) => step.name === "search").attempts, 2);

  const image = fakeSession(
    {
      getSearchResults: { items: [item("a")], isLastPage: true },
      getContent: content(),
      getChapters: [chapter("c1")],
      getChapterPages: [{ url: "https://example.com/1.jpg" }],
    },
    { probeError: new DeviceTestError("Forbidden", "NetworkError", { status: 403 }) },
  );
  const blocked = await testSource(image, entry);
  assert.equal(blocked.failedStep, "image");
  assert.equal(blocked.category, "blocked");
});

test("reruns pick up failures and unreached sources; JUnit lists every source", () => {
  const report = {
    version: 1, runId: "r", startedAt: "s", complete: false, filters: [],
    results: [
      { id: "a", name: "A", status: "passed", ms: 1, steps: [] },
      { id: "b", name: "B", status: "failed", category: "blocked", failedStep: "image", error: "<403>", ms: 1, steps: [] },
      { id: "c", name: "C", status: "notRun", ms: 0, steps: [] },
    ],
  };
  assert.deepEqual([...rerunIds(report)], ["b", "c"]);
  const xml = toJUnit(report);
  assert.match(xml, /tests="3" failures="1" skipped="1"/);
  assert.match(xml, /&lt;403&gt;/);
});
