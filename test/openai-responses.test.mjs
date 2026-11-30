import assert from "node:assert/strict";
import { test } from "node:test";
import { handleChatCompletions } from "../lib/openai.mjs";
import { effortFromThinking, maybeLocalTitle, normalizeEffort } from "../lib/openai.mjs";
import { handleResponses, responsesToChatRequest } from "../lib/responses.mjs";
import { DoubaoError, errorResponse } from "../lib/errors.mjs";

function fakeBackend(events) {
  return {
    async *streamTurn() {
      for (const ev of events) yield ev;
    },
  };
}

async function readSse(response) {
  return await response.text();
}

test("Chat Completions handles streaming reasoning, text, tool_calls, and usage", async () => {
  const toolCalls = [{ id: "call_abc", type: "function", function: { name: "read_file", arguments: "{\"path\":\"x.ts\"}" } }];
  const backend = fakeBackend([
    { type: "reasoning", text: "plan" },
    { type: "text", text: "checking" },
    { type: "done", content: "checking", reasoning: "plan", toolCalls },
  ]);

  const res = await handleChatCompletions(backend, {
    model: "m-fast",
    stream: true,
    messages: [{ role: "user", content: "check x.ts" }],
  });
  assert.equal(res.status, 200);
  const raw = await res.text();
  assert.match(raw, /"reasoning_content":"plan"/);
  assert.match(raw, /"content":"checking"/);
  assert.match(raw, /"name":"read_file"/);
  assert.match(raw, /"finish_reason":"tool_calls"/);
  assert.match(raw, /data: \[DONE\]/);
});

test("Chat Completions non-streaming and local thread_title shortcut work", async () => {
  const backend = fakeBackend([{ type: "done", content: "SHOULD_NOT_CALL", reasoning: "", toolCalls: [] }]);
  const titleRes = await handleChatCompletions(backend, {
    model: "m-fast",
    stream: false,
    messages: [
      { role: "system", content: "Generate a concise title for this conversation." },
      { role: "user", content: "Fix the auth middleware bug in gateway" },
    ],
  });
  const titleJson = await titleRes.json();
  assert.equal(titleJson.choices[0].message.content, "Fix the auth middleware bug in gateway");

  const normalRes = await handleChatCompletions(
    fakeBackend([{ type: "done", content: "hello", reasoning: "hmm", toolCalls: [] }]),
    { model: "m-fast", stream: false, messages: [{ role: "user", content: "hi" }] },
  );
  const normalJson = await normalRes.json();
  assert.equal(normalJson.choices[0].message.content, "hello");
  assert.equal(normalJson.choices[0].message.reasoning_content, "hmm");
  assert.equal(normalJson.choices[0].finish_reason, "stop");
});

test("Responses API translates function_call + function_call_output and streams Codex events", async () => {
  const chatReq = responsesToChatRequest({
    model: "m-pro",
    instructions: "Be brief",
    stream: true,
    reasoning: { effort: "high" },
    tools: [{ type: "function", name: "run_shell", description: "run", parameters: { type: "object" } }],
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "Check git status" }] },
      { type: "function_call", call_id: "call_1", name: "run_shell", arguments: "{\"cmd\":\"git status\"}" },
      { type: "function_call_output", call_id: "call_1", output: "clean" },
    ],
  });
  assert.equal(chatReq.messages.length, 4);
  assert.equal(chatReq.messages[2].role, "assistant");
  assert.equal(/** @type {any} */ (chatReq.messages[2]).tool_calls[0].function.name, "run_shell");
  assert.equal(chatReq.messages[3].role, "tool");
  assert.equal(chatReq.messages[3].content, "clean");

  const toolCalls = [{ id: "call_99", type: "function", function: { name: "run_shell", arguments: "{\"cmd\":\"ls\"}" } }];
  const res = await handleResponses(
    fakeBackend([
      { type: "reasoning", text: "step1" },
      { type: "text", text: "running" },
      { type: "done", content: "running", reasoning: "step1", toolCalls },
    ]),
    { model: "m-pro", stream: true, input: "list files" },
  );
  assert.equal(res.status, 200);
  const sse = await res.text();
  assert.match(sse, /event: response\.created/);
  assert.match(sse, /event: response\.reasoning_summary_text\.delta/);
  assert.match(sse, /event: response\.output_text\.delta/);
  assert.match(sse, /event: response\.function_call_arguments\.done/);
  assert.match(sse, /event: response\.completed/);
});

