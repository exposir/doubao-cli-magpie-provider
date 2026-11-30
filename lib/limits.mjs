import { statfs } from "node:fs/promises";
import { DoubaoError } from "./errors.mjs";

export const MAX_PROMPT_BYTES = 1024 * 1024;
export const MAX_PROMPT_CODE_POINTS = 262_144;
export const DEFAULT_MAX_CONCURRENT_TURNS = 4;
export const DEFAULT_MAX_TURN_MS = 30 * 60_000;
export const DEFAULT_STALL_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_FIRST_EVENT_TIMEOUT_MS = 90_000;
export const DEFAULT_IDLE_RUNTIME_MS = 5 * 60_000;
export const DEFAULT_MAX_SESSION_TURNS = 12;
export const DEFAULT_MIN_FREE_DISK_BYTES = 512 * 1024 * 1024;
export const MAX_ASSISTANT_BYTES = 4 * 1024 * 1024;
export const MAX_STDERR_BYTES = 64 * 1024;

const DISK_PROBE_TIMEOUT_MS = 5_000;
const SLOW_REQUEST_MS = 30_000;
const SLOW_FIRST_TEXT_MS = 15_000;

/**
 * Parse a positive integer environment override with fallback.
 * @param {string | undefined} raw
 * @param {number} fallback
 * @param {boolean} [allowZero]
 */
export function envInt(raw, fallback, allowZero = false) {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return fallback;
  if (allowZero ? n < 0 : n <= 0) return fallback;
  return n;
}

/**
 * Resolve runtime limits from environment and optional overrides.
 * @param {Record<string, unknown>} [overrides]
 */
export function resolveLimits(overrides = {}) {
  const env = process.env;
  return {
    maxConcurrentTurns: Number(overrides.maxConcurrentTurns) || envInt(env.DOUBAO_MAGPIE_MAX_TURNS, DEFAULT_MAX_CONCURRENT_TURNS),
    maxTurnMs: overrides.maxTurnMs !== undefined
      ? Number(overrides.maxTurnMs)
      : envInt(env.DOUBAO_MAGPIE_MAX_TURN_MS, DEFAULT_MAX_TURN_MS, true),
    stallTimeoutMs: overrides.stallTimeoutMs !== undefined
      ? Number(overrides.stallTimeoutMs)
      : envInt(env.DOUBAO_MAGPIE_STALL_MS, DEFAULT_STALL_TIMEOUT_MS, true),
    firstEventTimeoutMs: overrides.firstEventTimeoutMs !== undefined
      ? Number(overrides.firstEventTimeoutMs)
      : envInt(env.DOUBAO_MAGPIE_FIRST_EVENT_MS, DEFAULT_FIRST_EVENT_TIMEOUT_MS, true),
    idleRuntimeMs: overrides.idleRuntimeMs !== undefined
      ? Number(overrides.idleRuntimeMs)
      : envInt(env.DOUBAO_MAGPIE_IDLE_MS, DEFAULT_IDLE_RUNTIME_MS, true),
    maxSessionTurns: overrides.maxSessionTurns !== undefined
      ? Number(overrides.maxSessionTurns)
      : envInt(env.DOUBAO_MAGPIE_MAX_SESSION_TURNS, DEFAULT_MAX_SESSION_TURNS, true),
    maxPromptBytes: Number(overrides.maxPromptBytes) || envInt(env.DOUBAO_MAGPIE_MAX_PROMPT_BYTES, MAX_PROMPT_BYTES),
    maxAssistantBytes: Number(overrides.maxAssistantBytes) || envInt(env.DOUBAO_MAGPIE_MAX_TEXT_BYTES, MAX_ASSISTANT_BYTES),
    minFreeDiskBytes: overrides.minFreeDiskBytes !== undefined
      ? Number(overrides.minFreeDiskBytes)
      : envInt(env.DOUBAO_MAGPIE_MIN_FREE_DISK_MB, DEFAULT_MIN_FREE_DISK_BYTES / (1024 * 1024), true) * 1024 * 1024,
  };
}

/**
 * Enforce both Doubao CLI byte cap (1 MiB) and Unicode code point cap (262,144).
 * @param {string} text
 * @param {number} [maxBytes]
 */
export function validatePromptText(text, maxBytes = MAX_PROMPT_BYTES) {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > maxBytes) {
    throw new DoubaoError(
      `Prompt is ${bytes} bytes; the Doubao CLI limit is ${maxBytes} bytes.`,
      400,
      "PROMPT_TOO_LARGE",
    );
  }
  let codePoints = 0;
  for (const _ of text) {
    codePoints++;
    if (codePoints > MAX_PROMPT_CODE_POINTS) {
      throw new DoubaoError(
        `Prompt exceeds Doubao CLI's ${MAX_PROMPT_CODE_POINTS} Unicode code point limit.`,
        400,
        "PROMPT_TOO_LARGE",
      );
    }
  }
}

/**
 * Bounded, cancellable disk-space guard. Times out with warning after 5s so a
 * wedged filesystem never hangs requests, while confirmed low disk fails fast.
 * @param {string} dir
 * @param {number} minFreeBytes
 * @param {{ signal?: AbortSignal, probe?: typeof statfs, timeoutMs?: number }} [opts]
 */
