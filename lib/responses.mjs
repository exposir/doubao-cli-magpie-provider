import { randomUUID } from "node:crypto";
import { DoubaoError, errorResponse, errorTypeForStatus, normalizeError } from "./errors.mjs";
import { effortFromThinking, estimateTokens, maybeLocalTitle, normalizeEffort } from "./openai.mjs";
import { enforceToolPolicy } from "./tool-protocol.mjs";

const encoder = new TextEncoder();

/**
 * Convert an OpenAI Responses API request (used by Codex) into canonical
 * Chat Completions request shape, preserving function tools & tool outputs.
 * @param {any} body
 */
export function responsesToChatRequest(body) {
  if (!body || typeof body !== "object") {
    throw new DoubaoError("Responses request body must be an object.", 400, "INVALID_REQUEST");
  }
  const model = typeof body.model === "string" ? body.model.trim() : "";
  if (!model) throw new DoubaoError("Missing required field: model.", 400, "INVALID_REQUEST");
  if (typeof body.input !== "string" && !Array.isArray(body.input)) {
    throw new DoubaoError("Responses input must be a string or an array.", 400, "INVALID_REQUEST");
  }
  if (typeof body.input === "string" && !body.input.trim()) {
    throw new DoubaoError("Responses input string must not be empty.", 400, "INVALID_REQUEST");
  }

  const messages = [];
  if (typeof body.instructions === "string" && body.instructions.trim()) {
    messages.push({ role: "system", content: body.instructions });
  }

  const items = typeof body.input === "string"
    ? [{ type: "message", role: "user", content: body.input }]
    : body.input;

  /** @type {any[]} */
  let pendingToolCalls = [];
  const flushToolCalls = () => {
    if (pendingToolCalls.length === 0) return;
    const prev = messages[messages.length - 1];
    if (prev && prev.role === "assistant" && !Array.isArray(prev.tool_calls)) {
      prev.tool_calls = pendingToolCalls;
    } else {
      messages.push({ role: "assistant", content: "", tool_calls: pendingToolCalls });
    }
    pendingToolCalls = [];
  };

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "function_call") {
      pendingToolCalls.push({
        id: String(item.call_id || item.id || `call_${randomUUID().slice(0, 16)}`),
        type: "function",
        function: {
          name: String(item.name || ""),
          arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}),
        },
      });
      continue;
    }
    flushToolCalls();
    if (item.type === "function_call_output") {
      const output = typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "");
      messages.push({ role: "tool", tool_call_id: String(item.call_id || ""), content: output });
      continue;
    }
    if (item.type === "reasoning" || item.phase === "commentary") continue;
    if (!["user", "assistant", "system", "developer"].includes(item.role)) continue;
    messages.push({ role: item.role, content: item.content });
  }
  flushToolCalls();

  if (messages.length === 0) {
    throw new DoubaoError("Responses input produced no messages.", 400, "INVALID_REQUEST");
  }

  const tools = Array.isArray(body.tools)
    ? body.tools
      .filter((t) => t && (t.type === "function" || typeof t.name === "string"))
      .map((t) => ({
        type: "function",
        function: t.function
          ? t.function
          : { name: t.name, description: t.description || "", parameters: t.parameters || { type: "object", properties: {} } },
      }))
    : undefined;

  const rawFormat = body.text?.format;
  const responseFormat = rawFormat && typeof rawFormat === "object" && rawFormat.type === "json_schema" && rawFormat.schema && !rawFormat.json_schema
    ? {
        type: "json_schema",
        json_schema: {
          name: rawFormat.name || "response",
          schema: rawFormat.schema,
          ...(rawFormat.strict !== undefined ? { strict: rawFormat.strict } : {}),
        },
      }
    : rawFormat;

  return {
    model,
    messages,
    stream: body.stream === true,
    tools: tools?.length ? tools : undefined,
    tool_choice: body.tool_choice,
    parallel_tool_calls: body.parallel_tool_calls,
    reasoning_effort: normalizeEffort(
      body.reasoning?.effort
        ?? body.reasoning_effort
        ?? effortFromThinking(body.thinking),
    ),
    response_format: responseFormat,
  };
}

/**
 * Handle an OpenAI `/v1/responses` request (streaming SSE or JSON).
 * @param {{ streamTurn: (req: any) => AsyncGenerator<any, void, unknown> }} backend
 * @param {any} rawBody
 * @param {{ signal?: AbortSignal, localTitle?: boolean, defaultEffort?: string }} [opts]
 */