test("early stream errors surface proper HTTP status and actionable hints", async () => {
  const failing = {
    async *streamTurn() {
      throw new DoubaoError("login_required", 401, "DOUBAO_LOGIN_REQUIRED");
    },
  };
  const res = await handleChatCompletions(failing, {
    model: "m-fast",
    stream: true,
    messages: [{ role: "user", content: "hi" }],
  });
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.equal(body.error.type, "authentication_error");
  assert.match(body.error.message, /doubao login/);

  const rateRes = errorResponse({ code: -32603, message: "Too many requests. Please try again later. (error code 710022004)" });
  assert.equal(rateRes.status, 429);
  const rateJson = await rateRes.json();
  assert.match(rateJson.error.message, /avoid tight retry loops/i);
});

test("effort and title helpers map thinking budgets and edge shapes", () => {
  assert.equal(normalizeEffort(3), "low");
  assert.equal(normalizeEffort(8), "auto");
  assert.equal(normalizeEffort(" high "), "high");
  assert.equal(normalizeEffort({}), undefined);
  for (const [budget, expected] of [[100, "low"], [2_000, "medium"], [8_000, "high"], [32_000, "xhigh"], [100_000, "max"]]) {
    assert.equal(effortFromThinking({ type: "enabled", budget_tokens: budget }), expected);
  }
  assert.equal(effortFromThinking({ type: "enabled", effort: "max" }), "max");
  assert.equal(effortFromThinking({ type: "disabled" }), undefined);
  assert.equal(effortFromThinking({ type: "enabled" }), "high");
  assert.equal(effortFromThinking("bad"), undefined);

  assert.equal(maybeLocalTitle(null), null);
  assert.equal(maybeLocalTitle({ messages: "bad" }), null);
  assert.equal(maybeLocalTitle({ messages: [], tools: [{ type: "function" }] }), null);
  assert.equal(maybeLocalTitle({ messages: [{ role: "system", content: "hello" }, { role: "user", content: [{ type: "text", text: "array title" }] }] }), null);
  assert.equal(
    maybeLocalTitle({ messages: [{ role: "system", content: "short title for this thread" }, { role: "user", content: [{ type: "text", text: "  spaced   title " }] }] }),
    "spaced title",
  );
});

test("Chat API validates requests, disables local title, and carries usage options", async () => {
  for (const body of [null, {}, { messages: [] }, { model: "m" }]) {
    const res = await handleChatCompletions(fakeBackend([]), body);
    assert.equal(res.status, 400);
  }

  const titleBackend = { async *streamTurn() { throw new Error("must not call backend"); } };
  await assert.rejects(() => handleChatCompletions(titleBackend, {
    model: "m",
    stream: false,
    messages: [{ role: "system", content: "Generate a concise title" }, { role: "user", content: "title" }],
  }, { localTitle: false }), /must not call backend/);

  const streamTitle = await handleChatCompletions(fakeBackend([]), {
    model: "m",
    stream: true,
    stream_options: { include_usage: false },
    messages: [{ role: "system", content: "Generate a concise title" }, { role: "user", content: "hello title" }],
  });
  const titleSse = await readSse(streamTitle);
  assert.doesNotMatch(titleSse, /"usage"/);

  const normal = await handleChatCompletions(fakeBackend([
    { type: "text", text: "ok" },
    { type: "done", content: "ok", reasoning: "", toolCalls: [] },
  ]), {
    model: "m",
    stream: true,
    stream_options: { include_usage: false },
    thinking: { type: "enabled", budget_tokens: 2_000 },
    messages: [{ role: "user", content: "hello" }],
  });
  const normalSse = await readSse(normal);
  assert.match(normalSse, /"content":"ok"/);
  assert.doesNotMatch(normalSse, /"usage"/);
});

