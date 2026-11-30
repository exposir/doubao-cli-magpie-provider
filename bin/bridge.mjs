#!/usr/bin/env node
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { DoubaoError, normalizeError } from "../lib/errors.mjs";
import { LocalAcpBackend } from "../lib/session-pool.mjs";

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const DEFAULT_FIRST_EVENT_GRACE_MS = 1_500;
const DEFAULT_HEARTBEAT_MS = 5_000;

/**
 * Constant-time Bearer token check.
 * @param {string | undefined} header
 * @param {string} expected
 */
export function verifyBearer(header, expected) {
  if (!expected) return true;
  const raw = String(header || "");
  if (!raw.startsWith("Bearer ")) return false;
  const got = Buffer.from(raw.slice(7), "utf8");
  const want = Buffer.from(expected, "utf8");
  return got.length === want.length && timingSafeEqual(got, want);
}

/** @param {{ retryAfter?: number }} error */
export function retryHeaders(error) {
  return error.retryAfter ? { "retry-after": String(error.retryAfter) } : {};
}

/**
 * Write one HTTP chunk and wait for drain instead of buffering without bound.
 * @param {import("node:http").ServerResponse} res
 * @param {string} chunk
 */
export async function writeWithBackpressure(res, chunk) {
  if (res.destroyed || res.writableEnded) return false;
  if (res.write(chunk)) return true;
  return await new Promise((resolve) => {
    const cleanup = () => {
      res.removeListener("drain", onDrain);
      res.removeListener("close", onClose);
      res.removeListener("error", onClose);
    };
    const onDrain = () => { cleanup(); resolve(true); };
    const onClose = () => { cleanup(); resolve(false); };
    res.once("drain", onDrain);
    res.once("close", onClose);
    res.once("error", onClose);
  });
}

/**
 * Create a lightweight authenticated HTTP+NDJSON bridge server wrapping LocalAcpBackend.
 * Designed to run on a linux-x64 or darwin-arm64 host with `doubao` logged in,
 * so linux-arm64 Docker containers (e.g. magpie-claude) can use official Doubao CLI.
 *
 * @param {{
 *   host?: string,
 *   port?: number,
 *   token?: string,
 *   backend?: LocalAcpBackend,
 *   firstEventGraceMs?: number,
 *   heartbeatMs?: number,
 * }} [opts]
 */
