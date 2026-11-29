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
    /** @type {number | undefined} */
    this.retryAfter = undefined;
    Object.assign(this, extra);
  }
}

const DEFAULT_RETRY_AFTER_SECONDS = {
  TOO_MANY_TURNS: 1,
  DOUBAO_SESSION_BUSY: 1,
  DOUBAO_CAPACITY_EXCEEDED: 5,
};

/** @param {unknown} raw */
function normalizeRetryAfter(raw) {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const seconds = Math.ceil(Number(raw));
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}

/** @param {{ code?: string, status?: number, retryAfter?: unknown }} error */
export function retryAfterSeconds(error) {
  return normalizeRetryAfter(error.retryAfter)
    ?? (error.status === 429 ? DEFAULT_RETRY_AFTER_SECONDS[error.code] ?? 1 : undefined);
}

/** @param {number} status */
export function errorTypeForStatus(status) {
  if (status === 401) return "authentication_error";
  if (status === 429) return "rate_limit_error";
  if (status === 400 || status === 413) return "invalid_request_error";
  if (status === 499) return "request_cancelled";
  return "upstream_error";
}

/**
 * Append concrete next-step guidance for verified Doubao CLI 2.38.4 errors
 * while preserving the original message and code.
 * @param {{ message: string, code: string, status?: number, retryAfter?: unknown }} error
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
  if (!hint || message.includes(hint)) return error;
  return { ...error, message: `${message}\n${hint}` };
}

/**
 * Normalize an unknown error into an HTTP-friendly payload.
 * @param {unknown} error
 */
export function normalizeError(error) {
  if (error instanceof DoubaoError) {
    const hinted = withErrorHint({
      message: error.message,
      code: error.code,
      status: error.status,
      ...(error.retryAfter !== undefined ? { retryAfter: error.retryAfter } : {}),
    });
    const retryAfter = retryAfterSeconds({
      status: hinted.status,
      code: hinted.code,
      retryAfter: hinted.retryAfter,
    });
    return {
      status: error.status >= 400 && error.status <= 599 ? error.status : 502,
      code: hinted.code,
      message: hinted.message,
      ...(retryAfter ? { retryAfter } : {}),
    };
  }
  if (error && typeof error === "object" && /** @type {any} */ (error).name === "AbortError") {
    return { status: 499, code: "REQUEST_CANCELLED", message: "Request cancelled by client." };
  }
  if (error && typeof error === "object" && "code" in error && "message" in error) {
    const obj = /** @type {{ code?: unknown, message?: unknown, status?: unknown, retryAfter?: unknown }} */ (error);
    const message = String(obj.message || "Doubao ACP request failed");
    const retryAfter = normalizeRetryAfter(obj.retryAfter);
    const extra = retryAfter ? { retryAfter } : {};

    // Already-normalized Bridge/provider error objects keep their exact code, status, and retryAfter.
    if (typeof obj.code === "string" && obj.code.trim()) {
      const code = obj.code.trim();
      const status = typeof obj.status === "number" && obj.status >= 400 && obj.status <= 599
        ? obj.status
        : code === "DOUBAO_LOGIN_REQUIRED"
          ? 401
          : code === "DOUBAO_CAPACITY_EXCEEDED" || code === "TOO_MANY_TURNS" || code === "DOUBAO_SESSION_BUSY"
            ? 429
            : 502;
      return normalizeError(new DoubaoError(message, status, code, extra));
    }

    const rpcCode = typeof obj.code === "number" ? obj.code : undefined;
    if (rpcCode === -32000 || /login_required|未登录|not logged in/i.test(message)) {
      return normalizeError(new DoubaoError(message, 401, "DOUBAO_LOGIN_REQUIRED", extra));
    }
    if (rpcCode === -32602) {
      return normalizeError(new DoubaoError(message, 400, "DOUBAO_INVALID_ARGUMENTS", extra));
    }
    if (rpcCode === -32603) {
      const isRate = /^(?:Too many requests|The service is busy)/i.test(message);
      if (isRate) {
        return normalizeError(new DoubaoError(
          message,
          429,
          "DOUBAO_CAPACITY_EXCEEDED",
          { retryAfter: retryAfter ?? DEFAULT_RETRY_AFTER_SECONDS.DOUBAO_CAPACITY_EXCEEDED },
        ));
      }
      if (/session_busy|\bbusy\b/i.test(message)) {
        return normalizeError(new DoubaoError(message, 429, "DOUBAO_SESSION_BUSY", { retryAfter: retryAfter ?? 1 }));
      }
      return normalizeError(new DoubaoError(message, 502, "DOUBAO_INTERNAL_ERROR", extra));
    }
    if (/^(?:Too many requests|The service is busy)/i.test(message)) {
      return normalizeError(new DoubaoError(
        message,
        429,
        "DOUBAO_CAPACITY_EXCEEDED",
        { retryAfter: retryAfter ?? DEFAULT_RETRY_AFTER_SECONDS.DOUBAO_CAPACITY_EXCEEDED },
      ));
    }
    if (rpcCode === -32901 || /session_busy|busy/i.test(message)) {
      return normalizeError(new DoubaoError(message, 429, "DOUBAO_SESSION_BUSY", { retryAfter: retryAfter ?? 1 }));
    }
    const status = typeof obj.status === "number" && obj.status >= 400 && obj.status <= 599 ? obj.status : 502;
    return normalizeError(new DoubaoError(message, status, String(obj.code || "DOUBAO_ERROR"), extra));
  }
  if (error instanceof Error) {
    return { status: 502, code: "DOUBAO_ERROR", message: error.message };
  }
  return { status: 502, code: "DOUBAO_ERROR", message: String(error) };
}

/**
 * Build an OpenAI-compatible JSON error Response.
 * @param {unknown} error
 */
export function errorResponse(error) {
  const { status, code, message, retryAfter } = normalizeError(error);
  const type = errorTypeForStatus(status);
  return new Response(
    JSON.stringify({ error: { message, type, code } }),
    {
      status: status === 499 ? 499 : status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...(retryAfter ? { "retry-after": String(retryAfter) } : {}),
      },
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
