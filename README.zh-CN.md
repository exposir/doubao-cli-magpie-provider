<div align="center">
  <h1>doubao-cli-magpie-provider</h1>
  <p><strong>面向 Magpie 的官方豆包 CLI（ACP）供应商插件</strong>——100% 客户端自主执行工具、真正的 ACP 会话复用、零运行依赖、支持本机直连与远端 HTTP 桥接双后端。</p>
  <p><a href="README.md">English</a> · <a href="docs/TESTING.md">测试说明</a></p>
</div>

---

## 为什么做这个插件

现有 Magpie 豆包插件要么通过 DevTools 点击 macOS/Windows 豆包桌面 App（单路串行、不支持 Linux/Docker），要么靠网页 Cookie 反代 `doubao.com`（易触发 `710022004` 验证码风控、锁死 1 路串行、且缺少 CLI 完整模型目录）。

`doubao-cli-magpie-provider` 直接对接官方 **`@bytedance/doubao-cli`** 的 **ACP v1 协议（`doubao acp serve`）**，同时把**工具执行权 100% 留给调用方客户端**（如本机运行的 Claude Code、Codex、OpenCode）：

- **官方 CLI 通道**：复用 `doubao login` 官方登录态与原生安全栈，不碰网页 Cookie、不拉桌面窗口、默认支持 4 路并发，动态发现账号下全部官方模型（如 `DeepSeek V4.1 Flash`、`GLM 5.4`、`Qwen 4 Max`、`Kimi K3.1 Pro`、`Doubao 2.1 Pro`、`MiMo V2.6` 等）及各自推理档位。
- **100% 客户端自主执行工具**：将 `doubao acp serve` 隔离在只读空目录（`0555`）中运行，通过 ACP 权限拦截拒绝所有内置工具调用（仅在附带图片时放行当前会话私有临时目录的 `Read`）；外部 `tools[]` 通过高区分度 `<magpie_tool_call>` 单调流式状态机解析，显式保护围栏代码、行内反引号与 4 空格缩进代码（绝不误触工具），强制校验 `tool_choice` 与 `parallel_tool_calls: false`，同时清洗偶发泄露的 `<interaction_ask>`。
- **真正生效的 ACP 多轮复用**：每轮正常结束后按 `(model, effort, instructions, tools, toolChoice, parallelToolCalls, responseFormat, 归一化 messages + assistantReply)` 的 SHA-256 缓存热会话；OpenAI Chat、Codex Responses 与 Anthropic `/v1/messages` 多轮工具回环均可精准命中同一 `sessionId`，**只发增量 delta**。
- **严格校验与进程安全**：建会话前按实时模型目录校验 model/effort（未知模型返回 `400 UNKNOWN_MODEL` 而非静默回退）；ACP stdout 使用 `StringDecoder` 防多字节 UTF-8 跨块损坏；客户端取消（`499`）立即终止对应 ACP worker 零残留；`doubao-cli-bridge` 支持 `429 Retry-After`、写背压与首字前心跳保活。
- **双后端（本机 `local` + 远端 `remote` 桥接）**：
  - **`local`**：在 `darwin-arm64` / `linux-x64` / `win32-x64` 上直接拉起 `doubao acp serve`。
  - **`remote`**：内置零依赖 **`doubao-cli-bridge`**（`bin/bridge.mjs`，Bearer Token 鉴权 HTTP+NDJSON），让没有原生二进制的 **`linux-arm64` Docker 容器**（如 Apple Silicon 上的 `magpie-claude`）或不希望保留豆包凭证的宿主机直接调用远端官方 CLI。
- **双接口支持**：完整支持 OpenAI `/v1/chat/completions` 与 Codex `/v1/responses`（流式 SSE 心跳 + 非流式 JSON、`reasoning_content`、并行 `tool_calls`/`function_call`、图片 `image_url` 视觉输入、本地轻量 `thread_title` 快捷响应）。
- **零运行依赖、免构建安装**：纯 ESM `.mjs` + TypeScript `checkJs` 静态类型检查，Magpie 可直接加载。

## 快速接入

### 方式 A：本机直连（`darwin-arm64` / `linux-x64` / `win32-x64`）

```bash
# 1. 确认本机豆包 CLI 已安装并登录
doubao auth status

# 2. 在 Magpie 中安装并启用
magpie plugin add github:exposir/doubao-cli-magpie-provider
magpie plugin login doubao-cli
```

登录方式选择 **“Local Doubao CLI (reuse existing `doubao login`)”** 即可。

### 方式 B：远端桥接（适合 `linux-arm64` Docker 容器或本机免登豆包场景）

官方豆包 CLI `2.38.4` 仅发布 `linux-x64`、`darwin-arm64`、`win32-x64`（无 `linux-arm64`）。若 Magpie 运行在 Apple Silicon 的 Linux Docker 容器中，在已登录 `doubao` 的主机（如 `linux-x64` 服务器或 macOS 宿主机）启动桥接服务：

```bash
export DOUBAO_BRIDGE_HOST=127.0.0.1
export DOUBAO_BRIDGE_PORT=18421
export DOUBAO_BRIDGE_TOKEN="请换成随机强密钥"
node bin/bridge.mjs
```

如桥接跑在远端服务器，先在宿主机做端口转发（`ssh -N -L 18421:127.0.0.1:18421 <远端主机>`），然后在 Magpie 中选择 **“Remote Doubao CLI Bridge (HTTP + Token)”**，填入：
- Bridge URL：`http://host.docker.internal:18421`（Docker 内）或 `http://127.0.0.1:18421`
- Bearer Token：对应的 `DOUBAO_BRIDGE_TOKEN`

## 已知边界

- **外部工具调用基于提示词定界协议**：豆包 CLI `2.38.4` 自身不提供“禁用内置工具并原生接受 OpenAI `tools[]`”接口；插件通过只读空目录 + ACP 拒绝内置工具 + `<magpie_tool_call>` 流式解析器桥接，极长多工具会话仍依赖模型对定界格式的遵从。
- **Token 用量为估算值**：豆包 ACP `2.38.4` 暂不输出 `usage_update`，`prompt_tokens` / `completion_tokens` 按 UTF-8 字节估算。
- **`linux-arm64` 平台限制**：需配合内置 `doubao-cli-bridge` 走远端桥接模式。

## 开发与测试

```bash
npm install
npm run typecheck
npm test               # 离线单测 + 假 ACP stdio + 桥接 + 128 组流式 fuzz
npm run test:coverage  # V8 覆盖率
npm run test:live      # 含真实豆包 CLI 端到端测试（本机或 DOUBAO_BRIDGE_URL）
```

完整测试说明见 [docs/TESTING.md](docs/TESTING.md)。

## 许可证

[MIT](LICENSE)