test("Chat API enforces tool policies in non-streaming and streaming modes", async () => {
  const calls = [
    { id: "a", type: "function", function: { name: "one", arguments: "{}" } },
    { id: "b", type: "function", function: { name: "two", arguments: "{}" } },
  ];
  const nonstream = await handleChatCompletions(fakeBackend([
    { type: "done", content: "", reasoning: "", toolCalls: calls },
  ]), {
    model: "m",
    stream: false,
    parallel_tool_calls: false,
    messages: [{ role: "user", content: "tools" }],
  });
  const json = await nonstream.json();
  assert.equal(json.choices[0].message.tool_calls.length, 1);
  assert.equal(json.choices[0].finish_reason, "tool_calls");

  await assert.rejects(
    () => handleChatCompletions(fakeBackend([{ type: "done", content: "none", reasoning: "", toolCalls: [] }]), {
      model: "m",
      stream: false,
      tool_choice: "required",
      messages: [{ role: "user", content: "force" }],
    }),
    (/** @type {any} */ err) => err.code === "TOOL_CHOICE_VIOLATION",
  );

  const streamViolation = await handleChatCompletions(fakeBackend([
    { type: "done", content: "none", reasoning: "", toolCalls: [] },
  ]), {
    model: "m",
    stream: true,
    tool_choice: { type: "function", function: { name: "one" } },
    messages: [{ role: "user", content: "force" }],
  });
  const violationSse = await readSse(streamViolation);
  assert.match(violationSse, /"TOOL_CHOICE_VIOLATION"/);
  assert.match(violationSse, /data: \[DONE\]/);
});

test("Chat API streams late failures and cancels upstream work", async () => {
  const lateBody = {
    async *streamTurn() {
      yield { type: "text", text: "before" };
      throw new DoubaoError("late failure", 502, "LATE_FAILURE");
    },
  };
  const lateResponse = await handleChatCompletions(lateBody, { model: "m", stream: true, messages: [{ role: "user", content: "x" }] });
  const lateSse = await readSse(lateResponse);
  assert.match(lateSse, /"content":"before"/);
  assert.match(lateSse, /"LATE_FAILURE"/);

  /** @type {AbortSignal | undefined} */
  let signal;
  const waiting = {
    async *streamTurn(req) {
      signal = req.signal;
      yield { type: "text", text: "first" };
      await new Promise((resolve) => /** @type {AbortSignal} */ (signal).addEventListener("abort", resolve, { once: true }));
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    },
  };
  const response = await handleChatCompletions(waiting, { model: "m", stream: true, messages: [{ role: "user", content: "x" }] });
  const reader = response.body.getReader();
  await reader.read();
  await reader.cancel();
  assert.equal(signal?.aborted, true);
});

test("Responses translation covers invalid items, bare tools, and thinking efforts", () => {
  assert.throws(() => responsesToChatRequest(null), (/** @type {any} */ err) => err.code === "INVALID_REQUEST");
  assert.throws(() => responsesToChatRequest({}), (/** @type {any} */ err) => err.code === "INVALID_REQUEST");
  assert.throws(() => responsesToChatRequest({ model: "m", input: 4 }), (/** @type {any} */ err) => err.code === "INVALID_REQUEST");
  assert.throws(
    () => responsesToChatRequest({ model: "m", input: [null, { type: "reasoning" }, { role: "tool", content: "x" }] }),
    (/** @type {any} */ err) => err.code === "INVALID_REQUEST",
  );
  const translated = responsesToChatRequest({
    model: "m",
    input: "x",
    tools: [
      { type: "web_search" },
      { type: "function", function: { name: "direct", description: "d", parameters: { type: "object" } } },
      { type: "function", name: "bare", description: "b", parameters: { type: "object" } },
    ],
    thinking: { type: "enabled", budget_tokens: 32_000 },
  });
  assert.equal(translated.reasoning_effort, "xhigh");
  assert.equal(translated.tools.length, 2);
});

