const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { createHash, randomBytes, randomUUID, X509Certificate } = require("node:crypto");
const WebSocket = require("ws");
const { startDeviceServer } = require("../dist/device/server");
const { pairingProof } = require("../dist/device/protocol");
const { pairingLink } = require("../dist/device/link");
const { DeviceTestSession } = require("../dist/device");

const CODE = "123456";

async function fixture(t, overrides = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "suwatte-device-"));
  const output = path.join(root, "dist");
  await fs.mkdir(path.join(output, "sources"), { recursive: true });
  const script = "var SourcePackage = { bootstrap: () => ({}) };";
  const sourceId = "en.device.test";
  await fs.writeFile(path.join(output, "sources", "fixture.stt"), script);
  await fs.writeFile(
    path.join(output, "sources.json"),
    JSON.stringify({
      sources: [
        { id: sourceId, name: "Fixture", path: "fixture", environment: "jsc" },
      ],
    }),
  );
  const server = await startDeviceServer({
    root,
    output,
    port: 0,
    code: CODE,
    timeoutMs: 2000,
    ...overrides,
  });
  t.after(async () => {
    await server.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, output, script, sourceId, server };
}

/**
 * Pairs like the app does: TLS to the self-signed certificate, whose
 * fingerprint the proofs cover; `secret` is the code or a device token.
 */
async function pair(f, secret = CODE, deviceId) {
  const socket = new WebSocket(`wss://127.0.0.1:${f.server.port}/device`, {
    rejectUnauthorized: false,
  });
  socket.on("error", () => {});
  const [challengeData] = await once(socket, "message");
  const peer = socket._socket.getPeerCertificate();
  const fingerprint = createHash("sha256").update(peer.raw).digest("hex");
  const challenge = JSON.parse(challengeData);
  assert.equal(challenge.type, "challenge");
  const deviceNonce = randomBytes(32).toString("hex");
  socket.send(
    JSON.stringify({
      type: "hello",
      protocolVersion: 3,
      deviceName: "Fixture Device",
      appVersion: "1.0",
      environments: ["jsc", "webkit"],
      deviceNonce,
      ...(deviceId ? { deviceId } : {}),
      proof: pairingProof(secret, "device", challenge.nonce, deviceNonce, fingerprint),
    }),
  );
  const outcome = await Promise.race([
    once(socket, "message").then(([data]) => JSON.parse(data)),
    once(socket, "close").then(([closeCode]) => ({ closeCode })),
  ]);
  return { socket, outcome, challenge, deviceNonce, fingerprint };
}

async function fakeDevice(f, dispatch) {
  const { socket, outcome, challenge, deviceNonce, fingerprint } = await pair(f);
  assert.equal(outcome.type, "welcome");
  // The app checks the toolchain knows the code too.
  assert.equal(
    outcome.proof,
    pairingProof(CODE, "server", challenge.nonce, deviceNonce, fingerprint),
  );
  socket.on("message", async (data) => {
    const request = JSON.parse(data);
    const result = await dispatch(request, socket);
    if (result !== undefined && socket.readyState === WebSocket.OPEN)
      socket.send(JSON.stringify({ type: "reply", id: request.id, ...result }));
  });
  return socket;
}

test("every new certificate is one TLS accepts, and a broken saved one is replaced", async (t) => {
  // About 1 in 250 random serials once needed a zero byte trimmed, and
  // OpenSSL refused the certificate.
  const { createDeviceIdentity, readDeviceIdentity } = require("../dist/device/certificate");
  for (let index = 0; index < 2000; index += 1)
    new X509Certificate(createDeviceIdentity().cert);

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "suwatte-cert-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const first = await readDeviceIdentity(root);
  const broken = "-----BEGIN CERTIFICATE-----\nMAMCAQA=\n-----END CERTIFICATE-----\n";
  await fs.writeFile(path.join(root, ".suwatte", "device-cert.pem"), broken);
  const replaced = await readDeviceIdentity(root);
  new X509Certificate(replaced.cert);
  assert.notEqual(replaced.fingerprint, first.fingerprint);
});

