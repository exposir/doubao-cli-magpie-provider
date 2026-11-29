import assert from "node:assert/strict";
import { test } from "node:test";
import DoubaoCliMagpiePlugin, { PROVIDER_ID, VIRTUAL_ORIGIN } from "../index.mjs";
import { createBridgeServer } from "../bin/bridge.mjs";

test("Magpie plugin exposes config, local & remote auth, models with tool_call=true, and loader.fetch", async () => {
  const fakeLocal = {
    async authStatus() {
      return { installed: true, loggedIn: true, version: "2.38.4", uid: "u1" };
    },
    async listModels() {
      return [{ id: "person-deepseek-v4-1-flash-261017", name: "DeepSeek V4.1 Flash", efforts: ["low", "max"] }];
    },
    async *streamTurn() {
      yield { type: "text", text: "PONG" };
      yield { type: "done", content: "PONG", reasoning: "", toolCalls: [], reusedSession: false };
    },
    async close() {},
  };

  const hooks = await DoubaoCliMagpiePlugin({ localBackend: fakeLocal });

  // 1. config hook
  const cfg = {};
  await hooks.config(cfg);
  assert.ok(cfg.provider[PROVIDER_ID]);
  assert.equal(cfg.provider[PROVIDER_ID].api, `${VIRTUAL_ORIGIN}/v1`);

  // 2. auth local method
  assert.equal(hooks.auth.provider, PROVIDER_ID);
  assert.equal(hooks.auth.maxConcurrency, 4);
  const localAuth = await hooks.auth.methods[0].authorize();
  assert.equal(localAuth.type, "success");

  // 3. provider.models
  const models = await hooks.provider.models(cfg.provider[PROVIDER_ID], { type: "api", key: localAuth.key });
  const m = models["person-deepseek-v4-1-flash-261017"];
  assert.ok(m);
  assert.equal(m.tool_call, true);
  assert.equal(m.capabilities.toolcall, true);
  assert.deepEqual(m.variants, { low: {}, max: {} });

  // 4. loader.fetch for /v1/chat/completions & /v1/responses
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: localAuth.key }));
  const res = await loaded.fetch(`${VIRTUAL_ORIGIN}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "person-deepseek-v4-1-flash-261017", messages: [{ role: "user", content: "PING" }] }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.choices[0].message.content, "PONG");

  // 5. Remote bridge auth method + fetch
  const bridge = createBridgeServer({ token: "tok-magpie", backend: /** @type {any} */ (fakeLocal) });
  const addr = await bridge.listen(0, "127.0.0.1");
  try {
    const remoteAuth = await hooks.auth.methods[1].authorize({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      token: "tok-magpie",
    });
    assert.equal(remoteAuth.type, "success");
    const remoteLoaded = await hooks.auth.loader(async () => ({ type: "api", key: remoteAuth.key }));
    const respRes = await remoteLoaded.fetch(`${VIRTUAL_ORIGIN}/v1/responses`, {
      method: "POST",
      body: JSON.stringify({ model: "person-deepseek-v4-1-flash-261017", input: "PING" }),
    });
    assert.equal(respRes.status, 200);
    const respJson = await respRes.json();
    assert.equal(respJson.output[0].content[0].text, "PONG");
  } finally {
    await bridge.close();
  }
});
