import assert from "node:assert/strict";
import { test } from "node:test";
import { handleChatCompletions } from "../lib/openai.mjs";
import { handleResponses, responsesToChatRequest } from "../lib/responses.mjs";
import { DoubaoError, errorResponse } from "../lib/errors.mjs";

function fakeBackend(events) {
  return {
    async *streamTurn() {
      for (const ev of events) yield ev;
    },
  };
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
