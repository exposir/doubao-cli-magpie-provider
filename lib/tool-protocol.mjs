import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DoubaoError } from "./errors.mjs";
import { MAX_PROMPT_BYTES, validatePromptText } from "./limits.mjs";

export const TOOL_OPEN = "<tool_call>";
export const TOOL_CLOSE = "</tool_call>";
export const ASK_OPEN = "<interaction_ask>";
export const ASK_CLOSE = "</interaction_ask>";
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_INLINE_CODE_SPAN = 4096;
const MAX_OPEN_TAG_BYTES = 256 * 1024;
const MAX_TAG_TOKEN_LEN = 40;
const MAX_ATTR_TAG_LEN = 180;
const MAX_JSON_DEPTH = 64;
const MAX_CONSECUTIVE_DUPLICATE_CALLS = 2;
const TOOL_OPEN_SCAN_RE = /<(?:(?:mag[a-z0-9_-]{0,16}[_-])?tool[_-]calls?|function[_-]call|invoke|点击|调用)(?:[ \t]+name[ \t]*=[ \t]*(?:"([^"\r\n]{1,128})"|'([^'\r\n]{1,128})'))?[ \t]{0,4}>/ig;
const WRAPPER_OPEN_SCAN_RE = /<function[_-]calls[ \t]{0,4}>/ig;
const TOOL_CLOSE_SCAN_RE = /<\/(?:[a-z0-9_-]{0,20}tool[_-]calls?|function[_-]calls?|invoke|点击|调用)[ \t]{0,4}>/ig;
const ANY_TOOL_CLOSE_PREFIX_RE = /^<\/[a-z0-9_\-\u4e00-\u9fff]{1,32}[ \t]{0,4}>/i;
const ANY_TOOL_CLOSE_SCAN_RE = /<\/[a-z0-9_\-\u4e00-\u9fff]{1,32}[ \t]{0,4}>/ig;
const LEADING_TOOL_OPENS_RE = /^(?:[ \t\r\n]*<(?:(?:mag[a-z0-9_-]{0,16}[_-])?tool[_-]calls?|function[_-]call|invoke|点击|调用)[ \t]{0,4}>)+/i;
const POST_TOOL_STOP_REGEXES = [
  /external tool result \[/i,
  /外部工具结果 ?\[/,
  /<tool_result/i,
  /<system>/i,
  /<推理>/,
  /> 本回答由ai生成/i,
];
const POST_TOOL_STOP_LITERALS = [
  "external tool result [",
  "外部工具结果 [",
  "外部工具结果[",
  "<tool_result",
  "<system>",
  "<推理>",
  "> 本回答由ai生成",
];
const ALLOWED_IMAGE_MIMES = new Map([
  ["image/png", ".png"],
  ["image/jpeg", ".jpg"],
  ["image/jpg", ".jpg"],
  ["image/webp", ".webp"],
  ["image/gif", ".gif"],
]);

/**
 * Lightweight magic-header + structural validation for decoded image buffers.
 * Rejects empty, corrupt, or truncated payloads before touching disk.
 * @param {string} mimeType
 * @param {Buffer} buf
 */
function isValidImageBuffer(mimeType, buf) {
  if (!buf || buf.length < 8 || buf.length > MAX_IMAGE_BYTES) return false;
  if (mimeType === "image/png") {
    // 8-byte PNG signature + minimum IHDR/IEND framing
    const sig = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
      && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a;
    return sig && buf.length >= 33 && buf.includes(Buffer.from("IHDR")) && buf.includes(Buffer.from("IEND"));
  }
  if (mimeType === "image/jpeg" || mimeType === "image/jpg") {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mimeType === "image/gif") {
    const hdr = buf.subarray(0, 6).toString("ascii");
    return hdr === "GIF87a" || hdr === "GIF89a";
  }
  if (mimeType === "image/webp") {
    return buf.length >= 12
      && buf.subarray(0, 4).toString("ascii") === "RIFF"
      && buf.subarray(8, 12).toString("ascii") === "WEBP";
  }
  return false;
}

/** @param {{ mimeType: string, data: string }} img */
function imageDigest(img) {
  return `${img.mimeType}:${createHash("sha256").update(img.data).digest("hex").slice(0, 16)}`;
}

/** @param {unknown} value */
function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} value @param {number} [depth] */
function stableJson(value, depth = 0) {
  if (depth > MAX_JSON_DEPTH) {
    throw new RangeError(`JSON nesting exceeds ${MAX_JSON_DEPTH} levels`);
  }
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item, depth + 1)).join(",")}]`;
  if (isPlainObject(value)) {
    const entries = Object.entries(value)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item, depth + 1)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

/** @param {unknown} raw */
function normalizeArguments(raw) {
  if (raw === undefined || raw === null) return "{}";
  try {
    if (isPlainObject(raw)) return stableJson(raw);
    if (typeof raw !== "string") return null;
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? stableJson(parsed) : null;
  } catch {
    return null;
  }
}

/** @param {any[]} rawTools */
function normalizeIncomingToolCalls(rawTools) {
  if (!Array.isArray(rawTools)) return [];
  const calls = [];
  for (const raw of rawTools) {
    if (!raw || typeof raw !== "object") continue;
    const fn = raw.function && typeof raw.function === "object" ? raw.function : raw;
    const name = typeof fn.name === "string" ? fn.name.trim() : "";
    const args = normalizeArguments(fn.arguments ?? raw.arguments);
    if (!name || !args) continue;
    calls.push({
      id: String(raw.id || raw.call_id || `call_${randomBytes(12).toString("hex")}`),
      type: "function",
      function: { name, arguments: args },
    });
  }
  return calls;
}

/** @param {unknown} content */
function toolContentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && typeof part === "object" && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n");
  }
  return content == null ? "" : stableJson(content);
}

/**
 * Normalize OpenAI `messages` array into flat canonical entries and extract
 * data-URI images from the latest user message.
 * @param {any[]} rawMessages
 */
export function normalizeMessages(rawMessages) {
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    throw new DoubaoError("Request must include a non-empty messages array.", 400, "INVALID_REQUEST");
  }
  const instructions = [];
  const conversation = [];
  /** @type {{ mimeType: string, data: string }[]} */
  let lastUserImages = [];

  for (let idx = 0; idx < rawMessages.length; idx++) {
    const m = rawMessages[idx];
    if (!m || typeof m !== "object") continue;
    const role = String(m.role || "");
    const { text, images, toolCalls, toolResults } = extractContent(m.content);
    if (role === "system" || role === "developer") {
      if (text) instructions.push({ role, content: text });
      continue;
    }
    if (toolResults.length > 0) {
      if (text) conversation.push({ role, content: text });
      for (const result of toolResults) conversation.push(result);
      continue;
    }
    const normalizedToolCalls = normalizeIncomingToolCalls(m.tool_calls);
    if (normalizedToolCalls.length === 0) normalizedToolCalls.push(...toolCalls);
    const imageDigests = images.length > 0 ? images.map(imageDigest) : [];
    const entry = {
      role,
      content: text,
      ...(normalizedToolCalls.length ? { tool_calls: normalizedToolCalls } : {}),
      ...(imageDigests.length ? { imageDigests } : {}),
      ...(m.tool_call_id ? { tool_call_id: String(m.tool_call_id) } : {}),
      ...(m.name ? { name: String(m.name) } : {}),
    };
    conversation.push(entry);
    if (role === "user") {
      lastUserImages = images;
    }
  }
  return { instructions, conversation, lastUserImages };
}

/** @param {unknown} content */
function extractContent(content) {
  if (typeof content === "string") return { text: content, images: [], toolCalls: [], toolResults: [] };
  if (!Array.isArray(content)) {
    const text = content == null
      ? ""
      : typeof content === "object"
        ? stableJson(content)
        : String(content);
    return { text, images: [], toolCalls: [], toolResults: [] };
  }
  const texts = [];
  const images = [];
  const toolCalls = [];
  const toolResults = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if ((part.type === "text" || part.type === "input_text" || part.type === "output_text") && typeof part.text === "string") {
      texts.push(part.text);
    } else if (part.type === "image_url" || part.type === "input_image") {
      const url = typeof part.image_url === "string"
        ? part.image_url
        : typeof part.image_url?.url === "string"
          ? part.image_url.url
          : typeof part.url === "string"
            ? part.url
            : "";
      const parsed = parseDataImageUrl(url);
      if (parsed) {
        images.push(parsed);
      } else if (url) {
        texts.push(`[Image URL: ${url}]`);
      }
    } else if (part.type === "tool_use" || part.type === "function_call") {
      const call = normalizeIncomingToolCalls([{
        id: part.id || part.call_id,
        function: {
          name: part.name,
          arguments: part.input ?? part.arguments,
        },
      }])[0];
      if (call) toolCalls.push(call);
    } else if (part.type === "tool_result" || part.type === "function_call_output") {
      const toolCallId = part.tool_use_id || part.call_id || "";
      if (toolCallId) {
        toolResults.push({
          role: "tool",
          tool_call_id: String(toolCallId),
          content: toolContentText(part.content ?? part.output ?? ""),
        });
      }
    }
  }
  return { text: texts.join("\n"), images, toolCalls, toolResults };
}

/** @param {string} url */
export function parseDataImageUrl(url) {
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(url || "").trim());
  if (!m) return null;
  const mimeType = m[1].toLowerCase();
  if (!ALLOWED_IMAGE_MIMES.has(mimeType)) return null;
  return { mimeType, data: m[2].replace(/\s+/g, "") };
}

/**
 * Normalize OpenAI `tools` definitions into compact `{ name, description, parameters }`.
 * @param {any} rawTools
 * @param {any} toolChoice
 */
export function normalizeTools(rawTools, toolChoice) {
  if (!Array.isArray(rawTools) || rawTools.length === 0 || toolChoice === "none") return [];
  const out = [];
  for (const item of rawTools) {
    if (!item || typeof item !== "object") continue;
    const fn = item.type === "function" && item.function ? item.function : item;
    if (typeof fn?.name !== "string" || !fn.name.trim()) continue;
    out.push({
      name: fn.name.trim(),
      description: typeof fn.description === "string" ? fn.description : "",
      parameters: fn.parameters && typeof fn.parameters === "object" ? fn.parameters : { type: "object", properties: {} },
    });
  }
  return out;
}

/**
 * Enforce caller tool constraints after model generation. This turns advisory
 * prompt instructions into a protocol guarantee.
 * @param {{ toolCalls?: any[], toolChoice?: any, parallelToolCalls?: boolean }} opts
 */
export function enforceToolPolicy({ toolCalls, toolChoice, parallelToolCalls }) {
  let calls = Array.isArray(toolCalls) ? [...toolCalls] : [];
  const required = toolChoice === "required";
  const forcedName = typeof toolChoice === "object" && toolChoice
    ? toolChoice.function?.name || toolChoice.name || ""
    : "";

  if (forcedName) {
    calls = calls.filter((call) => call?.function?.name === forcedName);
    if (calls.length === 0) {
      throw new DoubaoError(
        `Model did not emit the required tool call "${forcedName}".`,
        502,
        "TOOL_CHOICE_VIOLATION",
      );
    }
  } else if (required && calls.length === 0) {
    throw new DoubaoError(
      "Model did not emit a tool call required by tool_choice.",
      502,
      "TOOL_CHOICE_VIOLATION",
    );
  }
  if (parallelToolCalls === false) calls = calls.slice(0, 1);
  return calls;
}

/**
 * Compute a stable SHA-256 fingerprint for an ACP session prefix so turn N+1
 * matches the exact warm ACP session saved after turn N.
 * @param {{
 *   model: string,
 *   effort?: string,
 *   instructions: { role: string, content: string }[],
 *   tools: { name: string, description: string, parameters: any }[],
 *   messages: any[],
 *   toolChoice?: any,
 *   parallelToolCalls?: boolean,
 *   responseFormat?: any,
 * }} params
 */
export function computeSessionKey({
  model,
  effort,
  instructions,
  tools,
  messages,
  toolChoice,
  parallelToolCalls,
  responseFormat,
}) {
  const canonical = {
    model,
    effort: effort || "",
    instructions: instructions.map((i) => [i.role, i.content]),
    tools: tools.map((t) => [t.name, t.description, stableJson(t.parameters)]),
    messages: messages.map((m) => [
      m.role,
      m.content || "",
      m.tool_call_id || "",
      Array.isArray(m.tool_calls)
        ? m.tool_calls.map((tc) => [
            tc.function?.name || tc.name || "",
            normalizeArguments(tc.function?.arguments ?? tc.arguments) || "{}",
          ])
        : [],
      Array.isArray(m.imageDigests) ? m.imageDigests : [],
    ]),
    toolChoice: toolChoice || null,
    parallelToolCalls: parallelToolCalls !== false,
    responseFormat: responseFormat ?? null,
  };
  return createHash("sha256").update(stableJson(canonical)).digest("hex").slice(0, 32);
}

/**
 * Find the longest prefix in `conversation` that precedes the newest user/tool suffix
 * so we can look up a reusable ACP session.
 * Returns `{ prefix, delta }` where `delta` is the trailing user/tool messages since
 * the last assistant turn.
 * @param {any[]} conversation
 */
export function splitConversationForReuse(conversation) {
  let lastAssistant = -1;
  for (let i = conversation.length - 1; i >= 0; i--) {
    if (conversation[i].role === "assistant") {
      lastAssistant = i;
      break;
    }
  }
  if (lastAssistant < 0 || lastAssistant === conversation.length - 1) {
    return { prefix: [], delta: conversation };
  }
  return {
    prefix: conversation.slice(0, lastAssistant + 1),
    delta: conversation.slice(lastAssistant + 1),
  };
}

/**
 * Build the system & protocol header for a fresh ACP session.
 * Enforces 100% client-owned tool execution and high-distinction delimiter tags.
 * @param {{
 *   instructions: { role: string, content: string }[],
 *   tools: { name: string, description: string, parameters: any }[],
 *   toolChoice?: any,
 *   parallelToolCalls?: boolean,
 *   responseFormat?: any,
 *   hasImages?: boolean,
 * }} opts
 */
export function buildSessionHeader(opts) {
  const lines = [
    "[External Client Gateway Protocol]",
    "You are serving as the LLM backend for an external client.",
    opts.hasImages
      ? "CRITICAL: NEVER call your built-in Bash, Write, Edit, Glob, Grep, or WebSearch tools. Only use your built-in Read tool on explicitly attached [Attached image: ...] paths."
      : "CRITICAL: NEVER call ANY of your own built-in tools (Read, Write, Edit, Bash, Glob, Grep, WebSearch, NotebookEdit, etc.). All local workspace operations belong exclusively to the external client.",
  ];

  if (opts.tools.length > 0) {
    lines.push(
      `When you need the external client to execute a tool, emit one or more blocks using this EXACT format (outside code fences):`,
      `${TOOL_OPEN}{"name":"<tool_name>","arguments":{...}}${TOOL_CLOSE}`,
      "Rules for external tool calls:",
      "- Use ONLY tool names and parameter schemas declared in [External Tools] below.",
      "- Do NOT invent or simulate tool results; after emitting the final closing tag, stop immediately with NO trailing commentary, extra closing tags, or <system> blocks.",
      opts.parallelToolCalls === false
        ? "- Emit at most ONE tool call per turn."
        : "- You may emit multiple blocks in one turn for parallel tool calls.",
      "- When no tool is needed, answer directly in normal Markdown/text without using the tag.",
      "- If the user asks for an example of a tool call in text/Markdown, wrap the example inside a fenced code block (```) and do NOT invoke it.",
    );
    if (opts.toolChoice === "required") {
      lines.push("- tool_choice=required: You MUST emit at least one external tool call in this turn.");
    } else if (opts.toolChoice && typeof opts.toolChoice === "object") {
      const forced = opts.toolChoice.function?.name || opts.toolChoice.name;
      if (forced) lines.push(`- tool_choice forces tool "${forced}": You MUST call "${forced}".`);
    }
    lines.push("[External Tools]", JSON.stringify(opts.tools));
  }

  if (opts.responseFormat?.type === "json_object") {
    lines.push("Output ONLY a valid JSON object without Markdown fences.");
  } else if (opts.responseFormat?.type === "json_schema") {
    const schema = opts.responseFormat.json_schema?.schema ?? opts.responseFormat.schema;
    if (schema) {
      lines.push(`Output ONLY valid JSON matching this schema without Markdown fences: ${JSON.stringify(schema)}`);
    }
  }

  if (opts.instructions.length > 0) {
    lines.push("[Caller System Instructions]");
    for (const inst of opts.instructions) lines.push(inst.content);
  }
  return lines.join("\n");
}

