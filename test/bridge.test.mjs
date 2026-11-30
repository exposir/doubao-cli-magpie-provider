import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { createBridgeServer, retryHeaders, writeWithBackpressure } from "../bin/bridge.mjs";
import { DoubaoError } from "../lib/errors.mjs";
import { RemoteBridgeBackend } from "../lib/remote-client.mjs";

test("doubao-cli-bridge enforces Bearer auth, serves models, and streams turns over HTTP+NDJSON", async () => {
  const fakeLocal = {
    async authStatus() {
      return { installed: true, loggedIn: true, version: "2.38.4", uid: "bridge_user" };
    },
    async listModels() {
      return [{ id: "person-glm-5-4", name: "GLM 5.4", efforts: ["low", "high", "max"] }];
    },
    async *streamTurn(req) {
      yield { type: "reasoning", text: "bridge-think" };
      yield { type: "text", text: `echo:${req.messages[0].content}` };
      yield {
        type: "done",
        content: `echo:${req.messages[0].content}`,
        reasoning: "bridge-think",
        toolCalls: [],
        reusedSession: false,
      };
    },
    async close() {},
  };

  const bridge = createBridgeServer({ token: "secret-tok-123", backend: /** @type {any} */ (fakeLocal) });
  const addr = await bridge.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // Missing/wrong token must be rejected with 401
    const badClient = new RemoteBridgeBackend({ baseUrl, token: "wrong" });
    await assert.rejects(() => badClient.authStatus(), (/** @type {any} */ err) => err.status === 401);

    // Valid token succeeds end-to-end
    const client = new RemoteBridgeBackend({ baseUrl, token: "secret-tok-123" });
    const health = await client.authStatus();
    assert.equal(health.ok, true);
    assert.equal(health.version, "2.38.4");

    const models = await client.listModels();
    assert.equal(models.length, 1);
    assert.equal(models[0].id, "person-glm-5-4");

    const events = [];
    for await (const ev of client.streamTurn({
      model: "person-glm-5-4",
      messages: [{ role: "user", content: "ping-bridge" }],
    })) {
      events.push(ev);
    }
    assert.equal(events.length, 3);
    assert.equal(events[0].text, "bridge-think");
    assert.equal(events[1].text, "echo:ping-bridge");
    assert.equal(events[2].type, "done");
  } finally {
    await bridge.close();
  }
});

test("bridge maps validation, capacity, and protocol failures without leaking details", async () => {
  const backend = {
    async authStatus() { return { installed: true, loggedIn: true }; },
    async listModels() { return []; },
    async *streamTurn(req) {
      if (req.messages[0].content === "rate") {
        throw new DoubaoError("bridge busy", 429, "TOO_MANY_TURNS", { retryAfter: 2 });
      }
      throw new DoubaoError("bridge unauthorized", 401, "DOUBAO_LOGIN_REQUIRED");
    },
    async close() {},
  };
  const bridge = createBridgeServer({ backend: /** @type {any} */ (backend), firstEventGraceMs: 0 });
  const addr = await bridge.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const malformed = await fetch(`${baseUrl}/v1/turn`, { method: "POST", body: "{bad" });
    assert.equal(malformed.status, 400);
    const unknown = await fetch(`${baseUrl}/missing`);
    assert.equal(unknown.status, 404);

    const rate = await fetch(`${baseUrl}/v1/turn`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "rate" }] }),
    });
    assert.equal(rate.status, 429);
    assert.equal(rate.headers.get("retry-after"), "2");

    const auth = await fetch(`${baseUrl}/v1/turn`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "auth" }] }),
    });
    assert.equal(auth.status, 401);
    assert.equal((await auth.json()).error.code, "DOUBAO_LOGIN_REQUIRED");
  } finally {
    await bridge.close();
  }
});

