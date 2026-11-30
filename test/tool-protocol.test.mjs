import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import {
  buildSessionHeader,
  computeSessionKey,
  enforceToolPolicy,
  formatMessages,
  materializeImages,
  normalizeMessages,
  normalizeTools,
  parseDataImageUrl,
  splitConversationForReuse,
  StreamingReplyParser,
  ASK_CLOSE,
  ASK_OPEN,
  TOOL_CLOSE,
  TOOL_OPEN,
} from "../lib/tool-protocol.mjs";

function parserFixture() {
  return new StreamingReplyParser({
    allowedTools: new Set(["lookup", "second"]),
    toolsEnabled: true,
  });
}

function toolTag(name = "lookup", argumentsValue = { item: "public-item" }) {
  return `${TOOL_OPEN}${JSON.stringify({ name, arguments: argumentsValue })}${TOOL_CLOSE}`;
}

test("StreamingReplyParser streams prose and fenced code immediately without buffering", () => {
  const parser = new StreamingReplyParser({ allowedTools: new Set(["read_file"]), toolsEnabled: true });
  const c1 = parser.push("Here is an example:\n");
  assert.equal(c1, "Here is an example:\n");

  const c2 = parser.push("```xml\n<tool_call>{\"name\":\"read_file\",\"arguments\":{\"path\":\"/etc/passwd\"}}</tool_call>\n<magpie_tool_call>{\"name\":\"read_file\",\"arguments\":{\"path\":\"/etc/passwd\"}}</magpie_tool_call>\n```\n");
  assert.ok(c2.includes("<tool_call>") && c2.includes("<magpie_tool_call>"), "tags inside fenced code must remain verbatim text");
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

test("parser protects inline code, indented code, fenced code, and interaction tags", () => {
  const tag = toolTag();
  const cases = [
    `\`${tag}\``,
    `\`\`${tag}\`\``,
    `    ${tag}\n`,
    `\t${tag}\n`,
    `~~~xml\n${tag}\n~~~\n`,
    `\`\`\`\`xml\n${tag}\n\`\`\`\`\n`,
  ];
  for (const text of cases) {
    const parser = parserFixture();
    const out = parser.push(text) + parser.finish();
    assert.equal(out, text);
    assert.equal(parser.toolCalls.length, 0);
  }

  const ask = '<interaction_ask>{"questions":[{"display_message":"Continue?","options":[{"label":"Yes","description":"Go"}]}]}</interaction_ask>';
  const fencedAsk = parserFixture();
  assert.equal(fencedAsk.push(`\`${ask}\``) + fencedAsk.finish(), `\`${ask}\``);

  const normal = parserFixture();
  const normalOut = normal.push(`Before\n${tag}\nAfter`) + normal.finish();
  assert.equal(normalOut, "Before\nAfter");
  assert.equal(normal.toolCalls.length, 1);
});

test("parser handles code state across arbitrary chunks without moving emitted text", () => {
  const tag = toolTag();
  const samples = [
    `prefix \`\`${tag}\`\` suffix`,
    `alpha\n    ${tag}\nomega`,
    `alpha\n~~~js\n${tag}\n~~~\nomega`,
  ];
  for (const sample of samples) {
    const expectedParser = parserFixture();
    const expected = expectedParser.push(sample) + expectedParser.finish();
    for (let split = 0; split <= sample.length; split++) {
      const parser = parserFixture();
      const out = parser.push(sample.slice(0, split))
        + parser.push(sample.slice(split))
        + parser.finish();
      assert.equal(out, expected);
      assert.deepEqual(parser.toolCalls.map((c) => c.function.name), expectedParser.toolCalls.map((c) => c.function.name));
    }
  }
});

test("parser normalizes fenced JSON and validates object arguments strictly", () => {
  const wrapped = `${TOOL_OPEN}\n\`\`\`json\n{"name":"lookup","arguments":{"item":"wrapped"}}\n\`\`\`\n${TOOL_CLOSE}`;
  const labelled = `${TOOL_OPEN} json: {"name":"lookup","arguments":{"item":"labelled"}} json ${TOOL_CLOSE}`;
  const validString = `${TOOL_OPEN}{"name":"lookup","arguments":"{\\"item\\":\\"string\\"}"}${TOOL_CLOSE}`;
  const p1 = parserFixture();
  const p2 = parserFixture();
  const p3 = parserFixture();
  assert.equal(p1.push(wrapped) + p1.finish(), "");
  assert.equal(p2.push(labelled) + p2.finish(), "");
  assert.equal(p3.push(validString) + p3.finish(), "");
  assert.deepEqual(JSON.parse(p1.toolCalls[0].function.arguments), { item: "wrapped" });
  assert.deepEqual(JSON.parse(p2.toolCalls[0].function.arguments), { item: "labelled" });
  assert.deepEqual(JSON.parse(p3.toolCalls[0].function.arguments), { item: "string" });

  for (const text of [
    `${TOOL_OPEN}{"name":"lookup","arguments":"bad JSON"}${TOOL_CLOSE}`,
    `${TOOL_OPEN}{"name":"lookup","arguments":[1,2]}${TOOL_CLOSE}`,
    `${TOOL_OPEN}{"name":"lookup","arguments":1}${TOOL_CLOSE}`,
  ]) {
    const parser = parserFixture();
    assert.equal(parser.push(text) + parser.finish(), text);
    assert.equal(parser.toolCalls.length, 0);
  }
});

test("tool policy filters parallel calls and fails closed for required choices", () => {
  const calls = [
    { id: "a", type: "function", function: { name: "lookup", arguments: "{}" } },
    { id: "b", type: "function", function: { name: "second", arguments: "{}" } },
  ];
  assert.deepEqual(enforceToolPolicy({ toolCalls: calls, parallelToolCalls: false }), calls.slice(0, 1));
  assert.throws(
    () => enforceToolPolicy({ toolCalls: [], toolChoice: "required" }),
    (/** @type {any} */ err) => err.code === "TOOL_CHOICE_VIOLATION",
  );
  assert.throws(
    () => enforceToolPolicy({ toolCalls: calls, toolChoice: { type: "function", function: { name: "missing" } } }),
    (/** @type {any} */ err) => err.code === "TOOL_CHOICE_VIOLATION",
  );
  assert.deepEqual(
    enforceToolPolicy({ toolCalls: calls, toolChoice: { type: "tool", name: "second" } }),
    [calls[1]],
  );
});

test("Anthropic tool blocks canonicalize into the same warm-session key", () => {
  const tools = normalizeTools([{ type: "function", function: { name: "lookup", parameters: { b: 1, a: 2 } } }], "auto");
  const instructions = [{ role: "system", content: "Use tools exactly." }];
  const first = normalizeMessages([
    { role: "user", content: [{ type: "text", text: "Use lookup" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "lookup", input: { item: "x" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "result" }] },
  ]);
  const second = normalizeMessages([
    { role: "user", content: "Use lookup" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: "{\"item\":\"x\"}" } }],
    },
    { role: "tool", tool_call_id: "call_1", content: "result" },
  ]);
  assert.deepEqual(first.conversation, second.conversation);
  const keyOpts = { model: "m", effort: "high", instructions, tools, messages: first.conversation.slice(0, 2) };
  assert.equal(computeSessionKey(keyOpts), computeSessionKey({ ...keyOpts, messages: second.conversation.slice(0, 2) }));
  assert.notEqual(
    computeSessionKey({ ...keyOpts, toolChoice: "required" }),
    computeSessionKey({ ...keyOpts, toolChoice: "auto" }),
  );
  assert.notEqual(
    computeSessionKey({ ...keyOpts, parallelToolCalls: false }),
    computeSessionKey({ ...keyOpts, parallelToolCalls: true }),
  );
  assert.notEqual(
    computeSessionKey({ ...keyOpts, responseFormat: { type: "json_object" } }),
    computeSessionKey({ ...keyOpts, responseFormat: undefined }),
  );
});