export function createBridgeServer(opts = {}) {
  const token = opts.token ?? process.env.DOUBAO_BRIDGE_TOKEN ?? "";
  const backend = opts.backend ?? new LocalAcpBackend();
  const firstEventGraceMs = opts.firstEventGraceMs ?? DEFAULT_FIRST_EVENT_GRACE_MS;
  const heartbeatMs = opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  /** @type {Set<AbortController>} */
  const activeRequests = new Set();
  let closing = false;

  const server = createServer(async (req, res) => {
    const sendJson = (status, data, extraHeaders = {}) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...extraHeaders,
      });
      res.end(JSON.stringify(data));
    };

    if (closing) {
      sendJson(503, { error: { code: "SERVICE_SHUTTING_DOWN", message: "Bridge is shutting down." } });
      return;
    }

    if (!verifyBearer(req.headers.authorization, token)) {
      sendJson(401, { error: { code: "DOUBAO_LOGIN_REQUIRED", message: "Invalid or missing bridge Bearer token." } });
      return;
    }

    const abort = new AbortController();
    activeRequests.add(abort);
    res.on("close", () => { if (!res.writableEnded) abort.abort(); });

    try {
      let url;
      try {
        url = new URL(req.url || "/", "http://127.0.0.1");
      } catch {
        throw new DoubaoError("Malformed request URL.", 400, "INVALID_REQUEST");
      }

      if (req.method === "GET" && url.pathname === "/health") {
        const status = await backend.authStatus({ signal: abort.signal });
        const metrics = typeof backend.getMetrics === "function" ? backend.getMetrics() : undefined;
        sendJson(200, { ok: Boolean(status.installed && status.loggedIn), ...status, ...(metrics ? { metrics } : {}) });
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/models") {
        const models = await backend.listModels({ force: url.searchParams.get("force") === "1", signal: abort.signal });
        sendJson(200, { models });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/turn") {
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const gen = backend.streamTurn({ ...body, signal: abort.signal });
        const firstPromise = gen.next();
        let first;
        let heartbeat;
        let closedGen = false;
        try {
          if (firstEventGraceMs <= 0) {
            first = await firstPromise;
          } else {
            let graceTimer;
            try {
              const early = await Promise.race([
                firstPromise.then(
                  (value) => ({ value }),
                  (error) => ({ error }),
                ),
                new Promise((resolve) => {
                  graceTimer = setTimeout(() => resolve({ timeout: true }), firstEventGraceMs);
                  graceTimer.unref?.();
                }),
              ]);
              if (early.error) throw early.error;
              if (!early.timeout) first = early.value;
            } finally {
              if (graceTimer) clearTimeout(graceTimer);
            }
          }
          if (!first) {
            if (!res.destroyed && !res.writableEnded) {
              res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" });
            }
            if (heartbeatMs > 0) {
              let beating = false;
              heartbeat = setInterval(async () => {
                if (beating) return;
                beating = true;
                await writeWithBackpressure(res, ": keep-alive\n");
                beating = false;
              }, heartbeatMs);
              heartbeat.unref?.();
            }
            first = await firstPromise;
          } else if (!res.destroyed && !res.writableEnded) {
            res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" });
          }

          if (!first.done && first.value && !res.writableEnded) {
            if (!await writeWithBackpressure(res, `${JSON.stringify(first.value)}\n`)) return;
          }
          for await (const ev of gen) {
            if (await writeWithBackpressure(res, `${JSON.stringify(ev)}\n`) === false) break;
          }
          closedGen = true;
          if (!res.writableEnded) res.end();
        } finally {
          if (heartbeat) clearInterval(heartbeat);
          if (!closedGen) {
            abort.abort();
            try { await gen.return(); } catch { /* ignore */ }
          }
        }
        return;
      }

      sendJson(404, { error: { code: "NOT_FOUND", message: `Unknown bridge route: ${req.method} ${url.pathname}` } });
    } catch (err) {
      const norm = normalizeError(err);
      if (!res.headersSent) {
        sendJson(
          norm.status === 499 ? 499 : norm.status,
          { error: { code: norm.code, message: norm.message } },
          retryHeaders(norm),
        );
      } else if (!res.writableEnded) {
        await writeWithBackpressure(res, `${JSON.stringify({ type: "error", error: norm })}\n`);
        res.end();
      }
    } finally {
      activeRequests.delete(abort);
    }
  });
  server.headersTimeout = 30_000;
  server.requestTimeout = 0;
  server.keepAliveTimeout = 60_000;

  return {
    server,
    backend,
    /** @param {number} [port] @param {string} [host] */
    async listen(port = opts.port ?? Number(process.env.DOUBAO_BRIDGE_PORT || 18421), host = opts.host ?? process.env.DOUBAO_BRIDGE_HOST ?? "127.0.0.1") {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => resolve(undefined));
      });
      const addr = server.address();
      return typeof addr === "object" && addr ? addr : { address: host, port };
    },
    async close() {
      closing = true;
      for (const ctrl of activeRequests) ctrl.abort();
      activeRequests.clear();
      const closeServer = new Promise((resolve) => server.close(() => resolve(undefined)));
      server.closeIdleConnections?.();
      await backend.close();
      server.closeAllConnections?.();
      await closeServer;
    },
  };
}

/**
 * @param {import("node:http").IncomingMessage} req
 * @param {number} maxBytes
 */
async function readJsonBody(req, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new DoubaoError("Request body exceeds 16 MiB limit.", 413, "PAYLOAD_TOO_LARGE");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try { return JSON.parse(text); } catch { throw new DoubaoError("Invalid JSON request body.", 400, "INVALID_JSON"); }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const bridge = createBridgeServer();
  const addr = await bridge.listen();
  console.log(`[doubao-cli-bridge] listening on http://${addr.address}:${addr.port}`);
  const shutdown = async () => {
    await bridge.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
