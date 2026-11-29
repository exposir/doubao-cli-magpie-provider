import assert from "node:assert/strict";
import { test } from "node:test";
import { BoundedText, ConcurrencyGate, envInt, RequestTiming, requireFreeDisk, validatePromptText } from "../lib/limits.mjs";
import { DoubaoError, normalizeError, summarizeStderr, withErrorHint } from "../lib/errors.mjs";
import { ModelCatalog, mapModelList, parseLastProtocolLine, resolveCliLaunch } from "../lib/cli.mjs";
import { isPidAlive, signalProcessGroup } from "../lib/reaper.mjs";

test("envInt, BoundedText UTF-8 truncation, and validatePromptText boundaries", () => {
  assert.equal(envInt("4", 2), 4);
  assert.equal(envInt("0", 2, true), 0);
  assert.equal(envInt("0", 2, false), 2);
  assert.equal(envInt("abc", 7), 7);

  const bt = new BoundedText(5);
  bt.append("你好世界"); // each char is 3 UTF-8 bytes; 5 bytes can only hold 1 char (3 bytes)
  assert.equal(bt.truncated, true);
  assert.equal(bt.toString(), "你\n[truncated]");

  assert.throws(() => validatePromptText("a".repeat(20), 10), (/** @type {any} */ e) => e.code === "PROMPT_TOO_LARGE");
  assert.throws(() => validatePromptText("a".repeat(262_145), 1024 * 1024), (/** @type {any} */ e) => e.code === "PROMPT_TOO_LARGE");
});

test("requireFreeDisk enforces floor, handles timeout, and respects AbortSignal", async () => {
  await assert.rejects(
    () => requireFreeDisk("/tmp", 500 * 1024 * 1024, {
      probe: /** @type {any} */ (async () => ({ bavail: 10, bsize: 1024 * 1024 })),
    }),
    (/** @type {any} */ e) => e.code === "DISK_LOW" && e.status === 507,
  );

  // Slow probe times out cleanly without throwing
  await requireFreeDisk("/tmp", 1024, {
    timeoutMs: 15,
    probe: /** @type {any} */ (() => new Promise(() => {})),
  });

  // Aborted probe rejects with REQUEST_CANCELLED
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => requireFreeDisk("/tmp", 1024, { signal: ac.signal, probe: /** @type {any} */ (() => new Promise(() => {})) }),
    (/** @type {any} */ e) => e.name === "AbortError" || e.code === "REQUEST_CANCELLED",
  );
});

test("RequestTiming logs only on failure or slow threshold and ConcurrencyGate limits turns", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  let now = 0;
  const fast = new RequestTiming("local", "m1", () => now);
  fast.phase("wait_text");
  now = 100;
  fast.firstText();
  now = 200;
  fast.finish("completed");
  assert.equal(warn.mock.callCount(), 0);

  now = 0;
  const slow = new RequestTiming("remote", "m2", () => now);
  slow.phase("wait_text");
  now = 16_000;
  slow.firstText();
  now = 17_000;
  slow.finish("completed");
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0].arguments[0]), /first_text=16000ms/);

  const gate = new ConcurrencyGate(1);
  await gate.run(async () => {
    await assert.rejects(() => gate.run(async () => {}), (/** @type {any} */ e) => e.code === "TOO_MANY_TURNS");
  });
});

test("errors normalization, stderr cleanup, ModelCatalog single-flight & fallback, and reaper helpers", async () => {
  assert.equal(summarizeStderr('[cli-chat] {"level":"info"}\nreal error'), "real error");
  assert.equal(normalizeError({ code: -32000, message: "not logged in" }).status, 401);
  assert.equal(normalizeError({ code: -32901, message: "session_busy" }).status, 429);
  assert.equal(normalizeError({ code: -32602, message: "bad param" }).status, 400);
  assert.equal(withErrorHint({ code: "PROMPT_TOO_LARGE", message: "too big" }).message.includes("Shorten"), true);
  assert.equal(new DoubaoError("x").status, 502);

  assert.deepEqual(parseLastProtocolLine('[cli-chat] {}\n{"ok":true}\n'), { ok: true });
  assert.equal(mapModelList({ result: { models: [{ id: "a", name: "A" }, { id: "a", name: "Dup" }] } }).length, 1);

  let calls = 0;
  const cat = new ModelCatalog(resolveCliLaunch(), {
    ttlMs: 1000,
    fetcher: async () => {
      calls++;
      return [{ id: "m1", name: "M1", efforts: ["high"] }];
    },
  });
  const [r1, r2] = await Promise.all([cat.list(), cat.list()]);
  assert.equal(calls, 1, "concurrent refreshes must coalesce");
  assert.equal(r1.length, 1);
  assert.equal(r2.length, 1);

  assert.equal(isPidAlive(process.pid), true);
  assert.equal(isPidAlive(-1), false);
  signalProcessGroup(undefined, "SIGTERM");
});