test("message, image, header, and interaction branches handle edge inputs", () => {
  assert.throws(() => normalizeMessages([]), (/** @type {any} */ err) => err.code === "INVALID_REQUEST");
  assert.equal(parseDataImageUrl("data:image/svg+xml;base64,PHN2Zz4="), null);
  assert.equal(parseDataImageUrl("https://example.com/a.png"), null);
  assert.deepEqual(parseDataImageUrl("data:image/jpeg;base64,YQ=="), { mimeType: "image/jpeg", data: "YQ==" });
  assert.equal(normalizeTools([], "auto").length, 0);
  assert.equal(normalizeTools([{ type: "function", function: { name: " " } }], "auto").length, 0);
  assert.deepEqual(normalizeTools([{ name: "bare" }], "auto")[0].parameters, { type: "object", properties: {} });

  assert.match(
    buildSessionHeader({ instructions: [], tools: normalizeTools([{ name: "x" }], "auto"), toolChoice: "auto" }),
    /You may emit multiple/,
  );
  assert.match(
    buildSessionHeader({ instructions: [], tools: normalizeTools([{ name: "x" }], "auto"), responseFormat: { type: "json_object" } }),
    /Output ONLY/,
  );
  assert.match(
    buildSessionHeader({ instructions: [], tools: normalizeTools([{ name: "x" }], "auto"), responseFormat: { type: "json_schema", json_schema: { schema: { type: "object" } } } }),
    /matching this schema/,
  );

  const invalidAsk = `${ASK_OPEN}{"questions":[]}${ASK_CLOSE}`;
  const parser = parserFixture();
  assert.equal(parser.push(invalidAsk) + parser.finish(), invalidAsk);
});