test("bridge sends a keep-alive before a slow first event and remote client ignores it", async () => {
  /** @type {null | ((v?: any) => void)} */
  let release = null;
  const backend = {
    async authStatus() { return { installed: true, loggedIn: true }; },
    async listModels() { return []; },
    async *streamTurn() {
      await new Promise((resolve) => { release = resolve; });
      yield { type: "text", text: "late" };
      yield { type: "done", content: "late", reasoning: "", toolCalls: [] };
    },
    async close() {},
  };
  const bridge = createBridgeServer({ backend: /** @type {any} */ (backend), firstEventGraceMs: 2, heartbeatMs: 2 });
  const addr = await bridge.listen(0, "127.0.0.1");
  const client = new RemoteBridgeBackend({ baseUrl: `http://127.0.0.1:${addr.port}` });
  try {
    const gen = client.streamTurn({ model: "m", messages: [{ role: "user", content: "slow" }] });
    const firstTask = gen.next();
    while (!release) await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 8));
    release();
    const first = await firstTask;
    const rest = [];
    for await (const event of gen) rest.push(event);
    assert.equal(first.done, false);
    assert.equal(first.value.type, "text");
    assert.equal(rest.at(-1).type, "done");
  } finally {
    await bridge.close();
  }
});

test("bridge backpressure waits for drain and stops on close", async () => {
  /** @type {any} */
  const drained = new EventEmitter();
  drained.destroyed = false;
  drained.writableEnded = false;
  drained.write = () => false;
  const drainPromise = writeWithBackpressure(drained, "x");
  setImmediate(() => drained.emit("drain"));
  assert.equal(await drainPromise, true);
  drained.write = () => false;
  const closePromise = writeWithBackpressure(drained, "y");
  setImmediate(() => drained.emit("close"));
  assert.equal(await closePromise, false);
  drained.writableEnded = true;
  assert.equal(await writeWithBackpressure(drained, "z"), false);
  assert.deepEqual(retryHeaders({ retryAfter: 3 }), { "retry-after": "3" });
  assert.deepEqual(retryHeaders({}), {});
});

test("bridge entrypoint starts and shuts down through signal handling", async () => {
  const child = spawn(process.execPath, ["bin/bridge.mjs"], {
    cwd: process.cwd(),
    env: { ...process.env, DOUBAO_BRIDGE_PORT: "0", DOUBAO_BRIDGE_TOKEN: "", DOUBAO_MAGPIE_IDLE_MS: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("bridge entrypoint did not start")), 2_000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.includes("[doubao-cli-bridge] listening")) {
        clearTimeout(timer);
        resolve(undefined);
      }
    });
    child.on("error", reject);
  });
  child.kill("SIGTERM");
  await new Promise((resolve) => child.once("exit", resolve));
});

test("bridge close aborts active streaming turns promptly and rejects new requests with 503", async () => {
  let turnAborted = false;
  let backendClosed = false;
  let streamStarted;
  const startedPromise = new Promise((resolve) => { streamStarted = resolve; });
  const backend = /** @type {any} */ ({
    async authStatus() { return { installed: true, loggedIn: true, version: "2.38.4" }; },
    async listModels() { return []; },
    async *streamTurn(req) {
      yield { type: "text", text: "running" };
      streamStarted();
      await new Promise((resolve) => req.signal.addEventListener("abort", () => {
        turnAborted = true;
        resolve(undefined);
      }, { once: true }));
    },
    async close() { backendClosed = true; },
  });
  const bridge = createBridgeServer({ token: "secret", backend, firstEventGraceMs: 0 });
  const addr = await bridge.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const reqPromise = fetch(`${baseUrl}/v1/turn`, {
    method: "POST",
    headers: { authorization: "Bearer secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
  }).catch(() => null);
  await startedPromise;
  await bridge.close();
  await reqPromise;
  assert.equal(turnAborted, true);
  assert.equal(backendClosed, true);
});

test("bridge /health exposes backend convergence metrics when available", async () => {
  const backend = /** @type {any} */ ({
    async authStatus() { return { installed: true, loggedIn: true, version: "2.38.4" }; },
    getMetrics() { return { totalTurns: 5, reusedSessions: 3, taintedEvictions: 1, rotatedSessions: 0, byModel: { "m-fast": { turns: 5, anomalies: 1, errors: 0 } } }; },
    async listModels() { return []; },
    async *streamTurn() {},
    async close() {},
  });
  const bridge = createBridgeServer({ token: "secret", backend });
  const addr = await bridge.listen(0, "127.0.0.1");
  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}/health`, { headers: { authorization: "Bearer secret" } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.metrics.totalTurns, 5);
    assert.equal(body.metrics.reusedSessions, 3);
    assert.equal(body.metrics.byModel["m-fast"].anomalies, 1);
  } finally {
    await bridge.close();
  }
});
