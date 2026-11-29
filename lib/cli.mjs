import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DoubaoError, summarizeStderr } from "./errors.mjs";
import { MARKER_ENV } from "./reaper.mjs";

const execFileAsync = promisify(execFile);
const CATALOG_TTL_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 20_000;

export const FALLBACK_MODELS = Object.freeze([
  { id: "person-deepseek-v4-1-flash-261017", name: "DeepSeek V4.1 Flash", isDefault: true, efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "max" },
  { id: "person-glm-5-4", name: "GLM 5.4", isDefault: false, efforts: ["low", "high", "max"], defaultEffort: "max" },
  { id: "person-qwen4-max", name: "Qwen 4 Max", isDefault: false, efforts: ["low", "high", "xhigh"], defaultEffort: "high" },
  { id: "person-kimi-k3-1-pro-261111", name: "Kimi K3.1 Pro", isDefault: false, efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "max" },
  { id: "5", name: "Doubao 2.1 Pro", isDefault: false, efforts: ["low", "medium", "high"], defaultEffort: "high" },
  { id: "seed-lite-7b", name: "豆包 2.1 Lite", isDefault: false, efforts: ["low", "medium", "high"], defaultEffort: "medium" },
]);

/**
 * Extract the last valid JSON protocol line from CLI stdout (ignoring `[cli-chat]` log lines).
 * @param {string} stdout
 */
export function parseLastProtocolLine(stdout) {
  const lines = String(stdout || "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      return JSON.parse(line);
    } catch {
      // Keep scanning upward
    }
  }
  return undefined;
}

/**
 * Normalize raw `doubao model list --output-format json` payload into a clean array.
 * @param {unknown} payload
 */
export function mapModelList(payload) {
  const rec = payload && typeof payload === "object" ? /** @type {Record<string, any>} */ (payload) : undefined;
  const raw = Array.isArray(rec?.result?.models)
    ? rec.result.models
    : Array.isArray(rec?.models)
      ? rec.models
      : [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const efforts = Array.isArray(item.efforts)
      ? item.efforts.filter((e) => typeof e === "string" && e.length > 0)
      : [];
    const limit = item.limit && typeof item.limit === "object"
      ? Object.fromEntries(
          ["context", "output"]
            .filter((key) => Number.isInteger(item.limit[key]) && item.limit[key] > 0)
            .map((key) => [key, item.limit[key]]),
        )
      : undefined;
    out.push({
      id,
      name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : id,
      isDefault: Boolean(item.is_default ?? item.isDefault),
      efforts,
      defaultEffort: typeof item.default_effort === "string" ? item.default_effort : (efforts[0] || undefined),
      ...(limit && Object.keys(limit).length ? { limit } : {}),
    });
  }
  return out;
}

/**
 * Resolve Doubao CLI launch command and base args.
 * @param {{ command?: string, args?: string[], env?: Record<string, string> }} [opts]
 */
export function resolveCliLaunch(opts = {}) {
  const command = opts.command || process.env.DOUBAO_CLI_BIN || "doubao";
  const args = Array.isArray(opts.args) ? [...opts.args] : [];
  const env = { ...process.env, ...(opts.env || {}), [MARKER_ENV]: String(process.pid) };
  return { command, args, env };
}

/**
 * Run a short-lived Doubao CLI probe command.
 * @param {ReturnType<typeof resolveCliLaunch>} launch
 * @param {string[]} extraArgs
 * @param {{ timeoutMs?: number, signal?: AbortSignal }} [opts]
 */
async function runCliProbe(launch, extraArgs, opts = {}) {
  try {
    return await execFileAsync(launch.command, [...launch.args, ...extraArgs], {
      env: launch.env,
      timeout: opts.timeoutMs ?? PROBE_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      signal: opts.signal,
    });
  } catch (err) {
    const e = /** @type {any} */ (err);
    const detail = summarizeStderr(e?.stderr || e?.stdout || e?.message || "");
    if (e?.code === "ENOENT") {
      throw new DoubaoError(
        `Doubao CLI binary "${launch.command}" not found. Install @bytedance/doubao-cli or configure remote bridge mode.`,
        503,
        "CLI_NOT_FOUND",
      );
    }
    if (e?.code === 4 || /login_required|未登录/i.test(detail)) {
      throw new DoubaoError(detail || "Doubao CLI is not logged in.", 401, "DOUBAO_LOGIN_REQUIRED");
    }
    throw new DoubaoError(detail || `Doubao CLI probe failed (${extraArgs.join(" ")})`, 502, "CLI_PROBE_FAILED");
  }
}

