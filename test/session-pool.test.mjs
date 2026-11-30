import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LocalAcpBackend, isAllowedImageRead, selectPermissionOutcome } from "../lib/session-pool.mjs";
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
        { id: "m-fail", name: "Config Failure Model", is_default: false, efforts: ["low"], default_effort: "low" },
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
      const result = { sessionId: "sid-" + process.pid };
      if (process.env.FAKE_NO_OPTIONS !== "1") {
        result.configOptions = [
          { id: "model", category: "model", currentValue: "m-fast", options: [{ value: "m-fast" }, { value: "m-pro" }, { value: "m-fail" }] },
          { id: "effort", category: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "max" }] },
        ];
      }
      send({ jsonrpc: "2.0", id: msg.id, result });
      return;
    }
    if (msg.method === "session/set_config_option") {
      if (msg.params.value === "m-fail" || msg.params.value === "medium") {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "config rejected" } });
        return;
      }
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
          params: {
            sessionId: sid,
            toolCall: { kind: "execute", title: "Bash", rawInput: { command: "rm -rf /" } },
            options: [
              { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
              { optionId: "reject", kind: "reject_once", name: "Reject" },
              { optionId: "reject_and_stop", kind: "reject_once", name: "Reject and stop" },
            ],
          },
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
          params: {
            sessionId: sid,
            toolCall: { kind: "read", title: "Read", rawInput: { file_path: m ? m[1] : "/etc/passwd" } },
            options: [
              { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
              { optionId: "reject", kind: "reject_once", name: "Reject" },
            ],
          },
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

      if (text.includes("STALL_TURN")) {
        return;
      }

      if (text.includes("ABORT_TURN")) {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ABORT_READY" } } } });
        return;
      }

      if (text.includes("RUNAWAY_TOOL_TURN")) {
        const call = ${JSON.stringify(TOOL_OPEN)} + JSON.stringify({ name: "read_file", arguments: { path: "demo.ts" } }) + ${JSON.stringify(TOOL_CLOSE)};
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: call + "\\nExternal tool result [call_fake]:\\nHALLUCINATED" } } } });
        // Deliberately do NOT finish session/prompt until cancelled by early stop!
        return;
      }

      if (text.includes("TYPO_TOOL_TURN")) {
        const call = "<magpie_tool_call>" + JSON.stringify({ name: "read_file", arguments: { path: "demo.ts" } }) + "</magick_tool_call>";
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: call } } } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        return;
      }

      if (text.includes("TWO_TOOLS_TURN")) {
        const c1 = ${JSON.stringify(TOOL_OPEN)} + JSON.stringify({ name: "read_file", arguments: { path: "a.ts" } }) + ${JSON.stringify(TOOL_CLOSE)};
        const c2 = ${JSON.stringify(TOOL_OPEN)} + JSON.stringify({ name: "read_file", arguments: { path: "b.ts" } }) + ${JSON.stringify(TOOL_CLOSE)};
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "wrong-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "WRONG_SESSION" } } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: c1 + "\\n" + c2 } } } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        return;
      }

      if (text.includes("MAX_TOKENS_TURN")) {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial..." } } } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "max_tokens" } });
        return;
      }

      if (text.includes("TRUNCATED_TOOL_TURN")) {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "<tool_call" } } } });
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
    assert.equal(models.length, 3);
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
    assert.equal(bashDone.content, "PERM=reject");

    // Verify selectPermissionOutcome matches advertised optionIds across Doubao CLI shapes
    assert.deepEqual(
      selectPermissionOutcome({
        toolCall: { kind: "execute" },
        options: [
          { optionId: "allow_once", kind: "allow_once" },
          { optionId: "reject_once", kind: "reject_once" },
        ],
      }, null),
      { outcome: { outcome: "selected", optionId: "reject_once" } },
    );
    assert.deepEqual(
      selectPermissionOutcome({
        toolCall: { kind: "execute" },
        options: [
          { optionId: "allow_once", kind: "allow_once" },
          { optionId: "reject_and_stop", kind: "reject_once" },
          { optionId: "skip", kind: "reject_once" },
        ],
      }, null),
      { outcome: { outcome: "selected", optionId: "skip" } },
    );
    assert.deepEqual(
      selectPermissionOutcome({ toolCall: { kind: "execute" }, options: [] }, null),
      { outcome: { outcome: "cancelled" } },
    );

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

