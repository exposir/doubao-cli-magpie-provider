# Testing

## Layers

| Layer | Command | Needs `doubao` | Network |
| --- | --- | --- | --- |
| Typecheck | `npm run typecheck` | no | no |
| Unit + fake ACP + bridge + fuzz | `npm test` | no | no |
| V8 coverage | `npm run test:coverage` | no | no |
| Live E2E (local or remote bridge) | `DOUBAO_LIVE=1 npm run test:live` | yes (local or `DOUBAO_BRIDGE_URL`) | yes |

## Offline suites

62 offline unit tests (plus 1 live E2E test gated by `DOUBAO_LIVE=1`), verified at **96.39% lines / 85.48% branches / 94.22% functions** V8 coverage across `index.mjs`, `bin/*.mjs`, and `lib/*.mjs`:

| File | Covers |
| --- | --- |
| `test/tool-protocol.test.mjs` | Monotonic streaming parser across 128 UTF-8 split runs, inline/indented/fenced code protection, fenced JSON & strict object argument validation, `tool_choice` & `parallel_tool_calls: false` enforcement, Anthropic `tool_use` canonical session keys, `<interaction_ask>` sanitizing, pre-write image prompt validation & cleanup |
| `test/session-pool.test.mjs` | Real stdio JSON-RPC against a fake `doubao acp serve`: warm session reuse (turn-2 delta without header resend), unknown model 400 validation, ACP config error propagation, built-in `Bash` hard-deny, private image temp dir `Read` allowlist, immediate abort teardown, completion-boundary abort safety, concurrency cap & pool eviction |
| `test/acp-runtime.test.mjs` | Split multi-byte UTF-8 `StringDecoder`, 16 MiB line limit, already-aborted `AbortSignal`, request timeouts, server request replies, signal/exit error mapping, SIGTERM→SIGKILL teardown |
| `test/openai-responses.test.mjs` | `/v1/chat/completions` and Codex `/v1/responses` streaming & non-streaming, Anthropic `thinking.budget_tokens` → effort mapping, `reasoning_content`, `tool_calls` / `function_call` / `function_call_output`, `TOOL_CHOICE_VIOLATION`, local `thread_title` shortcut, client stream cancellation |
| `test/bridge.test.mjs` | Real loopback `doubao-cli-bridge` HTTP+NDJSON server + `RemoteBridgeBackend` Bearer auth, `429 Retry-After`, slow first-event keep-alive, write backpressure (`drain`), signal shutdown |
| `test/remote-client.test.mjs` | `RemoteBridgeBackend` error/HTTP status propagation, truncated stream detection, NDJSON keep-alive handling, abort handling |
| `test/plugin.test.mjs` & `test/plugin-contract.test.mjs` | Magpie plugin contract (`config`, `auth` local & remote methods, `provider.models(provider, { auth, signal })`, object-shaped `variants`, `loader.fetch` origin/method/size validation) |
| `test/limits-errors-reaper.test.mjs` | Env overrides, UTF-8-safe `BoundedText`, 262,144 code-point prompt cap, cancellable/timed disk guard, slow/failed `RequestTiming`, single-flight `ModelCatalog`, Linux/macOS reaper helpers |

## Live E2E via Remote Bridge

To run `test/live.test.mjs` from a `linux-arm64` container or workstation without local Doubao credentials:

```bash
# On Doubao CLI host (e.g. linux-x64 server):
DOUBAO_BRIDGE_TOKEN=test-secret node bin/bridge.mjs

# On caller host / container:
DOUBAO_LIVE=1 DOUBAO_BRIDGE_URL=http://127.0.0.1:18421 DOUBAO_BRIDGE_TOKEN=test-secret npm run test:live
```