/**
 * Format a slice of conversation messages into clean text for ACP.
 * @param {any[]} messages
 * @param {string[]} [imageNotes]
 */
export function formatMessages(messages, imageNotes = []) {
  const parts = [];
  for (const m of messages) {
    if (m.role === "user") {
      parts.push(messages.length === 1 && !m.tool_call_id ? m.content : `User:\n${m.content}`);
    } else if (m.role === "assistant") {
      const body = [];
      if (m.content) body.push(m.content);
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          const name = tc.function?.name || tc.name || "unknown";
          const rawArgs = tc.function?.arguments ?? tc.arguments ?? "{}";
          let argsObj = rawArgs;
          if (typeof rawArgs === "string") {
            try { argsObj = JSON.parse(rawArgs); } catch { /* keep raw */ }
          }
          body.push(`${TOOL_OPEN}${JSON.stringify({ name, arguments: argsObj })}${TOOL_CLOSE}`);
        }
      }
      parts.push(`Assistant:\n${body.join("\n")}`);
    } else if (m.role === "tool") {
      const label = m.name ? `${m.name} (${m.tool_call_id || "result"})` : (m.tool_call_id || "tool");
      parts.push(`External tool result [${label}]:\n${m.content}`);
    }
  }
  if (imageNotes.length > 0) parts.push(imageNotes.join("\n"));
  return parts.join("\n\n").trim();
}

