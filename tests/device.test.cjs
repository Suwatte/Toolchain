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
