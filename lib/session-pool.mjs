import { chmodSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, sep } from "node:path";
import { AcpRuntime } from "./acp-runtime.mjs";
import { inspectCli, ModelCatalog, resolveCliLaunch } from "./cli.mjs";
import { DoubaoError } from "./errors.mjs";
import { ConcurrencyGate, RequestTiming, requireFreeDisk, resolveLimits } from "./limits.mjs";
import { reapStaleChildren } from "./reaper.mjs";
import {
  buildSessionHeader,
  computeSessionKey,
  enforceToolPolicy,
  formatMessages,
  materializeImages,
  normalizeMessages,
  normalizeTools,
  splitConversationForReuse,
  StreamingReplyParser,
  TOOL_CLOSE,
  TOOL_OPEN,
} from "./tool-protocol.mjs";

const STARTUP_TIMEOUT_MS = 35_000;
const MAX_POOLED_SESSIONS = 16;
const TOOL_TURN_ANCHOR = `[Protocol reminder: emit ${TOOL_OPEN}{"name":"<tool>","arguments":{...}}${TOOL_CLOSE} and stop immediately, or answer directly without tags.]`;

/**
 * Local ACP backend: manages a read-only sandbox cwd, warm prefix-matched ACP
 * sessions, strict permission denial for built-in tools (except private temp
 * image files), concurrency cap, idle reclamation, and orphan reaping.
 */
export class LocalAcpBackend {
  /**
   * @param {{
   *   command?: string,
   *   args?: string[],
   *   env?: Record<string, string>,
   *   limits?: Record<string, unknown>,
   *   catalog?: ModelCatalog,
   *   reap?: boolean,
   * }} [opts]
   */
  constructor(opts = {}) {
    this.launch = resolveCliLaunch(opts);
    this.limits = resolveLimits(opts.limits);
    this.gate = new ConcurrencyGate(this.limits.maxConcurrentTurns);
    this.catalog = opts.catalog ?? new ModelCatalog(this.launch);
    this.reapEnabled = opts.reap !== false;
    this.reaped = false;
    /** @type {string | null} */
    this.sandboxDir = null;
    /**
     * Map from prefixKey -> pooled ACP worker.
     * @type {Map<string, {
     *   runtime: AcpRuntime,
     *   sessionId: string,
     *   model: string,
     *   effort: string,
     *   lastUsedAt: number,
     *   turns: number,
     *   busy: boolean,
     *   allowedReadDir: string | null,
     *   onBuiltInToolDenied?: (() => void) | null,
     *   idleTimer?: NodeJS.Timeout,
     * }>}
     */
    this.pool = new Map();
    /** @type {Set<{ runtime: AcpRuntime, cancel: () => Promise<void> }>} */
    this.activeWorkers = new Set();
    this.closed = false;
    this.metrics = {
      totalTurns: 0,
      reusedSessions: 0,
      taintedEvictions: 0,
      rotatedSessions: 0,
      earlyStops: 0,
      anomalies: 0,
      truncatedToolCalls: 0,
      builtInDenials: 0,
      errors: 0,
      /** @type {Record<string, { turns: number, anomalies: number, errors: number, lastAnomalyAt?: string, lastErrorCode?: string }>} */
      byModel: {},
    };
  }

  /**
   * Return a point-in-time snapshot of convergence and reliability metrics
   * for observability (`/health`) and alerting.
   */
  getMetrics() {
    /** @type {Record<string, { turns: number, anomalies: number, errors: number, lastAnomalyAt?: string, lastErrorCode?: string }>} */
    const byModel = {};
    for (const [model, stat] of Object.entries(this.metrics.byModel)) {
      byModel[model] = { ...stat };
    }
    return {
      totalTurns: this.metrics.totalTurns,
      reusedSessions: this.metrics.reusedSessions,
      taintedEvictions: this.metrics.taintedEvictions,
      rotatedSessions: this.metrics.rotatedSessions,
      earlyStops: this.metrics.earlyStops,
      anomalies: this.metrics.anomalies,
      truncatedToolCalls: this.metrics.truncatedToolCalls,
      builtInDenials: this.metrics.builtInDenials,
      errors: this.metrics.errors,
      activeTurns: this.gate.active,
      pooledSessions: this.pool.size,
      byModel,
    };
  }

