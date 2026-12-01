const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { createHash, randomBytes } = require("node:crypto");
const WebSocket = require("ws");
const { startDeviceServer } = require("../dist/device/server");
const { pairingProof } = require("../dist/device/protocol");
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

/** Pairs like the app does; resolves with the socket once welcomed. */
async function pair(f, code = CODE) {
  const socket = new WebSocket(`ws://127.0.0.1:${f.server.port}/device`);
  socket.on("error", () => {});
  const [challengeData] = await once(socket, "message");
  const challenge = JSON.parse(challengeData);
  assert.equal(challenge.type, "challenge");
  const deviceNonce = randomBytes(32).toString("hex");
  socket.send(
    JSON.stringify({
      type: "hello",
      protocolVersion: 2,
      deviceName: "Fixture Device",
      appVersion: "1.0",
      environments: ["jsc", "webkit"],
      deviceNonce,
      proof: pairingProof(code, "device", challenge.nonce, deviceNonce),
    }),
  );
  const outcome = await Promise.race([
    once(socket, "message").then(([data]) => JSON.parse(data)),
    once(socket, "close").then(([closeCode]) => ({ closeCode })),
  ]);
  return { socket, outcome, challenge, deviceNonce };
}

async function fakeDevice(f, dispatch) {
  const { socket, outcome, challenge, deviceNonce } = await pair(f);
  assert.equal(outcome.type, "welcome");
  // The app checks the toolchain knows the code too.
  assert.equal(
    outcome.proof,
    pairingProof(CODE, "server", challenge.nonce, deviceNonce),
  );
  socket.on("message", async (data) => {
    const request = JSON.parse(data);
    const result = await dispatch(request, socket);
    if (result !== undefined && socket.readyState === WebSocket.OPEN)
      socket.send(JSON.stringify({ type: "reply", id: request.id, ...result }));
  });
  return socket;
}

test("a device pairs only with the right code, and wrong guesses retire the code", async (t) => {
  const f = await fixture(t, { code: undefined });
  const code = f.server.code;
  assert.match(code, /^\d{6}$/);
  const wrong = code === "000000" ? "111111" : "000000";
  const denied = await pair(f, wrong);
  assert.equal(denied.outcome.closeCode, 4001);

  const accepted = await pair(f, code);
  assert.equal(accepted.outcome.type, "welcome");
  accepted.socket.close();
  await once(accepted.socket, "close");

  for (let attempt = 0; attempt < 5; attempt++) await pair(f, wrong);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.notEqual(f.server.code, code);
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
        return { error: { name: "SourceError", message: "source failed" } };
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { result: { title: request.payload.arguments[0] }, durationMs: 10 };
    }
    return { result: null };
  });
  t.after(() => socket.terminate());

  const stale = await DeviceTestSession.connect({ root: f.root });
  // A new run takes over, so a crashed runner never blocks the next one.
  const session = await DeviceTestSession.connect({ root: f.root });
  await assert.rejects(stale.loadSource(f.sourceId), /no longer owns/);

  const loaded = await session.loadSource(f.sourceId);
  assert.equal(typeof loaded.delegate.handleURL, "function");
  assert.equal(loaded.delegate.getChapterText, undefined);
  // Files may rebuild, but an active run keeps using its snapshot.
  await fs.writeFile(path.join(f.output, "sources", "fixture.stt"), "changed");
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
    (error) => error.name === "SourceError",
  );
  await assert.rejects(loaded.call("eval", ["x"]), /does not implement/);
  await session.close();
  await assert.rejects(loaded.delegate.getContent("late"), /closed/);
  assert.equal(calls.filter((call) => call.operation === "beginRun").length, 2);
});

test("disconnect and timeout end calls without replaying them", async (t) => {
  for (const mode of ["disconnect", "timeout"]) {
    await t.test(mode, async (t) => {
      const f = await fixture(t, { timeoutMs: 100 });
      let count = 0;
      const socket = await fakeDevice(f, async (request) => {
        if (request.operation === "load")
          return {
            result: {
              sourceId: f.sourceId,
              hash: request.payload.hash,
              methods: ["getContent"],
            },
          };
        if (request.operation === "call") {
          count++;
          if (mode === "disconnect") socket.close();
          return undefined;
        }
        return { result: null };
      });
      t.after(() => socket.terminate());
      const session = await DeviceTestSession.connect({ root: f.root });
      const { delegate } = await session.loadSource(f.sourceId);
      await assert.rejects(
        delegate.getContent("pending"),
        /disconnected|timed out/,
      );
      assert.equal(count, 1);
    });
  }
});
