const assert = require("node:assert/strict");
const { test } = require("node:test");
const { selectSources, FilterError } = require("../dist/device/filter");
const { testSource, classifyFailure, rerunIds, summarize, toJUnit } = require("../dist/device/runner");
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

/** A device session whose source answers setup and the app's check. */
function fakeSession({ report, checkError, setup } = {}) {
  const calls = [];
  return {
    calls,
    async loadSource(id) {
      calls.push("load");
      return {
        source: { sourceId: id, hash: "h", methods: setup ? ["getSetupState"] : [] },
        call: async (method) => {
          calls.push(method);
          return { value: setup, durationMs: 1, logs: [] };
        },
        delegate: {},
        check: async (hints) => {
          calls.push({ check: hints });
          if (checkError) throw checkError;
          return report;
        },
      };
    },
    async unloadSource() {
      calls.push("unload");
    },
  };
}

const entry = { id: "en.fixture", name: "Fixture", path: "fixture", hash: "h" };
const at = "2026-12-02T12:00:00Z";
const step = (name, status, extra = {}) => ({
  category: "Search", name, status, message: `${name} ${status}`, startedAt: at, finishedAt: at, diagnostics: [], ...extra,
});
const report = (steps, sampledTitles = []) => ({
  id: entry.id, name: entry.name, startedAt: at, finishedAt: at,
  status: steps.some((item) => item.status === "failed") ? "failed" : steps.some((item) => item.status === "warning") ? "warning" : "passed",
  steps, sampledTitles,
});
const title = {
  id: "t1", title: "Blue Lock", chaptersChecked: 1, chapterContentsChecked: 1,
  pageSamples: [{ kind: "page", status: "passed", message: "ok", width: 960, height: 1378 }],
};

test("the app's check decides a source, and its failures are sorted by cause", async () => {
  const passed = fakeSession({ report: report([step("Query", "passed"), step("Sort", "warning")], [title]) });
  const result = await testSource(passed, entry, { query: "solo", contentId: "known" });
  assert.equal(result.status, "passed", JSON.stringify(result));
  assert.equal(result.warnings, 1);
  assert.equal(summarize(result), "1 pass · 1 warn · Blue Lock · 1 page · 960×1378");
  assert.deepEqual(passed.calls[1], { check: { searchTerms: ["solo"], contentId: "known" } });
  assert.equal(passed.calls.at(-1), "unload");

  const failure = (diagnostic, message = "failed") =>
    report([step("Query", "passed"), step("Home Page", "failed", { message, diagnostics: diagnostic ? [{ phase: "x", operation: "y", message, ...diagnostic }] : [] })]);
  const cases = [
    [{ errorKind: "rateLimited" }, "rateLimited"],
    [{ errorKind: "authRequired" }, "login"],
    [{ errorKind: "Cloudflare" }, "cloudflare"],
    [{ errorKind: "Timeout" }, "timeout"],
    [{ httpStatus: 403 }, "blocked"],
    [undefined, "siteDown", "[Network Error] HTTP 502 Bad Gateway"],
    [undefined, "source"],
  ];
  for (const [diagnostic, category, message] of cases) {
    const failed = await testSource(fakeSession({ report: failure(diagnostic, message) }), entry);
    assert.equal(failed.status, "failed");
    assert.equal(failed.failedStep, "Search · Home Page");
    assert.equal(failed.category, category, JSON.stringify(diagnostic));
  }

  // The sampled-titles check records its causes on what it sampled; only it
  // borrows them. Here a cover answered 503.
  const brokenTitle = {
    ...title,
    cover: { kind: "cover", status: "failed", message: "HTTP 503", diagnostics: [{ phase: "x", operation: "Cover Image", message: "HTTP 503", httpStatus: 503 }] },
  };
  const pipeline = await testSource(
    fakeSession({ report: report([step("Readable Title Samples", "failed", { category: "Pipeline", code: "pipeline", message: "Samples failed" })], [brokenTitle]) }),
    entry,
  );
  assert.equal(pipeline.category, "siteDown");
  assert.equal(pipeline.error, "Samples failed (Cover Image: HTTP 503)");
  const emptyFeed = await testSource(
    fakeSession({ report: report([step("Popular", "failed", { message: "No titles" })], [brokenTitle]) }),
    entry,
  );
  assert.equal(emptyFeed.category, "source");

  // Only a finished, consistent report on this source can decide it.
  const { readCheckReport } = require("../dist/device/protocol");
  const replies = [
    [report([step("Query", "passed")]), undefined],
    [report([step("Query", "failed")]), undefined],
    [{ ...report([]), id: "en.other" }, /not en.fixture/],
    [{ ...report([]), status: "running" }, /unfinished/],
    [{ ...report([step("Query", "failed")]), status: "passed" }, /failed step/],
    [{ ...report([step("Query", "passed")]), status: "failed" }, /no failed step/],
    [{ ...report([step("Query", "passed")]), status: "cancelled" }, /no cancelled step/],
    [{ id: entry.id }, /unreadable/],
  ];
  for (const [reply, reason] of replies) {
    const read = readCheckReport(reply, entry.id);
    if (reason) assert.match(read.invalid ?? "", reason);
    else assert.equal(read.report?.id, entry.id);
  }

  // The step that matches the report's status decides it, wherever it is.
  const mixed = [
    ["cancelled", [step("Query", "failed"), step("Cancellation", "cancelled", { category: "Run" })], "Run · Cancellation", "infrastructure"],
    ["failed", [step("Pause", "cancelled"), step("Query", "failed")], "Search · Query", "source"],
  ];
  for (const [status, steps, failedStep, category] of mixed) {
    const result = await testSource(fakeSession({ report: { ...report(steps), status } }), entry);
    assert.equal(result.failedStep, failedStep);
    assert.equal(result.category, category);
  }

  // The device itself failing is the check's failure, not a source's.
  const timedOut = fakeSession({ checkError: new DeviceTestError("slow", "DeviceTimeout") });
  const timeoutResult = await testSource(timedOut, entry);
  assert.equal(timeoutResult.failedStep, "check");
  assert.equal(timeoutResult.category, "timeout");
  assert.equal(timedOut.calls.filter((call) => typeof call === "object").length, 1, "a check isn't retried");
  // A reply the app shouldn't have sent is the connection's fault, not the source's.
  const garbled = await testSource(fakeSession({ checkError: new DeviceTestError("running", "InvalidReply") }), entry);
  assert.equal(garbled.category, "infrastructure");

  // Setup that isn't ready, and declared skips, never reach the check.
  const notReady = fakeSession({ setup: { ready: false, message: "log in first" } });
  const skipped = await testSource(notReady, entry);
  assert.equal(skipped.status, "skipped");
  assert.match(skipped.note, /log in first/);
  assert.ok(!notReady.calls.some((call) => typeof call === "object"));
  assert.equal((await testSource(fakeSession(), entry, { skip: "needs a link" })).status, "skipped");
});

test("failures are sorted by cause", () => {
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