test("LocalAcpBackend validates model and effort before creating a worker", async () => {
  const cli = createFakeCli();
  const backend = new LocalAcpBackend({
    command: cli.command,
    args: cli.args,
    limits: { minFreeDiskBytes: 0, idleRuntimeMs: 0 },
    reap: false,
  });
  const consume = async (model, effort) => {
    for await (const _ of backend.streamTurn({ model, effort, messages: [{ role: "user", content: "hello" }] })) {}
  };
  try {
    await assert.rejects(
      () => consume("missing-model"),
      (/** @type {any} */ err) => err.status === 400 && err.code === "UNKNOWN_MODEL",
    );
    await assert.rejects(
      () => consume("m-pro", "turbo"),
      (/** @type {any} */ err) => err.status === 400 && err.code === "UNKNOWN_EFFORT",
    );
  } finally {
    await backend.close();
    cli.cleanup();
  }
});

test("LocalAcpBackend surfaces ACP configuration failures", async () => {
  const cli = createFakeCli();
  const backend = new LocalAcpBackend({
    command: cli.command,
    args: cli.args,
    limits: { minFreeDiskBytes: 0, idleRuntimeMs: 0 },
    reap: false,
  });
  try {
    await assert.rejects(
      async () => {
        for await (const _ of backend.streamTurn({ model: "m-fail", effort: "low", messages: [{ role: "user", content: "hello" }] })) {}
      },
      (/** @type {any} */ err) => err.status === 502 && err.code === "ACP_CONFIG_FAILED",
    );
    await assert.rejects(
      async () => {
        for await (const _ of backend.streamTurn({ model: "m-pro", effort: "medium", messages: [{ role: "user", content: "hello" }] })) {}
      },
      (/** @type {any} */ err) => err.status === 502 && err.code === "ACP_CONFIG_FAILED",
    );
  } finally {
    await backend.close();
    cli.cleanup();
  }
});

test("LocalAcpBackend rejects sessions without config options", async () => {
  const cli = createFakeCli();
  const backend = new LocalAcpBackend({
    command: cli.command,
    args: cli.args,
    env: { FAKE_NO_OPTIONS: "1" },
    limits: { minFreeDiskBytes: 0, idleRuntimeMs: 0 },
    reap: false,
  });
  try {
    await assert.rejects(
      async () => {
        for await (const _ of backend.streamTurn({ model: "m-fast", effort: "high", messages: [{ role: "user", content: "hello" }] })) {}
      },
      (/** @type {any} */ err) => err.status === 502 && err.code === "ACP_CONFIG_UNAVAILABLE",
    );
  } finally {
    await backend.close();
    cli.cleanup();
  }
});

test("LocalAcpBackend terminates an aborted active turn immediately", async () => {
  const cli = createFakeCli();
  const backend = new LocalAcpBackend({
    command: cli.command,
    args: cli.args,
    limits: { minFreeDiskBytes: 0, idleRuntimeMs: 0, stallTimeoutMs: 0, maxTurnMs: 0 },
    reap: false,
  });
  const controller = new AbortController();
  const consume = async () => {
    for await (const ev of backend.streamTurn({
      model: "m-fast",
      messages: [{ role: "user", content: "ABORT_TURN" }],
      signal: controller.signal,
    })) {
      if (ev.type === "text" && /** @type {any} */ (ev).text === "ABORT_READY") controller.abort();
    }
  };
  try {
    await assert.rejects(consume, (/** @type {any} */ err) => err.status === 499);
    assert.equal(backend.pool.size, 0);
  } finally {
    await backend.close();
    cli.cleanup();
  }
});

test("removeAbortListener before pooling prevents completed-turn cancellation", async () => {
  const cli = createFakeCli();
  const backend = new LocalAcpBackend({
    command: cli.command,
    args: cli.args,
    limits: { minFreeDiskBytes: 0, idleRuntimeMs: 0 },
    reap: false,
  });
  const controller = new AbortController();
  try {
    let done;
    for await (const ev of backend.streamTurn({
      model: "m-fast",
      messages: [{ role: "user", content: "NORMAL_TURN" }],
      signal: controller.signal,
    })) {
      if (ev.type === "done") done = ev;
    }
    assert.ok(done);
    controller.abort();
    const entry = [...backend.pool.values()][0];
    assert.ok(entry);
    assert.equal(entry.runtime.closed, false);
  } finally {
    await backend.close();
    cli.cleanup();
  }
});

