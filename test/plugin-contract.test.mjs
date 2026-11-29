import assert from "node:assert/strict";
import { test } from "node:test";
import DoubaoCliMagpiePlugin, { buildModelsView, parseBinding, PROVIDER_ID, VIRTUAL_ORIGIN } from "../index.mjs";

function fakeLocal(overrides = {}) {
  return {
    async authStatus() { return { installed: true, loggedIn: true, version: "2.38.4", uid: "u1" }; },
    async listModels(opts) { return [{ id: "m1", name: "Model 1", efforts: ["low", "high"], limit: { context: 4096, output: 512 }, opts }]; },
    async *streamTurn(req) {
      yield { type: "text", text: `echo:${req.model}` };
      yield { type: "done", content: `echo:${req.model}`, reasoning: "", toolCalls: [] };
    },
    async close() {},
    ...overrides,
  };
}

test("models view matches Magpie variants contract and only carries sourced limits", () => {
  const models = buildModelsView([
    { id: "a", efforts: ["low", "high"], limit: { context: 4096, output: 256 } },
    { id: "b", efforts: [] },
  ]);
  assert.deepEqual(models.a.variants, { low: {}, high: {} });
  assert.deepEqual(models.b.variants, {});
  assert.deepEqual(models.a.limit, { context: 4096, output: 256 });
  assert.equal("limit" in models.b, false);
  assert.equal("toolCallEmulated" in models.a, false);
  assert.deepEqual(models.a.also, ["@ai-sdk/openai"]);
});

test("binding parses stored remote auth and environment fallback", () => {
  const previousUrl = process.env.DOUBAO_BRIDGE_URL;
  const previousToken = process.env.DOUBAO_BRIDGE_TOKEN;
  try {
    assert.deepEqual(
      parseBinding({ type: "api", key: JSON.stringify({ mode: "remote", baseUrl: "http://remote", token: "unit" }) }),
      { mode: "remote", baseUrl: "http://remote", token: "unit" },
    );
    assert.deepEqual(parseBinding({ type: "api", key: "{bad" }), { mode: "local" });
    process.env.DOUBAO_BRIDGE_URL = "http://env";
    process.env.DOUBAO_BRIDGE_TOKEN = "env-token";
    assert.deepEqual(parseBinding(null), { mode: "remote", baseUrl: "http://env", token: "env-token" });
    delete process.env.DOUBAO_BRIDGE_URL;
    delete process.env.DOUBAO_BRIDGE_TOKEN;
    assert.deepEqual(parseBinding(null), { mode: "local" });
  } finally {
    if (previousUrl === undefined) delete process.env.DOUBAO_BRIDGE_URL;
    else process.env.DOUBAO_BRIDGE_URL = previousUrl;
    if (previousToken === undefined) delete process.env.DOUBAO_BRIDGE_TOKEN;
    else process.env.DOUBAO_BRIDGE_TOKEN = previousToken;
  }
});

test("local auth reports installation, login, thrown, and success states", async () => {
  const config = {};
  const plugin = await DoubaoCliMagpiePlugin({
    localBackend: fakeLocal({
      authStatus: async () => ({ installed: false, loggedIn: false, error: "not installed" }),
    }),
  });
  await plugin.config(config);
  config.provider[PROVIDER_ID].name = "custom";
  await plugin.config(config);
  assert.equal(config.provider[PROVIDER_ID].name, "custom");
  const missing = await plugin.auth.methods[0].authorize();
  assert.equal(missing.type, "failed");
  assert.match(missing.error, /not installed/);

  const notLoggedIn = await DoubaoCliMagpiePlugin({
    localBackend: fakeLocal({ authStatus: async () => ({ installed: true, loggedIn: false }) }),
  });
  assert.match((await notLoggedIn.auth.methods[0].authorize()).error, /not logged in/);

  const throwing = await DoubaoCliMagpiePlugin({
    localBackend: fakeLocal({ authStatus: async () => { throw new Error("auth probe failed"); } }),
  });
  assert.match((await throwing.auth.methods[0].authorize()).error, /auth probe failed/);

  const success = await DoubaoCliMagpiePlugin({
    localBackend: fakeLocal({ authStatus: async () => ({ installed: true, loggedIn: true, version: "2.38.4" }) }),
  });
  assert.equal((await success.auth.methods[0].authorize()).type, "success");
});

test("remote auth validates URLs, health responses, and failures", async () => {
  const methods = (await DoubaoCliMagpiePlugin({
    fetcher: async () => Response.json({ ok: false, error: "logged out" }),
  })).auth.methods[1];
  assert.equal((await methods.authorize({ baseUrl: "ftp://bad" })).type, "failed");
  assert.equal((await methods.authorize({ baseUrl: "http://bridge.local", token: "x" })).type, "failed");

  const throwingPlugin = await DoubaoCliMagpiePlugin({
    fetcher: async () => { throw new Error("network down"); },
  });
  assert.match((await throwingPlugin.auth.methods[1].authorize({ baseUrl: "http://bridge.local" })).error, /network down/);

  const successPlugin = await DoubaoCliMagpiePlugin({
    fetcher: async () => Response.json({ ok: true, version: "2.38.4" }),
  });
  const authResult = await successPlugin.auth.methods[1].authorize({ baseUrl: "http://bridge.local/", token: "unit" });
  assert.equal(authResult.type, "success");
  assert.deepEqual(JSON.parse(authResult.key), { mode: "remote", baseUrl: "http://bridge.local", token: "unit" });
});