test("pairing: TLS, a one-use code, tokens after, and wrong guesses retire the code", async (t) => {
  const f = await fixture(t, { code: undefined });
  const code = f.server.code;
  assert.match(code, /^\d{6}$/);
  const wrong = code === "000000" ? "111111" : "000000";
  const denied = await pair(f, wrong);
  assert.equal(denied.outcome.closeCode, 4001);
  // A miss makes the next attempt wait.
  const early = new WebSocket(`wss://127.0.0.1:${f.server.port}/device`, {
    rejectUnauthorized: false,
  });
  const [refusal] = await Promise.race([
    once(early, "unexpected-response").then(([, response]) => [response.statusCode]),
    once(early, "error").then(() => [0]),
  ]);
  assert.equal(refusal, 429);
  await new Promise((resolve) => setTimeout(resolve, 600));

  const accepted = await pair(f, code);
  assert.equal(accepted.outcome.type, "welcome");
  assert.equal(accepted.fingerprint, f.server.fingerprint);
  const { id, token } = accepted.outcome.device;
  assert.match(token, /^[a-f0-9]{64}$/);
  // A code pairs one device, then changes.
  assert.notEqual(f.server.code, code);
  accepted.socket.close();
  await once(accepted.socket, "close");

  const again = await pair(f, token, id);
  assert.equal(again.outcome.type, "welcome");
  assert.equal(again.outcome.device, undefined);
  again.socket.close();
  await once(again.socket, "close");
  const forgotten = await pair(f, token, "00000000-0000-4000-8000-000000000000");
  assert.equal(forgotten.outcome.closeCode, 4003);

  // The real command passes no code, so this is the path it takes.
  const before = f.server.code;
  for (let attempt = 0; attempt < 5; attempt++) {
    await pair(f, wrong);
    await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** (attempt + 1) + 50));
  }
  assert.notEqual(f.server.code, before);
  const stored = JSON.parse(await fs.readFile(path.join(f.root, ".suwatte", "device.json"), "utf8"));
  assert.equal(stored.code, f.server.code);
  assert.equal(stored.devices.length, 1);
  assert.equal(
    createHash("sha256")
      .update(new X509Certificate(await fs.readFile(path.join(f.root, ".suwatte", "device-cert.pem"))).raw)
      .digest("hex"),
    f.server.fingerprint,
  );
});

test("a pairing link's secret pairs one device, then it and the code both change", async (t) => {
  const f = await fixture(t, { code: undefined });
  const { code, linkSecret } = f.server;
  assert.match(linkSecret, /^[a-f0-9]{32}$/);
  const link = new URL(
    pairingLink({ host: "127.0.0.1", port: f.server.port, secret: linkSecret, fingerprint: f.server.fingerprint, name: "Project on Mac" }),
  );
  assert.equal(link.protocol, "suwatte:");
  assert.equal(link.host, "developer-pair");
  assert.ok(!link.search.includes("+"), "spaces are percent-encoded for iOS");
  assert.deepEqual(Object.fromEntries(link.searchParams), {
    v: "3", host: "127.0.0.1", port: String(f.server.port), secret: linkSecret, fp: f.server.fingerprint, name: "Project on Mac",
  });

  const accepted = await pair(f, linkSecret);
  assert.equal(accepted.outcome.type, "welcome");
  assert.equal(
    accepted.outcome.proof,
    pairingProof(linkSecret, "server", accepted.challenge.nonce, accepted.deviceNonce, accepted.fingerprint),
  );
  assert.ok(accepted.outcome.device);
  assert.notEqual(f.server.linkSecret, linkSecret);
  assert.notEqual(f.server.code, code);
  accepted.socket.close();
  await once(accepted.socket, "close");
  const reused = await pair(f, linkSecret);
  assert.equal(reused.outcome.closeCode, 4001);
});

test("an unused pairing link lapses, and a renewed one works", async (t) => {
  const f = await fixture(t, { code: undefined, linkLifetimeMs: 100 });
  const lapsed = f.server.linkSecret;
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal((await pair(f, lapsed)).outcome.closeCode, 4001);
  await new Promise((resolve) => setTimeout(resolve, 600));
  f.server.renewLink();
  const fresh = await pair(f, f.server.linkSecret);
  assert.equal(fresh.outcome.type, "welcome");
  fresh.socket.close();
  await once(fresh.socket, "close");
});