test("parser Markdown fence/backtick state is chunk-invariant and bounds unclosed spans", () => {
  const tag = `${TOOL_OPEN}{"name":"lookup","arguments":{"item":"x"}}${TOOL_CLOSE}`;

  // 1. Mid-line ``` inside a fence must NEVER close the fence regardless of chunk boundaries
  const fenceSample = `\`\`\`\nfoo \`\`\`\n${tag}\n\`\`\`\n`;
  const single = parserFixture();
  single.push(fenceSample);
  single.finish();
  assert.equal(single.toolCalls.length, 0);

  const splitFence = parserFixture();
  for (const ch of ["```\n", "foo ", "```\n", tag, "\n  ", "``", "`\n"]) {
    splitFence.push(ch);
  }
  splitFence.finish();
  assert.equal(splitFence.inFence, false);
  assert.equal(splitFence.toolCalls.length, 0);

  // 2. Inline double-backtick split across chunk end followed by 3rd backtick must NOT close early
  const pInline = parserFixture();
  const outInline = pInline.push("``a ") + pInline.push("``") + pInline.push("` still code " + tag + " `` done") + pInline.finish();
  assert.equal(pInline.toolCalls.length, 0);
  assert.ok(outInline.includes(tag));

  // 3. Single-line triple-backtick inline span is NOT treated as an unclosed fence
  const pTriple = parserFixture();
  const outTriple = pTriple.push(`\`\`\`${tag}\`\`\`\n${tag}`) + pTriple.finish();
  assert.equal(pTriple.toolCalls.length, 1);
  assert.ok(outTriple.includes(tag));

  // 4. Unclosed inline backtick crossing blank line flushes cleanly instead of stalling
  const pUnclosedTick = parserFixture();
  const flushedTick = pUnclosedTick.push("`unclosed\n\nparagraph");
  assert.ok(flushedTick.includes("`unclosed"));
  assert.equal(pUnclosedTick.inlineTickLen, 0);

  // 5. History image digests differentiate otherwise identical prompts in session key
  const pngA = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const gifB = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
  const mA = normalizeMessages([{ role: "user", content: [{ type: "text", text: "same" }, { type: "image_url", image_url: { url: pngA } }] }]);
  const mB = normalizeMessages([{ role: "user", content: [{ type: "text", text: "same" }, { type: "image_url", image_url: { url: gifB } }] }]);
  assert.notEqual(
    computeSessionKey({ model: "m", instructions: [], tools: [], messages: mA.conversation }),
    computeSessionKey({ model: "m", instructions: [], tools: [], messages: mB.conversation }),
  );

  // 6. Truncated PNG is rejected before writing to disk; valid GIF/JPEG/WEBP are accepted
  const badPng = materializeImages([{ mimeType: "image/png", data: Buffer.from("\x89PNG\r\n\x1a\nshort").toString("base64") }], "hi");
  assert.match(badPng.notes[0], /skipped/);
  badPng.cleanup();

  const validFormats = materializeImages([
    { mimeType: "image/gif", data: Buffer.from("GIF89a\x01\x00\x01\x00").toString("base64") },
    { mimeType: "image/jpeg", data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]).toString("base64") },
    { mimeType: "image/webp", data: Buffer.from("RIFF\x10\x00\x00\x00WEBP").toString("base64") },
  ], "hi");
  assert.equal(validFormats.notes.filter((n) => n.includes("Attached image:")).length, 3);
  validFormats.cleanup();

  // 7. Object content serializes cleanly instead of "[object Object]" and flat json_schema renders
  const objMsg = normalizeMessages([{ role: "user", content: { a: 1 } }]);
  assert.equal(objMsg.conversation[0].content, '{"a":1}');
  assert.match(
    buildSessionHeader({ instructions: [], tools: [], responseFormat: { type: "json_schema", schema: { type: "object" } } }),
    /matching this schema/,
  );
});

