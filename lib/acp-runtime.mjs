import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { DoubaoError, normalizeError, summarizeStderr } from "./errors.mjs";
import { BoundedText, MAX_STDERR_BYTES } from "./limits.mjs";
import { MARKER_ENV, signalProcessGroup } from "./reaper.mjs";

const MAX_LINE_BYTES = 16 * 1024 * 1024;
const KILL_GRACE_MS = 3_000;

/**
 * Bidirectional NDJSON JSON-RPC 2.0 runtime over stdio to `doubao acp serve`.
 * Runs the child in its own POSIX process group so teardown leaves zero orphans.
 */
export class AcpRuntime {
  /**
   * @param {{
   *   command: string,
   *   args: string[],
   *   cwd: string,
   *   env?: Record<string, string>,
   *   onNotification?: (method: string, params: any) => void,
   *   onServerRequest?: (method: string, params: any) => Promise<any> | any,
   *   onExit?: (error: DoubaoError) => void,
   * }} opts
   */
  constructor(opts) {
    this.opts = opts;
    this.nextId = 1;
    this.closed = false;
    this.stderr = new BoundedText(MAX_STDERR_BYTES);
    /** @type {Map<number, { resolve: (v: any) => void, reject: (e: any) => void, timer?: NodeJS.Timeout }>} */
    this.pending = new Map();
    /** @type {import("node:child_process").ChildProcess | null} */
    this.child = null;
    this.buffer = "";
    this.lineBytes = 0;
    this.stdoutDecoder = new StringDecoder("utf8");
    this.stderrDecoder = new StringDecoder("utf8");
  }