test("device session verifies bundles, serializes calls and preserves failures", async (t) => {
  const f = await fixture(t);
  const calls = [];
  const socket = await fakeDevice(f, async (request, ws) => {
    calls.push(request);
    if (request.operation === "load") {
      assert.equal(request.payload.script, f.script);
      assert.equal(
        request.payload.hash,
        createHash("sha256").update(f.script).digest("hex"),
      );
      return {
        result: {
          sourceId: f.sourceId,
          hash: request.payload.hash,
          methods: ["getContent", "handleURL"],
        },
      };
    }
    if (request.operation === "call") {
      // A log between requests has no request; the connection stays open.
      for (const requestId of [null, undefined])
        ws.send(
          JSON.stringify({
            type: "log",
            requestId,
            sourceId: f.sourceId,
            level: "DEBUG",
            message: "between calls",
            timestamp: new Date().toISOString(),
          }),
        );
      ws.send(
        JSON.stringify({
          type: "log",
          requestId: request.id,
          sourceId: f.sourceId,
          level: "DEBUG",
          message: "source call",
          timestamp: new Date().toISOString(),
        }),
      );
      if (request.payload.arguments[0] === "fail")
        return { error: { name: "SourceError", message: "source failed", kind: "rateLimited", retryAfter: 4 } };
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { result: { title: request.payload.arguments[0] }, durationMs: 10 };
    }
    return { result: null };
  });
  t.after(() => socket.terminate());

  const stale = await DeviceTestSession.connect({ root: f.root });
  // A live run isn't taken over by accident, only on request.
  await assert.rejects(DeviceTestSession.connect({ root: f.root }), (error) => error.name === "RunInProgress");
  const session = await DeviceTestSession.connect({ root: f.root, takeover: true });
  await assert.rejects(stale.loadSource(f.sourceId), /no longer owns/);
  assert.deepEqual(session.catalog.map((entry) => entry.id), [f.sourceId]);

  const loaded = await session.loadSource(f.sourceId);
  assert.equal(typeof loaded.delegate.handleURL, "function");
  assert.equal(loaded.delegate.getChapterText, undefined);
  // Files may rebuild, but an active run keeps using its snapshot.
  await fs.writeFile(path.join(f.output, "sources", "fixture.stt"), "changed");
  // A run for a named simulator doesn't start on another device, nor touch
  // the active run's snapshot when it's refused.
  await assert.rejects(
    DeviceTestSession.connect({ root: f.root, takeover: true, simulatorId: randomUUID() }),
    (error) => error.name === "WrongDevice",
  );
  await session.loadSource(f.sourceId);
  const results = await Promise.all([
    loaded.call("getContent", ["first"]),
    loaded.call("getContent", ["second"]),
  ]);
  assert.deepEqual(
    results.map((result) => result.value.title),
    ["first", "second"],
  );
  assert.equal(results[0].logs[0].message, "source call");
  await assert.rejects(
    loaded.delegate.getContent("fail"),
    (error) =>
      error.name === "SourceError" &&
      error.kind === "rateLimited" &&
      error.retryAfter === 4 &&
      error.logs[0]?.message === "source call",
  );
  await assert.rejects(loaded.call("eval", ["x"]), /does not implement/);
  await session.close();
  await assert.rejects(loaded.delegate.getContent("late"), /closed/);
  assert.equal(calls.filter((call) => call.operation === "beginRun").length, 2);
  // Every call carries its deadline to the device.
  assert.ok(calls.filter((call) => call.operation === "call").every((call) => call.payload.timeoutMs > 0));
});

test("disconnect and timeout end calls without replaying them", async (t) => {
  for (const mode of ["disconnect", "timeout"]) {
    await t.test(mode, async (t) => {
      const f = await fixture(t, { timeoutMs: 100, deadlineGraceMs: 50 });
      let count = 0;
      const cancelled = [];
      const callIds = [];
      const socket = await fakeDevice(f, async (request) => {
        if (request.operation === "load")
          return {
            result: {
              sourceId: f.sourceId,
              hash: request.payload.hash,
              methods: ["getContent"],
            },
          };
        if (request.type === "cancel") {
          cancelled.push(request.id);
          return undefined;
        }
        if (request.operation === "call") {
          count++;
          callIds.push(request.id);
          if (mode === "disconnect") socket.close();
          return undefined;
        }
        return { result: null };
      });
      t.after(() => socket.terminate());
      const session = await DeviceTestSession.connect({ root: f.root, timeoutMs: 1000 });
      const { delegate } = await session.loadSource(f.sourceId);
      await assert.rejects(
        delegate.getContent("pending"),
        /disconnected|didn't answer/,
      );
      assert.equal(count, 1);
      // A device that never answers is told to stop; the connection stays.
      if (mode === "timeout") {
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.deepEqual(cancelled, callIds);
        assert.equal(socket.readyState, WebSocket.OPEN);
      }
    });
  }
});

test("stopping the server closes the device's connection on purpose", async (t) => {
  const f = await fixture(t);
  const { socket, outcome } = await pair(f);
  assert.equal(outcome.type, "welcome");
  const closed = once(socket, "close");
  await f.server.close();
  const [code] = await closed;
  // 1001, not a dropped socket, so the app knows nothing went wrong.
  assert.equal(code, 1001);
});