test("parser recovers drifted/legacy tags, double opens, stray closes, JSON glitches, and caps duplicate loops", () => {
  // 1. All observed real-world tag typos from long multi-step sessions + legacy <magpie_tool_call>
  const driftedSamples = [
    `<magpie_tool_call>{"name":"lookup","arguments":{"item":"a"}}</magick_tool_call>\n<magpie_tool_call>{"name":"second","arguments":{"item":"b"}}</magick_tool_call>`,
    `<magmagpie_tool_call>{"name":"lookup","arguments":{"item":"a"}}</magmagpie_tool_call>`,
    `<magagot_tool_call>{"name":"lookup","arguments":{"item":"a"}}</magpeg_tool_call>`,
    `<magpie_tool_call>{"name":"lookup","arguments":{"item":"a"}}</mag_tool_call>\n</magpite_tool_call>`,
    `<TOOL-CALL >{"name":"lookup","arguments":{"item":"a"}}</Tool-Call >`,
    `<tool_call>{"name":"lookup","arguments":{"item":"a"}}</tool_call>\n</function_calls>`,
    `<function_call>{"name":"lookup","arguments":{"item":"a"}}</function_call>\n</invoke>`,
    `<点击>{"name":"lookup","arguments":{"item":"a"}}</点击>`,
  ];
  for (const sample of driftedSamples) {
    // Test both whole-chunk AND 1-char-at-a-time streaming for strict chunk invariance
    const pWhole = parserFixture();
    const outWhole = pWhole.push(sample) + pWhole.finish();
    assert.equal(outWhole, "");
    assert.ok(pWhole.toolCalls.length >= 1);
    assert.equal(pWhole.hadAnomaly, true);

    const pChar = parserFixture();
    let outChar = "";
    for (const ch of sample) outChar += pChar.push(ch);
    outChar += pChar.finish();
    assert.equal(outChar, outWhole);
    assert.deepEqual(
      pChar.toolCalls.map((c) => c.function),
      pWhole.toolCalls.map((c) => c.function),
    );
  }

  // 2. Double open tags + orphaned stray closing tags (exact pattern observed in dsh-dd058a0f)
  const doubleOpen = `</magpie_tool_call>\n</magpie_tool_call>\n<magpie_tool_call><magpie_tool_call>{"name":"lookup","arguments":{"item":"x"}}</magpie_tool_call>\n</tool_call>`;
  const pDouble = parserFixture();
  let outDouble = "";
  for (const ch of doubleOpen) outDouble += pDouble.push(ch);
  outDouble += pDouble.finish();
  assert.equal(outDouble, "");
  assert.equal(pDouble.toolCalls.length, 1);
  assert.deepEqual(JSON.parse(pDouble.toolCalls[0].function.arguments), { item: "x" });
  assert.equal(pDouble.hadAnomaly, true);

  // 3. Unclosed broken open tag before a valid nested open tag rescues the valid call
  const nestedRescue = `<tool_call>oops\n<tool_call>{"name":"lookup","arguments":{"item":"rescued"}}</tool_call>`;
  const pNested = parserFixture();
  const outNested = pNested.push(nestedRescue) + pNested.finish();
  assert.equal(outNested, "<tool_call>oops\n");
  assert.equal(pNested.toolCalls.length, 1);
  assert.deepEqual(JSON.parse(pNested.toolCalls[0].function.arguments), { item: "rescued" });
  assert.equal(pNested.hadAnomaly, true);

  // 4. Unescaped quote inside broken call #1 does not swallow valid call #2
  const unbalancedQuote = `<tool_call>{"name":"lookup","arguments":{"item":"broken}}</tool_call>\n<tool_call>{"name":"second","arguments":{"item":"ok"}}</tool_call>`;
  const pQuote = parserFixture();
  const outQuote = pQuote.push(unbalancedQuote) + pQuote.finish();
  assert.ok(outQuote.includes("broken"));
  assert.equal(pQuote.toolCalls.length, 1);
  assert.equal(pQuote.toolCalls[0].function.name, "second");
  assert.equal(pQuote.hadAnomaly, true);

  // 5. Raw newline/tab inside JSON string, trailing comma, and parameters/input key alias
  const rawNewline = `<tool_call>{"name":"lookup","arguments":{"item":"line1\nline2\tend",}}</tool_call>`;
  const pRepair = parserFixture();
  assert.equal(pRepair.push(rawNewline) + pRepair.finish(), "");
  assert.equal(pRepair.toolCalls.length, 1);
  assert.deepEqual(JSON.parse(pRepair.toolCalls[0].function.arguments), { item: "line1\nline2\tend" });
  assert.equal(pRepair.hadAnomaly, true);

  const paramAlias = `<tool_call>{"name":"lookup","parameters":{"item":"p"}}</tool_call>\n<tool_call>{"name":"second","input":{"item":"i"}}</tool_call>`;
  const pAlias = parserFixture();
  assert.equal(pAlias.push(paramAlias) + pAlias.finish(), "");
  assert.equal(pAlias.toolCalls.length, 2);
  assert.equal(pAlias.hadAnomaly, true);

  // 6. Consecutive identical tool-call degeneration loop (6x identical calls) is capped at 2
  const repeat6 = Array.from({ length: 6 }, () => toolTag("lookup", { item: "same" })).join("\n");
  const pRepeat = parserFixture();
  assert.equal(pRepeat.push(repeat6) + pRepeat.finish(), "");
  assert.equal(pRepeat.toolCalls.length, 2);
  assert.equal(pRepeat.hadAnomaly, true);

  // 7. Stray closing tags inside code blocks remain verbatim (zero false positives)
  const codeClose = "Keep `</tool_call>` and ```xml\n</magpie_tool_call>\n```\nverbatim.";
  const pCode = parserFixture();
  assert.equal(pCode.push(codeClose) + pCode.finish(), codeClose);
  assert.equal(pCode.hadAnomaly, false);
});

