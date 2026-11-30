import { randomUUID } from "node:crypto";
import { DoubaoError, errorResponse, errorTypeForStatus, normalizeError } from "./errors.mjs";
import { enforceToolPolicy } from "./tool-protocol.mjs";

const EFFORT_BY_NUMBER = { 3: "low", 4: "medium", 5: "high", 6: "xhigh", 7: "max", 8: "auto" };
const SSE_HEARTBEAT_MS = 5_000;
const encoder = new TextEncoder();

/** @param {unknown} raw */
export function normalizeEffort(raw) {
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (typeof raw === "number" && EFFORT_BY_NUMBER[raw]) return EFFORT_BY_NUMBER[raw];
  return undefined;
}

/** @param {unknown} thinking */
export function effortFromThinking(thinking) {
  if (!thinking || typeof thinking !== "object") return undefined;
  const value = /** @type {any} */ (thinking);
  const explicit = normalizeEffort(value.effort ?? value.level);
  if (explicit) return explicit;
  if (value.type === "disabled") return undefined;
  const budget = Number(value.budget_tokens);
  if (!Number.isFinite(budget) || budget <= 0) {
    return value.type === "enabled" ? "high" : undefined;
  }
  if (budget <= 1_024) return "low";
  if (budget <= 4_096) return "medium";
  if (budget <= 16_384) return "high";
  if (budget <= 65_536) return "xhigh";
  return "max";
}

/**
 * Rough token estimate (Doubao ACP 2.38.4 does not emit `usage_update`).
 * @param {string} text
 */
export function estimateTokens(text) {
  if (!text) return 0;
  return Math.max(1, Math.ceil(Buffer.byteLength(text, "utf8") / 3.5));
}

/**
 * Detect Codex/IDE lightweight thread-title generation requests and answer them
 * locally so they don't burn an upstream Doubao session.
 * @param {any} body
 */
export function maybeLocalTitle(body) {
  if (!body || !Array.isArray(body.messages) || (Array.isArray(body.tools) && body.tools.length > 0)) {
    return null;
  }
  const sysText = body.messages
    .filter((m) => m?.role === "system" || m?.role === "developer")
    .map((m) => (typeof m.content === "string" ? m.content : ""))
    .join("\n");
  if (!/generate a concise title|short title for (?:this|the) (?:conversation|thread)|thread_title/i.test(sysText)) {
    return null;
  }
  const lastUser = [...body.messages].reverse().find((m) => m?.role === "user");
  const raw = typeof lastUser?.content === "string"
    ? lastUser.content
    : Array.isArray(lastUser?.content)
      ? lastUser.content.map((p) => (typeof p?.text === "string" ? p.text : "")).join(" ")
      : "";
  const cleaned = raw.replace(/\s+/g, " ").trim().slice(0, 48) || "New conversation";
  return cleaned;
}

/**
 * Handle an OpenAI `/v1/chat/completions` request (streaming SSE or JSON).
 * @param {{ streamTurn: (req: any) => AsyncGenerator<any, void, unknown> }} backend
 * @param {any} body
 * @param {{ signal?: AbortSignal, localTitle?: boolean, defaultEffort?: string }} [opts]
 */
