import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DoubaoError } from "./errors.mjs";
import { MAX_PROMPT_BYTES, validatePromptText } from "./limits.mjs";

export const TOOL_OPEN = "<magpie_tool_call>";
export const TOOL_CLOSE = "</magpie_tool_call>";
const ASK_OPEN = "<interaction_ask>";
const ASK_CLOSE = "</interaction_ask>";
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const ALLOWED_IMAGE_MIMES = new Map([
  ["image/png", ".png"],
  ["image/jpeg", ".jpg"],
  ["image/jpg", ".jpg"],
  ["image/webp", ".webp"],
  ["image/gif", ".gif"],
]);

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
    const { text, images } = extractContent(m.content);
    if (role === "system" || role === "developer") {
      if (text) instructions.push({ role, content: text });
      continue;
    }
    const entry = {
      role,
      content: text,
      ...(Array.isArray(m.tool_calls) && m.tool_calls.length ? { tool_calls: m.tool_calls } : {}),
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
  if (typeof content === "string") return { text: content, images: [] };
  if (!Array.isArray(content)) return { text: content == null ? "" : String(content), images: [] };
  const texts = [];
  const images = [];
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
    }
  }
  return { text: texts.join("\n"), images };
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
 * Compute a stable SHA-256 fingerprint for an ACP session prefix so turn N+1
 * matches the exact warm ACP session saved after turn N.
 * @param {{
 *   model: string,
 *   effort?: string,
 *   instructions: { role: string, content: string }[],
 *   tools: { name: string, description: string, parameters: any }[],
 *   messages: any[],
 * }} params
 */
export function computeSessionKey({ model, effort, instructions, tools, messages }) {
  const canonical = {
    model,
    effort: effort || "",
    instructions: instructions.map((i) => [i.role, i.content]),
    tools: tools.map((t) => [t.name, t.description, t.parameters]),
    messages: messages.map((m) => [
      m.role,
      m.content || "",
      m.tool_call_id || "",
      Array.isArray(m.tool_calls)
        ? m.tool_calls.map((tc) => [tc.function?.name || tc.name || "", tc.function?.arguments || ""])
        : [],
    ]),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 32);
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
      "- Do NOT invent or simulate tool results; stop after emitting the tool call block(s).",
      opts.parallelToolCalls === false
        ? "- Emit at most ONE tool call per turn."
        : "- You may emit multiple blocks in one turn for parallel tool calls.",
      "- When no tool is needed, answer directly in normal Markdown/text without using the tag.",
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
  } else if (opts.responseFormat?.type === "json_schema" && opts.responseFormat.json_schema?.schema) {
    lines.push(`Output ONLY valid JSON matching this schema without Markdown fences: ${JSON.stringify(opts.responseFormat.json_schema.schema)}`);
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
      if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) {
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
 * Scan for a closing tag while ignoring occurrences inside JSON string literals.
 * @param {string} text
 * @param {number} from
 * @param {string} closeTag
 */
function findTagCloseOutsideJsonString(text, from, closeTag) {
  let inString = false;
  let escape = false;
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) { escape = false; continue; }
      if (ch === "\\") { escape = true; continue; }
      if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") { inString = true; continue; }
    if (text.startsWith(closeTag, i)) return i;
  }
  return -1;
}

