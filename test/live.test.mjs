import assert from "node:assert/strict";
import { test } from "node:test";
import DoubaoCliMagpiePlugin, { VIRTUAL_ORIGIN } from "../index.mjs";
import { RemoteBridgeBackend } from "../lib/remote-client.mjs";
import { LocalAcpBackend } from "../lib/session-pool.mjs";

const LIVE = process.env.DOUBAO_LIVE === "1";

/**
 * Live E2E test against real Doubao CLI 2.38.4 (either local `doubao` or remote
 * `DOUBAO_BRIDGE_URL` + `DOUBAO_BRIDGE_TOKEN`).
 */
test("live: 2-turn client-owned tool calling with real ACP session reuse", { skip: !LIVE, timeout: 180_000 }, async () => {
  const isRemote = Boolean(process.env.DOUBAO_BRIDGE_URL);
  const backend = isRemote
    ? new RemoteBridgeBackend({ baseUrl: process.env.DOUBAO_BRIDGE_URL, token: process.env.DOUBAO_BRIDGE_TOKEN || "" })
    : new LocalAcpBackend();

  const hooks = await DoubaoCliMagpiePlugin(isRemote ? {} : { localBackend: backend });
  const auth = isRemote
    ? { type: "api", key: JSON.stringify({ mode: "remote", baseUrl: process.env.DOUBAO_BRIDGE_URL, token: process.env.DOUBAO_BRIDGE_TOKEN || "" }) }
    : { type: "api", key: JSON.stringify({ mode: "local" }) };

  try {
    const models = await backend.listModels({ force: true });
    assert.ok(models.length >= 5, `expected live Doubao model list, got ${models.length}`);
    const model = models.find((m) => m.isDefault)?.id || models[0].id;

    const loaded = await hooks.auth.loader(async () => auth);
    const tools = [{
      type: "function",
      function: {
        name: "read_local_file",
        description: "Read a file from the user local workspace",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
    }];

    // Turn 1: expect model to emit structured client tool_call (zero built-in tools!)
    const r1 = await loaded.fetch(`${VIRTUAL_ORIGIN}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({
        model,
        stream: false,
        tools,
        tool_choice: "auto",
        messages: [{ role: "user", content: "Use read_local_file to inspect /workspace/demo/version.txt and tell me the exact version string." }],
      }),
    });
    assert.equal(r1.status, 200);
    const j1 = await r1.json();
    assert.equal(j1.choices[0].finish_reason, "tool_calls");
    assert.ok(Array.isArray(j1.choices[0].message.tool_calls) && j1.choices[0].message.tool_calls.length >= 1);
    const tc = j1.choices[0].message.tool_calls[0];
    assert.equal(tc.function.name, "read_local_file");

    // Turn 2: return tool result and verify warm ACP session remembers the question
    const r2 = await loaded.fetch(`${VIRTUAL_ORIGIN}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({
        model,
        stream: true,
        tools,
        messages: [
          { role: "user", content: "Use read_local_file to inspect /workspace/demo/version.txt and tell me the exact version string." },
          j1.choices[0].message,
          { role: "tool", tool_call_id: tc.id, name: "read_local_file", content: "RELEASE_TOKEN=MAGPIE-ACP-9981" },
        ],
      }),
    });
    assert.equal(r2.status, 200);
    const sse = await r2.text();
    assert.match(sse, /data: \[DONE\]/);
    const assembled = sse
      .split("\n")
      .filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
      .map((line) => {
        try { return JSON.parse(line.slice(6))?.choices?.[0]?.delta?.content || ""; } catch { return ""; }
      })
      .join("");
    assert.match(assembled, /MAGPIE-ACP-9981/);
  } finally {
    await backend.close();
  }
});