test("Responses API validates failures and handles non-streaming title/reasoning/tools", async () => {
  for (const body of [null, {}, { model: "m", input: 1 }]) {
    const response = await handleResponses(fakeBackend([]), body);
    assert.equal(response.status, 400);
  }

  const titleBody = {
    model: "m",
    stream: false,
    instructions: "Generate a concise title",
    input: "Short title target",
  };
  const title = await handleResponses(fakeBackend([]), titleBody);
  const titleJson = await title.json();
  assert.equal(titleJson.output[0].content[0].text, "Short title target");

  const titleStream = await handleResponses(fakeBackend([]), { ...titleBody, stream: true });
  const titleSse = await readSse(titleStream);
  assert.match(titleSse, /response\.output_text\.delta/);

  const calls = [{ id: "call_1", type: "function", function: { name: "lookup", arguments: "{\"x\":1}" } }];
  const normal = await handleResponses(fakeBackend([
    { type: "done", content: "done", reasoning: "thought", toolCalls: calls },
  ]), {
    model: "m",
    stream: false,
    input: "tool",
  });
  const normalJson = await normal.json();
  assert.equal(normalJson.output[0].type, "reasoning");
  assert.equal(normalJson.output.some((item) => item.type === "message"), true);
  assert.equal(normalJson.output.some((item) => item.type === "function_call"), true);
  assert.equal(normalJson.usage.output_tokens_details.reasoning_tokens, 0);
});

test("Responses tool policy violations and late failures are explicit", async () => {
  await assert.rejects(
    () => handleResponses(fakeBackend([{ type: "done", content: "none", reasoning: "", toolCalls: [] }]), {
      model: "m",
      stream: false,
      tool_choice: "required",
      input: "force",
    }),
    (/** @type {any} */ err) => err.code === "TOOL_CHOICE_VIOLATION",
  );

  const streamViolation = await handleResponses(fakeBackend([
    { type: "done", content: "none", reasoning: "", toolCalls: [] },
  ]), {
    model: "m",
    stream: true,
    tool_choice: { type: "function", name: "lookup" },
    input: "force",
  });
  const violationSse = await readSse(streamViolation);
  assert.match(violationSse, /response\.failed/);
  assert.match(violationSse, /TOOL_CHOICE_VIOLATION/);

  const late = {
    async *streamTurn() {
      yield { type: "text", text: "before" };
      throw new DoubaoError("late response failure", 502, "LATE_FAILURE");
    },
  };
  const lateSse = await readSse(await handleResponses(late, { model: "m", stream: true, input: "x" }));
  assert.match(lateSse, /response\.output_text\.delta/);
  assert.match(lateSse, /response\.failed/);
});

test("Responses cancellation aborts the upstream signal", async () => {
  /** @type {AbortSignal | undefined} */
  let signal;
  const backend = {
    async *streamTurn(req) {
      signal = req.signal;
      yield { type: "text", text: "first" };
      await new Promise((resolve) => /** @type {AbortSignal} */ (signal).addEventListener("abort", resolve, { once: true }));
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    },
  };
  const response = await handleResponses(backend, { model: "m", stream: true, input: "x" });
  const reader = response.body.getReader();
  await reader.read();
  await reader.cancel();
  assert.equal(signal?.aborted, true);
});