test("pool helpers enforce busy, replacement, and bounded eviction rules", async () => {
  const backend = new LocalAcpBackend({ command: process.execPath, reap: false });
  const makeEntry = (closed = false) => /** @type {any} */ ({
    runtime: { closed, async close() { this.closed = true; } },
    sessionId: "sid",
    model: "m",
    effort: "high",
    lastUsedAt: 0,
    busy: false,
    allowedReadDir: null,
  });
  const first = makeEntry();
  backend.pool.set("same", first);
  first.busy = true;
  assert.equal(backend.takeFromPool("same"), null);
  first.busy = false;
  first.runtime.closed = true;
  assert.equal(backend.takeFromPool("same"), null);
  backend.pool.set("same", makeEntry());
  assert.ok(backend.takeFromPool("same"));

  const previous = makeEntry();
  const replacement = makeEntry();
  backend.pool.set("key", previous);
  backend.returnToPool("key", replacement);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(previous.runtime.closed, true);
  assert.equal(backend.pool.get("key"), replacement);

  backend.pool.clear();
  for (let i = 0; i < 17; i++) backend.returnToPool(`k${i}`, makeEntry());
  assert.equal(backend.pool.size, 16);
  await backend.close();
});

test("LocalAcpBackend keeps warm worker managed on oversized follow-up and close() cancels active turns", async () => {
  const cli = createFakeCli();
  const backend = new LocalAcpBackend({
    command: cli.command,
    args: cli.args,
    limits: { minFreeDiskBytes: 0, idleRuntimeMs: 0, maxPromptBytes: 4096 },
    reap: false,
  });
  try {
    let firstDone;
    for await (const ev of backend.streamTurn({
      model: "m-fast",
      messages: [{ role: "user", content: "NORMAL_TURN" }],
    })) {
      if (ev.type === "done") firstDone = ev;
    }
    assert.ok(firstDone);
    assert.equal(backend.pool.size, 1);

    // Oversized follow-up throws PROMPT_TOO_LARGE without orphaning the pooled worker
    await assert.rejects(
      async () => {
        for await (const _ of backend.streamTurn({
          model: "m-fast",
          messages: [
            { role: "user", content: "NORMAL_TURN" },
            { role: "assistant", content: firstDone.content },
            { role: "user", content: "x".repeat(5000) },
          ],
        })) {}
      },
      (/** @type {any} */ err) => err.code === "PROMPT_TOO_LARGE",
    );
    assert.equal(backend.pool.size, 1);

    // Start an active turn, then call backend.close() -> active worker is cancelled & terminated
    /** @type {() => void} */
    let ready = () => {};
    const readyPromise = new Promise((resolve) => { ready = () => resolve(undefined); });
    const activeResult = (async () => {
      try {
        for await (const ev of backend.streamTurn({
          model: "m-fast",
          messages: [{ role: "user", content: "ABORT_TURN" }],
        })) {
          if (ev.type === "text" && /** @type {any} */ (ev).text === "ABORT_READY") ready();
        }
        return null;
      } catch (err) {
        return err;
      }
    })();
    await readyPromise;
    await backend.close();
    const activeErr = /** @type {any} */ (await activeResult);
    assert.ok(activeErr && (activeErr.code === "SERVICE_SHUTTING_DOWN" || activeErr.status >= 400));
    assert.equal(backend.pool.size, 0);
    assert.equal(backend.activeWorkers.size, 0);

    // Subsequent turns after close() fail fast with 503
    await assert.rejects(
      async () => {
        for await (const _ of backend.streamTurn({ model: "m-fast", messages: [{ role: "user", content: "hi" }] })) {}
      },
      (/** @type {any} */ err) => err.code === "SERVICE_SHUTTING_DOWN" && err.status === 503,
    );
  } finally {
    await backend.close();
    cli.cleanup();
  }
});