/**
 * Monotonic streaming parser that separates:
 *  - Plain assistant Markdown/text (streamed immediately with zero buffering of code fences!)
 *  - `<magpie_tool_call>{...}</magpie_tool_call>` blocks → structured OpenAI `tool_calls`
 *  - Leaked `<interaction_ask>{...}</interaction_ask>` blocks → clean Markdown lists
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
    this.atLineStart = true;
    this.swallowLeadingNewline = false;
    /** @type {{ id: string, type: "function", function: { name: string, arguments: string } }[]} */
    this.toolCalls = [];
    this.fullText = "";
  }

  /**
   * Push a streaming text chunk and return the newly safe-to-emit visible text delta.
   * @param {string} chunk
   * @returns {string}
   */
  push(chunk) {
    if (!chunk) return "";
    this.buffer += chunk;
    return this.drain(false);
  }

  /**
   * Flush any remaining buffered text at end of stream.
   * @returns {string}
   */
  finish() {
    return this.drain(true);
  }

  /** @param {boolean} eof */
  drain(eof) {
    let emitted = "";
    while (this.buffer.length > 0) {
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

      // Update fenced-code state line by line when not inside a tag
      const openCandidates = this.toolsEnabled ? [TOOL_OPEN, ASK_OPEN] : [ASK_OPEN];

      // Find earliest tag outside fences
      if (this.inFence) {
        const nl = this.buffer.indexOf("\n");
        if (nl === -1) {
          if (eof) {
            emitted += this.buffer;
            this.buffer = "";
          } else if (this.buffer.length > 16 && !/^\s*[`~]/.test(this.buffer)) {
            // Definitely not a fence closing line; emit safely
            emitted += this.buffer;
            this.atLineStart = false;
            this.buffer = "";
          }
          break;
        }
        const line = this.buffer.slice(0, nl + 1);
        this.buffer = this.buffer.slice(nl + 1);
        emitted += line;
        this.atLineStart = true;
        const closeRe = new RegExp(`^\\s*${this.fenceChar}{${this.fenceLen},}\\s*$`);
        if (closeRe.test(line.replace(/\r?\n$/, ""))) {
          this.inFence = false;
        }
        continue;
      }

      // Check if a fence opens at the start of the current line
      if (this.atLineStart) {
        const fencePrefix = /^\s{0,3}(`{3,}|~{3,})/.exec(this.buffer);
        if (fencePrefix) {
          const nl = this.buffer.indexOf("\n");
          if (nl === -1 && !eof) break;
          const end = nl === -1 ? this.buffer.length : nl + 1;
          const line = this.buffer.slice(0, end);
          this.buffer = this.buffer.slice(end);
          emitted += line;
          this.inFence = true;
          this.fenceChar = fencePrefix[1][0];
          this.fenceLen = fencePrefix[1].length;
          this.atLineStart = nl !== -1;
          continue;
        }
        // Hold partial potential fence prefix at line start (e.g. "``")
        if (!eof && /^\s{0,3}[`~]{1,2}$/.test(this.buffer)) break;
      }

      // Find earliest `<` that could start a known tag or a newline that might open a fence
      let earliestTag = -1;
      let matchedOpen = "";
      for (const tag of openCandidates) {
        const idx = this.buffer.indexOf(tag);
        if (idx !== -1 && (earliestTag === -1 || idx < earliestTag)) {
          earliestTag = idx;
          matchedOpen = tag;
        }
      }

      const nextNl = this.buffer.indexOf("\n");
      if (nextNl !== -1 && (earliestTag === -1 || nextNl < earliestTag)) {
        const line = this.buffer.slice(0, nextNl + 1);
        this.buffer = this.buffer.slice(nextNl + 1);
        emitted += line;
        this.atLineStart = true;
        continue;
      }

      if (earliestTag > 0) {
        const before = this.buffer.slice(0, earliestTag);
        this.buffer = this.buffer.slice(earliestTag);
        emitted += before;
        this.atLineStart = before.endsWith("\n");
        continue;
      }

      if (earliestTag === 0) {
        const closeTag = matchedOpen === TOOL_OPEN ? TOOL_CLOSE : ASK_CLOSE;
        const closeIdx = findTagCloseOutsideJsonString(this.buffer, matchedOpen.length, closeTag);
        if (closeIdx === -1) {
          if (eof) {
            // Unclosed tag at EOF: emit raw so content is never silently dropped
            emitted += this.buffer;
            this.buffer = "";
          }
          break;
        }
        const inner = this.buffer.slice(matchedOpen.length, closeIdx).trim();
        this.buffer = this.buffer.slice(closeIdx + closeTag.length);
        if (matchedOpen === TOOL_OPEN) {
          const parsed = this.parseToolCall(inner);
          if (parsed) {
            this.toolCalls.push(parsed);
            this.swallowLeadingNewline = true;
          } else {
            // Malformed or unknown tool: fall back to emitting original block visibly
            emitted += `${TOOL_OPEN}${inner}${TOOL_CLOSE}`;
          }
        } else {
          const formatted = formatInteractionAsk(inner);
          emitted += formatted ?? `${ASK_OPEN}${inner}${ASK_CLOSE}`;
        }
        continue;
      }

      // No full tag found yet — check if buffer ends with a partial prefix of any open tag
      let hold = 0;
      if (!eof) {
        for (const tag of openCandidates) {
          const maxLen = Math.min(tag.length - 1, this.buffer.length);
          for (let len = maxLen; len >= 1; len--) {
            if (this.buffer.endsWith(tag.slice(0, len))) {
              if (len > hold) hold = len;
              break;
            }
          }
        }
      }
      const safeLen = this.buffer.length - hold;
      if (safeLen > 0) {
        const out = this.buffer.slice(0, safeLen);
        this.buffer = this.buffer.slice(safeLen);
        emitted += out;
        this.atLineStart = out.endsWith("\n");
      }
      break;
    }
    this.fullText += emitted;
    return emitted;
  }

  /** @param {string} rawJson */
  parseToolCall(rawJson) {
    let obj;
    try { obj = JSON.parse(rawJson); } catch { return null; }
    if (!obj || typeof obj !== "object" || typeof obj.name !== "string" || !obj.name.trim()) return null;
    const name = obj.name.trim();
    if (this.allowedTools && !this.allowedTools.has(name)) return null;
    const args = obj.arguments && typeof obj.arguments === "object"
      ? JSON.stringify(obj.arguments)
      : typeof obj.arguments === "string"
        ? obj.arguments
        : "{}";
    return {
      id: `call_${randomBytes(12).toString("hex")}`,
      type: /** @type {const} */ ("function"),
      function: { name, arguments: args },
    };
  }
}

/**
 * Format leaked Doubao `<interaction_ask>` JSON payload into clean Markdown.
 * @param {string} raw
 */
function formatInteractionAsk(raw) {
  let obj;
  try { obj = JSON.parse(raw); } catch { return null; }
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