/**
 * Inspect CLI installation version and auth status.
 * @param {ReturnType<typeof resolveCliLaunch>} launch
 * @param {{ signal?: AbortSignal }} [opts]
 */
export async function inspectCli(launch, opts = {}) {
  let version = "";
  try {
    const res = await runCliProbe(launch, ["--version"], { timeoutMs: 10_000, signal: opts.signal });
    const m = /(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/.exec(`${res.stdout}\n${res.stderr}`);
    version = m ? m[1] : String(res.stdout || "").trim();
  } catch (err) {
    if (err instanceof DoubaoError && err.code === "CLI_NOT_FOUND") {
      return { installed: false, loggedIn: false, version: "", error: err.message };
    }
    throw err;
  }

  try {
    const auth = await runCliProbe(launch, ["auth", "status"], { timeoutMs: 15_000, signal: opts.signal });
    const text = `${auth.stdout}\n${auth.stderr}`.trim();
    const uidMatch = /uid[:：\s]+([a-zA-Z0-9_-]+)/i.exec(text);
    return {
      installed: true,
      loggedIn: true,
      version,
      uid: uidMatch ? uidMatch[1] : undefined,
      detail: text.slice(0, 300),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { installed: true, loggedIn: false, version, error: msg };
  }
}

/**
 * Single-flight, 5-minute TTL model catalog cache. Empty probes are never cached.
 */
export class ModelCatalog {
  /**
   * @param {ReturnType<typeof resolveCliLaunch>} launch
   * @param {{ ttlMs?: number, now?: () => number, fetcher?: (signal?: AbortSignal) => Promise<any[]> }} [opts]
   */
  constructor(launch, opts = {}) {
    this.launch = launch;
    this.ttlMs = opts.ttlMs ?? CATALOG_TTL_MS;
    this.now = opts.now ?? (() => Date.now());
    this.fetcher = opts.fetcher;
    /** @type {any[] | null} */
    this.cached = null;
    this.cachedAt = 0;
    /** @type {Promise<any[]> | null} */
    this.inFlight = null;
  }

  /** @param {{ force?: boolean, signal?: AbortSignal }} [opts] */
  async list(opts = {}) {
    if (opts.signal?.aborted) {
      throw new DoubaoError("Model catalog lookup cancelled by client.", 499, "REQUEST_CANCELLED");
    }
    if (!opts.force && this.cached && this.now() - this.cachedAt < this.ttlMs) {
      return this.cached;
    }
    if (!this.inFlight) {
      // Decouple shared single-flight refresh from any single caller's AbortSignal
      // so one cancelled request never poisons concurrent callers with fallback data.
      this.inFlight = this.refresh().finally(() => { this.inFlight = null; });
    }
    if (!opts.signal) return this.inFlight;
    let onAbort;
    try {
      return await Promise.race([
        this.inFlight,
        new Promise((_, reject) => {
          onAbort = () => reject(new DoubaoError("Model catalog lookup cancelled by client.", 499, "REQUEST_CANCELLED"));
          opts.signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) opts.signal.removeEventListener("abort", onAbort);
    }
  }

  /** @param {AbortSignal} [signal] */
  async refresh(signal) {
    try {
      const models = this.fetcher
        ? await this.fetcher(signal)
        : await this.probeCli(signal);
      if (models.length > 0) {
        this.cached = models;
        this.cachedAt = this.now();
        return models;
      }
      return this.cached ?? [...FALLBACK_MODELS];
    } catch {
      return this.cached ?? [...FALLBACK_MODELS];
    }
  }

  /** @param {AbortSignal} [signal] */
  async probeCli(signal) {
    const { stdout } = await runCliProbe(this.launch, ["model", "list", "--output-format", "json"], { signal });
    const parsed = parseLastProtocolLine(stdout);
    return mapModelList(parsed);
  }
}