  /** @param {string} model */
  modelMetric(model) {
    if (!this.metrics.byModel[model]) {
      this.metrics.byModel[model] = { turns: 0, anomalies: 0, errors: 0 };
    }
    return this.metrics.byModel[model];
  }

  ensureSandbox() {
    if (!this.reaped && this.reapEnabled) {
      this.reaped = true;
      reapStaleChildren();
    }
    if (!this.sandboxDir) {
      this.sandboxDir = mkdtempSync(resolve(tmpdir(), "doubao-magpie-ws-"));
      try { chmodSync(this.sandboxDir, 0o555); } catch { /* ignore on win32 */ }
    }
    return this.sandboxDir;
  }

  /** @param {{ signal?: AbortSignal }} [opts] */
  async authStatus(opts = {}) {
    return inspectCli(this.launch, opts);
  }

  /** @param {{ force?: boolean, signal?: AbortSignal }} [opts] */
  async listModels(opts = {}) {
    return this.catalog.list(opts);
  }

  /**
   * Run one streaming chat turn against Doubao ACP, yielding normalized events:
   *  - `{ type: "reasoning", text }`
   *  - `{ type: "text", text }`
   *  - `{ type: "done", content, reasoning, toolCalls, reusedSession }`
   *
   * @param {{
   *   model: string,
   *   effort?: string,
   *   messages: any[],
   *   tools?: any[],
   *   toolChoice?: any,
   *   parallelToolCalls?: boolean,
   *   responseFormat?: any,
   *   signal?: AbortSignal,
   * }} req
   */
  async *streamTurn(req) {
    if (this.closed) {
      throw new DoubaoError("Doubao ACP backend is shutting down.", 503, "SERVICE_SHUTTING_DOWN");
    }
    req.signal?.throwIfAborted();
    await this.validateSelection(req.model, req.effort, req.signal);
    const cwd = this.ensureSandbox();
    const { instructions, conversation, lastUserImages } = normalizeMessages(req.messages);
    const tools = normalizeTools(req.tools, req.toolChoice);
    const allowedTools = new Set(tools.map((t) => t.name));
    const timing = new RequestTiming("local", req.model);
    let outcome = /** @type {"completed" | "failed" | "canceled"} */ ("failed");

    const { prefix, delta } = splitConversationForReuse(conversation);
    const lookupKey = prefix.length > 0
      ? computeSessionKey({
          model: req.model,
          effort: req.effort,
          instructions,
          tools,
          messages: prefix,
          toolChoice: req.toolChoice,
          parallelToolCalls: req.parallelToolCalls,
          responseFormat: req.responseFormat,
        })
      : null;

    // Peek before removing from pool so admission/prompt-cap failures never orphan a warm worker.
    const canReuse = Boolean(lookupKey && this.canTakeFromPool(lookupKey));
    const header = canReuse
      ? ""
      : buildSessionHeader({
          instructions,
          tools,
          toolChoice: req.toolChoice,
          parallelToolCalls: req.parallelToolCalls,
          responseFormat: req.responseFormat,
          hasImages: lastUserImages.length > 0,
        });
    const bodyText = formatMessages(canReuse ? delta : conversation);
    const hasToolDelta = canReuse && tools.length > 0 && delta.some((m) => m.role === "tool");
    const basePrompt = header
      ? `${header}\n\n${bodyText}`
      : hasToolDelta
        ? `${bodyText}\n\n${TOOL_TURN_ANCHOR}`
        : bodyText;

    // Pre-materialization validation + private temp image creation (before claiming gate or worker)
    const images = materializeImages(lastUserImages, basePrompt, this.limits.maxPromptBytes);
    let fullPrompt = images.notes.length > 0 ? `${basePrompt}\n\n${images.notes.join("\n")}` : basePrompt;

    let entry = null;
    try {
      if (this.closed) {
        throw new DoubaoError("Doubao ACP backend is shutting down.", 503, "SERVICE_SHUTTING_DOWN");
      }
      const gateActive = this.gate.active;
      if (gateActive >= this.gate.max) {
        throw new DoubaoError(
          `Refusing turn: ${gateActive} active turns already running (limit ${this.gate.max}).`,
          429,
          "TOO_MANY_TURNS",
        );
      }
      this.gate.active++;
      let activeTracker = null;
      try {
        timing.phase("disk");
        await requireFreeDisk(cwd, this.limits.minFreeDiskBytes, { signal: req.signal });

        // Claim warm worker only after admission + disk checks succeed.
        let reusing = false;
        if (lookupKey) {
          entry = this.takeFromPool(lookupKey);
          reusing = Boolean(entry);
        }
        // If warm worker disappeared between peek and take, rebuild full cold prompt cleanly.
        if (canReuse && !reusing) {
          const coldHeader = buildSessionHeader({
            instructions,
            tools,
            toolChoice: req.toolChoice,
            parallelToolCalls: req.parallelToolCalls,
            responseFormat: req.responseFormat,
            hasImages: lastUserImages.length > 0,
          });
          const coldBody = formatMessages(conversation);
          const coldBase = coldHeader ? `${coldHeader}\n\n${coldBody}` : coldBody;
          fullPrompt = images.notes.length > 0 ? `${coldBase}\n\n${images.notes.join("\n")}` : coldBase;
        }

        /** @type {{ type: "reasoning" | "text", text: string }[]} */
        const queue = [];
        let notifyQueue = null;
        let turnDone = false;
        /** @type {Error | null} */
        let turnError = null;
        let turnStopReason = "end_turn";
        let reasoningText = "";
        let assistantBytes = 0;
        let reasoningBytes = 0;
        let assistantTruncated = false;
        let reasoningTruncated = false;
        let stoppedEarly = false;
        let builtInToolDenied = false;
        let gotSemanticEvent = false;
        let streamedNonEmptyText = false;
        const mStat = this.modelMetric(req.model);
        this.metrics.totalTurns++;
        mStat.turns++;
        if (reusing) this.metrics.reusedSessions++;

        const parser = new StreamingReplyParser({ allowedTools, toolsEnabled: tools.length > 0 });
        let cancelPromise = null;
        let abortAttached = false;
        const detachAbort = () => {
          if (abortAttached) {
            req.signal?.removeEventListener("abort", onClientAbort);
            abortAttached = false;
          }
        };
        const wakeQueue = () => {
          if (notifyQueue) { const fn = notifyQueue; notifyQueue = null; fn(); }
        };
        const pushEvent = (ev) => {
          queue.push(ev);
          wakeQueue();
        };

        /** @type {NodeJS.Timeout | undefined} */
        let stallTimer;
        /** @type {NodeJS.Timeout | undefined} */
        let turnTimer;
        /** @type {NodeJS.Timeout | undefined} */
        let firstEventTimer;
        const clearAllTimers = () => {
          if (stallTimer) { clearTimeout(stallTimer); stallTimer = undefined; }
          if (turnTimer) { clearTimeout(turnTimer); turnTimer = undefined; }
          if (firstEventTimer) { clearTimeout(firstEventTimer); firstEventTimer = undefined; }
        };
        const armStall = (onStall) => {
          if (turnDone) return;
          if (stallTimer) clearTimeout(stallTimer);
          if (this.limits.stallTimeoutMs > 0) {
            stallTimer = setTimeout(onStall, this.limits.stallTimeoutMs);
            stallTimer.unref?.();
          }
        };

        if (!entry) {
          timing.phase("runtime");
          entry = await this.createWorker(cwd, req.model, req.effort || "", req.signal);
        }
        if (this.closed) {
          await entry.runtime.close();
          entry = null;
          throw new DoubaoError("Doubao ACP backend is shutting down.", 503, "SERVICE_SHUTTING_DOWN");
        }
        entry.busy = true;
        entry.allowedReadDir = images.dir ? realpathSync(images.dir) : null;
        entry.onBuiltInToolDenied = () => { builtInToolDenied = true; };

        // Start ACP turn
        timing.phase("wait_text");
        const activeEntry = entry;
        /** @type {Promise<any> | null} */
        let turnPromise = null;
        const requestCancel = () => {
          if (!cancelPromise) {
            cancelPromise = activeEntry.runtime.cancelTurn(activeEntry.sessionId, turnPromise ?? Promise.resolve());
          }
          return cancelPromise;
        };

        /**
         * Single-commit terminal transition: clears timers and aborts once so no late
         * timeout or transport rejection can overwrite an already-committed outcome.
         * @param {Error | null} err
         * @param {{ cancel?: boolean, earlyStop?: boolean, canceledOutcome?: boolean }} [opts]
         */
        const commitTerminal = (err, opts = {}) => {
          if (turnDone) return false;
          turnDone = true;
          clearAllTimers();
          detachAbort();
          if (opts.canceledOutcome) outcome = "canceled";
          if (opts.earlyStop) stoppedEarly = true;
          if (err) turnError = err;
          if (opts.cancel) void requestCancel();
          wakeQueue();
          return true;
        };

        const markSemanticEvent = () => {
          if (gotSemanticEvent) return;
          gotSemanticEvent = true;
          if (firstEventTimer) {
            clearTimeout(firstEventTimer);
            firstEventTimer = undefined;
          }
        };

        // Wire live notification listener for this turn
        activeEntry.runtime.opts.onNotification = (method, params) => {
          if (method !== "session/update" || turnDone) return;
          if (params?.sessionId && params.sessionId !== activeEntry.sessionId) return;
          const u = params?.update;
          if (!u || typeof u !== "object") return;
          armStall(abortStall);
          if (u.sessionUpdate === "agent_thought_chunk" && u.content?.type === "text" && u.content.text) {
            markSemanticEvent();
            if (reasoningTruncated) return;
            const add = Buffer.byteLength(u.content.text, "utf8");
            if (reasoningBytes + add > this.limits.maxAssistantBytes) {
              reasoningTruncated = true;
              return;
            }
            reasoningBytes += add;
            reasoningText += u.content.text;
            pushEvent({ type: "reasoning", text: u.content.text });
          } else if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text" && u.content.text) {
            markSemanticEvent();
            if (assistantTruncated) return;
            try {
              const add = Buffer.byteLength(u.content.text, "utf8");
              if (assistantBytes + add > this.limits.maxAssistantBytes) {
                assistantTruncated = true;
                const tail = parser.finish();
                const marker = `${tail}\n\n[output truncated]`;
                parser.fullText += "\n\n[output truncated]";
                pushEvent({ type: "text", text: marker });
                return;
              }
              assistantBytes += add;
              timing.firstText();
              const safeDelta = parser.push(u.content.text);
              if (safeDelta) {
                if (safeDelta.trim().length > 0) streamedNonEmptyText = true;
                pushEvent({ type: "text", text: safeDelta });
              }
              if (parser.stopTriggered) {
                commitTerminal(null, { cancel: true, earlyStop: true });
              }
            } catch (err) {
              commitTerminal(
                new DoubaoError(
                  `Failed to parse Doubao reply stream: ${err instanceof Error ? err.message : String(err)}`,
                  502,
                  "PARSER_ERROR",
                ),
                { cancel: true },
              );
            }
          }
        };

        turnPromise = activeEntry.runtime.request("session/prompt", {
          sessionId: activeEntry.sessionId,
          prompt: [{ type: "text", text: fullPrompt }],
        });
        activeTracker = {
          runtime: activeEntry.runtime,
          cancel: async () => {
            commitTerminal(new DoubaoError("Doubao ACP backend is shutting down.", 503, "SERVICE_SHUTTING_DOWN"), { cancel: true });
            await requestCancel();
          },
        };
        this.activeWorkers.add(activeTracker);

        const abortStall = () => {
          commitTerminal(new DoubaoError(`Turn produced no output for ${this.limits.stallTimeoutMs} ms`, 504, "TURN_STALLED"), { cancel: true });
        };
        armStall(abortStall);
        if (this.limits.firstEventTimeoutMs > 0) {
          firstEventTimer = setTimeout(() => {
            if (gotSemanticEvent) return;
            commitTerminal(
              new DoubaoError(`Turn produced no semantic event within ${this.limits.firstEventTimeoutMs} ms`, 504, "FIRST_EVENT_TIMEOUT"),
              { cancel: true },
            );
          }, this.limits.firstEventTimeoutMs);
          firstEventTimer.unref?.();
        }
        if (this.limits.maxTurnMs > 0) {
          turnTimer = setTimeout(() => {
            commitTerminal(new DoubaoError(`Turn exceeded ${this.limits.maxTurnMs} ms limit`, 504, "TURN_TIMEOUT"), { cancel: true });
          }, this.limits.maxTurnMs);
          turnTimer.unref?.();
        }

        const onClientAbort = () => {
          commitTerminal(new DoubaoError("Request cancelled by client", 499, "REQUEST_CANCELLED"), { cancel: true, canceledOutcome: true });
        };
        if (req.signal?.aborted) {
          onClientAbort();
        } else if (req.signal) {
          req.signal.addEventListener("abort", onClientAbort, { once: true });
          abortAttached = true;
        }

        turnPromise.then(
          (res) => {
            if (turnDone) return;
            if (typeof res?.stopReason === "string" && res.stopReason) {
              turnStopReason = res.stopReason;
            }
            try {
              if (!assistantTruncated) {
                const tail = parser.finish();
                const truncatedOnly = tools.length > 0
                  && parser.toolCalls.length === 0
                  && parser.truncatedToolTag
                  && !streamedNonEmptyText;
                if (truncatedOnly) {
                  this.metrics.truncatedToolCalls++;
                  commitTerminal(
                    new DoubaoError(
                      "Upstream model ended with a truncated tool call tag.",
                      502,
                      "UPSTREAM_TRUNCATED_TOOL_CALL",
                    ),
                    { cancel: true },
                  );
                  return;
                }
                if (tail) pushEvent({ type: "text", text: tail });
              }
              commitTerminal(null);
            } catch (err) {
              commitTerminal(
                new DoubaoError(
                  `Failed to finalize Doubao reply stream: ${err instanceof Error ? err.message : String(err)}`,
                  502,
                  "PARSER_ERROR",
                ),
                { cancel: true },
              );
            }
          },
          (err) => {
            commitTerminal(err instanceof Error ? err : new Error(String(err)));
          },
        );

        try {
          while (true) {
            while (queue.length > 0) {
              yield queue.shift();
            }
            if (turnDone) break;
            await new Promise((resolve) => { notifyQueue = resolve; });
          }
          if (turnError) {
            this.metrics.errors++;
            mStat.errors++;
            mStat.lastErrorCode = /** @type {any} */ (turnError).code || "TURN_ERROR";
            console.warn(
              `[doubao-magpie] alert model=${req.model} kind=turn_error code=${mStat.lastErrorCode} reused=${reusing} session_turns=${activeEntry.turns || 0}`,
            );
            throw turnError;
          }

          const toolCalls = enforceToolPolicy({
            toolCalls: parser.toolCalls,
            toolChoice: req.toolChoice,
            parallelToolCalls: req.parallelToolCalls,
          });
          outcome = "completed";
          const assistantMessage = {
            role: "assistant",
            content: parser.fullText,
            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          };
          const nextKey = computeSessionKey({
            model: req.model,
            effort: req.effort,
            instructions,
            tools,
            messages: [...conversation, assistantMessage],
            toolChoice: req.toolChoice,
            parallelToolCalls: req.parallelToolCalls,
            responseFormat: req.responseFormat,
          });
          clearAllTimers();
          detachAbort();
          activeEntry.allowedReadDir = null;
          activeEntry.onBuiltInToolDenied = null;
          activeEntry.busy = false;
          activeEntry.lastUsedAt = Date.now();
          activeEntry.turns = (activeEntry.turns || 0) + 1;

          const anomalyReasons = [];
          if (stoppedEarly) { this.metrics.earlyStops++; anomalyReasons.push("early_stop"); }
          if (parser.hadAnomaly) anomalyReasons.push("parser_recovery");
          if (builtInToolDenied) { this.metrics.builtInDenials++; anomalyReasons.push("builtin_denied"); }
          if (assistantTruncated) anomalyReasons.push("assistant_truncated");
          if (reasoningTruncated) anomalyReasons.push("reasoning_truncated");
          if (toolCalls.length !== parser.toolCalls.length) anomalyReasons.push("policy_filtered");
          const tainted = anomalyReasons.length > 0;
          const reachedMaxTurns = !tainted
            && this.limits.maxSessionTurns > 0
            && activeEntry.turns >= this.limits.maxSessionTurns;

          if (tainted) {
            this.metrics.anomalies++;
            this.metrics.taintedEvictions++;
            mStat.anomalies++;
            mStat.lastAnomalyAt = new Date().toISOString();
            console.warn(
              `[doubao-magpie] alert model=${req.model} kind=taint_eviction reasons=${anomalyReasons.join(",")} reused=${reusing} session_turns=${activeEntry.turns}`,
            );
          } else if (reachedMaxTurns) {
            this.metrics.rotatedSessions++;
          }

          if (!this.closed && !tainted && !reachedMaxTurns && !activeEntry.runtime.closed) {
            this.returnToPool(nextKey, activeEntry);
            entry = null; // Ownership transferred back to pool
          } else {
            // Close tainted/rotated/closed worker BEFORE yielding done so backend.close() never races a paused consumer.
            if (cancelPromise) {
              await cancelPromise;
              cancelPromise = null;
            }
            if (entry) {
              await entry.runtime.close();
              entry = null;
            }
          }
          if (activeTracker) {
            this.activeWorkers.delete(activeTracker);
            activeTracker = null;
          }

          yield {
            type: "done",
            content: parser.fullText,
            reasoning: reasoningText,
            toolCalls,
            stopReason: turnStopReason,
            reusedSession: reusing,
          };
        } finally {
          clearAllTimers();
          detachAbort();
          if (cancelPromise) await cancelPromise;
          if (entry) {
            entry.onBuiltInToolDenied = null;
            await entry.runtime.close();
            entry = null;
          }
          if (activeTracker) {
            this.activeWorkers.delete(activeTracker);
            activeTracker = null;
          }
        }
      } finally {
        if (activeTracker) {
          this.activeWorkers.delete(activeTracker);
        }
        if (entry) {
          await entry.runtime.close();
          entry = null;
        }
        this.gate.active--;
      }
    } finally {
      images.cleanup();
      timing.finish(outcome);
    }
  }

  /**
   * Validate the model and effort against the live CLI catalog before a worker
   * or cloud session is created.
   * @param {string} model
   * @param {string | undefined} effort
   * @param {AbortSignal} [signal]
   */
  async validateSelection(model, effort, signal) {
    const models = await this.catalog.list({ signal });
    const selected = models.find((item) => item.id === model);
    if (!selected) {
      throw new DoubaoError(`Unknown Doubao model: ${model}`, 400, "UNKNOWN_MODEL");
    }
    if (effort && Array.isArray(selected.efforts) && selected.efforts.length > 0 && !selected.efforts.includes(effort)) {
      throw new DoubaoError(
        `Model ${model} does not support effort "${effort}". Supported values: ${selected.efforts.join(", ")}.`,
        400,
        "UNKNOWN_EFFORT",
      );
    }
  }

  /**
   * Spawn a fresh `doubao acp serve` worker in the read-only sandbox cwd,
   * configure requested model & effort, and enforce strict permission denial.
   * @param {string} cwd
   * @param {string} model
   * @param {string} effort
   * @param {AbortSignal} [signal]
   */
  async createWorker(cwd, model, effort, signal) {
    /** @type {any} */
    const holder = { allowedReadDir: null };
    const runtime = new AcpRuntime({
      command: this.launch.command,
      args: [...this.launch.args, "acp", "serve"],
      cwd,
      env: this.launch.env,
      onServerRequest: (method, params) => {
        if (method === "session/request_permission") {
          const outcome = selectPermissionOutcome(params, holder.allowedReadDir);
          if (!isAllowedImageRead(params, holder.allowedReadDir)) {
            holder.onBuiltInToolDenied?.();
          }
          return outcome;
        }
        if (method === "elicitation/create") {
          holder.onBuiltInToolDenied?.();
          return { action: "cancel" };
        }
        return {};
      },
    });
    runtime.start();
    try {
      await runtime.request("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "doubao-cli-magpie-provider", version: "0.1.0" },
        clientCapabilities: {},
      }, { timeoutMs: STARTUP_TIMEOUT_MS, signal });

      const created = await runtime.request("session/new", {
        cwd,
        mcpServers: [],
      }, { timeoutMs: STARTUP_TIMEOUT_MS, signal });

      const sessionId = String(created?.sessionId || "");
      if (!sessionId) throw new DoubaoError("Doubao ACP session/new returned no sessionId", 502, "ACP_PROTOCOL_ERROR");

      // Select requested model and reasoning effort via ACP config options
      await applyAcpModelConfig(runtime, sessionId, created, model, effort, signal);

      holder.runtime = runtime;
      holder.sessionId = sessionId;
      holder.model = model;
      holder.effort = effort;
      holder.lastUsedAt = Date.now();
      holder.turns = 0;
      holder.busy = false;
      return holder;
    } catch (err) {
      await runtime.close();
      throw err;
    }
  }

  /** @param {string} key */
  canTakeFromPool(key) {
    const entry = this.pool.get(key);
    return Boolean(entry && !entry.busy && !entry.runtime.closed);
  }

  /** @param {string} key */
  takeFromPool(key) {
    const entry = this.pool.get(key);
    if (!entry || entry.busy || entry.runtime.closed) return null;
    this.pool.delete(key);
    if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = undefined; }
    return entry;
  }

  /**
   * @param {string} key
   * @param {any} entry
   */
  returnToPool(key, entry) {
    if (this.closed || entry.runtime.closed) {
      void entry.runtime.close();
      return;
    }
    const prev = this.pool.get(key);
    if (prev && prev !== entry) {
      if (prev.idleTimer) clearTimeout(prev.idleTimer);
      void prev.runtime.close();
    }
    this.pool.set(key, entry);
    if (this.limits.idleRuntimeMs > 0) {
      entry.idleTimer = setTimeout(() => {
        if (this.pool.get(key) === entry) {
          this.pool.delete(key);
          void entry.runtime.close();
        }
      }, this.limits.idleRuntimeMs);
      entry.idleTimer.unref?.();
    }
    // Evict oldest pooled worker if pool exceeds bound
    if (this.pool.size > MAX_POOLED_SESSIONS) {
      const oldestKey = this.pool.keys().next().value;
      if (oldestKey && oldestKey !== key) {
        const old = this.pool.get(oldestKey);
        this.pool.delete(oldestKey);
        if (old?.idleTimer) clearTimeout(old.idleTimer);
        void old?.runtime.close();
      }
    }
  }

  async close() {
    this.closed = true;
    const active = [...this.activeWorkers];
    this.activeWorkers.clear();
    const entries = [...this.pool.values()];
    this.pool.clear();
    await Promise.all([
      ...active.map((a) => a.cancel().catch(() => a.runtime.close())),
      ...entries.map((e) => {
        if (e.idleTimer) clearTimeout(e.idleTimer);
        return e.runtime.close();
      }),
    ]);
    if (this.sandboxDir) {
      const dir = this.sandboxDir;
      this.sandboxDir = null;
      try { chmodSync(dir, 0o755); } catch { /* ignore */ }
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

/**
 * Only allow Doubao's Read tool when it targets a file inside the current
 * turn's private temp image directory. Every other tool call is hard-denied.
 * @param {any} params
 * @param {string | null} allowedReadDir
 */
export function isAllowedImageRead(params, allowedReadDir) {
  if (!allowedReadDir) return false;
  const tc = params?.toolCall;
  if (!tc || tc.kind !== "read") return false;
  const rawPath = tc.rawInput?.file_path || tc.rawInput?.path || tc.locations?.[0]?.path;
  if (typeof rawPath !== "string" || !rawPath) return false;
  try {
    const resolved = realpathSync(rawPath);
    return resolved.startsWith(`${allowedReadDir}${sep}`);
  } catch {
    return false;
  }
}

/**
 * Apply model and reasoning effort via ACP `session/set_config_option` if available.
 * @param {AcpRuntime} runtime
 * @param {string} sessionId
 * @param {any} sessionResult
 * @param {string} model
 * @param {string} effort
 * @param {AbortSignal} [signal]
 */
async function applyAcpModelConfig(runtime, sessionId, sessionResult, model, effort, signal) {
  const options = Array.isArray(sessionResult?.configOptions) ? sessionResult.configOptions : [];
  const modelOpt = options.find((o) => o?.category === "model" || o?.id === "model");
  if (model && (!modelOpt || modelOpt.currentValue !== model)) {
    if (!modelOpt) {
      throw new DoubaoError("Doubao ACP session did not expose a model option", 502, "ACP_CONFIG_UNAVAILABLE");
    }
    const available = flattenOptionValues(modelOpt.options);
    if (available.size > 0 && !available.has(model)) {
      throw new DoubaoError(`Doubao ACP did not advertise model ${model}`, 502, "ACP_CONFIG_MISMATCH");
    }
    try {
      await runtime.request("session/set_config_option", {
        sessionId,
        configId: modelOpt.id || "model",
        value: model,
      }, { timeoutMs: STARTUP_TIMEOUT_MS, signal });
    } catch (err) {
      throw configError("model", model, err);
    }
  }
  const effortOpt = options.find((o) => o?.id === "effort")
    ?? options.find((o) => o?.category === "thought_level" || o?.id === "reasoning_effort");
  if (effort && !effortOpt) {
    throw new DoubaoError("Doubao ACP session did not expose a reasoning effort option", 502, "ACP_CONFIG_UNAVAILABLE");
  }
  if (effort && effortOpt && effortOpt.currentValue !== effort) {
    const available = flattenOptionValues(effortOpt.options);
    if (available.size > 0 && !available.has(effort)) {
      throw new DoubaoError(`Doubao ACP did not advertise effort ${effort}`, 502, "ACP_CONFIG_MISMATCH");
    }
    try {
      await runtime.request("session/set_config_option", {
        sessionId,
        configId: effortOpt.id || "effort",
        value: effort,
      }, { timeoutMs: STARTUP_TIMEOUT_MS, signal });
    } catch (err) {
      throw configError("effort", effort, err);
    }
  }
}

/**
 * Select a valid ACP `session/request_permission` outcome from the server-advertised
 * `params.options`. Doubao CLI 2.38.4 uses `optionId: "reject"` (kind `"reject_once"`)
 * for built-in tool approvals and `optionId: "reject_once"` for MCP/profile approvals;
 * replying with an optionId absent from `params.options` causes `-32602 Unknown permission option`.
 * @param {any} params
 * @param {string | null} allowedReadDir
 */
export function selectPermissionOutcome(params, allowedReadDir) {
  const options = Array.isArray(params?.options) ? params.options : [];
  if (isAllowedImageRead(params, allowedReadDir)) {
    const allow = options.find((o) => o?.optionId === "allow_once")
      ?? options.find((o) => o?.kind === "allow_once")
      ?? options.find((o) => o?.kind === "allow_always");
    if (allow?.optionId) {
      return {
        outcome: {
          outcome: "selected",
          optionId: String(allow.optionId),
        },
      };
    }
    return { outcome: { outcome: "cancelled" } };
  }
  const reject = options.find((o) => o?.optionId === "reject")
    ?? options.find((o) => o?.optionId === "reject_once")
    ?? options.find((o) => o?.kind === "reject_once" && o?.optionId !== "reject_and_stop")
    ?? options.find((o) => o?.kind === "reject_once")
    ?? options.find((o) => o?.kind === "reject_always");
  if (reject?.optionId) {
    return { outcome: { outcome: "selected", optionId: String(reject.optionId) } };
  }
  return { outcome: { outcome: "cancelled" } };
}

/** @param {string} kind @param {string} value @param {unknown} error */
function configError(kind, value, error) {
  if (error instanceof DoubaoError && error.status === 499) return error;
  const detail = error instanceof Error ? error.message : String(error);
  return new DoubaoError(
    `Failed to set Doubao ACP ${kind} to "${value}": ${detail}`,
    502,
    "ACP_CONFIG_FAILED",
  );
}

/** @param {any} raw */
function flattenOptionValues(raw) {
  const set = new Set();
  if (!Array.isArray(raw)) return set;
  for (const item of raw) {
    if (typeof item?.value === "string") set.add(item.value);
    if (Array.isArray(item?.options)) {
      for (const sub of item.options) {
        if (typeof sub?.value === "string") set.add(sub.value);
      }
    }
  }
  return set;
}
