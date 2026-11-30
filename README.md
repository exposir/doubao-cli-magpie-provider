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
- **100% client-owned tool execution**: Runs `doubao acp serve` inside an isolated read-only empty directory (`0555`) and denies all built-in tool permissions (except `Read` on the current turn's private temp image directory). Client `tools[]` are bridged via a chunk-invariant, monotonic streaming `<tool_call>` parser that protects fenced, inline-backtick, and indented code blocks across arbitrary chunk splits, recovers from drifted/legacy `<magpie_tool_call>` tags, duplicate open tags, stray closing tags, and control-char JSON glitches, cancels runaway simulated `External tool result` continuations early, taint-evicts anomalous warm sessions to prevent KV-cache poisoning, validates PNG/JPEG/GIF/WEBP image headers before writing to disk, and enforces `tool_choice` and `parallel_tool_calls: false`.
- **True ACP session reuse**: After turn *N* completes, the live ACP session is indexed by the SHA-256 fingerprint of `(model, effort, instructions, tools, toolChoice, parallelToolCalls, responseFormat, canonical messages + image digests + assistantReply)`. Turn *N+1* hits the same warm ACP session across OpenAI Chat, Codex Responses (including mixed assistant text + `function_call` turns), and Anthropic `/v1/messages` tool loops, sending **only the new user / tool-result delta**.
- **Strict model, error & lifecycle guarantees**:
  - Validates requested models/efforts against the live Doubao CLI catalog (returning `400 UNKNOWN_MODEL` / `UNKNOWN_EFFORT` instead of silently falling back), supports `X-Magpie-Effort` and `Request.signal`, and normalizes both Chat and Responses `json_schema` formats.
  - Uses `StringDecoder` for split multi-byte UTF-8, tracks both active and idle ACP workers so `close()` / `SIGTERM` cancels in-flight turns cleanly without waiting for `SIGKILL`, and defers pool checkout until prompt/image admission passes so failed follow-ups never orphan warm workers.
  - Preserves exact `status`, `code`, `type`, and `retry_after` across HTTP, NDJSON, and mid-stream SSE errors, detects premature upstream EOF (`502 UPSTREAM_TRUNCATED`), and enforces connect/response/read-idle timeouts and frame bounds in `RemoteBridgeBackend` (exiting immediately on `done` without waiting for TCP EOF).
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
| `DOUBAO_MAGPIE_MAX_TURN_MS` | `1800000` (30m) | Hard per-turn deadline |
| `DOUBAO_MAGPIE_STALL_MS` | `600000` (10m) | Silence watchdog |
| `DOUBAO_MAGPIE_IDLE_MS` | `300000` (5m) | Idle ACP worker reclamation (`0` disables) |
| `DOUBAO_MAGPIE_MIN_FREE_DISK_MB` | `512` | Minimum free disk space before starting a turn (`0` disables) |

## Known boundaries

- **Client tool calling uses a prompt delimiter protocol**: Doubao CLI `2.38.4` does not expose an API to disable built-in tools and accept arbitrary OpenAI `tools[]` natively. The plugin blocks built-in tools via read-only `cwd` + ACP permission rejection, parses `<tool_call>` blocks monotonically with typo/stray-tag recovery and early runaway cancellation, and evicts tainted warm sessions; very long multi-tool conversations still depend on model compliance.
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
