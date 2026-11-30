# Testing

## Layers

| Layer | Command | Needs `doubao` | Network |
| --- | --- | --- | --- |
| Typecheck | `npm run typecheck` | no | no |
| Unit + fake ACP + bridge + fuzz | `npm test` | no | no |
| V8 coverage | `npm run test:coverage` | no | no |
| Live E2E (local or remote bridge) | `DOUBAO_LIVE=1 npm run test:live` | yes (local or `DOUBAO_BRIDGE_URL`) | yes |

## Offline suites

74 offline unit tests (plus 1 live E2E test gated by `DOUBAO_LIVE=1`, 75 total), verified at **95.52% lines / 87.04% branches / 93.48% functions** V8 coverage across `index.mjs`, `bin/*.mjs`, and `lib/*.mjs` (tested on Node 26 `darwin-arm64` and Node 22 `linux-x64` / `linux-arm64`):

| File | Covers |
| --- | --- |
| `test/tool-protocol.test.mjs` | Monotonic streaming parser across 128 UTF-8 split runs, chunk-invariant fenced / blockquoted-fenced / inline-backtick / indented (`4 spaces` & `space+tab`) code protection, Unicode `İ` & line-boundary stop triggers, generalized closing tags (`</call-tool>`, `</call>`, `</magick_tool_call>`, etc.), XML attribute form (`<tool_call name="..."><arguments>...</arguments>`), `<function_calls>`/`<invoke>` wrapper cleanup, duplicate open collapse & nested-open fence guard, JSON control-char/trailing-comma repair & `64`-level depth cap, consecutive duplicate call capping, `tool_choice` & `parallel_tool_calls: false`, Anthropic `tool_use` & image digests in session keys, PNG/JPEG/GIF/WEBP magic validation, `<interaction_ask>` sanitizing, pre-write image prompt validation & cleanup |
| `test/session-pool.test.mjs` | Real stdio JSON-RPC against a fake `doubao acp serve`: warm session reuse (turn-2 delta + recency anchor without header resend), unknown model/effort 400 validation, ACP config error propagation, dynamic `selectPermissionOutcome` (`reject` / `reject_once` / unadvertised image read `cancelled`), wrong-session notification filtering, `firstEventTimeoutMs` & single-commit terminal state protecting early runaway stop from late stall timers, taint eviction (typos, runaways, built-in denial, `parallel_tool_calls: false` filtering) closing workers before yielding `done`, `stopReason: "max_tokens"` propagation, `close()` active turn cancellation & `503 SERVICE_SHUTTING_DOWN`, concurrency cap & pool eviction |
| `test/acp-runtime.test.mjs` | Split multi-byte UTF-8 `StringDecoder`, per-line 16 MiB limit, already-aborted `AbortSignal`, request timeouts (Node 22 safe), server request replies, signal/exit error mapping, SIGTERM→SIGKILL teardown |
| `test/openai-responses.test.mjs` | `/v1/chat/completions` and Codex `/v1/responses` streaming & non-streaming, empty/whitespace string `input` 400 rejection, alternating `reasoning → text → reasoning` non-duplication, upstream `stopReason: "max_tokens"` → Chat `length` / Responses `incomplete` mapping, Responses mixed assistant text + `function_call` canonical merge & flat `text.format.schema` normalization, premature upstream EOF (`502 UPSTREAM_TRUNCATED`), structured SSE errors (`status`/`type`/`code`/`retry_after`), `defaultEffort` fallback, Anthropic `thinking.budget_tokens` → effort mapping, `TOOL_CHOICE_VIOLATION`, local `thread_title` shortcut, client stream cancellation |
| `test/bridge.test.mjs` | Real loopback `doubao-cli-bridge` HTTP+NDJSON server + `RemoteBridgeBackend` Bearer auth, `429 Retry-After`, slow first-event keep-alive, write backpressure (`drain`), graceful shutdown aborting active turns + `503` rejection, signal shutdown |
| `test/remote-client.test.mjs` | `RemoteBridgeBackend` error/HTTP status & `retryAfter` preservation without double hints, control/response/read-idle timeouts, independent `firstEventTimeoutMs` watchdog unaffected by `: keep-alive` comments, per-line NDJSON byte cap across batched frames, immediate exit on `done`, truncated tail / invalid UTF-8 guards, abort handling |
| `test/plugin.test.mjs` & `test/plugin-contract.test.mjs` | Magpie plugin contract (`config`, `auth` local & remote methods, `provider.models(provider, { auth, signal })`, object-shaped `variants`, `loader.fetch` origin/method/size validation, `Request.signal` & `X-Magpie-Effort` header forwarding) |
| `test/limits-errors-reaper.test.mjs` | Env overrides, error code-first normalization & capacity precedence, UTF-8-safe `BoundedText`, 262,144 code-point prompt cap, cancellable/timed disk guard with abort-listener cleanup, slow/failed `RequestTiming`, caller-isolated single-flight `ModelCatalog`, Linux/macOS reaper helpers |

## Live E2E via Remote Bridge

To run `test/live.test.mjs` from a `linux-arm64` container or workstation without local Doubao credentials:

```bash
# On Doubao CLI host (e.g. linux-x64 server):
DOUBAO_BRIDGE_TOKEN=test-secret node bin/bridge.mjs

# On caller host / container:
DOUBAO_LIVE=1 DOUBAO_BRIDGE_URL=http://127.0.0.1:18421 DOUBAO_BRIDGE_TOKEN=test-secret npm run test:live
```