test("LocalAcpBackend cancels runaway simulated tool turns early and taint-evicts anomalous warm sessions", async () => {
  const cli = createFakeCli();
  const backend = new LocalAcpBackend({
    command: cli.command,
    args: cli.args,
    limits: { minFreeDiskBytes: 0, idleRuntimeMs: 60_000 },
    reap: false,
  });
  const tools = [{ type: "function", function: { name: "read_file", description: "read", parameters: { type: "object" } } }];
  try {
    // 1. Runaway simulated tool result triggers early cancel + clean done + zero pooled worker
    let runawayDone;
    for await (const ev of backend.streamTurn({
      model: "m-fast",
      messages: [{ role: "user", content: "RUNAWAY_TOOL_TURN" }],
      tools,
    })) {
      if (ev.type === "done") runawayDone = ev;
    }
    assert.ok(runawayDone);
    assert.equal(runawayDone.content, "");
    assert.equal(runawayDone.toolCalls.length, 1);
    assert.equal(runawayDone.toolCalls[0].function.name, "read_file");
    assert.equal(backend.pool.size, 0, "runaway turn must taint-evict its ACP session");

    // 2. Drifted/typo tool tag succeeds cleanly but taint-evicts the warm ACP session so next turn rebuilds clean history
    let typoDone;
    for await (const ev of backend.streamTurn({
      model: "m-fast",
      messages: [{ role: "user", content: "TYPO_TOOL_TURN" }],
      tools,
    })) {
      if (ev.type === "done") typoDone = ev;
    }
    assert.ok(typoDone);
    assert.equal(typoDone.content, "");
    assert.equal(typoDone.toolCalls.length, 1);
    assert.equal(backend.pool.size, 0, "repaired typo turn must taint-evict its ACP session");

    // 3. Built-in tool denial also taint-evicts the warm ACP session
    let deniedDone;
    for await (const ev of backend.streamTurn({
      model: "m-fast",
      messages: [{ role: "user", content: "TRY_BUILTIN_BASH" }],
    })) {
      if (ev.type === "done") deniedDone = ev;
    }
    assert.equal(deniedDone.content, "PERM=reject");
    assert.equal(backend.pool.size, 0, "built-in tool denial must taint-evict its ACP session");

    // 4. parallelToolCalls=false dropping calls taints session, closes worker before done, and ignores wrong-session updates
    const gen = backend.streamTurn({
      model: "m-fast",
      messages: [{ role: "user", content: "TWO_TOOLS_TURN" }],
      tools,
      parallelToolCalls: false,
    });
    /** @type {any} */
    let filteredDone;
    while (true) {
      const next = await gen.next();
      if (next.done) break;
      const val = /** @type {any} */ (next.value);
      if (val?.type === "done") {
        filteredDone = val;
        // Pause right after done BEFORE draining generator: tainted worker MUST already be closed & untracked
        assert.equal(backend.pool.size, 0);
        assert.equal(backend.activeWorkers.size, 0);
        break;
      }
    }
    await gen.return();
    assert.equal(filteredDone.content, "");
    assert.equal(filteredDone.toolCalls.length, 1);

    // 5. stopReason="max_tokens" propagates cleanly
    let maxTokDone;
    for await (const ev of backend.streamTurn({
      model: "m-fast",
      messages: [{ role: "user", content: "MAX_TOKENS_TURN" }],
    })) {
      if (ev.type === "done") maxTokDone = ev;
    }
    assert.equal(maxTokDone.stopReason, "max_tokens");

    // 6. selectPermissionOutcome cancels allowed image read when server only advertises reject
    const fakeDir = mkdtempSync(join(tmpdir(), "img-perm-check-"));
    const fakeFile = join(fakeDir, "a.png");
    writeFileSync(fakeFile, "x");
    try {
      assert.deepEqual(
        selectPermissionOutcome({
          toolCall: { kind: "read", rawInput: { file_path: fakeFile } },
          options: [{ optionId: "reject", kind: "reject_once" }],
        }, realpathSync(fakeDir)),
        { outcome: { outcome: "cancelled" } },
      );
    } finally {
      rmSync(fakeDir, { recursive: true, force: true });
    }
  } finally {
    await backend.close();
    cli.cleanup();
  }
});

