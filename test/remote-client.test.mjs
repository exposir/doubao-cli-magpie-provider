import assert from "node:assert/strict";
import { test } from "node:test";
import { RemoteBridgeBackend } from "../lib/remote-client.mjs";

function responseWith(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

test("remote client rejects invalid URLs and carries Retry-After metadata", async () => {
  assert.throws(
    () => new RemoteBridgeBackend({ baseUrl: "ftp://bridge" }),
    (/** @type {any} */ err) => err.code === "INVALID_BRIDGE_URL",
  );
  const fetcher = async (url) => {
    if (url.endsWith("/health")) {
      return responseWith(JSON.stringify({ error: { code: "DOUBAO_CAPACITY_EXCEEDED", message: "busy" } }), 429, { "retry-after": "4" });
    }
    return responseWith(JSON.stringify({ error: { code: "BRIDGE_ERROR", message: "models failed" } }), 503);
  };
  const client = new RemoteBridgeBackend({ baseUrl: "http://bridge.local/", token: "secret", fetcher });
  await assert.rejects(
    () => client.authStatus(),
    (/** @type {any} */ err) => err.status === 429 && err.retryAfter === 4,
  );
  await assert.rejects(
    () => client.listModels({ force: true }),
    (/** @type {any} */ err) => err.status === 503 && err.code === "BRIDGE_ERROR",
  );
  assert.deepEqual(client.headers({ accept: "text" }), {
    authorization: "Bearer secret",
    accept: "text",
  });
});

test("remote client accepts malformed success payloads and ignores keep-alive comments", async () => {
  const fetcher = async (url) => {
    if (url.endsWith("/health")) return responseWith("{bad");
    if (url.includes("/v1/models")) return responseWith("{}");
    return new Response([
      ": keep-alive\n",
      "# keep-alive\n",
      '{"type":"text","text":"OK"}\n',
      '{"type":"done","content":"OK","reasoning":"","toolCalls":[]}\n',
    ].join(""), { status: 200, headers: { "content-type": "application/x-ndjson" } });
  };
  const client = new RemoteBridgeBackend({ baseUrl: "http://bridge.local", fetcher });
  await assert.rejects(() => client.authStatus(), (/** @type {any} */ err) => err.status === 502);
  assert.deepEqual(await client.listModels(), []);
  const events = [];
  for await (const event of client.streamTurn({ model: "m", messages: [] })) events.push(event);
  assert.deepEqual(events.map((event) => event.type), ["text", "done"]);
});

test("remote client reports HTTP, empty body, truncated stream, and in-stream errors", async () => {
  const cases = [
    async () => responseWith(JSON.stringify({ error: { message: "http failed", code: "BAD" } }), 400),
    async () => new Response(null, { status: 200 }),
    async () => new Response('{"type":"text","text":"partial"}\n', { status: 200 }),
    async () => new Response('{"type":"error","error":{"message":"stream failed","status":429,"code":"BUSY"}}\n', { status: 200 }),
    async () => new Response("not-json\n", { status: 200 }),
  ];
  const codes = [];
  for (const fetcher of cases) {
    const client = new RemoteBridgeBackend({ baseUrl: "http://bridge.local", fetcher });
    try {
      for await (const _ of client.streamTurn({ model: "m", messages: [] })) {}
      assert.fail("expected stream failure");
    } catch (err) {
      codes.push(/** @type {any} */ (err).code);
    }
  }
  assert.ok(codes.includes("BAD"));
  assert.ok(codes.includes("BRIDGE_ERROR"));
  assert.ok(codes.includes("BRIDGE_TRUNCATED"));
  assert.ok(codes.includes("BUSY"));
  assert.equal(codes.length, 5);
  assert.equal(codes.at(-1), "BRIDGE_PROTOCOL_ERROR");
});

test("remote client preserves capacity retryAfter, enforces timeouts, stops at done, and guards bad frames", async () => {
  // 1. Capacity error over NDJSON preserves exact code, retryAfter, and does not double hint
  const capClient = new RemoteBridgeBackend({
    baseUrl: "http://bridge.local",
    fetcher: async () => new Response(
      `${JSON.stringify({ type: "error", error: { status: 429, code: "DOUBAO_CAPACITY_EXCEEDED", message: "The service is busy.\nPause briefly before retrying; avoid tight retry loops.", retryAfter: 9 } })}\n`,
      { status: 200 },
    ),
  });
  await assert.rejects(
    async () => { for await (const _ of capClient.streamTurn({ model: "m", messages: [] })) {} },
    (/** @type {any} */ err) => err.status === 429
      && err.code === "DOUBAO_CAPACITY_EXCEEDED"
      && err.retryAfter === 9
      && (err.message.match(/Pause briefly/g) || []).length === 1,
  );

  // 2. Immediately returns on done without waiting for TCP EOF
  const noEofStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"type":"done","content":"ok","reasoning":"","toolCalls":[]}\n'));
      // intentionally leave stream open without closing
    },
  });
  const doneClient = new RemoteBridgeBackend({
    baseUrl: "http://bridge.local",
    readIdleTimeoutMs: 500,
    fetcher: async () => new Response(noEofStream, { status: 200 }),
  });
  const evs = [];
  for await (const ev of doneClient.streamTurn({ model: "m", messages: [] })) evs.push(ev);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].type, "done");

  // 3. Control & response timeouts reject hung fetches cleanly
  const hungFetcher = async (_u, init) => new Promise((_, reject) => {
    init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
  });
  const timeoutClient = new RemoteBridgeBackend({
    baseUrl: "http://bridge.local",
    controlTimeoutMs: 25,
    responseTimeoutMs: 25,
    readIdleTimeoutMs: 25,
    fetcher: hungFetcher,
  });
  await assert.rejects(() => timeoutClient.authStatus(), (/** @type {any} */ err) => err.code === "BRIDGE_TIMEOUT" && err.status === 504);
  await assert.rejects(() => timeoutClient.listModels(), (/** @type {any} */ err) => err.code === "BRIDGE_TIMEOUT" && err.status === 504);
  await assert.rejects(
    async () => { for await (const _ of timeoutClient.streamTurn({ model: "m", messages: [] })) {} },
    (/** @type {any} */ err) => err.code === "BRIDGE_TIMEOUT" && err.status === 504,
  );

  // 4. Read-idle timeout catches half-open silent streams
  const silentStream = new ReadableStream({ start() {} });
  const idleClient = new RemoteBridgeBackend({
    baseUrl: "http://bridge.local",
    readIdleTimeoutMs: 25,
    fetcher: async () => new Response(silentStream, { status: 200 }),
  });
  await assert.rejects(
    async () => { for await (const _ of idleClient.streamTurn({ model: "m", messages: [] })) {} },
    (/** @type {any} */ err) => err.code === "BRIDGE_STREAM_TIMEOUT" && err.status === 504,
  );

  // 5. Truncated tail, invalid UTF-8, and oversized NDJSON frame map to structured DoubaoError
  const tailClient = new RemoteBridgeBackend({
    baseUrl: "http://bridge.local",
    fetcher: async () => new Response('{"type":"text","text":"cut', { status: 200 }),
  });
  await assert.rejects(
    async () => { for await (const _ of tailClient.streamTurn({ model: "m", messages: [] })) {} },
    (/** @type {any} */ err) => err.code === "BRIDGE_TRUNCATED" && err.status === 502,
  );

  const badUtf8Client = new RemoteBridgeBackend({
    baseUrl: "http://bridge.local",
    fetcher: async () => new Response(new Uint8Array([0xff, 0xfe, 0x0a]), { status: 200 }),
  });
  await assert.rejects(
    async () => { for await (const _ of badUtf8Client.streamTurn({ model: "m", messages: [] })) {} },
    (/** @type {any} */ err) => err.code === "BRIDGE_PROTOCOL_ERROR" && err.status === 502,
  );

  const bigLineClient = new RemoteBridgeBackend({
    baseUrl: "http://bridge.local",
    maxLineBytes: 32,
    fetcher: async () => new Response("a".repeat(64) + "\n", { status: 200 }),
  });
  await assert.rejects(
    async () => { for await (const _ of bigLineClient.streamTurn({ model: "m", messages: [] })) {} },
    (/** @type {any} */ err) => err.code === "BRIDGE_PROTOCOL_ERROR" && err.status === 502,
  );

  // 6. Multiple valid NDJSON lines arriving in one chunk pass per-line byte limit
  const twoLines = '{"type":"text","text":"a"}\n{"type":"done","content":"a","reasoning":"","toolCalls":[]}\n';
  const multiLineClient = new RemoteBridgeBackend({
    baseUrl: "http://bridge.local",
    maxLineBytes: 70,
    fetcher: async () => new Response(twoLines, { status: 200 }),
  });
  const gotEvents = [];
  for await (const ev of multiLineClient.streamTurn({ model: "m", messages: [] })) gotEvents.push(ev.type);
  assert.deepEqual(gotEvents, ["text", "done"]);

  // 7. Heartbeat comments alone do NOT satisfy firstEventTimeoutMs (catches silent hung upstream)
  const keepAliveOnly = new ReadableStream({
    start(controller) {
      const iv = setInterval(() => {
        try { controller.enqueue(new TextEncoder().encode(": keep-alive\n")); } catch { clearInterval(iv); }
      }, 10);
      setTimeout(() => clearInterval(iv), 300);
    },
  });
  const firstEventClient = new RemoteBridgeBackend({
    baseUrl: "http://bridge.local",
    readIdleTimeoutMs: 500,
    firstEventTimeoutMs: 45,
    fetcher: async () => new Response(keepAliveOnly, { status: 200 }),
  });
  await assert.rejects(
    async () => { for await (const _ of firstEventClient.streamTurn({ model: "m", messages: [] })) {} },
    (/** @type {any} */ err) => err.code === "FIRST_EVENT_TIMEOUT" && err.status === 504,
  );
});

test("remote client marks AbortError as canceled", async () => {
  const fetcher = async (_url, init) => {
    init.signal?.throwIfAborted();
    return new Response('{"type":"done","content":"","reasoning":"","toolCalls":[]}\n', { status: 200 });
  };
  const client = new RemoteBridgeBackend({ baseUrl: "http://bridge.local", fetcher });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    async () => {
      for await (const _ of client.streamTurn({ model: "m", messages: [], signal: controller.signal })) {}
    },
    (/** @type {any} */ err) => err.name === "AbortError",
  );
  await client.close();
});
