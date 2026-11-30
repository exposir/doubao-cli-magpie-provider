import { DoubaoError, normalizeError } from "./errors.mjs";
import { DEFAULT_FIRST_EVENT_TIMEOUT_MS, envInt, RequestTiming } from "./limits.mjs";

const DEFAULT_CONTROL_TIMEOUT_MS = 30_000;
const DEFAULT_RESPONSE_TIMEOUT_MS = 60_000;
const DEFAULT_READ_IDLE_TIMEOUT_MS = 30_000;
const MAX_NDJSON_LINE_BYTES = 16 * 1024 * 1024;

/**
 * Race a promise against a deadline and/or an AbortSignal, always cleaning up timers & listeners.
 * @template T
 * @param {Promise<T>} promise
 * @param {{ timeoutMs?: number, timeoutError?: () => Error, signal?: AbortSignal }} opts
 * @returns {Promise<T>}
 */
async function raceDeadline(promise, opts) {
  const { timeoutMs, timeoutError, signal } = opts;
  signal?.throwIfAborted();
  let timer;
  let onAbort;
  const racers = [promise];
  if (timeoutMs && timeoutMs > 0) {
    racers.push(new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(timeoutError ? timeoutError() : new DoubaoError(`Remote bridge timed out after ${timeoutMs} ms`, 504, "BRIDGE_TIMEOUT"));
      }, timeoutMs);
    }));
  }
  if (signal) {
    racers.push(new Promise((_, reject) => {
      onAbort = () => reject(new DoubaoError("Request cancelled by client", 499, "REQUEST_CANCELLED"));
      signal.addEventListener("abort", onAbort, { once: true });
    }));
  }
  try {
    return await Promise.race(racers);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Remote HTTP+NDJSON client implementing the exact same Backend interface as
 * LocalAcpBackend. Lets linux-arm64 containers (e.g. magpie-claude / dev)
 * talk to a `doubao-cli-bridge` running on a linux-x64 or darwin-arm64 host
 * (such as `swas`) using only standard fetch().
 */
export class RemoteBridgeBackend {
  /**
   * @param {{
   *   baseUrl: string,
   *   token?: string,
   *   fetcher?: typeof fetch,
   *   controlTimeoutMs?: number,
   *   responseTimeoutMs?: number,
   *   readIdleTimeoutMs?: number,
   *   firstEventTimeoutMs?: number,
   *   maxLineBytes?: number,
   * }} opts
   */
  constructor(opts) {
    this.baseUrl = String(opts.baseUrl || "").replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(this.baseUrl)) {
      throw new DoubaoError("Remote bridge URL must start with http:// or https://", 400, "INVALID_BRIDGE_URL");
    }
    this.token = String(opts.token || "");
    this.fetcher = opts.fetcher ?? fetch;
    this.controlTimeoutMs = opts.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    this.responseTimeoutMs = opts.responseTimeoutMs ?? DEFAULT_RESPONSE_TIMEOUT_MS;
    this.readIdleTimeoutMs = opts.readIdleTimeoutMs ?? DEFAULT_READ_IDLE_TIMEOUT_MS;
    this.firstEventTimeoutMs = opts.firstEventTimeoutMs !== undefined
      ? opts.firstEventTimeoutMs
      : envInt(process.env.DOUBAO_MAGPIE_FIRST_EVENT_MS, DEFAULT_FIRST_EVENT_TIMEOUT_MS, true);
    this.maxLineBytes = opts.maxLineBytes ?? MAX_NDJSON_LINE_BYTES;
  }

  headers(extra = {}) {
    return {
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      ...extra,
    };
  }

  /**
   * Build an AbortController linked to caller signal + timeout so hung sockets abort cleanly.
   * @param {AbortSignal | undefined} callerSignal
   * @param {number} timeoutMs
   */
  linkedAbort(callerSignal, timeoutMs) {
    const controller = new AbortController();
    let timedOut = false;
    let onCallerAbort;
    if (callerSignal) {
      if (callerSignal.aborted) {
        controller.abort(callerSignal.reason);
      } else {
        onCallerAbort = () => controller.abort(callerSignal.reason);
        callerSignal.addEventListener("abort", onCallerAbort, { once: true });
      }
    }
    let timer;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new DoubaoError(`Remote bridge did not respond within ${timeoutMs} ms`, 504, "BRIDGE_TIMEOUT"));
      }, timeoutMs);
    }
    return {
      signal: controller.signal,
      abort: () => controller.abort(),
      isTimedOut: () => timedOut,
      clearTimer: () => { if (timer) { clearTimeout(timer); timer = undefined; } },
      dispose: () => {
        if (timer) { clearTimeout(timer); timer = undefined; }
        if (callerSignal && onCallerAbort) callerSignal.removeEventListener("abort", onCallerAbort);
      },
    };
  }

  /** @param {{ signal?: AbortSignal }} [opts] */
  async authStatus(opts = {}) {
    const link = this.linkedAbort(opts.signal, this.controlTimeoutMs);
    try {
      let res;
      try {
        res = await this.fetcher(`${this.baseUrl}/health`, {
          method: "GET",
          headers: this.headers(),
          signal: link.signal,
        });
      } catch (err) {
        if (link.isTimedOut()) {
          throw new DoubaoError(`Bridge health check timed out after ${this.controlTimeoutMs} ms`, 504, "BRIDGE_TIMEOUT");
        }
        throw err;
      }
      if (!res.ok) {
        const body = await safeJson(res);
        throw bridgeError(res, body, "Bridge health check failed");
      }
      try {
        return await res.json();
      } catch {
        throw new DoubaoError("Bridge health check returned invalid JSON", 502, "BRIDGE_PROTOCOL_ERROR");
      }
    } finally {
      link.dispose();
    }
  }

  /** @param {{ force?: boolean, signal?: AbortSignal }} [opts] */
  async listModels(opts = {}) {
    const qs = opts.force ? "?force=1" : "";
    const link = this.linkedAbort(opts.signal, this.controlTimeoutMs);
    try {
      let res;
      try {
        res = await this.fetcher(`${this.baseUrl}/v1/models${qs}`, {
          method: "GET",
          headers: this.headers(),
          signal: link.signal,
        });
      } catch (err) {
        if (link.isTimedOut()) {
          throw new DoubaoError(`Bridge model list timed out after ${this.controlTimeoutMs} ms`, 504, "BRIDGE_TIMEOUT");
        }
        throw err;
      }
      if (!res.ok) {
        const body = await safeJson(res);
        throw bridgeError(res, body, "Bridge model list failed");
      }
      let data;
      try {
        data = await res.json();
      } catch {
        throw new DoubaoError("Bridge model list returned invalid JSON", 502, "BRIDGE_PROTOCOL_ERROR");
      }
      return Array.isArray(data?.models) ? data.models : [];
    } finally {
      link.dispose();
    }
  }

  /**
   * Stream a turn from the remote `doubao-cli-bridge`.
   * @param {{
   *   model: string,
   *   effort?: string,
   *   messages: any[],
   *   tools?: any[],
   *   toolChoice?: any,
   *   parallelToolCalls?: boolean,
   *   responseFormat?: any,
   *   signal?: AbortSignal,
   * }} req
   */
  async *streamTurn(req) {
    const timing = new RequestTiming("remote", req.model);
    let outcome = /** @type {"completed" | "failed" | "canceled"} */ ("failed");
    const link = this.linkedAbort(req.signal, this.responseTimeoutMs);
    try {
      timing.phase("wait_text");
      let res;
      try {
        res = await this.fetcher(`${this.baseUrl}/v1/turn`, {
          method: "POST",
          headers: this.headers({ "content-type": "application/json", accept: "application/x-ndjson" }),
          body: JSON.stringify({
            model: req.model,
            effort: req.effort,
            messages: req.messages,
            tools: req.tools,
            toolChoice: req.toolChoice,
            parallelToolCalls: req.parallelToolCalls,
            responseFormat: req.responseFormat,
          }),
          signal: link.signal,
        });
      } catch (err) {
        if (link.isTimedOut()) {
          throw new DoubaoError(`Remote bridge did not respond within ${this.responseTimeoutMs} ms`, 504, "BRIDGE_TIMEOUT");
        }
        throw err;
      }
      link.clearTimer();

      if (!res.ok) {
        const body = await safeJson(res);
        throw bridgeError(res, body, "Remote bridge returned");
      }
      if (!res.body) {
        throw new DoubaoError("Remote bridge returned an empty response body", 502, "BRIDGE_ERROR");
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let buf = "";
      let gotDone = false;
      let gotSemanticEvent = false;
      const firstEventDeadline = this.firstEventTimeoutMs > 0 ? Date.now() + this.firstEventTimeoutMs : 0;

      /** @param {string} rawLine @param {boolean} isTail */
      const parseNdjsonLine = (rawLine, isTail) => {
        try {
          return JSON.parse(rawLine);
        } catch {
          throw new DoubaoError(
            isTail
              ? "Remote bridge stream ended with a truncated NDJSON frame"
              : "Remote bridge emitted malformed NDJSON frame",
            502,
            isTail ? "BRIDGE_TRUNCATED" : "BRIDGE_PROTOCOL_ERROR",
          );
        }
      };

      const throwFrameError = (ev) => {
        const norm = normalizeError(ev.error || ev);
        throw new DoubaoError(
          norm.message,
          norm.status,
          norm.code,
          norm.retryAfter ? { retryAfter: norm.retryAfter } : {},
        );
      };

      try {
        while (!gotDone) {
          let stepTimeoutMs = this.readIdleTimeoutMs;
          let waitingFirstEvent = false;
          if (!gotSemanticEvent && firstEventDeadline > 0) {
            const remaining = firstEventDeadline - Date.now();
            if (remaining <= 0) {
              link.abort();
              throw new DoubaoError(
                `Remote bridge produced no semantic event within ${this.firstEventTimeoutMs} ms`,
                504,
                "FIRST_EVENT_TIMEOUT",
              );
            }
            if (stepTimeoutMs <= 0 || remaining < stepTimeoutMs) {
              stepTimeoutMs = remaining;
              waitingFirstEvent = true;
            }
          }
          const { done, value } = await raceDeadline(reader.read(), {
            timeoutMs: stepTimeoutMs,
            signal: req.signal,
            timeoutError: () => {
              link.abort();
              return waitingFirstEvent
                ? new DoubaoError(
                    `Remote bridge produced no semantic event within ${this.firstEventTimeoutMs} ms`,
                    504,
                    "FIRST_EVENT_TIMEOUT",
                  )
                : new DoubaoError(
                    `Remote bridge stream went silent for ${this.readIdleTimeoutMs} ms`,
                    504,
                    "BRIDGE_STREAM_TIMEOUT",
                  );
            },
          });
          if (done) break;
          try {
            buf += decoder.decode(value, { stream: true });
          } catch {
            throw new DoubaoError("Remote bridge emitted invalid UTF-8 bytes", 502, "BRIDGE_PROTOCOL_ERROR");
          }
          let nl;
          while ((nl = buf.indexOf("\n")) !== -1) {
            const rawLine = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (Buffer.byteLength(rawLine, "utf8") > this.maxLineBytes) {
              throw new DoubaoError("Remote bridge NDJSON frame exceeds size limit", 502, "BRIDGE_PROTOCOL_ERROR");
            }
            const line = rawLine.trim();
            if (!line || line.startsWith(":") || line.startsWith("#")) continue;
            const ev = parseNdjsonLine(line, false);
            gotSemanticEvent = true;
            if (ev.type === "error") throwFrameError(ev);
            if (ev.type === "text") timing.firstText();
            if (ev.type === "done") {
              gotDone = true;
              yield ev;
              break;
            }
            yield ev;
          }
          if (!gotDone && Buffer.byteLength(buf, "utf8") > this.maxLineBytes) {
            throw new DoubaoError("Remote bridge NDJSON frame exceeds size limit", 502, "BRIDGE_PROTOCOL_ERROR");
          }
        }
        if (!gotDone) {
          try {
            buf += decoder.decode();
          } catch {
            throw new DoubaoError("Remote bridge emitted invalid UTF-8 bytes", 502, "BRIDGE_PROTOCOL_ERROR");
          }
          const tail = buf.trim();
          if (tail && !tail.startsWith(":") && !tail.startsWith("#")) {
            const ev = parseNdjsonLine(tail, true);
            if (ev.type === "error") throwFrameError(ev);
            if (ev.type === "done") gotDone = true;
            yield ev;
          }
        }
        if (!gotDone) {
          throw new DoubaoError("Remote bridge stream ended before turn completion", 502, "BRIDGE_TRUNCATED");
        }
        outcome = "completed";
      } finally {
        try { await reader.cancel(); } catch { /* ignore */ }
        try { reader.releaseLock(); } catch { /* ignore */ }
      }
    } catch (err) {
      if ((err && err.name === "AbortError") || (err instanceof DoubaoError && err.code === "REQUEST_CANCELLED")) {
        outcome = "canceled";
      }
      throw err;
    } finally {
      link.dispose();
      timing.finish(outcome);
    }
  }

  async close() {
    // Stateless HTTP client
  }
}

/** @param {Response} res */
async function safeJson(res) {
  try { return await res.json(); } catch { return null; }
}

/** @param {Response} res @param {any} body @param {string} fallback */
function bridgeError(res, body, fallback) {
  const retryAfter = Number(res.headers.get("retry-after"));
  return new DoubaoError(
    body?.error?.message || `${fallback} HTTP ${res.status}`,
    res.status,
    body?.error?.code || (res.status === 401 ? "DOUBAO_LOGIN_REQUIRED" : "BRIDGE_ERROR"),
    Number.isFinite(retryAfter) && retryAfter > 0
      ? { retryAfter: Math.ceil(retryAfter) }
      : {},
  );
}