  start() {
    if (this.child) return;
    const child = spawn(this.opts.command, this.opts.args, {
      cwd: this.opts.cwd,
      env: { ...process.env, ...(this.opts.env || {}), [MARKER_ENV]: String(process.pid) },
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    this.child = child;
    this.pid = child.pid;

    child.stderr?.on("data", (chunk) => {
      this.stderr.append(this.stderrDecoder.write(chunk));
    });

    child.stdout?.on("data", (chunk) => {
      this.handleStdout(chunk);
    });

    child.on("error", (err) => {
      const e = /** @type {any} */ (err);
      const code = e?.code === "ENOENT" ? "CLI_NOT_FOUND" : "ACP_RUNTIME_EXIT";
      const status = code === "CLI_NOT_FOUND" ? 503 : 502;
      this.failAll(new DoubaoError(e?.message || "Failed to spawn Doubao ACP runtime", status, code));
    });

    child.on("exit", (code, signal) => {
      if (this.closed) return;
      const tail = summarizeStderr(this.stderr.toString());
      const reason = signal
        ? `Doubao ACP exited on signal ${signal}`
        : `Doubao ACP exited with code ${code}`;
      const errCode = code === 4 ? "DOUBAO_LOGIN_REQUIRED" : signal ? `SIGNAL_${signal}` : "ACP_RUNTIME_EXIT";
      const status = code === 4 ? 401 : 502;
      const msg = tail ? `${reason}\n${tail}` : reason;
      this.failAll(new DoubaoError(msg, status, errCode));
    });
  }

  /** @param {Buffer} chunk */
  handleStdout(chunk) {
    this.buffer += this.stdoutDecoder.write(chunk);
    let nl;
    while ((nl = this.buffer.indexOf("\n")) !== -1) {
      const lineStr = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (Buffer.byteLength(lineStr, "utf8") > MAX_LINE_BYTES) {
        this.failAll(new DoubaoError("Doubao ACP exceeded 16 MiB NDJSON line limit", 502, "STREAM_LINE_TOO_LARGE"));
        void this.close();
        return;
      }
      const raw = lineStr.trim();
      if (!raw || !raw.startsWith("{")) continue;
      let msg;
      try { msg = JSON.parse(raw); } catch { continue; }
      this.dispatch(msg);
    }
    this.lineBytes = Buffer.byteLength(this.buffer, "utf8");
    if (this.lineBytes > MAX_LINE_BYTES) {
      this.failAll(new DoubaoError("Doubao ACP exceeded 16 MiB NDJSON line limit", 502, "STREAM_LINE_TOO_LARGE"));
      void this.close();
    }
  }

  /** @param {any} msg */
  dispatch(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.id !== undefined && msg.method === undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error) {
        const norm = normalizeError(msg.error);
        entry.reject(new DoubaoError(norm.message, norm.status, norm.code));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    if (typeof msg.method === "string" && msg.id !== undefined) {
      Promise.resolve()
        .then(() => this.opts.onServerRequest?.(msg.method, msg.params))
        .then(
          (result) => this.write({ jsonrpc: "2.0", id: msg.id, result: result ?? {} }),
          (err) => this.write({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
          }),
        );
      return;
    }
    if (typeof msg.method === "string") {
      try { this.opts.onNotification?.(msg.method, msg.params); } catch { /* ignore */ }
    }
  }

  /** @param {object} msg */
  write(msg) {
    if (this.closed || !this.child?.stdin?.writable) return;
    try {
      this.child.stdin.write(`${JSON.stringify(msg)}\n`);
    } catch {
      // Pipe closing
    }
  }

  /**
   * Send a JSON-RPC request with optional timeout and AbortSignal.
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [opts]
   */
  request(method, params, opts = {}) {
    if (this.closed) {
      return Promise.reject(new DoubaoError("Doubao ACP runtime is closed", 502, "ACP_RUNTIME_EXIT"));
    }
    if (opts.signal?.aborted) {
      return Promise.reject(new DoubaoError(`ACP request ${method} cancelled`, 499, "REQUEST_CANCELLED"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      /** @type {boolean} */
      let active = true;
      /** @type {{ resolve: (v: any) => void, reject: (e: any) => void, timer?: NodeJS.Timeout }} */
      const entry = { resolve: () => {}, reject: () => {} };
      const cleanupAbort = () => {
        opts.signal?.removeEventListener("abort", onAbort);
      };
      const settle = (action, value) => {
        if (!active) return;
        active = false;
        cleanupAbort();
        action(value);
      };
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        if (entry.timer) clearTimeout(entry.timer);
        settle(reject, new DoubaoError(`ACP request ${method} cancelled`, 499, "REQUEST_CANCELLED"));
      };
      entry.resolve = (value) => settle(resolve, value);
      entry.reject = (error) => settle(reject, error);
      if (opts.timeoutMs && opts.timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          settle(reject, new DoubaoError(`ACP request ${method} timed out after ${opts.timeoutMs} ms`, 504, "ACP_REQUEST_TIMEOUT"));
        }, opts.timeoutMs);
      }
      this.pending.set(id, entry);
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  /**
   * Send a JSON-RPC notification (no response expected).
   * @param {string} method
   * @param {Record<string, unknown>} params
   */
  notify(method, params) {
    this.write({ jsonrpc: "2.0", method, params });
  }

  /**
   * Request graceful ACP turn cancellation and force-kill runtime if it hangs.
   * @param {string} sessionId
   * @param {Promise<unknown>} turnPromise
   */
  async cancelTurn(sessionId, turnPromise) {
    this.notify("session/cancel", { sessionId });
    void turnPromise.catch(() => {});
    await this.close();
  }

  /** @param {DoubaoError} error */
  failAll(error) {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
    this.opts.onExit?.(error);
  }

  async close() {
    if (this.closed && !this.child) return;
    this.closed = true;
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new DoubaoError("Doubao ACP runtime closed", 499, "REQUEST_CANCELLED"));
    }
    this.pending.clear();
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    try { child.stdin?.end(); } catch { /* ignore */ }
    signalProcessGroup(child.pid, "SIGTERM");
    await Promise.race([
      new Promise((resolve) => child.once("exit", resolve)),
      new Promise((resolve) => {
        const t = setTimeout(() => {
          signalProcessGroup(child.pid, "SIGKILL");
          resolve(undefined);
        }, KILL_GRACE_MS);
        t.unref?.();
      }),
    ]);
  }
}