export async function handleChatCompletions(backend, body, opts = {}) {
  if (!body || typeof body !== "object") {
    return errorResponse(new DoubaoError("Request body must be a JSON object.", 400, "INVALID_REQUEST"));
  }
  const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : "";
  if (!model) {
    return errorResponse(new DoubaoError("Missing required field: model.", 400, "INVALID_REQUEST"));
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return errorResponse(new DoubaoError("Missing required field: messages.", 400, "INVALID_REQUEST"));
  }

  const id = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);
  const stream = body.stream === true;
  const includeUsage = body.stream_options?.include_usage !== false;

  if (opts.localTitle !== false) {
    const title = maybeLocalTitle(body);
    if (title) {
      const usage = { prompt_tokens: 16, completion_tokens: estimateTokens(title), total_tokens: 16 + estimateTokens(title) };
      if (!stream) {
        return Response.json({
          id,
          object: "chat.completion",
          created,
          model,
          choices: [{ index: 0, message: { role: "assistant", content: title }, finish_reason: "stop" }],
          usage,
        });
      }
      const chunks = [
        sseChunk(id, created, model, { role: "assistant", content: title }, null),
        sseChunk(id, created, model, {}, "stop", includeUsage ? usage : undefined),
        "data: [DONE]\n\n",
      ].join("");
      return new Response(chunks, {
        headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" },
      });
    }
  }

  const promptChars = JSON.stringify(body.messages).length + (body.tools ? JSON.stringify(body.tools).length : 0);
  const effort = normalizeEffort(
    body.reasoning_effort
      ?? body.reasoning?.effort
      ?? effortFromThinking(body.thinking)
      ?? opts.defaultEffort,
  );
  const turnReq = {
    model,
    effort,
    messages: body.messages,
    tools: body.tools,
    toolChoice: body.tool_choice,
    parallelToolCalls: body.parallel_tool_calls,
    responseFormat: body.response_format,
    signal: opts.signal,
  };

  if (!stream) {
    let content = "";
    let reasoning = "";
    let toolCalls = [];
    let stopReason = "end_turn";
    let gotDone = false;
    for await (const ev of backend.streamTurn(turnReq)) {
      if (ev.type === "done") {
        gotDone = true;
        content = ev.content || "";
        reasoning = ev.reasoning || "";
        toolCalls = Array.isArray(ev.toolCalls) ? ev.toolCalls : [];
        stopReason = ev.stopReason || "end_turn";
      }
    }
    if (!gotDone) {
      throw new DoubaoError("Upstream turn ended before completion.", 502, "UPSTREAM_TRUNCATED");
    }
    const promptTokens = Math.max(1, Math.ceil(promptChars / 3.5));
    const completionTokens = estimateTokens(content + reasoning + JSON.stringify(toolCalls));
    /** @type {Record<string, any>} */
    const message = { role: "assistant", content: content || (toolCalls.length ? null : "") };
    if (reasoning) message.reasoning_content = reasoning;
    const enforcedCalls = enforceToolPolicy({
      toolCalls,
      toolChoice: body.tool_choice,
      parallelToolCalls: body.parallel_tool_calls,
    });
    if (enforcedCalls.length > 0) {
      message.content = content || null;
      message.tool_calls = enforcedCalls;
    } else {
      delete message.tool_calls;
    }
    const finishReason = enforcedCalls.length > 0
      ? "tool_calls"
      : stopReason === "max_tokens"
        ? "length"
        : "stop";
    return Response.json({
      id,
      object: "chat.completion",
      created,
      model,
      choices: [{ index: 0, message, finish_reason: finishReason }],
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
    });
  }

  // Streaming SSE
  const abortController = new AbortController();
  const combinedSignal = opts.signal ? AbortSignal.any([opts.signal, abortController.signal]) : abortController.signal;
  const gen = backend.streamTurn({ ...turnReq, signal: combinedSignal });

  // Pull first event before opening 200 SSE so early admission/401/400/429 errors return proper HTTP status!
  let first;
  try {
    first = await gen.next();
  } catch (err) {
    return errorResponse(err);
  }

  const readable = new ReadableStream({
    async start(controller) {
      let roleSent = false;
      const sendRole = () => {
        if (roleSent) return;
        roleSent = true;
        controller.enqueue(encoder.encode(sseChunk(id, created, model, { role: "assistant" }, null)));
      };
      const heartbeat = setInterval(() => {
        try { controller.enqueue(encoder.encode(": keep-alive\n\n")); } catch { /* closed */ }
      }, SSE_HEARTBEAT_MS);
      heartbeat.unref?.();

      let gotDone = false;
      const processEvent = (ev) => {
        if (ev.type === "reasoning" && ev.text) {
          sendRole();
          controller.enqueue(encoder.encode(sseChunk(id, created, model, { reasoning_content: ev.text }, null)));
        } else if (ev.type === "text" && ev.text) {
          sendRole();
          controller.enqueue(encoder.encode(sseChunk(id, created, model, { content: ev.text }, null)));
        } else if (ev.type === "done") {
          gotDone = true;
          sendRole();
          const toolCalls = enforceToolPolicy({
            toolCalls: Array.isArray(ev.toolCalls) ? ev.toolCalls : [],
            toolChoice: body.tool_choice,
            parallelToolCalls: body.parallel_tool_calls,
          });
          if (toolCalls.length > 0) {
            for (let idx = 0; idx < toolCalls.length; idx++) {
              const tc = toolCalls[idx];
              controller.enqueue(encoder.encode(sseChunk(id, created, model, {
                tool_calls: [{ index: idx, id: tc.id, type: "function", function: { name: tc.function.name, arguments: tc.function.arguments } }],
              }, null)));
            }
          }
          const promptTokens = Math.max(1, Math.ceil(promptChars / 3.5));
          const completionTokens = estimateTokens((ev.content || "") + (ev.reasoning || "") + JSON.stringify(toolCalls));
          const usage = includeUsage
            ? { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens }
            : undefined;
          const finishReason = toolCalls.length > 0
            ? "tool_calls"
            : ev.stopReason === "max_tokens"
              ? "length"
              : "stop";
          controller.enqueue(encoder.encode(sseChunk(id, created, model, {}, finishReason, usage)));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        }
      };

      try {
        if (!first.done && first.value) processEvent(first.value);
        for await (const ev of gen) {
          processEvent(ev);
        }
        if (!gotDone) {
          throw new DoubaoError("Upstream turn ended before completion.", 502, "UPSTREAM_TRUNCATED");
        }
      } catch (err) {
        const norm = normalizeError(err);
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({
          error: {
            message: norm.message,
            type: errorTypeForStatus(norm.status),
            code: norm.code,
            status: norm.status,
            ...(norm.retryAfter ? { retry_after: norm.retryAfter } : {}),
          },
        })}\n\n`));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      } finally {
        clearInterval(heartbeat);
        try { controller.close(); } catch { /* already closed */ }
      }
    },
    cancel() {
      abortController.abort();
    },
  });

  return new Response(readable, {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" },
  });
}

/**
 * @param {string} id
 * @param {number} created
 * @param {string} model
 * @param {Record<string, any>} delta
 * @param {string | null} finishReason
 * @param {Record<string, number>} [usage]
 */
function sseChunk(id, created, model, delta, finishReason, usage) {
  const payload = {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  };
  return `data: ${JSON.stringify(payload)}\n\n`;
}
