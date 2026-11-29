import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BoundedText, ConcurrencyGate, envInt, RequestTiming, requireFreeDisk, resolveLimits, validatePromptText } from "../lib/limits.mjs";
import { DoubaoError, errorResponse, normalizeError, retryAfterSeconds, summarizeStderr, withErrorHint } from "../lib/errors.mjs";
import { inspectCli, ModelCatalog, mapModelList, parseLastProtocolLine, resolveCliLaunch } from "../lib/cli.mjs";
import { isPidAlive, MARKER_ENV, reapStaleChildren, signalProcessGroup } from "../lib/reaper.mjs";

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

test("error normalization preserves retry metadata and handles every error shape", async () => {
  assert.equal(retryAfterSeconds({ status: 429, code: "TOO_MANY_TURNS" }), 1);
  assert.equal(retryAfterSeconds({ status: 429, code: "DOUBAO_CAPACITY_EXCEEDED", retryAfter: " 7 " }), 7);
  assert.equal(retryAfterSeconds({ status: 429, retryAfter: "bad" }), 1);
  assert.equal(retryAfterSeconds({ status: 500 }), undefined);
  assert.equal(normalizeError(new DoubaoError("x", 429, "DOUBAO_SESSION_BUSY")).retryAfter, 1);
  assert.equal(normalizeError(new Error("boom")).status, 502);
  assert.equal(normalizeError("boom").status, 502);
  assert.equal(normalizeError({ code: -32603, message: "busy" }).status, 429);
  assert.equal(normalizeError({ code: -32603, message: "The service is busy. Please try again later." }).code, "DOUBAO_CAPACITY_EXCEEDED");
  assert.equal(normalizeError({ code: -32603, message: "The service is busy. Please try again later." }).retryAfter, 5);
  assert.equal(normalizeError({ code: "DOUBAO_CAPACITY_EXCEEDED", status: 429, message: "The service is busy.", retryAfter: 9 }).retryAfter, 9);
  assert.equal(normalizeError({ code: "DOUBAO_CAPACITY_EXCEEDED", status: 429, message: "The service is busy.", retryAfter: 9 }).code, "DOUBAO_CAPACITY_EXCEEDED");
  assert.equal(normalizeError({ code: -32603, message: "internal" }).status, 502);
  assert.equal(normalizeError({ code: -32000, message: "Unrelated" }).status, 401);
  assert.equal(normalizeError({ code: "X", message: "bad", status: 999 }).status, 502);
  assert.equal(normalizeError(new DOMException("abort", "AbortError")).code, "REQUEST_CANCELLED");
  assert.equal(withErrorHint({ code: "DOUBAO_LOGIN_REQUIRED", message: "run doubao login" }).message, "run doubao login");
  assert.equal(summarizeStderr("abcdef", 2), "ab...");
  const response = errorResponse(new DoubaoError("busy", 429, "TOO_MANY_TURNS"));
  assert.equal(response.headers.get("retry-after"), "1");
});

test("limits resolve environment overrides and disk guard edge branches", async () => {
  const previous = {
    turns: process.env.DOUBAO_MAGPIE_MAX_TURNS,
    idle: process.env.DOUBAO_MAGPIE_IDLE_MS,
    disk: process.env.DOUBAO_MAGPIE_MIN_FREE_DISK_MB,
  };
  try {
    process.env.DOUBAO_MAGPIE_MAX_TURNS = "7";
    process.env.DOUBAO_MAGPIE_IDLE_MS = "0";
    process.env.DOUBAO_MAGPIE_MIN_FREE_DISK_MB = "0";
    const limits = resolveLimits({ maxTurnMs: 123, stallTimeoutMs: 45, maxPromptBytes: 9000, maxAssistantBytes: 8000 });
    assert.equal(limits.maxConcurrentTurns, 7);
    assert.equal(limits.maxTurnMs, 123);
    assert.equal(limits.stallTimeoutMs, 45);
    assert.equal(limits.idleRuntimeMs, 0);
    assert.equal(limits.minFreeDiskBytes, 0);
    assert.equal(limits.maxPromptBytes, 9000);
    assert.equal(limits.maxAssistantBytes, 8000);
  } finally {
    if (previous.turns === undefined) delete process.env.DOUBAO_MAGPIE_MAX_TURNS;
    else process.env.DOUBAO_MAGPIE_MAX_TURNS = previous.turns;
    if (previous.idle === undefined) delete process.env.DOUBAO_MAGPIE_IDLE_MS;
    else process.env.DOUBAO_MAGPIE_IDLE_MS = previous.idle;
    if (previous.disk === undefined) delete process.env.DOUBAO_MAGPIE_MIN_FREE_DISK_MB;
    else process.env.DOUBAO_MAGPIE_MIN_FREE_DISK_MB = previous.disk;
  }

  await requireFreeDisk("/tmp", 1);
  await requireFreeDisk("/tmp", 1, { probe: async () => { throw new Error("stat failed"); } });
  const ac = new AbortController();
  const pending = requireFreeDisk("/tmp", 1, {
    signal: ac.signal,
    probe: () => new Promise(() => {}),
  });
  ac.abort();
  await assert.rejects(pending, (/** @type {any} */ err) => err.code === "REQUEST_CANCELLED");
});