/**
 * Materialize base64 data images into a session-private 0700 directory with 0600 files.
 * Validates prompt size BEFORE writing any bytes to disk.
 * @param {{ mimeType: string, data: string }[]} images
 * @param {string} basePromptWithoutImages
 * @param {number} [maxPromptBytes]
 */
export function materializeImages(images, basePromptWithoutImages, maxPromptBytes = MAX_PROMPT_BYTES) {
  if (!images || images.length === 0) {
    validatePromptText(basePromptWithoutImages, maxPromptBytes);
    return { dir: null, notes: [], cleanup: () => {} };
  }
  // Pre-materialization admission bound (worst-case path length per image)
  const pathBound = join(tmpdir(), "doubao-magpie-img-XXXXXX", "img-99.webp");
  const estimatedNotes = images.map((img) => `[Attached image: ${pathBound} (${img.mimeType}). Read this file to inspect the image.]`);
  validatePromptText(`${basePromptWithoutImages}\n\n${estimatedNotes.join("\n")}`, maxPromptBytes);

  const dir = mkdtempSync(join(tmpdir(), "doubao-magpie-img-"));
  chmodSync(dir, 0o700);
  const notes = [];
  const cleanup = () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } };
  try {
    for (let i = 0; i < images.length; i++) {
      const { mimeType, data } = images[i];
      const ext = ALLOWED_IMAGE_MIMES.get(mimeType) || ".png";
      const buf = Buffer.from(data, "base64");
      if (!isValidImageBuffer(mimeType, buf)) {
        notes.push(`[Attached image skipped: invalid or exceeds 20 MiB (${mimeType})]`);
        continue;
      }
      const filePath = join(dir, `img-${i}${ext}`);
      writeFileSync(filePath, buf, { mode: 0o600 });
      notes.push(`[Attached image: ${filePath} (${mimeType}). Read this file to inspect the image.]`);
    }
    return { dir, notes, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/**
 * Incrementally scan for an exact closing tag while ignoring occurrences inside JSON string literals.
 * @param {string} text
 * @param {{ pos: number, inString: boolean, escape: boolean }} state
 * @param {string} closeTag
 */
function advanceExactCloseScan(text, state, closeTag) {
  const limit = text.length;
  for (let i = state.pos; i < limit; i++) {
    const ch = text[i];
    if (state.inString) {
      if (state.escape) { state.escape = false; continue; }
      if (ch === "\\") { state.escape = true; continue; }
      if (ch === "\"") state.inString = false;
      continue;
    }
    if (ch === "\"") { state.inString = true; continue; }
    if (ch === closeTag[0]) {
      if (i + closeTag.length > limit) {
        state.pos = i;
        return null;
      }
      if (text.startsWith(closeTag, i)) {
        state.pos = i;
        return { index: i, length: closeTag.length, tag: closeTag };
      }
    }
  }
  state.pos = limit;
  return null;
}

/** @param {string} slice */
function isIncompleteToolClosePrefix(slice) {
  if (slice.length === 0 || slice.length >= MAX_TAG_TOKEN_LEN) return false;
  if (slice.includes(">") || slice.includes("\n") || slice.includes("\r")) return false;
  return slice === "<" || /^<\/[a-z0-9_\-\u4e00-\u9fff]{0,32}[ \t]{0,4}$/i.test(slice);
}

const KNOWN_OPEN_TAG_PREFIXES = [
  "<tool_call>",
  "<tool_calls>",
  "<tool-call>",
  "<tool-calls>",
  "<function_call>",
  "<function_calls>",
  "<function-call>",
  "<function-calls>",
  "<invoke>",
  "<点击>",
  "<调用>",
];

/**
 * ASCII-only case-insensitive prefix test so Unicode expansions (e.g. `İ` -> `i\u0307`)
 * never shift lengths or indices.
 * @param {string} text
 * @param {string} literalLower
 * @param {boolean} [allowEqual]
 */
function isAsciiCaseInsensitivePrefix(text, literalLower, allowEqual = false) {
  if (text.length === 0 || (allowEqual ? text.length > literalLower.length : text.length >= literalLower.length)) return false;
  for (let i = 0; i < text.length; i++) {
    let c = text.charCodeAt(i);
    if (c >= 65 && c <= 90) c += 32;
    if (c !== literalLower.charCodeAt(i)) return false;
  }
  return true;
}

/** @param {string} slice @param {boolean} toolsEnabled */
function isIncompleteTagPrefix(slice, toolsEnabled) {
  if (slice.length === 0 || slice.length >= MAX_ATTR_TAG_LEN) return false;
  if (slice.includes(">") || slice.includes("\n") || slice.includes("\r")) return false;
  if (slice.length < MAX_TAG_TOKEN_LEN && ASK_OPEN.startsWith(slice)) return true;
  if (!toolsEnabled) return false;
  if (slice === "<" || slice === "</") return true;
  if (slice.length < MAX_TAG_TOKEN_LEN && /^<\/[a-z0-9_\-\u4e00-\u9fff]{0,32}[ \t]{0,4}$/i.test(slice)) return true;
  for (const tag of KNOWN_OPEN_TAG_PREFIXES) {
    if (isAsciiCaseInsensitivePrefix(slice, tag)) return true;
    const bare = tag.slice(0, -1);
    if (slice.length >= bare.length && isAsciiCaseInsensitivePrefix(slice.slice(0, bare.length), bare, true)) {
      const rest = slice.slice(bare.length);
      if (/^[ \t]{0,4}$/.test(rest)) return true;
      if (/^[ \t]+(?:n(?:a(?:m(?:e(?:[ \t]*(?:=(?:[ \t]*(?:"[^"\r\n]{0,128}"?|'[^'\r\n]{0,128}'?)[ \t]{0,4})?)?)?)?)?)?)?$/i.test(rest)) {
        return true;
      }
    }
  }
  if (slice.length < MAX_TAG_TOKEN_LEN && /^<m(?:a(?:g[a-z0-9_-]{0,28}[ \t]{0,4})?)?$/i.test(slice)) return true;
  return false;
}

/**
 * Incrementally scan for any closing XML tag while ignoring occurrences inside JSON string literals.
 * @param {string} text
 * @param {{ pos: number, inString: boolean, escape: boolean }} state
 * @param {boolean} eof
 */
function advanceToolCloseScan(text, state, eof) {
  const limit = text.length;
  for (let i = state.pos; i < limit; i++) {
    const ch = text[i];
    if (state.inString) {
      if (state.escape) { state.escape = false; continue; }
      if (ch === "\\") { state.escape = true; continue; }
      if (ch === "\"") state.inString = false;
      continue;
    }
    if (ch === "\"") { state.inString = true; continue; }
    if (ch === "<") {
      const rest = text.slice(i);
      const match = ANY_TOOL_CLOSE_PREFIX_RE.exec(rest);
      if (match) {
        state.pos = i;
        return { index: i, length: match[0].length, tag: match[0] };
      }
      if (!eof && isIncompleteToolClosePrefix(rest)) {
        state.pos = i;
        return null;
      }
    }
  }
  state.pos = limit;
  return null;
}

/**
 * Find the earliest complete open/stray tool tag, `<interaction_ask>`, or boundary-anchored
 * post-tool runaway stop trigger in plain (non-code) buffer text.
 * @param {string} text
 * @param {{ toolsEnabled: boolean, checkStopTriggers: boolean, atBoundary: boolean, allowStrayClose: boolean }} opts
 */
function findEarliestProtocolToken(text, { toolsEnabled, checkStopTriggers, atBoundary, allowStrayClose }) {
  /** @type {{ kind: "tool_open" | "wrapper_open" | "stray_close" | "ask_open" | "stop", index: number, length: number, raw: string, attrName?: string } | null} */
  let best = null;
  const consider = (kind, index, length, raw, attrName) => {
    if (index < 0) return;
    if (!best || index < best.index) {
      best = { kind, index, length, raw, ...(attrName ? { attrName } : {}) };
    }
  };

  const askIdx = text.indexOf(ASK_OPEN);
  if (askIdx !== -1) consider("ask_open", askIdx, ASK_OPEN.length, ASK_OPEN);

  if (toolsEnabled) {
    TOOL_OPEN_SCAN_RE.lastIndex = 0;
    const openMatch = TOOL_OPEN_SCAN_RE.exec(text);
    if (openMatch) {
      consider("tool_open", openMatch.index, openMatch[0].length, openMatch[0], openMatch[1] || openMatch[2] || "");
    }

    if (allowStrayClose || atBoundary) {
      WRAPPER_OPEN_SCAN_RE.lastIndex = 0;
      let wm;
      while ((wm = WRAPPER_OPEN_SCAN_RE.exec(text)) !== null) {
        if (allowStrayClose || (wm.index === 0 ? atBoundary : text[wm.index - 1] === "\n")) {
          consider("wrapper_open", wm.index, wm[0].length, wm[0]);
          break;
        }
      }

      TOOL_CLOSE_SCAN_RE.lastIndex = 0;
      let cm;
      while ((cm = TOOL_CLOSE_SCAN_RE.exec(text)) !== null) {
        if (allowStrayClose || (cm.index === 0 ? atBoundary : text[cm.index - 1] === "\n")) {
          consider("stray_close", cm.index, cm[0].length, cm[0]);
          break;
        }
      }
    }
  }

  if (checkStopTriggers) {
    for (const re of POST_TOOL_STOP_REGEXES) {
      const m = re.exec(text);
      if (m) {
        const idx = m.index;
        const ok = idx === 0 ? atBoundary : text[idx - 1] === "\n";
        if (ok) consider("stop", idx, m[0].length, m[0]);
      }
    }
  }

  return best;
}

/**
 * Compute how many trailing chars to hold across chunk boundaries so split tags
 * or boundary-anchored stop triggers are never leaked prematurely.
 * @param {string} text
 * @param {{ toolsEnabled: boolean, checkStopTriggers: boolean, atBoundary: boolean }} opts
 */
function computeTailHold(text, { toolsEnabled, checkStopTriggers, atBoundary }) {
  let hold = 0;
  const lastLt = text.lastIndexOf("<");
  if (lastLt !== -1) {
    const tail = text.slice(lastLt);
    if (isIncompleteTagPrefix(tail, toolsEnabled)) {
      hold = Math.max(hold, tail.length);
    }
  }
  if (checkStopTriggers && atBoundary) {
    for (const literal of POST_TOOL_STOP_LITERALS) {
      if (isAsciiCaseInsensitivePrefix(text, literal)) {
        hold = Math.max(hold, text.length);
        break;
      }
    }
  }
  return hold;
}

/**
 * Guard nested-open rescue against skipping across Markdown code fences or unclosed backticks.
 * @param {string} prefix
 */
function hasMarkdownCodeContext(prefix) {
  if (/(?:^|\n)[ \t]{0,3}(?:>[ ]?)*(?:`{3,}|~{3,})/.test(prefix)) return true;
  let ticks = 0;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] === "`") ticks++;
  }
  return (ticks % 2) === 1;
}

/** @param {string} text @param {number} start @param {string} ch */
function runLength(text, start, ch) {
  let end = start;
  while (end < text.length && text[end] === ch) end++;
  return end - start;
}

/**
 * Deterministic single-pass repair for common LLM JSON glitches inside tool tags:
 * raw unescaped control chars inside string literals and trailing commas before `}` / `]`.
 * Only invoked when strict `JSON.parse` fails.
 * @param {string} text
 */
function repairJsonText(text) {
  let out = "";
  let inString = false;
  let escape = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) {
        out += ch;
        escape = false;
        continue;
      }
      if (ch === "\\") {
        out += ch;
        escape = true;
        continue;
      }
      if (ch === "\"") {
        out += ch;
        inString = false;
        continue;
      }
      const code = ch.charCodeAt(0);
      if (code < 0x20) {
        if (ch === "\n") out += "\\n";
        else if (ch === "\r") out += "\\r";
        else if (ch === "\t") out += "\\t";
        else out += `\\u${code.toString(16).padStart(4, "0")}`;
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] === "}" || text[j] === "]") continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Extract one JSON object from a tool tag. Code-fence wrappers and short,
 * protocol-specific labels are accepted before strict JSON parsing; if strict
 * parsing fails, a deterministic control-char/trailing-comma repair pass is tried.
 * @param {string} raw
 * @returns {{ value: any, repaired: boolean } | null}
 */
function parseTaggedJson(raw) {
  let text = raw.trim();
  let repaired = false;
  const strippedOpens = text.replace(LEADING_TOOL_OPENS_RE, "").trim();
  if (strippedOpens !== text) {
    text = strippedOpens;
    repaired = true;
  }
  const fenced = /^([`~]{3,})(?:json)?\s*\r?\n([\s\S]*)$/i.exec(text);
  if (fenced) {
    const closing = `${fenced[1][0]}`.repeat(fenced[1].length);
    const end = text.lastIndexOf(closing);
    if (end > fenced[0].indexOf("\n")) {
      const inner = text.slice(fenced[0].indexOf("\n") + 1, end).trim();
      if (inner) text = inner;
    }
  }
  text = text.replace(/^(?:json|payload|tool[_ -]?call)\s*(?::|-|=)?\s*/i, "").trim();
  const tryParse = (candidate) => {
    try {
      return { value: JSON.parse(candidate), repaired };
    } catch {
      const fixed = repairJsonText(candidate);
      if (fixed !== candidate) {
        try {
          return { value: JSON.parse(fixed), repaired: true };
        } catch {
          return null;
        }
      }
      return null;
    }
  };
  const direct = tryParse(text);
  if (direct) return direct;

  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  const prefix = text.slice(0, start);
  const suffix = text.slice(end + 1);
  const prefixOk = /^[\s`~]*(?:json|payload|tool[_ -]?call)?\s*(?::|-|=)?\s*[\s`~]*$/i.test(prefix);
  const suffixOk = /^[\s`~]*(?:json|end)?[\s`~]*$/i.test(suffix);
  if (!prefixOk || !suffixOk) return null;
  return tryParse(text.slice(start, end + 1));
}

/**
 * Monotonic streaming parser that separates:
 *  - Plain assistant Markdown/text (streamed immediately with zero buffering of code fences!)
 *  - `<tool_call>{...}</tool_call>` blocks (plus legacy `<magpie_tool_call>` & typo variants) → structured OpenAI `tool_calls`
 *  - Leaked `<interaction_ask>{...}</interaction_ask>` blocks → clean Markdown lists
 *  - Post-tool-call runaway continuations (`External tool result [...]`, `<system>`, etc.) → clean early stop
 */
export class StreamingReplyParser {
  /** @param {{ allowedTools?: Set<string>, toolsEnabled?: boolean }} [opts] */
  constructor(opts = {}) {
    this.allowedTools = opts.allowedTools ?? null;
    this.toolsEnabled = opts.toolsEnabled ?? false;
    this.buffer = "";
    this.inFence = false;
    this.fenceChar = "";
    this.fenceLen = 0;
    this.fenceQuoteDepth = 0;
    this.fenceLineAtStart = true;
    this.inlineTickLen = 0;
    this.inIndentedCode = false;
    this.atLineStart = true;
    this.afterToolTag = false;
    this.swallowLeadingNewline = false;
    /** @type {{ kind: "tool_open" | "ask_open", openTag: string, attrName?: string, pos: number, inString: boolean, escape: boolean } | null} */
    this.tagScan = null;
    /** @type {{ id: string, type: "function", function: { name: string, arguments: string } }[]} */
    this.toolCalls = [];
    this.fullText = "";
    this.hadAnomaly = false;
    this.stopTriggered = false;
    this.truncatedToolTag = false;
    this.lastToolSig = "";
    this.consecutiveSameTool = 0;
  }

  /**
   * Push a streaming text chunk and return the newly safe-to-emit visible text delta.
   * @param {string} chunk
   * @returns {string}
   */
  push(chunk) {
    if (!chunk || this.stopTriggered) return "";
    this.buffer += chunk;
    return this.drain(false);
  }

  /**
   * Flush any remaining buffered text at end of stream.
   * @returns {string}
   */
  finish() {
    if (this.stopTriggered) return "";
    return this.drain(true);
  }

  /** @param {boolean} eof */
  drain(eof) {
    const emitted = [];
    const emit = (text) => {
      if (!text) return;
      emitted.push(text);
      this.atLineStart = text.endsWith("\n");
      this.afterToolTag = false;
    };
    while (this.buffer.length > 0 && !this.stopTriggered) {
      if (this.swallowLeadingNewline) {
        if (this.buffer.startsWith("\r\n")) {
          this.buffer = this.buffer.slice(2);
          this.swallowLeadingNewline = false;
          this.atLineStart = true;
          continue;
        }
        if (this.buffer === "\r" && !eof) break;
        if (this.buffer.startsWith("\n")) {
          this.buffer = this.buffer.slice(1);
          this.swallowLeadingNewline = false;
          this.atLineStart = true;
          continue;
        }
        this.swallowLeadingNewline = false;
      }

      if (this.inFence) {
        const nl = this.buffer.indexOf("\n");
        const quotePrefix = this.fenceQuoteDepth > 0 ? `(?:>[ ]?){0,${this.fenceQuoteDepth}}` : "";
        if (nl === -1) {
          if (!this.fenceLineAtStart) {
            emit(this.buffer);
            this.buffer = "";
            break;
          }
          const prefixRe = new RegExp(`^ {0,3}${quotePrefix}(?:${this.fenceChar}+[ \\t]*\\r?)?$`);
          if (!eof && prefixRe.test(this.buffer)) {
            break;
          }
          const closeRe = new RegExp(`^ {0,3}${quotePrefix}${this.fenceChar}{${this.fenceLen},}[ \\t]*\\r?$`);
          if (eof && closeRe.test(this.buffer)) {
            this.inFence = false;
            this.fenceQuoteDepth = 0;
          } else {
            this.fenceLineAtStart = false;
          }
          emit(this.buffer);
          this.buffer = "";
          break;
        }
        const line = this.buffer.slice(0, nl + 1);
        this.buffer = this.buffer.slice(nl + 1);
        const wasLineStart = this.fenceLineAtStart;
        emit(line);
        this.atLineStart = true;
        this.fenceLineAtStart = true;
        if (wasLineStart) {
          const closeRe = new RegExp(`^ {0,3}${quotePrefix}${this.fenceChar}{${this.fenceLen},}[ \\t]*\\r?\\n$`);
          if (closeRe.test(line)) {
            this.inFence = false;
            this.fenceQuoteDepth = 0;
          }
        }
        continue;
      }

      if (this.inlineTickLen > 0) {
        let close = -1;
        let pendingRunAtEnd = false;
        const scanEnd = Math.min(this.buffer.length, MAX_INLINE_CODE_SPAN);
        for (let i = this.inlineTickLen; i < scanEnd; i++) {
          if (this.buffer[i] !== "`") continue;
          const len = runLength(this.buffer, i, "`");
          if (!eof && i + len === this.buffer.length) {
            pendingRunAtEnd = true;
            break;
          }
          if (len === this.inlineTickLen) {
            close = i;
            break;
          }
          i += len - 1;
        }
        if (close < 0) {
          const blankIdx = this.buffer.indexOf("\n\n", this.inlineTickLen);
          const hitBlank = blankIdx !== -1 && blankIdx < MAX_INLINE_CODE_SPAN;
          const exceededCap = this.buffer.length >= MAX_INLINE_CODE_SPAN;
          if (!pendingRunAtEnd && (hitBlank || exceededCap)) {
            emit(this.buffer.slice(0, this.inlineTickLen));
            this.buffer = this.buffer.slice(this.inlineTickLen);
            this.inlineTickLen = 0;
            continue;
          }
          if (eof) {
            emit(this.buffer);
            this.buffer = "";
            this.inlineTickLen = 0;
            break;
          }
          break;
        }
        const end = close + this.inlineTickLen;
        emit(this.buffer.slice(0, end));
        this.buffer = this.buffer.slice(end);
        this.inlineTickLen = 0;
        continue;
      }

      if (this.inIndentedCode) {
        const nl = this.buffer.indexOf("\n");
        const end = nl === -1 ? this.buffer.length : nl + 1;
        emit(this.buffer.slice(0, end));
        this.buffer = this.buffer.slice(end);
        if (nl !== -1) this.inIndentedCode = false;
        continue;
      }

      const lineStartHere = this.atLineStart;
      if (this.atLineStart && !this.tagScan) {
        let spaces = 0;
        while (this.buffer[spaces] === " ") spaces++;
        if (this.buffer[0] === "\t" || spaces >= 4 || (spaces <= 3 && this.buffer[spaces] === "\t")) {
          const nl = this.buffer.indexOf("\n");
          const end = nl === -1 ? this.buffer.length : nl + 1;
          emit(this.buffer.slice(0, end));
          this.buffer = this.buffer.slice(end);
          this.inIndentedCode = nl === -1;
          continue;
        }
        if (spaces > 0 && spaces === this.buffer.length && !eof) break;

        // Support optional blockquote prefix (`> `, `> > `) before fenced code blocks
        let pos = spaces;
        let quoteDepth = 0;
        while (pos < this.buffer.length && this.buffer[pos] === ">") {
          quoteDepth++;
          pos++;
          if (this.buffer[pos] === " ") pos++;
        }
        if (quoteDepth > 0 && pos === this.buffer.length && !eof) break;
        const first = this.buffer[pos];
        if (first === "`" || first === "~") {
          const len = runLength(this.buffer, pos, first);
          const runEnd = pos + len;
          if (!eof && runEnd === this.buffer.length) break;
          if (len >= 3) {
            const nl = this.buffer.indexOf("\n", runEnd);
            if (first === "`") {
              if (nl === -1 && !eof && this.buffer.length - runEnd < 128 && !this.buffer.includes("`", runEnd)) {
                break;
              }
              const infoSlice = nl === -1 ? this.buffer.slice(runEnd) : this.buffer.slice(runEnd, nl);
              if (infoSlice.includes("`")) {
                if (pos > 0) {
                  emit(this.buffer.slice(0, pos));
                  this.buffer = this.buffer.slice(pos);
                }
                this.atLineStart = false;
                this.inlineTickLen = len;
                continue;
              }
            }
            const end = nl === -1 ? this.buffer.length : nl + 1;
            emit(this.buffer.slice(0, end));
            this.buffer = this.buffer.slice(end);
            this.inFence = true;
            this.fenceChar = first;
            this.fenceLen = len;
            this.fenceQuoteDepth = quoteDepth;
            this.fenceLineAtStart = nl !== -1;
            continue;
          }
        }
        this.atLineStart = false;
      }

      const checkStopTriggers = this.toolsEnabled && this.toolCalls.length > 0;
      const atBoundary = lineStartHere || this.afterToolTag;
      const allowStrayClose = this.toolCalls.length > 0 || this.afterToolTag;
      const proto = this.tagScan
        ? { kind: this.tagScan.kind, index: 0, length: this.tagScan.openTag.length, raw: this.tagScan.openTag, attrName: this.tagScan.attrName }
        : findEarliestProtocolToken(this.buffer, { toolsEnabled: this.toolsEnabled, checkStopTriggers, atBoundary, allowStrayClose });

      if (!this.tagScan) {
        const protoIdx = proto ? proto.index : -1;
        const tickIdx = this.buffer.indexOf("`");
        const nextNl = this.buffer.indexOf("\n");
        const nextToken = tickIdx === -1
          ? protoIdx
          : protoIdx === -1
            ? tickIdx
            : Math.min(tickIdx, protoIdx);

        if (nextNl !== -1 && (nextToken === -1 || nextNl < nextToken)) {
          emit(this.buffer.slice(0, nextNl + 1));
          this.buffer = this.buffer.slice(nextNl + 1);
          this.atLineStart = true;
          continue;
        }
        if (tickIdx !== -1 && (protoIdx === -1 || tickIdx < protoIdx)) {
          if (tickIdx > 0) {
            emit(this.buffer.slice(0, tickIdx));
            this.buffer = this.buffer.slice(tickIdx);
            continue;
          }
          const len = runLength(this.buffer, 0, "`");
          if (!eof && len === this.buffer.length) break;
          this.inlineTickLen = len;
          continue;
        }

        if (!proto) {
          if (eof && this.toolsEnabled) {
            const trimmedTail = this.buffer.trim();
            if (trimmedTail.length >= 2 && trimmedTail.startsWith("<") && !trimmedTail.startsWith("</") && isIncompleteTagPrefix(trimmedTail, true)) {
              this.hadAnomaly = true;
              this.truncatedToolTag = true;
            }
          }
          const hold = eof ? 0 : computeTailHold(this.buffer, { toolsEnabled: this.toolsEnabled, checkStopTriggers, atBoundary });
          const safeLen = this.buffer.length - hold;
          if (safeLen > 0) {
            emit(this.buffer.slice(0, safeLen));
            this.buffer = this.buffer.slice(safeLen);
          } else {
            this.atLineStart = lineStartHere;
          }
          break;
        }

        if (proto.index > 0) {
          emit(this.buffer.slice(0, proto.index));
          this.buffer = this.buffer.slice(proto.index);
          continue;
        }

        if (proto.kind === "stop") {
          this.hadAnomaly = true;
          this.stopTriggered = true;
          this.buffer = "";
          break;
        }

        if (proto.kind === "stray_close" || proto.kind === "wrapper_open") {
          this.hadAnomaly = true;
          this.buffer = this.buffer.slice(proto.length);
          this.afterToolTag = true;
          this.swallowLeadingNewline = true;
          continue;
        }

        this.tagScan = {
          kind: proto.kind,
          openTag: proto.raw,
          ...(proto.attrName ? { attrName: proto.attrName } : {}),
          pos: proto.length,
          inString: false,
          escape: false,
        };
      }

      const scan = this.tagScan;
      let closeMatch = scan.kind === "tool_open"
        ? advanceToolCloseScan(this.buffer, scan, eof)
        : advanceExactCloseScan(this.buffer, scan, ASK_CLOSE);

      if (closeMatch && Buffer.byteLength(this.buffer.slice(0, closeMatch.index + closeMatch.length), "utf8") > MAX_OPEN_TAG_BYTES) {
        this.hadAnomaly = true;
        emit(scan.openTag);
        this.buffer = this.buffer.slice(scan.openTag.length);
        this.tagScan = null;
        continue;
      }

      const currentSpanBytes = Buffer.byteLength(this.buffer, "utf8");
      if (!closeMatch && scan.kind === "tool_open" && scan.inString && (eof || currentSpanBytes > MAX_OPEN_TAG_BYTES)) {
        // Fallback when an unescaped quote inside JSON fooled string-aware scanning:
        // locate the first closing tag ignoring string state so subsequent tool calls survive.
        ANY_TOOL_CLOSE_SCAN_RE.lastIndex = scan.openTag.length;
        const fallback = ANY_TOOL_CLOSE_SCAN_RE.exec(this.buffer);
        if (fallback && Buffer.byteLength(this.buffer.slice(0, fallback.index + fallback[0].length), "utf8") <= MAX_OPEN_TAG_BYTES) {
          closeMatch = { index: fallback.index, length: fallback[0].length, tag: fallback[0] };
          this.hadAnomaly = true;
        }
      }

      if (!closeMatch) {
        if (!eof && currentSpanBytes > MAX_OPEN_TAG_BYTES) {
          this.hadAnomaly = true;
          emit(scan.openTag);
          this.buffer = this.buffer.slice(scan.openTag.length);
          this.tagScan = null;
          continue;
        }
        if (eof) {
          this.hadAnomaly = true;
          if (scan.kind === "tool_open") this.truncatedToolTag = true;
          emit(this.buffer);
          this.buffer = "";
          this.tagScan = null;
        }
        break;
      }

      const rawInner = this.buffer.slice(scan.openTag.length, closeMatch.index);
      const inner = rawInner.trim();
      const restAfterClose = this.buffer.slice(closeMatch.index + closeMatch.length);
      this.tagScan = null;

      if (scan.kind === "tool_open") {
        if (scan.openTag !== TOOL_OPEN || closeMatch.tag !== TOOL_CLOSE) {
          this.hadAnomaly = true;
        }
        const parsed = this.parseToolCall(inner, scan.attrName);
        if (parsed) {
          this.buffer = restAfterClose;
          if (parsed.repaired) this.hadAnomaly = true;
          const sig = `${parsed.call.function.name}\0${parsed.call.function.arguments}`;
          if (sig === this.lastToolSig) {
            this.consecutiveSameTool++;
          } else {
            this.lastToolSig = sig;
            this.consecutiveSameTool = 1;
          }
          if (this.consecutiveSameTool <= MAX_CONSECUTIVE_DUPLICATE_CALLS) {
            this.toolCalls.push(parsed.call);
          } else {
            this.hadAnomaly = true;
          }
          this.afterToolTag = true;
          this.swallowLeadingNewline = true;
        } else {
          this.hadAnomaly = true;
          // If an unclosed malformed open tag preceded a nested valid open tag (not inside Markdown code), rescue the nested tag.
          TOOL_OPEN_SCAN_RE.lastIndex = 0;
          const nested = TOOL_OPEN_SCAN_RE.exec(rawInner);
          if (nested && nested.index > 0 && !hasMarkdownCodeContext(rawInner.slice(0, nested.index))) {
            emit(`${scan.openTag}${rawInner.slice(0, nested.index)}`);
            this.buffer = `${rawInner.slice(nested.index)}${closeMatch.tag}${restAfterClose}`;
          } else {
            this.buffer = restAfterClose;
            emit(`${scan.openTag}${rawInner}${closeMatch.tag}`);
          }
        }
      } else {
        this.buffer = restAfterClose;
        const formatted = formatInteractionAsk(inner);
        emit(formatted ?? `${ASK_OPEN}${rawInner}${ASK_CLOSE}`);
      }
    }
    const result = emitted.join("");
    this.fullText += result;
    return result;
  }

  /**
   * @param {string} rawJson
   * @param {string} [attrName]
   * @returns {{ call: { id: string, type: "function", function: { name: string, arguments: string } }, repaired: boolean } | null}
   */
  parseToolCall(rawJson, attrName) {
    let body = rawJson;
    let repaired = false;
    if (attrName) {
      repaired = true;
      const strippedArgTag = body.replace(/^<arguments[ \t]{0,4}>/i, "").trim();
      if (strippedArgTag !== body) body = strippedArgTag;
      const parsedArgs = parseTaggedJson(body);
      if (!parsedArgs || !isPlainObject(parsedArgs.value)) return null;
      const name = attrName.trim();
      if (!name || (this.allowedTools && !this.allowedTools.has(name))) return null;
      const args = normalizeArguments(parsedArgs.value);
      if (!args) return null;
      return {
        repaired: true,
        call: {
          id: `call_${randomBytes(12).toString("hex")}`,
          type: /** @type {const} */ ("function"),
          function: { name, arguments: args },
        },
      };
    }
    const parsed = parseTaggedJson(body);
    if (!parsed) return null;
    const obj = parsed.value;
    if (!isPlainObject(obj) || typeof obj.name !== "string" || !obj.name.trim()) return null;
    const name = obj.name.trim();
    if (this.allowedTools && !this.allowedTools.has(name)) return null;
    let rawArgs = obj.arguments;
    repaired = parsed.repaired;
    if (rawArgs === undefined) {
      if (obj.parameters !== undefined) {
        rawArgs = obj.parameters;
        repaired = true;
      } else if (obj.input !== undefined) {
        rawArgs = obj.input;
        repaired = true;
      }
    }
    const args = normalizeArguments(rawArgs);
    if (!args) return null;
    return {
      repaired,
      call: {
        id: `call_${randomBytes(12).toString("hex")}`,
        type: /** @type {const} */ ("function"),
        function: { name, arguments: args },
      },
    };
  }
}

/**
 * Format leaked Doubao `<interaction_ask>` JSON payload into clean Markdown.
 * @param {string} raw
 */
function formatInteractionAsk(raw) {
  const parsed = parseTaggedJson(raw);
  const obj = parsed?.value;
  const questions = Array.isArray(obj?.questions) ? obj.questions : null;
  if (!questions || questions.length === 0) return null;
  const lines = [];
  for (const q of questions) {
    const title = String(q?.display_message || q?.question || "").trim();
    if (title) lines.push(`**${title}**`);
    if (Array.isArray(q?.options)) {
      for (const opt of q.options) {
        const label = String(opt?.label || opt || "").trim();
        const desc = String(opt?.description || "").trim();
        if (label) lines.push(desc ? `- **${label}**：${desc}` : `- ${label}`);
      }
    }
  }
  return lines.length > 0 ? `\n\n${lines.join("\n")}\n\n` : null;
}
