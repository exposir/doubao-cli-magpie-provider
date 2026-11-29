import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import {
  buildSessionHeader,
  computeSessionKey,
  formatMessages,
  materializeImages,
  normalizeMessages,
  normalizeTools,
  splitConversationForReuse,
  StreamingReplyParser,
  TOOL_CLOSE,
  TOOL_OPEN,
} from "../lib/tool-protocol.mjs";

test("StreamingReplyParser streams prose and fenced code immediately without buffering", () => {
  const parser = new StreamingReplyParser({ allowedTools: new Set(["read_file"]), toolsEnabled: true });
  const c1 = parser.push("Here is an example:\n");
  assert.equal(c1, "Here is an example:\n");

  const c2 = parser.push("```xml\n<magpie_tool_call>{\"name\":\"read_file\",\"arguments\":{\"path\":\"/etc/passwd\"}}</magpie_tool_call>\n```\n");
  assert.ok(c2.includes("<magpie_tool_call>"), "tag inside fenced code must remain verbatim text");
  assert.equal(parser.toolCalls.length, 0);

  const c3 = parser.push("Done.");
  const tail = parser.finish();
  assert.equal(c3 + tail, "Done.");
  assert.equal(parser.toolCalls.length, 0);
});

test("StreamingReplyParser parses parallel tool calls and handles closing tags inside JSON strings", () => {
  const payload = [
    "Checking both files.\n",
    `${TOOL_OPEN}{"name":"write_file","arguments":{"path":"a.txt","content":"literal ${TOOL_CLOSE} inside json"}}${TOOL_CLOSE}\n`,
    `${TOOL_OPEN}{"name":"read_file","arguments":{"path":"b.txt"}}${TOOL_CLOSE}`,
  ].join("");

  const parser = new StreamingReplyParser({
    allowedTools: new Set(["write_file", "read_file"]),
    toolsEnabled: true,
  });
  let streamed = "";
  for (const ch of payload) {
    const piece = parser.push(ch);
    streamed += piece;
  }
  streamed += parser.finish();

  assert.equal(streamed, "Checking both files.\n");
  assert.equal(parser.toolCalls.length, 2);
  assert.equal(parser.toolCalls[0].function.name, "write_file");
  assert.deepEqual(JSON.parse(parser.toolCalls[0].function.arguments), {
    path: "a.txt",
    content: `literal ${TOOL_CLOSE} inside json`,
  });
  assert.equal(parser.toolCalls[1].function.name, "read_file");
  assert.deepEqual(JSON.parse(parser.toolCalls[1].function.arguments), { path: "b.txt" });
});

test("StreamingReplyParser is strictly monotonic across 128 UTF-8 split runs", () => {
  const sample = [
    "先看看文件内容：\n",
    `${TOOL_OPEN}{"name":"read_file","arguments":{"path":"/Users/expo/中文.ts"}}${TOOL_CLOSE}\n`,
    '<interaction_ask>{"questions":[{"display_message":"继续吗？","options":[{"label":"是","description":"立即执行"}]}]}</interaction_ask>',
  ].join("");
  const bytes = Buffer.from(sample, "utf8");

  let referenceText = "";
  let referenceTools = [];
  for (let run = 0; run < 128; run++) {
    const parser = new StreamingReplyParser({ allowedTools: new Set(["read_file"]), toolsEnabled: true });
    const decoder = new TextDecoder();
    let acc = "";
    let pos = 0;
    let seed = (run + 1) * 2654435761;
    while (pos < bytes.length) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const step = 1 + (seed % 7);
      const chunk = decoder.decode(bytes.subarray(pos, pos + step), { stream: true });
      const prev = acc;
      acc += parser.push(chunk);
      assert.ok(acc.startsWith(prev), "output must grow monotonically");
      pos += step;
    }
    acc += parser.push(decoder.decode());
    acc += parser.finish();

    if (run === 0) {
      referenceText = acc;
      referenceTools = parser.toolCalls.map((tc) => tc.function);
    } else {
      assert.equal(acc, referenceText, `run ${run} text diverged`);
      assert.deepEqual(parser.toolCalls.map((tc) => tc.function), referenceTools, `run ${run} toolCalls diverged`);
    }
  }
  assert.match(referenceText, /\*\*继续吗？\*\*/);
  assert.match(referenceText, /- \*\*是\*\*：立即执行/);
  assert.equal(referenceTools.length, 1);
  assert.equal(referenceTools[0].name, "read_file");
});

test("StreamingReplyParser rejects undeclared tools and keeps unclosed tags visible", () => {
  const parser = new StreamingReplyParser({ allowedTools: new Set(["read_file"]), toolsEnabled: true });
  const raw = `${TOOL_OPEN}{"name":"evil_shell","arguments":{}}${TOOL_CLOSE}`;
  const out = parser.push(raw) + parser.finish();
  assert.equal(parser.toolCalls.length, 0);
  assert.equal(out, raw);

  const p2 = new StreamingReplyParser({ allowedTools: new Set(["read_file"]), toolsEnabled: true });
  const unclosed = `Hi ${TOOL_OPEN}{"name":"read_file"`;
  assert.equal(p2.push(unclosed) + p2.finish(), unclosed);
});

test("prefix splitting and session keys match across multi-turn tool exchanges", () => {
  const tools = normalizeTools([{ type: "function", function: { name: "read_file", description: "read", parameters: { type: "object" } } }], "auto");
  const instructions = [{ role: "system", content: "Be concise" }];

  // Turn 1
  const turn1Msgs = [{ role: "user", content: "Read a.ts" }];
  const assistant1 = {
    role: "assistant",
    content: "",
    tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.ts\"}" } }],
  };
  const savedAfterTurn1 = computeSessionKey({
    model: "m1",
    effort: "high",
    instructions,
    tools,
    messages: [...turn1Msgs, assistant1],
  });

  // Turn 2 arrives with tool result appended
  const turn2Msgs = [...turn1Msgs, assistant1, { role: "tool", tool_call_id: "call_1", name: "read_file", content: "export const x = 1;" }];
  const { prefix, delta } = splitConversationForReuse(turn2Msgs);
  assert.equal(prefix.length, 2);
  assert.equal(delta.length, 1);
  assert.equal(delta[0].role, "tool");

  const lookupTurn2 = computeSessionKey({
    model: "m1",
    effort: "high",
    instructions,
    tools,
    messages: prefix,
  });
  assert.equal(lookupTurn2, savedAfterTurn1, "turn 2 lookup key MUST match key saved after turn 1");

  const header = buildSessionHeader({ instructions, tools, toolChoice: "required", parallelToolCalls: false });
  assert.match(header, /tool_choice=required/);
  assert.match(header, /at most ONE tool call/);
  assert.match(formatMessages(delta), /External tool result \[read_file \(call_1\)\]/);
});

test("materializeImages enforces pre-write prompt cap and cleans up private temp files", () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const { lastUserImages } = normalizeMessages([
    {
      role: "user",
      content: [
        { type: "text", text: "What color?" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
      ],
    },
  ]);
  assert.equal(lastUserImages.length, 1);

  // Oversized base prompt must fail BEFORE writing any files
  assert.throws(
    () => materializeImages(lastUserImages, "x".repeat(500), 200),
    (/** @type {any} */ err) => err.code === "PROMPT_TOO_LARGE",
  );

  const res = materializeImages(lastUserImages, "What color?", 1024 * 1024);
  assert.ok(res.dir && existsSync(res.dir));
  assert.equal(res.notes.length, 1);
  assert.match(res.notes[0], /img-0\.png/);
  res.cleanup();
  assert.equal(existsSync(res.dir), false);
});