test("CLI inspection, catalog fallback branches, and timed metrics are exercised", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  let now = 0;
  const failedTiming = new RequestTiming("local", "m", () => now);
  now = 1;
  failedTiming.finish("failed");
  assert.equal(warn.mock.callCount(), 1);

  const dir = mkdtempSync(join(tmpdir(), "doubao-cli-probe-"));
  const script = join(dir, "cli.mjs");
  writeFileSync(script, `
const command = process.argv[2];
if (process.env.FAKE_VERSION_FAIL === "1" && command === "--version") {
  console.error("version explosion");
  process.exit(1);
}
if (command === "--version") { console.log("doubao 2.38.4"); process.exit(0); }
if (process.env.FAKE_AUTH_FAIL === "1") { console.error("login_required"); process.exit(1); }
if (command === "auth") { console.log("logged in uid: user_test"); process.exit(0); }
if (command === "model") {
  console.log(JSON.stringify({ result: { models: [{ id: "m1", efforts: ["high"], limit: { context: 4096, output: 512 } }] } }));
  process.exit(0);
}
process.exit(2);
`);
  const launch = resolveCliLaunch({ command: process.execPath, args: [script] });
  try {
    const success = await inspectCli(launch);
    assert.equal(success.loggedIn, true);
    assert.equal(success.uid, "user_test");

    const noAuth = await inspectCli({ ...launch, env: /** @type {any} */ ({ ...launch.env, FAKE_AUTH_FAIL: "1" }) });
    assert.equal(noAuth.loggedIn, false);
    await assert.rejects(
      () => inspectCli({ ...launch, env: /** @type {any} */ ({ ...launch.env, FAKE_VERSION_FAIL: "1" }) }),
      (/** @type {any} */ err) => err.code === "CLI_PROBE_FAILED",
    );
    const missing = await inspectCli(/** @type {any} */ ({ command: "/missing/doubao", args: [], env: {} }));
    assert.equal(missing.installed, false);

    const catalog = new ModelCatalog(launch, { ttlMs: 10, now: () => now });
    const listed = await catalog.list({ force: true });
    assert.deepEqual(listed[0].limit, { context: 4096, output: 512 });
    now = 5;
    assert.equal(await catalog.list(), listed);
    now = 100;
    assert.deepEqual(await catalog.list(), listed);
    const fallbackCatalog = new ModelCatalog(launch, { fetcher: async () => { throw new Error("fetch failed"); } });
    const fallback = await fallbackCatalog.list();
    assert.ok(fallback.length >= 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reaper kills marked children whose owner is gone", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true,
    env: { ...process.env, [MARKER_ENV]: "999999999" },
    stdio: "ignore",
  });
  child.unref();
  try {
    await new Promise((resolve) => setImmediate(resolve));
    const reaped = reapStaleChildren(process.pid);
    assert.ok(reaped >= 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(isPidAlive(child.pid), false);
  } finally {
    if (child.pid && isPidAlive(child.pid)) signalProcessGroup(child.pid, "SIGKILL");
  }
});

test("requireFreeDisk detaches abort listener and ModelCatalog isolates caller aborts", async () => {
  // Verify requireFreeDisk removes abort listener after completing
  let added = 0;
  let removed = 0;
  const fakeSignal = /** @type {any} */ ({
    aborted: false,
    throwIfAborted() {},
    addEventListener() { added++; },
    removeEventListener() { removed++; },
  });
  await requireFreeDisk("/tmp", 1, {
    signal: fakeSignal,
    probe: async () => /** @type {any} */ ({ bavail: 1000, bsize: 4096 }),
  });
  assert.equal(added, 1);
  assert.equal(removed, 1);

  // Verify single-flight ModelCatalog does not poison concurrent caller B when caller A aborts
  /** @type {(models: any[]) => void} */
  let resolveFetch = () => {};
  const liveModels = [{ id: "live-m", name: "Live", efforts: ["high"], isDefault: true }];
  const catalog = new ModelCatalog(resolveCliLaunch(), {
    fetcher: () => new Promise((resolve) => { resolveFetch = resolve; }),
  });
  const ctrlA = new AbortController();
  const pA = catalog.list({ signal: ctrlA.signal });
  const pB = catalog.list();
  ctrlA.abort();
  await assert.rejects(pA, (/** @type {any} */ err) => err.code === "REQUEST_CANCELLED" && err.status === 499);
  resolveFetch(liveModels);
  assert.deepEqual(await pB, liveModels);

  // Already-aborted caller fails fast before triggering refresh
  await assert.rejects(() => catalog.list({ signal: ctrlA.signal }), (/** @type {any} */ err) => err.code === "REQUEST_CANCELLED");
});
