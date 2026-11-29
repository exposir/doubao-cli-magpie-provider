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
  assert.equal(codes.at(-1), undefined);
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
