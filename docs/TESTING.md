# Testing

## Layers

| Layer | Command | Needs `doubao` | Network |
| --- | --- | --- | --- |
| Typecheck | `npm run typecheck` | no | no |
| Unit + fake ACP + bridge + fuzz | `npm test` | no | no |
| V8 coverage | `npm run test:coverage` | no | no |
| Live E2E (local or remote bridge) | `DOUBAO_LIVE=1 npm run test:live` | yes (local or `DOUBAO_BRIDGE_URL`) | yes |

## Offline suites

| File | Covers |
| --- | --- |
| `test/tool-protocol.test.mjs` | Monotonic streaming parser across 128 UTF-8 split runs, parallel tool calls, JSON-string close-tag protection, code-fence protection, `<interaction_ask>` sanitizing, prefix-hash session reuse keys, pre-write image prompt validation & cleanup |
| `test/session-pool.test.mjs` | Real stdio JSON-RPC against a fake `doubao acp serve`: warm session reuse (turn-2 delta without header resend), built-in `Bash` hard-deny, private image temp dir `Read` allowlist, path-traversal denial, concurrency cap |
| `test/openai-responses.test.mjs` | `/v1/chat/completions` and Codex `/v1/responses` streaming & non-streaming, `reasoning_content`, `tool_calls` / `function_call` / `function_call_output`, local `thread_title` shortcut, early HTTP error mapping & actionable hints |
| `test/bridge.test.mjs` | Real loopback `doubao-cli-bridge` HTTP+NDJSON server + `RemoteBridgeBackend` Bearer auth, model discovery, and streaming turns |
| `test/plugin.test.mjs` | Magpie plugin contract (`config`, `auth` local & remote methods, `provider.models` with `tool_call: true`, `loader.fetch`) |
| `test/limits-errors-reaper.test.mjs` | Env overrides, UTF-8-safe `BoundedText`, 262,144 code-point prompt cap, cancellable/timed disk guard, slow/failed `RequestTiming`, single-flight `ModelCatalog`, reaper helpers |

## Live E2E via Remote Bridge

To run `test/live.test.mjs` from a `linux-arm64` container or workstation without local Doubao credentials:

```bash
# On Doubao CLI host (e.g. linux-x64 server):
DOUBAO_BRIDGE_TOKEN=test-secret node bin/bridge.mjs

# On caller host / container:
DOUBAO_LIVE=1 DOUBAO_BRIDGE_URL=http://127.0.0.1:18421 DOUBAO_BRIDGE_TOKEN=test-secret npm run test:live
```
