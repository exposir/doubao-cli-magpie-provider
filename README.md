<div align="center">
  <h1>doubao-cli-magpie-provider</h1>
  <p><strong>Official Doubao CLI (ACP) provider plugin for Magpie</strong> — 100% client-owned tool calling, real ACP session reuse, zero runtime dependencies, and dual local/remote bridge backends.</p>
  <p><a href="README.zh-CN.md">简体中文</a> · <a href="docs/TESTING.md">Testing</a></p>
</div>

---

## Why this exists

Existing Magpie Doubao plugins either automate the macOS/Windows desktop GUI via DevTools (1 concurrent request, no Linux/Docker) or scrape unofficial `doubao.com` web cookies (prone to `710022004` captcha cooldowns, forced 1-turn serial execution, and missing CLI catalog models).

`doubao-cli-magpie-provider` connects Magpie directly to the official **`@bytedance/doubao-cli`** over **ACP v1 (`doubao acp serve`)** while keeping **100% of tool execution on the caller side** (Claude Code, Codex, OpenCode, DeepSeek Harness `dsh`, or any OpenAI / Responses client):

- **Official CLI channel**: Uses your `doubao login` session and Doubao CLI's native runtime — no web cookie scraping, no browser automation, no desktop app windows, and up to 4 concurrent turns by default.
- **100% client-owned tool execution**: Runs `doubao acp serve` inside an isolated read-only empty directory (`0555`) and dynamically matches advertised `session/request_permission` options to deny all built-in tool permissions (only allowing `Read` inside the current turn's private temp image directory when advertised). Client `tools[]` are bridged via a chunk-invariant, monotonic streaming `<tool_call>` parser that protects fenced, blockquoted-fenced, inline-backtick, and indented (`4 spaces` / `space+tab`) code regions across arbitrary UTF-8 splits, recovers from drifted closing tags (`</call-tool>`, `</call>`, `</magick_tool_call>`, etc.), legacy `<magpie_tool_call>`, `<function_calls>`/`<invoke>` wrappers, XML attribute syntax (`<tool_call name="..."><arguments>...</arguments>`), duplicate open tags, stray closing tags, and control-char/trailing-comma JSON glitches, caps nesting depth (`64`) to prevent recursive stack overflow, cancels runaway simulated `External tool result` continuations early via single-commit terminal state, taint-evicts anomalous or policy-filtered warm sessions before yielding `done` to prevent KV-cache poisoning, validates PNG/JPEG/GIF/WEBP image headers before writing to disk, and enforces `tool_choice` and `parallel_tool_calls: false`.
- **True ACP session reuse**: After turn *N* completes cleanly, the live ACP session is indexed by the SHA-256 fingerprint of `(model, effort, instructions, tools, toolChoice, parallelToolCalls, responseFormat, canonical messages + image digests + assistantReply)`. Turn *N+1* hits the same warm ACP session across OpenAI Chat, Codex Responses (including mixed assistant text + `function_call` turns), and Anthropic `/v1/messages` tool loops, sending **only the new user / tool-result delta** (plus a 1-line recency protocol anchor on tool-result turns).
- **Strict model, error & lifecycle guarantees**:
  - Validates requested models/efforts against the live Doubao CLI catalog (returning `400 UNKNOWN_MODEL` / `UNKNOWN_EFFORT`), rejects empty/whitespace Responses `input` with `400`, supports `X-Magpie-Effort` and `Request.signal`, normalizes both Chat and Responses `json_schema` formats, resets alternating Responses reasoning blocks cleanly, and maps upstream `stopReason: "max_tokens"` to Chat `finish_reason: "length"` and Responses `status: "incomplete"`.
  - Uses `StringDecoder` for split multi-byte UTF-8, filters ACP notifications by `sessionId`, catches parser errors into single-commit terminal failures (zero unhandled rejections), tracks both active and idle ACP workers so `close()` / `SIGTERM` cancels in-flight turns cleanly, and closes tainted workers before yielding `done`.
  - Preserves exact `status`, `code`, `type`, and `retry_after` across HTTP, NDJSON, and mid-stream SSE errors, detects premature upstream EOF (`502 UPSTREAM_TRUNCATED`) and truncated tool-call-only fragments (`502 UPSTREAM_TRUNCATED_TOOL_CALL`), enforces per-line 16 MiB NDJSON bounds, exposes live per-model convergence & anomaly counters on Bridge `GET /health` alongside structured `[doubao-magpie] alert` logs, and enforces an independent **first semantic event watchdog** (`DOUBAO_MAGPIE_FIRST_EVENT_MS`, default `90s`) in both `LocalAcpBackend` and `RemoteBridgeBackend` so `: keep-alive` heartbeats cannot mask a silent hung upstream.
- **Dual backends (`local` + `remote` HTTP bridge)**:
  - **`local`**: Directly spawns `doubao acp serve` on `darwin-arm64`, `linux-x64`, and `win32-x64`.
  - **`remote`**: Ships `doubao-cli-bridge` (`bin/bridge.mjs`) so **`linux-arm64` Docker containers** (where Doubao CLI has no native binary) or zero-credential workstations can connect over authenticated HTTP + NDJSON using standard `fetch()`.
- **Full OpenAI Chat Completions + Codex Responses API**: Streaming SSE with keep-alive heartbeats, non-streaming JSON, `reasoning_content`, parallel `tool_calls` / `function_call`, multimodal `image_url` vision, and local lightweight `thread_title` handling.
- **Zero runtime dependencies & zero build step**: Pure ESM `.mjs` checked with TypeScript `checkJs`, installable directly by Magpie.

## Architecture

```mermaid
flowchart LR
    A[Claude Code / Codex / OpenCode] -->|OpenAI / Responses API| B[Magpie Gateway]
    B --> C[doubao-cli-magpie-provider]
    C -->|local stdio| D1[doubao acp serve]
    C -->|remote HTTP + Bearer| E[doubao-cli-bridge] --> D2[Remote doubao acp serve]
```

## Quick start

### Option A: Local Doubao CLI (`darwin-arm64` / `linux-x64` / `win32-x64`)

```bash
# 1. Ensure official Doubao CLI is installed and signed in
doubao auth status

# 2. Add this plugin to Magpie
magpie plugin add github:exposir/doubao-cli-magpie-provider
magpie plugin login doubao-cli
```

Pick **"Local Doubao CLI (reuse existing `doubao login`)"** in Magpie.

### Option B: Remote Bridge (for `linux-arm64` Docker or zero-credential hosts)

Doubao CLI `2.38.4` ships native binaries for `linux-x64`, `darwin-arm64`, and `win32-x64` only (no `linux-arm64`). When running Magpie inside an Apple Silicon Linux Docker container (e.g. `magpie-claude`), run the built-in bridge on a host that has `doubao` logged in:

```bash
# On the Doubao CLI host (e.g. linux-x64 server or macOS host):
export DOUBAO_BRIDGE_HOST=127.0.0.1
export DOUBAO_BRIDGE_PORT=18421
export DOUBAO_BRIDGE_TOKEN="replace-with-random-secret"
npx doubao-cli-bridge
# (or from a clone: node bin/bridge.mjs)
```

Forward the port if the bridge runs on a remote server (e.g. `ssh -N -L 18421:127.0.0.1:18421 <host>`), then in Magpie pick **"Remote Doubao CLI Bridge (HTTP + Token)"** and enter:
- Bridge URL: `http://host.docker.internal:18421` (from Docker) or `http://127.0.0.1:18421`
- Bearer Token: your `DOUBAO_BRIDGE_TOKEN`

> **Deployment tip**: When running `doubao-cli-bridge` under `systemd`, prefer a dedicated non-root user that owns only the Doubao CLI login directory and temp space.

### Option C: Exposing models in DeepSeek Harness (`dsh` / Paseo)

Add a `magpie-doubao` provider block pointing to your Magpie gateway (`http://127.0.0.1:3426/v1`) in `~/.dsh/profiles/paseo/cordis.patch.yml` (with a small explicit `retryPolicy` so `dsh` does not stack retries on top of Magpie):

```yaml
magpie-doubao:
  displayName: Doubao CLI · Magpie
  api: openai-completions
  baseURL: http://127.0.0.1:3426/v1
  apiKeyEnv: MAGPIE_API_KEY
  reasoning: max
  compat:
    supportsDeveloperRole: false
    maxTokensField: max_tokens
  models:
    - id: doubao-cli/person-deepseek-v4-1-flash-261017
      name: DeepSeek V4.1 Flash
      contextWindow: 256000
      maxTokens: 65536
      input: [ text, image ]
      reasoningEfforts: { off: , low: low, medium: medium, high: high, xhigh: xhigh, max: max }
    - id: doubao-cli/5
      name: Doubao 2.1 Pro
      contextWindow: 256000
      maxTokens: 65536
      input: [ text, image ]
      reasoningEfforts: { off: , low: low, medium: medium, high: high, max: high }
  retryPolicy:
    mode: normal
    maxRetries: 2
```

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `DOUBAO_CLI_BIN` | `doubao` | Path to Doubao CLI executable (local & bridge) |
| `DOUBAO_BRIDGE_URL` | unset | Default remote bridge URL when no per-account binding is stored |
| `DOUBAO_BRIDGE_TOKEN` | unset | Bearer token for `doubao-cli-bridge` server & client |
| `DOUBAO_BRIDGE_HOST` | `127.0.0.1` | Bind address for `doubao-cli-bridge` |
| `DOUBAO_BRIDGE_PORT` | `18421` | Bind port for `doubao-cli-bridge` |
| `DOUBAO_MAGPIE_MAX_TURNS` | `4` | Max concurrent active turns |
| `DOUBAO_MAGPIE_MAX_TURN_MS` | `1800000` (30m) | Hard per-turn deadline (`0` disables) |
| `DOUBAO_MAGPIE_FIRST_EVENT_MS` | `90000` (90s) | Max wait for first semantic event (`reasoning`/`text`/`done`); heartbeats do not reset it (`0` disables) |
| `DOUBAO_MAGPIE_STALL_MS` | `600000` (10m) | Post-first-event silence watchdog (`0` disables) |
| `DOUBAO_MAGPIE_IDLE_MS` | `300000` (5m) | Idle ACP worker reclamation (`0` disables) |
| `DOUBAO_MAGPIE_MAX_SESSION_TURNS` | `12` | Proactive warm ACP session rotation cap to curb long-horizon drift (`0` disables) |
| `DOUBAO_MAGPIE_MIN_FREE_DISK_MB` | `512` | Minimum free disk space before starting a turn (`0` disables) |

## Practical fit & known boundaries

- **Best fit**: Short-to-medium multi-step tool tasks (roughly ≤15 steps, e.g. `dsh` diagnostics and scoped fixes). In live 60-tool (~11K schema token) benchmarks, `person-glm-5-4`, `doubao-cli/5` (Doubao 2.1 Pro), and `person-deepseek-v4-pro` were the most consistent; `person-deepseek-v4-1-flash` is fast on short turns but degrades more often on very long loops; `person-kimi-k3-1-pro` is not recommended for heavy tool calling.
- **Not a drop-in for 50+ step unattended agents**: Doubao CLI `2.38.4` does not expose native grammar-constrained OpenAI `tools[]` decoding or server-side `stop` sequences. Even with `<tool_call>` recovery, early runaway cancellation, and taint eviction, very long multi-tool loops remain weaker than native function-calling APIs.
- **Upstream cloud SSE transients**: Doubao's cloud backend occasionally returns transient `SSE open failed: HTTP 200` errors that gateway retries can amplify into 50–96s stalls before succeeding or failing (notably affecting long `codex exec` runs).
- **Magpie gateway text-tool fallback on literal examples**: This plugin protects `<tool_call>` inside Markdown code fences verbatim (`tool_calls: []`), but Magpie's own built-in `call_text_*` post-processor still parses literal `<tool_call>{...}</tool_call>` inside fenced Markdown examples.
- **Estimated token usage**: Doubao ACP `2.38.4` does not emit `usage_update` events; `prompt_tokens` / `completion_tokens` are estimated from UTF-8 byte lengths.
- **Doubao CLI platform availability**: Official Doubao CLI `2.38.4` provides `linux-x64`, `darwin-arm64`, and `win32-x64` binaries; `linux-arm64` hosts/containers must use Remote Bridge mode.

## Development & testing

```bash
npm install
npm run typecheck
npm test               # offline unit + fake-ACP + bridge + fuzz tests
npm run test:coverage  # V8 coverage report
npm run test:live      # + live Doubao CLI E2E (local or via DOUBAO_BRIDGE_URL)
```

See [docs/TESTING.md](docs/TESTING.md) for the full test matrix.

## License

[MIT](LICENSE)
