import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { AcpRuntime } from "../lib/acp-runtime.mjs";
import { DoubaoError } from "../lib/errors.mjs";

function runtime(opts = {}) {
  return new AcpRuntime({
    command: "unused",
    args: [],
    cwd: process.cwd(),
    ...opts,
  });
}

async function flushTasks() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

test("ACP stdout decoding preserves multibyte chunks and dispatches JSON-RPC", async () => {
  const notifications = [];
  const rt = runtime({
    onNotification: (method, params) => notifications.push([method, params]),
    onServerRequest: (method) => {
      if (method === "fail") throw new Error("expected failure");
    },
  });
  const line = Buffer.from(`${JSON.stringify({
    method: "session/update",
    params: { text: "你好🙂" },
  })}\n`);
  const emoji = line.indexOf(Buffer.from("🙂"));
  rt.handleStdout(line.subarray(0, emoji + 1));
  rt.handleStdout(line.subarray(emoji + 1));
  assert.deepEqual(notifications, [["session/update", { text: "你好🙂" }]]);

  const writes = [];
  rt.write = (msg) => writes.push(msg);
  rt.dispatch({ id: 7, method: "ping", params: {} });
  rt.dispatch({ id: 8, method: "fail", params: {} });
  await flushTasks();
  assert.deepEqual(writes[0], { jsonrpc: "2.0", id: 7, result: {} });
  assert.equal(writes[1].error.code, -32603);

  rt.dispatch(null);
  rt.handleStdout(Buffer.from("not-json\n{\"bad\":\n"));
});

test("ACP requests cover timeout, abort, response, and error paths", async () => {
  const rt = runtime();
  /** @type {any} */ (rt).child = { stdin: { writable: true } };
  rt.write = () => {};

  const timeout = rt.request("slow", {}, { timeoutMs: 5 });
  await assert.rejects(timeout, (/** @type {any} */ err) => err.code === "ACP_REQUEST_TIMEOUT");

  const alreadyAborted = rt.request("aborted", {}, { signal: AbortSignal.abort() });
  await assert.rejects(alreadyAborted, (/** @type {any} */ err) => err.code === "REQUEST_CANCELLED");

  const controller = new AbortController();
  const pendingAbort = rt.request("cancel-me", {}, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pendingAbort, (/** @type {any} */ err) => err.code === "REQUEST_CANCELLED");

  const ok = rt.request("ok", {});
  const id = [...rt.pending.keys()].at(-1);
  rt.dispatch({ id, result: { value: 1 } });
  assert.deepEqual(await ok, { value: 1 });

  const failed = rt.request("failed", { timeoutMs: 100 });
  rt.dispatch({ id: [...rt.pending.keys()].at(-1), error: { code: -32602, message: "invalid" } });
  await assert.rejects(failed, (/** @type {any} */ err) => err.status === 400);

  rt.dispatch({ id: 999, result: null });
  rt.closed = true;
  await assert.rejects(() => rt.request("closed", {}), (/** @type {any} */ err) => err.code === "ACP_RUNTIME_EXIT");
});

test("ACP cancellation closes the runtime immediately", async () => {
  const rt = runtime();
  const notify = rt.notify.bind(rt);
  const close = rt.close.bind(rt);
  let notified = false;
  let closed = false;
  rt.notify = (method) => { notified = method === "session/cancel"; };
  rt.close = async () => { closed = true; };
  const rejected = new Promise(() => {});
  await rt.cancelTurn("sid", rejected);
  assert.equal(notified, true);
  assert.equal(closed, true);
  notify("unused", {});
  await close();
});

test("ACP child failures, line limits, and close cleanup are bounded", async () => {
  const missing = runtime({ command: "/definitely/not/a/doubao-binary" });
  missing.start();
  await assert.rejects(
    missing.request("wait", {}),
    (/** @type {any} */ err) => err.code === "CLI_NOT_FOUND" || err.code === "ACP_RUNTIME_EXIT",
  );
  await missing.close();

  const exit4 = runtime({ command: process.execPath, args: ["-e", "process.exit(4)"] });
  exit4.start();
  await assert.rejects(
    exit4.request("wait", {}, { timeoutMs: 500 }),
    (/** @type {any} */ err) => err.status === 401 && err.code === "DOUBAO_LOGIN_REQUIRED",
  );

  const oversized = runtime();
  oversized.handleStdout(Buffer.alloc(16 * 1024 * 1024 + 1));
  await Promise.resolve();

  const fakeChild = /** @type {any} */ (new EventEmitter());
  fakeChild.pid = 999_999_999;
  fakeChild.exitCode = null;
  fakeChild.signalCode = null;
  fakeChild.stdin = { end() {} };
  const closeRuntime = runtime();
  /** @type {any} */ (closeRuntime).child = fakeChild;
  const closed = closeRuntime.close();
  setImmediate(() => fakeChild.emit("exit", 0, null));
  await closed;
  assert.equal(closeRuntime.child, null);
});

test("ACP server requests and pending failures are acknowledged", async () => {
  const writes = [];
  const exits = [];
  const rt = runtime({ onServerRequest: async (method) => {
    if (method === "fail") throw new Error("server request failed");
    return { action: "continue" };
  }, onExit: (error) => exits.push(error) });
  rt.write = (msg) => writes.push(msg);
  rt.dispatch({ id: 11, method: "ok", params: {} });
  rt.dispatch({ id: 12, method: "fail", params: {} });
  await flushTasks();
  assert.deepEqual(writes[0].result, { action: "continue" });
  assert.match(writes[1].error.message, /server request failed/);

  const pending = rt.request("pending", {});
  rt.failAll(new DoubaoError("runtime failed", 502, "ACP_RUNTIME_EXIT"));
  await assert.rejects(pending, (/** @type {any} */ err) => err.code === "ACP_RUNTIME_EXIT");
  assert.equal(exits.length, 1);
});