test("a run checks up to three sources at once over one connection", async (t) => {
  const f = await fixture(t);
  const ids = ["a", "b", "c", "d"].map((letter) => `en.device.${letter}`);
  await fs.writeFile(
    path.join(f.output, "sources.json"),
    JSON.stringify({
      sources: ids.map((id) => ({ id, name: id, path: "fixture", environment: "jsc" })),
    }),
  );
  let running = 0;
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const requests = [];
  const socket = await fakeDevice(f, async (request) => {
    if (request.type === "cancel") return undefined;
    requests.push(request);
    if (request.operation === "load")
      return { result: { sourceId: request.payload.sourceId, hash: request.payload.hash, methods: [] } };
    if (request.operation === "check") {
      running += 1;
      await gate;
      running -= 1;
      const at = new Date().toISOString();
      // The last source's report never finished, which can't pass it.
      const status = request.payload.sourceId === ids[3] ? "running" : "passed";
      return { result: { id: request.payload.sourceId, name: "x", status, startedAt: at, steps: [], sampledTitles: [] } };
    }
    return { result: null };
  });
  t.after(() => socket.terminate());

  const session = await DeviceTestSession.connect({ root: f.root });
  // A name clipped mid-emoji would leave half a surrogate pair, which the
  // app can't decode.
  const longName = `${"n".repeat(127)}😀`;
  await session.plan(ids.map((id, index) => ({ id, name: index ? id : longName })));
  const sources = [];
  for (const id of ids) sources.push(await session.loadSource(id));
  const checks = sources.map((source) => source.check({ searchTerms: ["solo"] }));
  while (running < 3) await new Promise((resolve) => setTimeout(resolve, 5));

  // The server refuses a fourth source and the run's end while three run,
  // whatever the client does.
  const { url, token } = JSON.parse(await fs.readFile(path.join(f.root, ".suwatte", "device-session.json"), "utf8"));
  const command = (body) =>
    fetch(`${url}/command`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, runId: session.runId }),
    }).then(async (response) => [response.status, (await response.json()).name]);
  assert.deepEqual(await command({ operation: "check", sourceId: ids[3], hash: sources[3].source.hash }), [409, "DeviceBusy"]);
  assert.deepEqual(await command({ operation: "endRun" }), [409, "DeviceBusy"]);
  // A verdict can't land on a source while it's still being checked.
  assert.deepEqual(
    await command({ operation: "sourceResult", sourceId: ids[0], status: "passed", summary: "early" }),
    [409, "DeviceBusy"],
  );
  assert.equal(running, 3);
  // A verdict that can't be sent in time fails then, and is never sent.
  await assert.rejects(
    session.reportResult({ sourceId: ids[0], status: "passed", summary: "late" }, 1000),
    { name: "DeviceTimeout" },
  );

  release();
  const reports = await Promise.all(checks.slice(0, 3));
  assert.deepEqual(reports.map((report) => report.id), ids.slice(0, 3));
  await assert.rejects(checks[3], { name: "InvalidReply" });
  await session.reportResult({ sourceId: ids[0], status: "passed", summary: `${"s".repeat(499)}😀` });
  // On an idle session a one-second limit is enough.
  await session.reportResult({ sourceId: ids[2], status: "passed", summary: "quick" }, 1000);
  // Whatever a runner sends, the device gets well-formed text.
  assert.equal(
    (await command({ operation: "sourceResult", sourceId: ids[1], status: "skipped", summary: "half \uD83D" }))[0],
    200,
  );
  await session.close({ savedReport: true });
  const verdicts = requests.filter((request) => request.operation === "sourceResult");
  assert.equal(verdicts[0].payload.summary, "s".repeat(499));
  assert.ok(!verdicts.some((request) => request.payload.summary === "late"));
  assert.equal(verdicts[2].payload.summary, "half \uFFFD");
  assert.equal(verdicts[1].payload.summary, "quick");
  const plannedName = requests.find((request) => request.operation === "plan").payload.sources[0].name;
  assert.equal(plannedName, "n".repeat(127));
  const check = requests.find((request) => request.operation === "check");
  assert.deepEqual(check.payload.hints, { searchTerms: ["solo"] });
  assert.equal(check.payload.timeoutMs, 330_000);
  assert.deepEqual(requests.find((request) => request.operation === "plan").payload.sources.map((source) => source.id), ids);
  assert.equal(requests.at(-1).operation, "endRun");
  assert.equal(requests.at(-1).payload.savedReport, true);
});

test("frames to the device are well-formed, and a malformed key fails the request", () => {
  const { encodeDeviceFrame } = require("../dist/device/protocol");
  // An object with its own `constructor` field is still cleaned.
  assert.deepEqual(JSON.parse(encodeDeviceFrame({ form: { constructor: "a\uD800", list: ["\uDC00"] } })), {
    form: { constructor: "a\uFFFD", list: ["\uFFFD"] },
  });
  assert.throws(() => encodeDeviceFrame({ form: { "\uD800": 1, "\uFFFD": 2 } }), /valid text/);
  // A field named `__proto__`, as JSON can carry, survives.
  const form = JSON.parse('{"__proto__": "kept", "a": 1}');
  assert.deepEqual(Object.keys(JSON.parse(encodeDeviceFrame(form))), ["__proto__", "a"]);
});
