/**
 * Structured provider errors with HTTP status mapping and actionable hints
 * verified against Doubao CLI 2.38.4 ACP behavior.
 */
export class DoubaoError extends Error {
  /**
   * @param {string} message
   * @param {number} [status]
   * @param {string} [code]
   * @param {Record<string, unknown>} [extra]
   */
  constructor(message, status = 502, code = "DOUBAO_ERROR", extra = {}) {
    super(message);
    this.name = "DoubaoError";
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}

/**
 * Append concrete next-step guidance for verified Doubao CLI 2.38.4 errors
 * while preserving the original message and code.
 * @param {{ message: string, code: string, status?: number }} error
 */
export function withErrorHint(error) {
  const { code, message } = error;
  let hint = "";
  if (code === "DOUBAO_LOGIN_REQUIRED" || code === "EXIT_4" || error.status === 401) {
    if (!/\bdoubao login\b/.test(message)) {
      hint = "Run `doubao login` on the Doubao CLI host (or check bridge token) and try again.";
    }
  } else if (
    code === "DOUBAO_CAPACITY_EXCEEDED"
    || code === "TOO_MANY_TURNS"
    || error.status === 429
    || (code === "DOUBAO_INTERNAL_ERROR"
      && /^(?:Too many requests|The service is busy)\. Please try again later\.(?: \(error code \d+\))?(?:\r?\n|$)/.test(message))
  ) {
    hint = "Pause briefly before retrying; avoid tight retry loops.";
  } else if (code === "PROMPT_TOO_LARGE" || code === "DOUBAO_MESSAGE_TOO_LONG") {
    hint = "Shorten conversation history or remove large attachments/tools, then retry.";
  }
  return hint ? { ...error, message: `${message}\n${hint}` } : error;
}

/**
 * Normalize an unknown error into an HTTP-friendly payload.
 * @param {unknown} error
 */
export function normalizeError(error) {
  if (error instanceof DoubaoError) {
    const hinted = withErrorHint({ message: error.message, code: error.code, status: error.status });
    return {
      status: error.status >= 400 && error.status <= 599 ? error.status : 502,
      code: hinted.code,
      message: hinted.message,
    };
  }
  if (error && typeof error === "object" && "code" in error && "message" in error) {
    const obj = /** @type {{ code?: unknown, message?: unknown, status?: unknown }} */ (error);
    const rpcCode = typeof obj.code === "number" ? obj.code : undefined;
    const message = String(obj.message || "Doubao ACP request failed");
    if (rpcCode === -32000 || /login_required|未登录|not logged in/i.test(message)) {
      return normalizeError(new DoubaoError(message, 401, "DOUBAO_LOGIN_REQUIRED"));
    }
    if (rpcCode === -32901 || /session_busy|busy/i.test(message)) {
      return normalizeError(new DoubaoError(message, 429, "DOUBAO_SESSION_BUSY"));
    }
    if (rpcCode === -32602) {
      return normalizeError(new DoubaoError(message, 400, "DOUBAO_INVALID_ARGUMENTS"));
    }
    if (rpcCode === -32603) {
      const isRate = /^(?:Too many requests|The service is busy)/i.test(message);
      return normalizeError(new DoubaoError(message, isRate ? 429 : 502, isRate ? "DOUBAO_CAPACITY_EXCEEDED" : "DOUBAO_INTERNAL_ERROR"));
    }
    const status = typeof obj.status === "number" && obj.status >= 400 && obj.status <= 599 ? obj.status : 502;
    return normalizeError(new DoubaoError(message, status, String(obj.code || "DOUBAO_ERROR")));
  }
  if (error instanceof Error) {
    if (error.name === "AbortError") {
      return { status: 499, code: "REQUEST_CANCELLED", message: "Request cancelled by client." };
    }
    return { status: 502, code: "DOUBAO_ERROR", message: error.message };
  }
  return { status: 502, code: "DOUBAO_ERROR", message: String(error) };
}

/**
 * Build an OpenAI-compatible JSON error Response.
 * @param {unknown} error
 */
export function errorResponse(error) {
  const { status, code, message } = normalizeError(error);
  const type = status === 401
    ? "authentication_error"
    : status === 429
      ? "rate_limit_error"
      : status === 400 || status === 413
        ? "invalid_request_error"
        : "upstream_error";
  return new Response(
    JSON.stringify({ error: { message, type, code } }),
    {
      status: status === 499 ? 499 : status,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    },
  );
}

/**
 * Strip noisy `[cli-chat]` JSON log lines from stderr and bound length.
 * @param {string} stderr
 * @param {number} [limit]
 */
export function summarizeStderr(stderr, limit = 2000) {
  const lines = String(stderr || "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("[cli-chat]"));
  const text = lines.join("\n").trim();
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}