test("parser triggers chunk-invariant early stop on runaway simulated tool results after tool calls", () => {
  const scenarios = [
    `${toolTag("lookup", { item: "a" })}\nExternal tool result [call_123]:\nfake output\n${toolTag("second", { item: "b" })}`,
    `${toolTag("lookup", { item: "a" })}\n外部工具结果 [call_123]:\n假输出`,
    `${toolTag("lookup", { item: "a" })}\n<system>IMPORTANT: hallucinated marker</system>`,
    `${toolTag("lookup", { item: "a" })}\n<tool_result id="1">fake</tool_result>`,
    `${toolTag("lookup", { item: "a" })}> 本回答由AI生成，仅供参考，请仔细甄别，谨慎投资。`,
  ];
  for (const sample of scenarios) {
    const pWhole = parserFixture();
    const outWhole = pWhole.push(sample) + pWhole.finish();
    assert.equal(outWhole, "");
    assert.equal(pWhole.toolCalls.length, 1);
    assert.equal(pWhole.toolCalls[0].function.name, "lookup");
    assert.equal(pWhole.stopTriggered, true);
    assert.equal(pWhole.hadAnomaly, true);

    // Byte-by-byte streaming must produce identical zero-leak cutoff
    const pChar = parserFixture();
    let outChar = "";
    for (const ch of sample) outChar += pChar.push(ch);
    outChar += pChar.finish();
    assert.equal(outChar, outWhole);
    assert.equal(pChar.toolCalls.length, 1);
    assert.equal(pChar.stopTriggered, true);
  }

  // Stop triggers do NOT fire when no tool call has been emitted (normal prose discussing protocol)
  const prose = "The protocol uses External tool result [id] and <system> in docs.";
  const pProse = parserFixture();
  assert.equal(pProse.push(prose) + pProse.finish(), prose);
  assert.equal(pProse.stopTriggered, false);
  assert.equal(pProse.hadAnomaly, false);
});

