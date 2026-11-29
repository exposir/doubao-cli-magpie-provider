import { DoubaoError, normalizeError } from "./errors.mjs";
import { RequestTiming } from "./limits.mjs";

/**
 * Remote HTTP+SSE client implementing the exact same Backend interface as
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
   * }} opts
   */
  constructor(opts) {
    this.baseUrl = String(opts.baseUrl || "").replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(this.baseUrl)) {
      throw new DoubaoError("Remote bridge URL must start with http:// or https://", 400, "INVALID_BRIDGE_URL");
    }
    this.token = String(opts.token || "");
    this.fetcher = opts.fetcher ?? fetch;
  }

  headers(extra = {}) {
    return {
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      ...extra,
    };
  }

  /** @param {{ signal?: AbortSignal }} [opts] */
  async authStatus(opts = {}) {
    const res = await this.fetcher(`${this.baseUrl}/health`, {
      method: "GET",
      headers: this.headers(),
      signal: opts.signal,
    });
    if (!res.ok) {
      const body = await safeJson(res);
      throw bridgeError(res, body, "Bridge health check failed");
    }
    try {
      return await res.json();
    } catch {
      throw new DoubaoError("Bridge health check returned invalid JSON", 502, "BRIDGE_PROTOCOL_ERROR");
    }
  }

  /** @param {{ force?: boolean, signal?: AbortSignal }} [opts] */
  async listModels(opts = {}) {
    const qs = opts.force ? "?force=1" : "";
    const res = await this.fetcher(`${this.baseUrl}/v1/models${qs}`, {
      method: "GET",
      headers: this.headers(),
      signal: opts.signal,
    });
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
    try {
      timing.phase("wait_text");
      const res = await this.fetcher(`${this.baseUrl}/v1/turn`, {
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
        signal: req.signal,
      });

      if (!res.ok) {
        const body = await safeJson(res);
        throw bridgeError(res, body, "Remote bridge returned");
      }
      if (!res.body) {
        throw new DoubaoError("Remote bridge returned an empty response body", 502, "BRIDGE_ERROR");
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let gotDone = false;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line || line.startsWith(":") || line.startsWith("#")) continue;
            const ev = JSON.parse(line);
            if (ev.type === "error") {
              const norm = normalizeError(ev.error || ev);
              throw new DoubaoError(norm.message, norm.status, norm.code);
            }
            if (ev.type === "text") timing.firstText();
            if (ev.type === "done") gotDone = true;
            yield ev;
          }
        }
        buf += decoder.decode();
        const tail = buf.trim();
        if (tail && !tail.startsWith(":") && !tail.startsWith("#")) {
          const ev = JSON.parse(tail);
          if (ev.type === "error") {
            const norm = normalizeError(ev.error || ev);
            throw new DoubaoError(norm.message, norm.status, norm.code);
          }
          if (ev.type === "done") gotDone = true;
          yield ev;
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
      if (err && err.name === "AbortError") outcome = "canceled";
      throw err;
    } finally {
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