export async function handleResponses(backend, rawBody, opts = {}) {
  let chatBody;
  try {
    chatBody = responsesToChatRequest(rawBody);
  } catch (err) {
    return errorResponse(err);
  }

  const respId = `resp_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const createdAt = Math.floor(Date.now() / 1000);
  const model = chatBody.model;
  const promptChars = JSON.stringify(chatBody.messages).length + (chatBody.tools ? JSON.stringify(chatBody.tools).length : 0);

  if (opts.localTitle !== false) {
    const title = maybeLocalTitle(chatBody);
    if (title) {
      const usage = buildResponsesUsage(16, estimateTokens(title));
      const msgItem = {
        id: `msg_${respId.slice(5)}_0`,
        type: "message",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text: title, annotations: [] }],
      };
      const doneObj = baseResponse(respId, createdAt, model, "completed", [msgItem], usage);
      if (!chatBody.stream) return Response.json(doneObj);
      const events = [
        sseEvent("response.created", { sequence_number: 0, response: baseResponse(respId, createdAt, model, "in_progress", [], null) }),
        sseEvent("response.output_item.added", { sequence_number: 1, output_index: 0, item: { ...msgItem, status: "in_progress", content: [] } }),
        sseEvent("response.output_text.delta", { sequence_number: 2, item_id: msgItem.id, output_index: 0, content_index: 0, delta: title }),
        sseEvent("response.output_text.done", { sequence_number: 3, item_id: msgItem.id, output_index: 0, content_index: 0, text: title }),
        sseEvent("response.output_item.done", { sequence_number: 4, output_index: 0, item: msgItem }),
        sseEvent("response.completed", { sequence_number: 5, response: doneObj }),
      ].join("");
      return new Response(events, {
        headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" },
      });
    }
  }

  const turnReq = {
    model,
    effort: chatBody.reasoning_effort ?? normalizeEffort(opts.defaultEffort),
    messages: chatBody.messages,
    tools: chatBody.tools,
    toolChoice: chatBody.tool_choice,
    parallelToolCalls: chatBody.parallel_tool_calls,
    responseFormat: chatBody.response_format,
    signal: opts.signal,
  };

  if (!chatBody.stream) {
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
    const output = [];
    if (reasoning) {
      output.push({ id: `rs_${respId.slice(5)}_${output.length}`, type: "reasoning", status: "completed", summary: [{ type: "summary_text", text: reasoning }] });
    }
    if (content) {
      output.push({ id: `msg_${respId.slice(5)}_${output.length}`, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: content, annotations: [] }] });
    }
    const enforcedCalls = enforceToolPolicy({
      toolCalls,
      toolChoice: rawBody.tool_choice,
      parallelToolCalls: rawBody.parallel_tool_calls,
    });
    for (const tc of enforcedCalls) {
      output.push({
        id: `fc_${respId.slice(5)}_${output.length}`,
        type: "function_call",
        status: "completed",
        call_id: tc.id,
        name: tc.function.name,
        arguments: tc.function.arguments,
      });
    }
    const usage = buildResponsesUsage(
      Math.max(1, Math.ceil(promptChars / 3.5)),
      estimateTokens(content + reasoning + JSON.stringify(toolCalls)),
    );
    const incomplete = enforcedCalls.length === 0 && stopReason === "max_tokens";
    return Response.json(baseResponse(
      respId,
      createdAt,
      model,
      incomplete ? "incomplete" : "completed",
      output,
      usage,
      incomplete ? { reason: "max_output_tokens" } : null,
    ));
  }

  // Streaming Responses SSE
  const abortController = new AbortController();
  const combinedSignal = opts.signal ? AbortSignal.any([opts.signal, abortController.signal]) : abortController.signal;
  const gen = backend.streamTurn({ ...turnReq, signal: combinedSignal });

  let first;
  try {
    first = await gen.next();
  } catch (err) {
    return errorResponse(err);
  }

  const readable = new ReadableStream({
    async start(controller) {
      let seq = 0;
      const emit = (type, payload) => {
        controller.enqueue(encoder.encode(sseEvent(type, { sequence_number: seq++, ...payload })));
      };

      const output = [];
      let reasoningItem = null;
      let reasoningText = "";
      let messageItem = null;
      let messageText = "";

      emit("response.created", { response: baseResponse(respId, createdAt, model, "in_progress", [], null) });

      const closeReasoning = () => {
        if (!reasoningItem) return;
        const idx = output.indexOf(reasoningItem);
        emit("response.reasoning_summary_text.done", { item_id: reasoningItem.id, output_index: idx, summary_index: 0, text: reasoningText });
        reasoningItem.summary = [{ type: "summary_text", text: reasoningText }];
        reasoningItem.status = "completed";
        emit("response.output_item.done", { output_index: idx, item: reasoningItem });
        reasoningItem = null;
        reasoningText = "";
      };

      const closeMessage = () => {
        if (!messageItem) return;
        const idx = output.indexOf(messageItem);
        emit("response.output_text.done", { item_id: messageItem.id, output_index: idx, content_index: 0, text: messageText });
        messageItem.content = [{ type: "output_text", text: messageText, annotations: [] }];
        messageItem.status = "completed";
        emit("response.output_item.done", { output_index: idx, item: messageItem });
        messageItem = null;
        messageText = "";
      };

      let gotDone = false;
      const handleEvent = (ev) => {
        if (ev.type === "reasoning" && ev.text) {
          closeMessage();
          if (!reasoningItem) {
            reasoningItem = { id: `rs_${respId.slice(5)}_${output.length}`, type: "reasoning", status: "in_progress", summary: [] };
            output.push(reasoningItem);
            emit("response.output_item.added", { output_index: output.length - 1, item: reasoningItem });
          }
          reasoningText += ev.text;
          emit("response.reasoning_summary_text.delta", { item_id: reasoningItem.id, output_index: output.indexOf(reasoningItem), summary_index: 0, delta: ev.text });
        } else if (ev.type === "text" && ev.text) {
          closeReasoning();
          if (!messageItem) {
            messageItem = { id: `msg_${respId.slice(5)}_${output.length}`, type: "message", status: "in_progress", role: "assistant", content: [] };
            output.push(messageItem);
            emit("response.output_item.added", { output_index: output.length - 1, item: messageItem });
          }
          messageText += ev.text;
          emit("response.output_text.delta", { item_id: messageItem.id, output_index: output.indexOf(messageItem), content_index: 0, delta: ev.text });
        } else if (ev.type === "done") {
          gotDone = true;
          closeReasoning();
          closeMessage();
          const toolCalls = enforceToolPolicy({
            toolCalls: Array.isArray(ev.toolCalls) ? ev.toolCalls : [],
            toolChoice: rawBody.tool_choice,
            parallelToolCalls: rawBody.parallel_tool_calls,
          });
          for (const tc of toolCalls) {
            const fcItem = {
              id: `fc_${respId.slice(5)}_${output.length}`,
              type: "function_call",
              status: "completed",
              call_id: tc.id,
              name: tc.function.name,
              arguments: tc.function.arguments,
            };
            const idx = output.length;
            output.push(fcItem);
            emit("response.output_item.added", { output_index: idx, item: { ...fcItem, status: "in_progress", arguments: "" } });
            emit("response.function_call_arguments.delta", { item_id: fcItem.id, output_index: idx, delta: tc.function.arguments });
            emit("response.function_call_arguments.done", { item_id: fcItem.id, output_index: idx, arguments: tc.function.arguments });
            emit("response.output_item.done", { output_index: idx, item: fcItem });
          }
          const usage = buildResponsesUsage(
            Math.max(1, Math.ceil(promptChars / 3.5)),
            estimateTokens((ev.content || "") + (ev.reasoning || "") + JSON.stringify(toolCalls)),
          );
          const incomplete = toolCalls.length === 0 && ev.stopReason === "max_tokens";
          emit(
            incomplete ? "response.incomplete" : "response.completed",
            {
              response: baseResponse(
                respId,
                createdAt,
                model,
                incomplete ? "incomplete" : "completed",
                output,
                usage,
                incomplete ? { reason: "max_output_tokens" } : null,
              ),
            },
          );
        }
      };

      try {
        if (!first.done && first.value) handleEvent(first.value);
        for await (const ev of gen) handleEvent(ev);
        if (!gotDone) {
          throw new DoubaoError("Upstream turn ended before completion.", 502, "UPSTREAM_TRUNCATED");
        }
      } catch (err) {
        const norm = normalizeError(err);
        emit("response.failed", {
          response: {
            ...baseResponse(respId, createdAt, model, "failed", output, null),
            error: {
              code: norm.code,
              type: errorTypeForStatus(norm.status),
              status: norm.status,
              message: norm.message,
              ...(norm.retryAfter ? { retry_after: norm.retryAfter } : {}),
            },
          },
        });
      } finally {
        try { controller.close(); } catch { /* closed */ }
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

function baseResponse(id, createdAt, model, status, output, usage, incompleteDetails = null) {
  return {
    id,
    object: "response",
    created_at: createdAt,
    model,
    status,
    output,
    error: null,
    incomplete_details: incompleteDetails,
    usage,
  };
}

function buildResponsesUsage(inputTokens, outputTokens) {
  return {
    input_tokens: inputTokens,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: outputTokens,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: inputTokens + outputTokens,
  };
}

function sseEvent(type, data) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
}