test("Responses merges mixed assistant text + function_call, normalizes json_schema, and guards premature EOF", async () => {
  const translated = responsesToChatRequest({
    model: "m",
    input: [
      { type: "message", role: "user", content: "find x" },
      { type: "message", role: "assistant", content: "Checking" },
      { type: "function_call", call_id: "c1", name: "lookup", arguments: '{"item":"x"}' },
      { type: "function_call_output", call_id: "c1", output: "42" },
    ],
    text: {
      format: {
        type: "json_schema",
        name: "answer_schema",
        schema: { type: "object", properties: { answer: { type: "number" } } },
        strict: true,
      },
    },
  });
  assert.equal(translated.messages.length, 3);
  assert.equal(translated.messages[1].role, "assistant");
  assert.equal(translated.messages[1].content, "Checking");
  assert.equal(/** @type {any} */ (translated.messages[1]).tool_calls.length, 1);
  assert.deepEqual(translated.response_format, {
    type: "json_schema",
    json_schema: {
      name: "answer_schema",
      schema: { type: "object", properties: { answer: { type: "number" } } },
      strict: true,
    },
  });

  // Premature EOF without done event must fail in both Chat & Responses (stream + non-stream)
  const truncatedBackend = fakeBackend([{ type: "text", text: "partial" }]);
  await assert.rejects(
    () => handleChatCompletions(truncatedBackend, { model: "m", stream: false, messages: [{ role: "user", content: "hi" }] }),
    (/** @type {any} */ err) => err.code === "UPSTREAM_TRUNCATED" && err.status === 502,
  );
  const chatSse = await readSse(await handleChatCompletions(truncatedBackend, { model: "m", stream: true, messages: [{ role: "user", content: "hi" }] }));
  assert.match(chatSse, /UPSTREAM_TRUNCATED/);
  assert.match(chatSse, /"status":502/);
  assert.match(chatSse, /"type":"upstream_error"/);

  await assert.rejects(
    () => handleResponses(truncatedBackend, { model: "m", stream: false, input: "hi" }),
    (/** @type {any} */ err) => err.code === "UPSTREAM_TRUNCATED" && err.status === 502,
  );
  const respSse = await readSse(await handleResponses(truncatedBackend, { model: "m", stream: true, input: "hi" }));
  assert.match(respSse, /response\.failed/);
  assert.match(respSse, /UPSTREAM_TRUNCATED/);
  assert.match(respSse, /"status":502/);

  // defaultEffort fallback (X-Magpie-Effort) applies when body omits effort
  let capturedEffort;
  const effortBackend = {
    async *streamTurn(req) {
      capturedEffort = req.effort;
      yield { type: "done", content: "ok", reasoning: "", toolCalls: [] };
    },
  };
  await handleChatCompletions(effortBackend, { model: "m", stream: false, messages: [{ role: "user", content: "hi" }] }, { defaultEffort: "high" });
  assert.equal(capturedEffort, "high");
  capturedEffort = undefined;
  await handleResponses(effortBackend, { model: "m", stream: false, input: "hi" }, { defaultEffort: "medium" });
  assert.equal(capturedEffort, "medium");

  // Empty / whitespace string input must be rejected with 400
  assert.throws(
    () => responsesToChatRequest({ model: "m", input: "   " }),
    (/** @type {any} */ err) => err.status === 400 && err.code === "INVALID_REQUEST",
  );

  // Alternating reasoning -> text -> reasoning -> text must NOT duplicate prior reasoning in SSE
  const alternating = fakeBackend([
    { type: "reasoning", text: "R1" },
    { type: "text", text: "T1" },
    { type: "reasoning", text: "R2" },
    { type: "text", text: "T2" },
    { type: "done", content: "T1T2", reasoning: "R1R2", toolCalls: [], stopReason: "end_turn" },
  ]);
  const altSse = await readSse(await handleResponses(alternating, { model: "m", stream: true, input: "hi" }));
  const completedLine = altSse.split("\n").find((l) => l.startsWith("data: ") && l.includes('"response.completed"'));
  assert.ok(completedLine);
  const completedPayload = JSON.parse(completedLine.slice(6));
  const reasoningItems = completedPayload.response.output.filter((o) => o.type === "reasoning");
  assert.equal(reasoningItems.length, 2);
  assert.equal(reasoningItems[0].summary[0].text, "R1");
  assert.equal(reasoningItems[1].summary[0].text, "R2");

  // Upstream stopReason="max_tokens" maps to Chat finish_reason="length" and Responses status="incomplete"
  const maxTokBackend = fakeBackend([
    { type: "text", text: "cut" },
    { type: "done", content: "cut", reasoning: "", toolCalls: [], stopReason: "max_tokens" },
  ]);
  const chatMax = await (await handleChatCompletions(maxTokBackend, { model: "m", stream: false, messages: [{ role: "user", content: "hi" }] })).json();
  assert.equal(chatMax.choices[0].finish_reason, "length");
  const chatMaxSse = await readSse(await handleChatCompletions(maxTokBackend, { model: "m", stream: true, messages: [{ role: "user", content: "hi" }] }));
  assert.match(chatMaxSse, /"finish_reason":"length"/);

  const respMax = await (await handleResponses(maxTokBackend, { model: "m", stream: false, input: "hi" })).json();
  assert.equal(respMax.status, "incomplete");
  assert.equal(respMax.incomplete_details.reason, "max_output_tokens");
  const respMaxSse = await readSse(await handleResponses(maxTokBackend, { model: "m", stream: true, input: "hi" }));
  assert.match(respMaxSse, /event: response\.incomplete/);
});