test("loader rejects unsupported requests and accepts body/request inputs", async () => {
  const plugin = await DoubaoCliMagpiePlugin({ localBackend: fakeLocal() });
  const auth = { type: "api", key: JSON.stringify({ mode: "local" }) };
  const loader = await plugin.auth.loader(async () => auth);
  const calls = [
    [new URL("https://wrong.example/v1/chat/completions"), { method: "POST", body: "{}" }, 400],
    [new URL(`${VIRTUAL_ORIGIN}/missing`), { method: "POST", body: "{}" }, 404],
    [new URL(`${VIRTUAL_ORIGIN}/v1/chat/completions`), { method: "GET", body: "{}" }, 405],
    [new URL(`${VIRTUAL_ORIGIN}/v1/chat/completions`), { method: "POST", body: {} }, 400],
    [new URL(`${VIRTUAL_ORIGIN}/v1/chat/completions`), { method: "POST", body: "{bad" }, 400],
  ];
  for (const [url, init, status] of calls) {
    const response = await loader.fetch(url, init);
    assert.equal(response.status, status);
  }

  const request = new Request(`${VIRTUAL_ORIGIN}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "m1", stream: false, messages: [{ role: "user", content: "ping" }] }),
  });
  const response = await loader.fetch(request);
  assert.equal((await response.json()).choices[0].message.content, "echo:m1");

  const bytes = await loader.fetch(`${VIRTUAL_ORIGIN}/v1/responses`, {
    method: "POST",
    body: new TextEncoder().encode(JSON.stringify({ model: "m1", input: "ping" })),
  });
  assert.equal(bytes.status, 200);
});

test("provider models unwraps host context and falls back safely", async () => {
  const seenSignals = [];
  const plugin = await DoubaoCliMagpiePlugin({
    localBackend: fakeLocal({
      listModels: async (opts) => {
        seenSignals.push(opts.signal);
        return [{ id: "m1", efforts: ["low"] }];
      },
    }),
  });
  const provider = { models: { existing: { id: "existing" } } };
  const result = await plugin.provider.models(provider, { auth: { type: "api", key: '{"mode":"local"}' }, signal: AbortSignal.abort() });
  assert.ok(result.m1);
  assert.equal(seenSignals.length, 1);

  const failing = await DoubaoCliMagpiePlugin({
    localBackend: fakeLocal({ listModels: async () => { throw new Error("catalog failed"); } }),
  });
  assert.equal(await failing.provider.models(provider, { auth: { type: "api", key: '{"mode":"local"}' } }), provider.models);
});

test("loader.fetch forwards Request.signal and X-Magpie-Effort header across Header shapes", async () => {
  /** @type {any[]} */
  const seen = [];
  const plugin = await DoubaoCliMagpiePlugin({
    localBackend: fakeLocal({
      async *streamTurn(req) {
        seen.push({ effort: req.effort, signal: req.signal });
        yield { type: "done", content: "ok", reasoning: "", toolCalls: [] };
      },
    }),
  });
  const loaded = await plugin.auth.loader(async () => ({ type: "api", key: '{"mode":"local"}' }));

  // Request object with its own signal & Headers
  const ctrl = new AbortController();
  const reqObj = new Request("https://doubao-cli.magpie.local/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", "x-magpie-effort": "high" },
    body: JSON.stringify({ model: "m-fast", stream: false, messages: [{ role: "user", content: "hi" }] }),
    signal: ctrl.signal,
  });
  const r1 = await loaded.fetch(reqObj);
  assert.equal(r1.status, 200);
  assert.equal(seen[0].effort, "high");
  assert.equal(seen[0].signal, reqObj.signal);
  ctrl.abort();
  assert.equal(seen[0].signal.aborted, true);

  // Tuple headers and plain object headers
  const r2 = await loaded.fetch("https://doubao-cli.magpie.local/v1/chat/completions", {
    method: "POST",
    headers: [["X-Magpie-Effort", "medium"]],
    body: JSON.stringify({ model: "m-fast", stream: false, messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(r2.status, 200);
  assert.equal(seen[1].effort, "medium");

  const r3 = await loaded.fetch("https://doubao-cli.magpie.local/v1/responses", {
    method: "POST",
    headers: { "X-Magpie-Effort": "low" },
    body: JSON.stringify({ model: "m-fast", stream: false, input: "hi" }),
  });
  assert.equal(r3.status, 200);
  assert.equal(seen[2].effort, "low");
});
