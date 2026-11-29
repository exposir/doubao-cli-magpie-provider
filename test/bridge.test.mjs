import assert from "node:assert/strict";
import { test } from "node:test";
import { createBridgeServer } from "../bin/bridge.mjs";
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
