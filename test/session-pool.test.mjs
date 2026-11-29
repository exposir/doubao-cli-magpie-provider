import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LocalAcpBackend, isAllowedImageRead } from "../lib/session-pool.mjs";
import { TOOL_CLOSE, TOOL_OPEN } from "../lib/tool-protocol.mjs";

/**
 * Create a realistic fake `doubao` CLI script implementing `acp serve`, `auth status`, and `model list`.
 */
function createFakeCli() {
  const dir = mkdtempSync(join(tmpdir(), "fake-doubao-cli-"));
  const script = join(dir, "fake-doubao.mjs");
  writeFileSync(script, `
import readline from "node:readline";
import fs from "node:fs";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("doubao 2.38.4");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status") {
  if (process.env.FAKE_UNAUTH === "1") {
    console.error("login_required: 请先运行 doubao login");
    process.exit(4);
  }
  console.log("logged in uid: user_test_42");
  process.exit(0);
}
if (args[0] === "model" && args[1] === "list") {
  console.log(JSON.stringify({
    type: "result",
    result: {
      models: [
        { id: "m-fast", name: "Fast Model", is_default: true, efforts: ["low", "high"], default_effort: "high" },
        { id: "m-pro", name: "Pro Model", is_default: false, efforts: ["medium", "max"], default_effort: "max" },
      ]
    }
  }));
  process.exit(0);
}
if (args[0] === "acp" && args[1] === "serve") {
  const rl = readline.createInterface({ input: process.stdin });
  let turnCount = 0;
  let configured = {};
  let pendingPerm = null;
  let permOutcome = null;
  const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");

  rl.on("line", async (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && msg.method === undefined) {
      if (pendingPerm) {
        const fn = pendingPerm;
        pendingPerm = null;
        fn(msg.result);
      }
      return;
    }
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "doubao", version: "2.38.4" } } });
      return;
    }
    if (msg.method === "session/new") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "sid-" + process.pid,
          configOptions: [
            { id: "model", category: "model", currentValue: "m-fast", options: [{ value: "m-fast" }, { value: "m-pro" }] },
            { id: "reasoning_effort", category: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "high" }, { value: "max" }] },
          ],
        },
      });
      return;
    }
    if (msg.method === "session/set_config_option") {
      configured[msg.params.configId] = msg.params.value;
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;
    }
    if (msg.method === "session/prompt") {
      turnCount++;
      const text = msg.params.prompt.map((b) => b.text || "").join("\\n");
      const sid = msg.params.sessionId;

      if (text.includes("TRY_BUILTIN_BASH")) {
        const p = new Promise((r) => { pendingPerm = r; });
        send({
          jsonrpc: "2.0",
          id: 9001,
          method: "session/request_permission",
          params: { sessionId: sid, toolCall: { kind: "execute", title: "Bash", rawInput: { command: "rm -rf /" } } },
        });
        permOutcome = await p;
        const opt = permOutcome?.outcome?.optionId;
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PERM=" + opt } } } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        return;
      }

      if (text.includes("READ_ATTACHED_IMAGE")) {
        const m = /\\[Attached image: ([^\\]]+?\\.png)/.exec(text);
        const p = new Promise((r) => { pendingPerm = r; });
        send({
          jsonrpc: "2.0",
          id: 9002,
          method: "session/request_permission",
          params: { sessionId: sid, toolCall: { kind: "read", title: "Read", rawInput: { file_path: m ? m[1] : "/etc/passwd" } } },
        });
        permOutcome = await p;
        const opt = permOutcome?.outcome?.optionId;
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "IMG_PERM=" + opt } } } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        return;
      }

      if (text.includes("SLOW_TURN")) {
        await new Promise((r) => setTimeout(r, 400));
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SLOW_OK" } } } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        return;
      }

      // Emit reasoning + either tool call on turn 1 or final answer on turn 2
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking..." } } } });
      if (turnCount === 1 && text.includes("NEED_TOOL")) {
        const call = ${JSON.stringify(TOOL_OPEN)} + JSON.stringify({ name: "read_file", arguments: { path: "demo.ts" } }) + ${JSON.stringify(TOOL_CLOSE)};
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: call } } } });
      } else {
        const reply = "TURN=" + turnCount + " HAS_HEADER=" + text.includes("[External Client Gateway Protocol]") + " MODEL=" + (configured.model || "m-fast") + " BODY=" + text.slice(0, 80);
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } });
      }
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (msg.method === "session/cancel") {
      // ignore
    }
  });
}
`);
  return {
    command: process.execPath,
    args: [script],
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("LocalAcpBackend reuses warm ACP session across turns and sends only delta on turn 2", async () => {
  const cli = createFakeCli();
  const backend = new LocalAcpBackend({
    command: cli.command,
    args: cli.args,
    limits: { minFreeDiskBytes: 0, idleRuntimeMs: 60_000 },
    reap: false,
  });
  try {
    const status = await backend.authStatus();
    assert.equal(status.installed, true);
    assert.equal(status.loggedIn, true);
    assert.equal(status.version, "2.38.4");

    const models = await backend.listModels();
    assert.equal(models.length, 2);
    assert.equal(models[0].id, "m-fast");

    const tools = [{ type: "function", function: { name: "read_file", description: "read", parameters: { type: "object" } } }];

    // Turn 1: emits structured tool call
    let done1;
    for await (const ev of backend.streamTurn({
      model: "m-pro",
      effort: "max",
      messages: [{ role: "user", content: "NEED_TOOL please" }],
      tools,
    })) {
      if (ev.type === "done") done1 = ev;
    }
    assert.equal(done1.reusedSession, false);
    assert.equal(done1.reasoning, "thinking...");
    assert.equal(done1.toolCalls.length, 1);
    assert.equal(done1.toolCalls[0].function.name, "read_file");

    // Turn 2: appends assistant tool_call + tool result -> MUST hit pooled ACP session!
    let done2;
    for await (const ev of backend.streamTurn({
      model: "m-pro",
      effort: "max",
      messages: [
        { role: "user", content: "NEED_TOOL please" },
        { role: "assistant", content: "", tool_calls: done1.toolCalls },
        { role: "tool", tool_call_id: done1.toolCalls[0].id, name: "read_file", content: "hello_world" },
      ],
      tools,
    })) {
      if (ev.type === "done") done2 = ev;
    }
    assert.equal(done2.reusedSession, true, "turn 2 must reuse warm ACP session");
    assert.match(done2.content, /TURN=2/);
    assert.match(done2.content, /HAS_HEADER=false/, "reused turn must NOT resend system/tools header");
    assert.match(done2.content, /MODEL=m-pro/);
    assert.match(done2.content, /hello_world/);
  } finally {
    await backend.close();
    cli.cleanup();
  }
});

test("LocalAcpBackend hard-denies built-in Bash but allows Read ONLY inside private image temp dir", async () => {
  const cli = createFakeCli();
  const backend = new LocalAcpBackend({
    command: cli.command,
    args: cli.args,
    limits: { minFreeDiskBytes: 0, idleRuntimeMs: 60_000 },
    reap: false,
  });
  try {
    let bashDone;
    for await (const ev of backend.streamTurn({
      model: "m-fast",
      messages: [{ role: "user", content: "TRY_BUILTIN_BASH" }],
    })) {
      if (ev.type === "done") bashDone = ev;
    }
    assert.equal(bashDone.content, "PERM=reject_once");

    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    let imgDone;
    for await (const ev of backend.streamTurn({
      model: "m-fast",
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "READ_ATTACHED_IMAGE" },
          { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
        ],
      }],
    })) {
      if (ev.type === "done") imgDone = ev;
    }
    assert.equal(imgDone.content, "IMG_PERM=allow_once");

    // Path traversal outside allowedReadDir must be rejected
    assert.equal(isAllowedImageRead({ toolCall: { kind: "read", rawInput: { file_path: "/etc/hosts" } } }, tmpdir()), false);
  } finally {
    await backend.close();
    cli.cleanup();
  }
});

test("LocalAcpBackend enforces maxConcurrentTurns cap cleanly", async () => {
  const cli = createFakeCli();
  const backend = new LocalAcpBackend({
    command: cli.command,
    args: cli.args,
    limits: { minFreeDiskBytes: 0, maxConcurrentTurns: 1, idleRuntimeMs: 0 },
    reap: false,
  });
  try {
    const consume = async (text) => {
      let res;
      for await (const ev of backend.streamTurn({ model: "m-fast", messages: [{ role: "user", content: text }] })) {
        if (ev.type === "done") res = ev;
      }
      return res;
    };
    const p1 = consume("SLOW_TURN");
    await new Promise((r) => setTimeout(r, 50));
    await assert.rejects(() => consume("second"), (/** @type {any} */ err) => err.code === "TOO_MANY_TURNS" && err.status === 429);
    const r1 = await p1;
    assert.equal(r1.content, "SLOW_OK");
  } finally {
    await backend.close();
    cli.cleanup();
  }
});
