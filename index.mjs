import { FALLBACK_MODELS } from "./lib/cli.mjs";
import { DoubaoError, errorResponse } from "./lib/errors.mjs";
import { DEFAULT_MAX_CONCURRENT_TURNS } from "./lib/limits.mjs";
import { handleChatCompletions } from "./lib/openai.mjs";
import { RemoteBridgeBackend } from "./lib/remote-client.mjs";
import { handleResponses } from "./lib/responses.mjs";
import { LocalAcpBackend } from "./lib/session-pool.mjs";

export const PROVIDER_ID = "doubao-cli";
export const VIRTUAL_ORIGIN = "https://doubao-cli.magpie.local";
const CHAT_PATH = "/v1/chat/completions";
const RESPONSES_PATH = "/v1/responses";
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;

/**
 * Map live Doubao CLI models into Magpie's provider model descriptor map.
 * Advertises `tool_call: true`, `reasoning: true`, per-model `variants`, and image input.
 * @param {readonly any[]} models
 */
export function buildModelsView(models) {
  const list = Array.isArray(models) && models.length > 0 ? models : FALLBACK_MODELS;
  return Object.fromEntries(list.map((m) => [m.id, {
    id: m.id,
    name: m.name || m.id,
    npm: "@ai-sdk/openai-compatible",
    also: ["@ai-sdk/openai"],
    api: { id: m.id, url: `${VIRTUAL_ORIGIN}/v1`, npm: "@ai-sdk/openai-compatible" },
    ...(m.limit ? { limit: m.limit } : {}),
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    reasoning: true,
    tool_call: true,
    variants: Object.fromEntries(
      (Array.isArray(m.efforts) ? m.efforts : []).map((effort) => [effort, {}]),
    ),
    modalities: { input: ["text", "image"], output: ["text"] },
    capabilities: {
      reasoning: true,
      toolcall: true,
      attachment: true,
      input: { text: true, image: true, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
    },
  }]));
}

/**
 * Parse stored Magpie auth credential into backend mode config.
 * @param {any} auth
 */
export function parseBinding(auth) {
  if (auth?.type === "api" && typeof auth.key === "string" && auth.key.startsWith("{")) {
    try {
      const parsed = JSON.parse(auth.key);
      if (parsed?.mode === "remote" && typeof parsed.baseUrl === "string") {
        return { mode: "remote", baseUrl: parsed.baseUrl, token: String(parsed.token || "") };
      }
    } catch { /* fall through */ }
  }
  if (process.env.DOUBAO_BRIDGE_URL) {
    return {
      mode: "remote",
      baseUrl: process.env.DOUBAO_BRIDGE_URL,
      token: process.env.DOUBAO_BRIDGE_TOKEN || "",
    };
  }
  return { mode: "local" };
}

/**
 * Magpie / OpenCode provider plugin entry for official Doubao CLI (ACP).
 * Supports both local stdio `doubao acp serve` and remote HTTP/NDJSON bridge.
 * @param {any} [input]
 */
export default async function DoubaoCliMagpiePlugin(input = {}) {
  /** @type {Map<string, LocalAcpBackend | RemoteBridgeBackend>} */
  const backends = new Map();

  const option = (key, fallback) => {
    const val = input?.magpie?.option?.(PROVIDER_ID, key);
    return typeof val === "boolean" ? val : fallback;
  };

  /** @param {any} auth */
  const backendFor = (auth) => {
    const binding = parseBinding(auth);
    const cacheKey = binding.mode === "remote" ? `remote:${binding.baseUrl}:${binding.token}` : "local";
    let backend = backends.get(cacheKey);
    if (!backend) {
      backend = binding.mode === "remote"
        ? new RemoteBridgeBackend({ baseUrl: binding.baseUrl, token: binding.token, fetcher: input?.fetcher })
        : (input?.localBackend ?? new LocalAcpBackend());
      backends.set(cacheKey, backend);
    }
    return backend;
  };

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER_ID] ??= {
        name: "Doubao CLI (ACP)",
        npm: "@ai-sdk/openai-compatible",
        api: `${VIRTUAL_ORIGIN}/v1`,
        models: buildModelsView(FALLBACK_MODELS),
      };
    },

    auth: {
      provider: PROVIDER_ID,
      maxConcurrency: DEFAULT_MAX_CONCURRENT_TURNS,
      options: [
        {
          key: "local_title",
          label: "Local thread-title shortcut",
          description: "Answer lightweight Codex thread-title requests locally without consuming an upstream Doubao turn.",
          default: true,
        },
      ],
      methods: [
        {
          type: "api",
          keyless: true,
          label: "Local Doubao CLI (reuse existing `doubao login`)",
          async authorize(_inputs, ctx = /** @type {{ signal?: AbortSignal }} */ ({})) {
            const { signal } = ctx;
            try {
              const backend = backendFor(null);
              const status = await backend.authStatus({ signal });
              if (!status.installed) {
                return { type: "failed", error: status.error || "Doubao CLI is not installed on this host. Use Remote Bridge mode inside linux-arm64 containers." };
              }
              if (!status.loggedIn) {
                return { type: "failed", error: "Doubao CLI is not logged in. Run `doubao login` in terminal, then retry." };
              }
              return {
                type: "success",
                key: JSON.stringify({ mode: "local" }),
                accountId: `doubao-cli-local:${status.uid || "default"}`,
                metadata: { email: `Doubao CLI ${status.version || ""} (local)`.trim(), uid: status.uid || "local" },
              };
            } catch (err) {
              return { type: "failed", error: err instanceof Error ? err.message : String(err) };
            }
          },
        },
        {
          type: "api",
          label: "Remote Doubao CLI Bridge (HTTP + Token)",
          prompts: [
            {
              type: "text",
              key: "baseUrl",
              message: "Bridge URL (e.g. http://host.docker.internal:18421)",
              placeholder: "http://host.docker.internal:18421",
              required: true,
            },
            {
              type: "password",
              key: "token",
              message: "Bridge Bearer Token (leave blank if auth is disabled)",
              placeholder: "optional bearer token",
              required: false,
            },
          ],
          async authorize(inputs = {}, ctx = /** @type {{ signal?: AbortSignal }} */ ({})) {
            const { signal } = ctx;
            const baseUrl = String(inputs.baseUrl || "").trim().replace(/\/+$/, "");
            const token = String(inputs.token || "").trim();
            if (!/^https?:\/\//i.test(baseUrl)) {
              return { type: "failed", error: "Bridge URL must start with http:// or https://" };
            }
            try {
              const remote = new RemoteBridgeBackend({ baseUrl, token, fetcher: input?.fetcher });
              const health = await remote.authStatus({ signal });
              if (!health.ok) {
                return { type: "failed", error: health.error || "Remote bridge Doubao CLI is not logged in." };
              }
              return {
                type: "success",
                key: JSON.stringify({ mode: "remote", baseUrl, token }),
                accountId: `doubao-cli-remote:${baseUrl}`,
                metadata: { email: `Doubao CLI ${health.version || ""} (${new URL(baseUrl).host})`.trim() },
              };
            } catch (err) {
              return { type: "failed", error: err instanceof Error ? err.message : String(err) };
            }
          },
        },
      ],

      async loader(getAuth) {
        const auth = typeof getAuth === "function" ? await getAuth() : undefined;
        const backend = backendFor(auth);
        return {
          baseURL: `${VIRTUAL_ORIGIN}/v1`,
          apiKey: "MAGPIE_DOUBAO_CLI_INTERNAL",
          async fetch(reqInput, init = {}) {
            try {
              const reqUrl = new URL(typeof reqInput === "string" || reqInput instanceof URL ? reqInput.toString() : reqInput.url);
              if (reqUrl.origin !== VIRTUAL_ORIGIN) {
                throw new DoubaoError(`Unsupported origin: ${reqUrl.origin}`, 400, "INVALID_REQUEST");
              }
              if (reqUrl.pathname !== CHAT_PATH && reqUrl.pathname !== RESPONSES_PATH) {
                throw new DoubaoError(`Unsupported endpoint: ${reqUrl.pathname}`, 404, "NOT_FOUND");
              }
              const method = (init.method || (typeof reqInput === "object" && "method" in reqInput ? reqInput.method : "POST")).toUpperCase();
              if (method !== "POST") {
                throw new DoubaoError("Only POST requests are supported.", 405, "METHOD_NOT_ALLOWED");
              }
              const rawBody = init.body ?? (typeof reqInput === "object" && "text" in reqInput ? await reqInput.text() : undefined);
              if (typeof rawBody !== "string" && !(rawBody instanceof Uint8Array)) {
                throw new DoubaoError("Request body must be JSON text.", 400, "INVALID_REQUEST");
              }
              if (Buffer.byteLength(rawBody) > MAX_REQUEST_BYTES) {
                throw new DoubaoError("Request body exceeds 16 MiB limit.", 413, "PAYLOAD_TOO_LARGE");
              }
              let body;
              try {
                body = JSON.parse(typeof rawBody === "string" ? rawBody : new TextDecoder().decode(rawBody));
              } catch {
                throw new DoubaoError("Malformed JSON request body.", 400, "INVALID_JSON");
              }
              const signal = init.signal ?? (typeof reqInput === "object" && reqInput && "signal" in reqInput ? reqInput.signal : undefined);
              const headerEffort = readHeader(init.headers, "x-magpie-effort")
                ?? (typeof reqInput === "object" && reqInput && "headers" in reqInput ? readHeader(reqInput.headers, "x-magpie-effort") : undefined);
              const callOpts = {
                signal,
                localTitle: option("local_title", true),
                defaultEffort: headerEffort,
              };
              return reqUrl.pathname === RESPONSES_PATH
                ? await handleResponses(backend, body, callOpts)
                : await handleChatCompletions(backend, body, callOpts);
            } catch (err) {
              return errorResponse(err);
            }
          },
        };
      },
    },

    provider: {
      id: PROVIDER_ID,
      async models(provider, ctx) {
        try {
          const auth = ctx && typeof ctx === "object" && "auth" in ctx ? ctx.auth : ctx;
          const signal = ctx && typeof ctx === "object" && "signal" in ctx ? ctx.signal : undefined;
          const backend = backendFor(auth);
          const list = await backend.listModels({ signal });
          return list.length > 0 ? buildModelsView(list) : (provider?.models || buildModelsView(FALLBACK_MODELS));
        } catch {
          return provider?.models || buildModelsView(FALLBACK_MODELS);
        }
      },
    },
  };
}

/**
 * Case-insensitive header reader supporting Headers, tuples, and plain objects.
 * @param {any} headers
 * @param {string} name
 */
function readHeader(headers, name) {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  if (typeof headers.get === "function") {
    const val = headers.get(name);
    return typeof val === "string" && val.trim() ? val.trim() : undefined;
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && String(pair[0] || "").toLowerCase() === lower && pair[1]) {
        return String(pair[1]).trim() || undefined;
      }
    }
    return undefined;
  }
  if (typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower && v !== undefined && v !== null) {
        return String(v).trim() || undefined;
      }
    }
  }
  return undefined;
}