export async function requireFreeDisk(dir, minFreeBytes, opts = {}) {
  if (!minFreeBytes || minFreeBytes <= 0) return;
  const probe = opts.probe ?? statfs;
  const timeoutMs = opts.timeoutMs ?? DISK_PROBE_TIMEOUT_MS;
  const signal = opts.signal;
  signal?.throwIfAborted();

  let timer;
  let aborted = false;
  let onAbort;
  const race = [
    probe(dir).then((stats) => ({ kind: "ok", stats }), (err) => ({ kind: "err", err })),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
    }),
  ];
  if (signal) {
    race.push(new Promise((resolve) => {
      onAbort = () => { aborted = true; resolve({ kind: "abort" }); };
      signal.addEventListener("abort", onAbort, { once: true });
    }));
  }
  try {
    const result = await Promise.race(race);
    if (aborted || result.kind === "abort") {
      throw new DoubaoError("Request cancelled during disk check.", 499, "REQUEST_CANCELLED");
    }
    if (result.kind === "timeout") {
      console.warn(`[doubao-magpie] filesystem probe in ${dir} exceeded ${timeoutMs} ms; continuing without a disk guard`);
      return;
    }
    if (result.kind === "err") return;
    const free = Number(result.stats.bavail) * Number(result.stats.bsize);
    if (Number.isFinite(free) && free < minFreeBytes) {
      const freeMb = Math.floor(free / (1024 * 1024));
      const reqMb = Math.ceil(minFreeBytes / (1024 * 1024));
      throw new DoubaoError(
        `Refusing turn: only ${freeMb} MiB free disk (${reqMb} MiB required).`,
        507,
        "DISK_LOW",
      );
    }
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Simple concurrency limiter (non-blocking fail-fast or queued).
 */
export class ConcurrencyGate {
  /** @param {number} max */
  constructor(max) {
    this.max = Math.max(1, max);
    this.active = 0;
  }

  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async run(fn) {
    if (this.active >= this.max) {
      throw new DoubaoError(
        `Refusing turn: ${this.active} active turns already running (limit ${this.max}).`,
        429,
        "TOO_MANY_TURNS",
      );
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
    }
  }
}

/**
 * UTF-8 safe byte-bounded text accumulator for stderr and bounded logs.
 */
export class BoundedText {
  /** @param {number} maxBytes */
  constructor(maxBytes) {
    this.maxBytes = maxBytes;
    this.text = "";
    this.bytes = 0;
    this.truncated = false;
  }

  /** @param {string} chunk */
  append(chunk) {
    if (!chunk || this.truncated) return;
    const add = Buffer.byteLength(chunk, "utf8");
    if (this.bytes + add <= this.maxBytes) {
      this.text += chunk;
      this.bytes += add;
      return;
    }
    const room = Math.max(0, this.maxBytes - this.bytes);
    if (room > 0) {
      const buf = Buffer.from(chunk, "utf8").subarray(0, room);
      // Trim trailing incomplete UTF-8 sequence
      let end = buf.length;
      while (end > 0 && (buf[end - 1] & 0xc0) === 0x80) end--;
      if (end > 0 && buf[end - 1] >= 0xc0) {
        const lead = buf[end - 1];
        const expected = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : 2;
        if (buf.length - (end - 1) < expected) end--;
      }
      this.text += buf.subarray(0, end).toString("utf8");
      this.bytes = this.maxBytes;
    }
    this.truncated = true;
  }

  toString() {
    return this.truncated ? `${this.text}\n[truncated]` : this.text;
  }
}

/**
 * Lightweight slow/failed request phase timer (zero noise on fast successes).
 */
export class RequestTiming {
  /**
   * @param {"local" | "remote"} mode
   * @param {string} model
   * @param {() => number} [now]
   */
  constructor(mode, model, now = () => performance.now()) {
    this.mode = mode;
    this.model = model;
    this.now = now;
    /** @type {{ name: string, at: number }[]} */
    this.phases = [{ name: "start", at: now() }];
  }

  /** @param {string} name */
  phase(name) {
    this.phases.push({ name, at: this.now() });
  }

  firstText() {
    if (this.phases.at(-1)?.name === "wait_text") this.phase("stream");
  }

  /** @param {"completed" | "failed" | "canceled"} outcome */
  finish(outcome) {
    const end = this.now();
    const total = end - this.phases[0].at;
    const waitStart = this.phases.find((p) => p.name === "wait_text");
    const first = this.phases.find((p) => p.name === "stream");
    const ttft = waitStart ? (first?.at ?? end) - waitStart.at : 0;
    if (outcome !== "failed" && total < SLOW_REQUEST_MS && ttft < SLOW_FIRST_TEXT_MS) return;

    const breakdown = this.phases
      .map((p, idx) => `${p.name}=${Math.round((this.phases[idx + 1]?.at ?? end) - p.at)}ms`)
      .join(" ");
    console.warn(
      `[doubao-magpie] ${this.mode} model=${this.model} ${outcome} total=${Math.round(total)}ms `
      + `first_text=${first ? `${Math.round(ttft)}ms` : "none"} ${breakdown}`,
    );
  }
}