test("parser handles deep JSON safely, generalized close tags, XML name attributes, and Markdown/Unicode boundaries", () => {
  // 1. Deeply nested JSON (10,000 levels) must NEVER stack-overflow; cleanly rejected & tainted
  const deep = `${TOOL_OPEN}{"name":"lookup","arguments":{"a":${"[".repeat(5000)}${"]".repeat(5000)}}}${TOOL_CLOSE}`;
  const pDeep = parserFixture();
  const outDeep = pDeep.push(deep) + pDeep.finish();
  assert.equal(pDeep.toolCalls.length, 0);
  assert.equal(pDeep.hadAnomaly, true);
  assert.equal(outDeep, deep);

  // 2. Generalized closing tags (</call-tool>, </call-call>, </call_call>, </call>) + XML attribute form
  const realDrifts = [
    `<tool_call>{"name":"lookup","arguments":{"item":"1"}}</call-tool>`,
    `<tool_call>{"name":"lookup","arguments":{"item":"2"}}</call-call>`,
    `<tool_call>{"name":"lookup","arguments":{"item":"3"}}</call_call>`,
    `<tool_call>{"name":"lookup","arguments":{"item":"4"}}</call>`,
    `<tool_call name="lookup"><arguments>{"item":"5"}</arguments></tool_call>`,
    `<tool_call name="lookup"><arguments>{"item":"6"}</arguments>\n<tool_call name="second"><arguments>{"item":"7"}</arguments>`,
    `<function_calls><invoke>{"name":"lookup","arguments":{"item":"8"}}</invoke></function_calls>`,
  ];
  for (const sample of realDrifts) {
    const pWhole = parserFixture();
    const outWhole = pWhole.push(sample) + pWhole.finish();
    assert.equal(outWhole, "");
    assert.ok(pWhole.toolCalls.length >= 1);
    assert.equal(pWhole.hadAnomaly, true);

    const pChar = parserFixture();
    let outChar = "";
    for (const ch of sample) outChar += pChar.push(ch);
    outChar += pChar.finish();
    assert.equal(outChar, outWhole);
    assert.deepEqual(
      pChar.toolCalls.map((c) => c.function),
      pWhole.toolCalls.map((c) => c.function),
    );
  }

  // 3. Markdown code-region edge cases: blockquote fence, space+tab indent, nested-open across fence
  const tag = toolTag("lookup", { item: "example" });
  const mdCases = [
    `> ~~~xml\n> ${tag}\n> ~~~\n`,
    ` \t${tag}\n`,
    `<invoke> docs\n~~~xml\n${tag}\n~~~\n`,
    `XML </function_calls>\n正常`,
  ];
  for (const sample of mdCases) {
    const pWhole = parserFixture();
    const outWhole = pWhole.push(sample) + pWhole.finish();
    assert.equal(pWhole.toolCalls.length, 0, `must not invoke tool in: ${sample}`);
    assert.equal(outWhole, sample);

    const pChar = parserFixture();
    let outChar = "";
    for (const ch of sample) outChar += pChar.push(ch);
    outChar += pChar.finish();
    assert.equal(outChar, outWhole);
    assert.equal(pChar.toolCalls.length, 0);
  }

  // 4. Unicode İ expansion + mid-sentence disclaimer + newline inside tag are chunk-invariant
  const boundarySamples = [
    `${tag}\nİ\n<system>NEVER`,
    `${tag}\nWe document > 本回答由AI生成 as literal text.`,
    `<tool_call>{"name":"lookup","arguments":{"item":"x"}}</tool_call\n>`,
  ];
  for (const sample of boundarySamples) {
    const pWhole = parserFixture();
    const outWhole = pWhole.push(sample) + pWhole.finish();
    const pChar = parserFixture();
    let outChar = "";
    for (const ch of sample) outChar += pChar.push(ch);
    outChar += pChar.finish();
    assert.equal(outChar, outWhole, `char split diverged for ${sample}`);
    assert.equal(pChar.stopTriggered, pWhole.stopTriggered);
    assert.deepEqual(
      pChar.toolCalls.map((c) => c.function),
      pWhole.toolCalls.map((c) => c.function),
    );
  }

  // Mid-sentence disclaimer must NOT trigger stop
  const pMid = parserFixture();
  const outMid = pMid.push(`${tag}\nWe document > 本回答由AI生成 as literal text.`) + pMid.finish();
  assert.equal(pMid.stopTriggered, false);
  assert.equal(outMid, "We document > 本回答由AI生成 as literal text.");

  // Rejected canonical tag (invalid arguments) marks hadAnomaly = true
  const pBadArgs = parserFixture();
  pBadArgs.push(`${TOOL_OPEN}{"name":"lookup","arguments":[]}${TOOL_CLOSE}`);
  pBadArgs.finish();
  assert.equal(pBadArgs.toolCalls.length, 0);
  assert.equal(pBadArgs.hadAnomaly, true);

  // Truncated half-open `<tool_call` fragment at EOF marks truncatedToolTag = true
  const pHalf = parserFixture();
  assert.equal(pHalf.push("<tool_call") + pHalf.finish(), "<tool_call");
  assert.equal(pHalf.truncatedToolTag, true);
  assert.equal(pHalf.hadAnomaly, true);
});