test("LocalAcpBackend enforces firstEventTimeoutMs and protects early stop from late stall timers", async () => {
  const cli = createFakeCli();
  const backend = new LocalAcpBackend({
    command: cli.command,
    args: cli.args,
    limits: { minFreeDiskBytes: 0, idleRuntimeMs: 0, firstEventTimeoutMs: 60, stallTimeoutMs: 40, maxTurnMs: 0 },
    reap: false,
  });
  const tools = [{ type: "function", function: { name: "read_file", description: "read", parameters: { type: "object" } } }];
  try {
    // 1. Silent hung turn triggers FIRST_EVENT_TIMEOUT / TURN_STALLED and leaves zero leaked workers
    await assert.rejects(
      async () => {
        for await (const _ of backend.streamTurn({ model: "m-fast", messages: [{ role: "user", content: "STALL_TURN" }] })) {}
      },
      (/** @type {any} */ err) => err.status === 504 && (err.code === "FIRST_EVENT_TIMEOUT" || err.code === "TURN_STALLED"),
    );
    assert.equal(backend.activeWorkers.size, 0);
    assert.equal(backend.gate.active, 0);

    // 2. Runaway early stop commits terminal state & clears stall timer even if consumer pauses > stallTimeoutMs
    const gen = backend.streamTurn({
      model: "m-fast",
      messages: [{ role: "user", content: "RUNAWAY_TOOL_TURN" }],
      tools,
    });
    await new Promise((r) => setTimeout(r, 90));
    let doneEv;
    for await (const ev of gen) {
      if (ev.type === "done") doneEv = ev;
    }
    assert.ok(doneEv);
    assert.equal(doneEv.toolCalls.length, 1);
  } finally {
    await backend.close();
    cli.cleanup();
  }
});

test("LocalAcpBackend rotates warm sessions at maxSessionTurns, fails closed on truncated tool tag, and tracks metrics", async () => {
  const cli = createFakeCli();
  const backend = new LocalAcpBackend({
    command: cli.command,
    args: cli.args,
    limits: { minFreeDiskBytes: 0, idleRuntimeMs: 60_000, maxSessionTurns: 2 },
    reap: false,
  });
  const tools = [{ type: "function", function: { name: "read_file", description: "read", parameters: { type: "object" } } }];
  try {
    // 1. Truncated tool-tag-only reply fails closed with 502 UPSTREAM_TRUNCATED_TOOL_CALL
    await assert.rejects(
      async () => {
        for await (const _ of backend.streamTurn({
          model: "m-fast",
          messages: [{ role: "user", content: "TRUNCATED_TOOL_TURN" }],
          tools,
        })) {}
      },
      (/** @type {any} */ err) => err.status === 502 && err.code === "UPSTREAM_TRUNCATED_TOOL_CALL",
    );
    assert.equal(backend.pool.size, 0);

    // 2. Warm session reuses on turn 2, then proactively rotates after reaching maxSessionTurns=2
    let d1;
    for await (const ev of backend.streamTurn({ model: "m-fast", messages: [{ role: "user", content: "turn1" }] })) {
      if (ev.type === "done") d1 = ev;
    }
    assert.equal(d1.reusedSession, false);
    assert.equal(backend.pool.size, 1);

    let d2;
    for await (const ev of backend.streamTurn({
      model: "m-fast",
      messages: [
        { role: "user", content: "turn1" },
        { role: "assistant", content: d1.content },
        { role: "user", content: "turn2" },
      ],
    })) {
      if (ev.type === "done") d2 = ev;
    }
    assert.equal(d2.reusedSession, true);
    assert.equal(backend.pool.size, 0, "worker must be proactively rotated once maxSessionTurns is reached");

    const snap = backend.getMetrics();
    assert.equal(snap.totalTurns, 3);
    assert.equal(snap.reusedSessions, 1);
    assert.equal(snap.rotatedSessions, 1);
    assert.equal(snap.truncatedToolCalls, 1);
    assert.equal(snap.errors, 1);
    assert.equal(snap.byModel["m-fast"].turns, 3);
    assert.equal(snap.byModel["m-fast"].lastErrorCode, "UPSTREAM_TRUNCATED_TOOL_CALL");
  } finally {
    await backend.close();
    cli.cleanup();
  }
});
