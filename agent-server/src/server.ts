import http from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer, WebSocket, RawData } from "ws";
import {
  ServerMessage,
  ClientMessage,
  ClientLogEntry,
  ServerMode,
  ChaosConfig,
} from "./types.js";
import { selectScript } from "./scripts.js";
import { ChaosEngine, generateChaosConfig } from "./chaos.js";

// ─────────────────────────────────────────────────────────────
// AgentServer
//
// Single-session server: one active client at a time.
// Maintains event history for RESUME-based reconnection.
// ─────────────────────────────────────────────────────────────

export class AgentServer {
  private mode: ServerMode;
  private httpServer: http.Server;
  private wss: WebSocketServer;
  private activeWs: WebSocket | null = null;

  // ── Sequence & history ────────────────────────────────────
  private seq: number = 0;
  private eventHistory: ServerMessage[] = [];

  // ── Client event log (for /log endpoint) ──────────────────
  private clientLog: ClientLogEntry[] = [];

  // ── Heartbeat ─────────────────────────────────────────────
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  private pendingPing: { challenge: string; sentAt: number } | null = null;
  /** All heartbeat challenges ever sent on this server instance. Used to
   * accept duplicate or delayed PONGs after a reconnection without logging
   * them as protocol violations. */
  private pingChallenges: Set<string> = new Set();
  private missedPongs: number = 0;
  private readonly HEARTBEAT_INTERVAL_MS = (() => {
    const raw = process.env.AGENT_SERVER_HEARTBEAT_INTERVAL_MS;
    const parsed = raw ? parseInt(raw, 10) : 12_000;
    return Number.isNaN(parsed) || parsed < 100 ? 12_000 : parsed;
  })();
  private readonly PONG_TIMEOUT_MS = (() => {
    const raw = process.env.AGENT_SERVER_PONG_TIMEOUT_MS;
    const parsed = raw ? parseInt(raw, 10) : 3_000;
    return Number.isNaN(parsed) || parsed < 100 ? 3_000 : parsed;
  })();
  private readonly TOKEN_DELAY_MS = (() => {
    const raw = process.env.AGENT_SERVER_TOKEN_DELAY_MS;
    const parsed = raw ? parseInt(raw, 10) : 30;
    return Number.isNaN(parsed) || parsed < 0 ? 30 : parsed;
  })();
  private readonly TOOL_EXEC_DELAY_MS = (() => {
    const raw = process.env.AGENT_SERVER_TOOL_EXEC_DELAY_MS;
    const parsed = raw ? parseInt(raw, 10) : 800;
    return Number.isNaN(parsed) || parsed < 0 ? 800 : parsed;
  })();
  private readonly TOOL_RESUME_DELAY_MS = (() => {
    const raw = process.env.AGENT_SERVER_TOOL_RESUME_DELAY_MS;
    const parsed = raw ? parseInt(raw, 10) : 200;
    return Number.isNaN(parsed) || parsed < 0 ? 200 : parsed;
  })();
  private pongTimeoutHandle: ReturnType<typeof setTimeout> | null = null;

  // ── Tool ACK tracking ─────────────────────────────────────
  private pendingAcks: Map<string, { resolve: () => void; timeout: ReturnType<typeof setTimeout> }> = new Map();
  /** Every tool call id emitted by this server instance. Late/duplicate
   * acknowledgements for known ids are accepted after reconnects instead of
   * being logged as unexpected. */
  private toolCallIds: Set<string> = new Set();
  /** Tool call ids for which a TOOL_ACK arrived before `waitForAck` had a
   * chance to register its pending timer. This can happen in chaos mode when a
   * latency-spiked TOOL_CALL is acked by the client before the server's event
   * loop reaches the post-send acknowledgement waiter. */
  private earlyToolAcks: Set<string> = new Set();

  // ── Streaming state ───────────────────────────────────────
  private isStreaming: boolean = false;
  private streamAbortController: AbortController | null = null;

  // ── Script resumption ─────────────────────────────────────
  /** Stream id of the active turn. Kept after a disconnect so RESUME can
   * close a stream whose execution was aborted by a chaos drop. */
  private currentStreamId: string | null = null;
  /** Whether the active turn has already emitted STREAM_END. */
  private streamEnded: boolean = false;

  // ── Chaos ─────────────────────────────────────────────────
  private chaosEngine: ChaosEngine | null = null;
  private chaosConfig: ChaosConfig | null = null;

  constructor(mode: ServerMode) {
    this.mode = mode;

    this.httpServer = http.createServer((req, res) => {
      this.handleHttp(req, res);
    });

    this.wss = new WebSocketServer({ server: this.httpServer, path: "/ws" });
    this.wss.on("connection", (ws) => this.handleConnection(ws));
  }

  listen(port: number): void {
    this.httpServer.listen(port, () => {
      console.log(`[agent-server] mode=${this.mode} port=${port}`);
      console.log(`[agent-server] WebSocket: ws://localhost:${port}/ws`);
      console.log(`[agent-server] Health:    http://localhost:${port}/health`);
      console.log(`[agent-server] Logs:      http://localhost:${port}/log`);
    });
  }

  // ─────────────────────────────────────────────────────────
  // HTTP handler
  // ─────────────────────────────────────────────────────────

  private handleHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    // CORS headers for local dev
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        status: "ok",
        mode: this.mode,
        connected: this.activeWs !== null && this.activeWs.readyState === WebSocket.OPEN,
        seq: this.seq,
        historyLength: this.eventHistory.length,
      }));
      return;
    }

    if (req.url === "/log") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(this.clientLog, null, 2));
      return;
    }

    if (req.url === "/reset") {
      this.resetSession();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "reset" }));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  }

  // ─────────────────────────────────────────────────────────
  // WebSocket connection handler
  // ─────────────────────────────────────────────────────────

  private handleConnection(ws: WebSocket): void {
    console.log("[agent-server] New WebSocket connection");

    // Replace previous connection
    if (this.activeWs && this.activeWs.readyState === WebSocket.OPEN) {
      console.log("[agent-server] Closing previous connection");
      this.activeWs.close(1000, "replaced");
    }

    this.stopHeartbeat();
    this.abortStream();
    this.activeWs = ws;
    this.missedPongs = 0;

    // Generate new chaos config per connection
    if (this.mode === "chaos") {
      this.chaosConfig = generateChaosConfig();
      this.chaosEngine = new ChaosEngine(this.chaosConfig);
      console.log("[agent-server] Chaos config:", JSON.stringify(this.chaosConfig));
    }

    ws.on("message", (data) => this.handleMessage(ws, data));
    ws.on("close", (code, reason) => {
      console.log(`[agent-server] Connection closed: ${code} ${reason.toString()}`);
      if (this.activeWs === ws) {
        this.stopHeartbeat();
        this.activeWs = null;
      }
    });
    ws.on("error", (err) => {
      console.error("[agent-server] WebSocket error:", err.message);
    });

    // Start heartbeat after a short delay (let client settle)
    setTimeout(() => {
      if (this.activeWs === ws && ws.readyState === WebSocket.OPEN) {
        this.startHeartbeat(ws);
      }
    }, 2000);
  }

  // ─────────────────────────────────────────────────────────
  // Message handler
  // ─────────────────────────────────────────────────────────

  private handleMessage(ws: WebSocket, raw: RawData): void {
    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw.toString()) as ClientMessage;
    } catch {
      this.logClient("PARSE_ERROR", { raw: raw.toString().slice(0, 200) }, "error");
      return;
    }

    switch (msg.type) {
      case "USER_MESSAGE":
        this.logClient("USER_MESSAGE", { content: msg.content }, "ok");
        this.handleUserMessage(ws, msg.content);
        break;

      case "PONG":
        this.handlePong(msg.echo);
        break;

      case "RESUME":
        this.logClient("RESUME", { last_seq: msg.last_seq }, "ok");
        this.handleResume(ws, msg.last_seq);
        break;

      case "TOOL_ACK":
        this.handleToolAck(msg.call_id);
        break;

      default:
        this.logClient("UNKNOWN_MESSAGE", { msg }, "error");
    }
  }

  // ─────────────────────────────────────────────────────────
  // USER_MESSAGE → run agent script
  // ─────────────────────────────────────────────────────────

  private handleUserMessage(ws: WebSocket, content: string): void {
    // Abort any in-progress stream
    this.abortStream();

    // Reset sequence and history for a new conversation turn
    // (keep the client log — it persists across turns)
    this.seq = 0;
    this.eventHistory = [];
    this.currentStreamId = null;
    this.streamEnded = false;

    if (this.chaosEngine) {
      this.chaosEngine.reset();
    }

    const script = selectScript(content);
    console.log(`[agent-server] Selected script: ${script.name} (${script.id})`);

    this.runScript(ws, script).catch((err) => {
      if (err.name !== "AbortError") {
        console.error("[agent-server] Script error:", err);
      }
    });
  }

  // ─────────────────────────────────────────────────────────
  // RESUME → replay history after last_seq
  // ─────────────────────────────────────────────────────────

  private handleResume(ws: WebSocket, lastSeq: number): void {
    console.log(`[agent-server] Resume from seq=${lastSeq}, history has ${this.eventHistory.length} events`);

    const toReplay = this.eventHistory.filter((m) => m.seq > lastSeq);
    console.log(`[agent-server] Replaying ${toReplay.length} events`);

    for (const msg of toReplay) {
      this.rawSend(ws, msg);
    }

    // If a chaos drop aborted the script before STREAM_END was emitted, close
    // the stream now so the client leaves the streaming state instead of
    // waiting forever for messages that the server will not produce.
    if (this.currentStreamId && !this.streamEnded) {
      const alreadyEnded = this.eventHistory.some(
        (m) => m.type === "STREAM_END" && m.stream_id === this.currentStreamId,
      );
      if (!alreadyEnded) {
        console.log(`[agent-server] Resume closing aborted stream ${this.currentStreamId}`);
        const endMsg: ServerMessage = {
          type: "STREAM_END",
          seq: this.nextSeq(),
          stream_id: this.currentStreamId,
        };
        this.eventHistory.push(endMsg);
        this.sendMessage(ws, endMsg);
        // STREAM_END may itself be held by the chaos reorder buffer; flush it.
        if (this.chaosEngine) {
          const trailing = this.chaosEngine.flush();
          for (const msg of trailing) {
            this.rawSend(ws, msg);
          }
        }
      }
    }
  }

  // ─────────────────────────────────────────────────────────
  // PONG handler
  // ─────────────────────────────────────────────────────────

  private handlePong(echo: string): void {
    if (!this.pendingPing) {
      // Duplicate or replayed PONGs for challenges we have sent are harmless;
      // only unknown challenges are truly unexpected.
      this.logClient(
        "PONG",
        { echo, expected: null },
        this.pingChallenges.has(echo) ? "ok" : "unexpected",
      );
      return;
    }

    const latency = Date.now() - this.pendingPing.sentAt;

    if (echo === this.pendingPing.challenge) {
      this.logClient("PONG", { echo, latency_ms: latency }, "ok");
      this.missedPongs = 0;
      this.pendingPing = null;
      if (this.pongTimeoutHandle) {
        clearTimeout(this.pongTimeoutHandle);
        this.pongTimeoutHandle = null;
      }
      return;
    }

    // A PONG for a known challenge that is not the current one is a delayed or
    // replayed response (common after RESUME or chaos latency). Clearing the
    // missed-pong counter here prevents false connection termination when the
    // client was alive but its response was simply queued behind other traffic.
    if (this.pingChallenges.has(echo)) {
      this.logClient("PONG", { echo, expected: this.pendingPing.challenge, latency_ms: latency }, "ok");
      this.missedPongs = 0;
      return;
    }

    this.logClient("PONG", {
      echo,
      expected: this.pendingPing.challenge,
      latency_ms: latency,
    }, "wrong_challenge");

    this.pendingPing = null;
    if (this.pongTimeoutHandle) {
      clearTimeout(this.pongTimeoutHandle);
      this.pongTimeoutHandle = null;
    }
  }

  // ─────────────────────────────────────────────────────────
  // TOOL_ACK handler
  // ─────────────────────────────────────────────────────────

  private handleToolAck(callId: string): void {
    const pending = this.pendingAcks.get(callId);
    if (pending) {
      this.logClient("TOOL_ACK", { call_id: callId }, "ok");
      clearTimeout(pending.timeout);
      this.pendingAcks.delete(callId);
      pending.resolve();
    } else if (this.toolCallIds.has(callId)) {
      // Duplicate or late ack after a timeout/reconnect — the client did send
      // it, so treat it as a successful ack rather than a violation.
      this.logClient("TOOL_ACK", { call_id: callId }, "ok");
      // Remember that we already saw the ack so a subsequent `waitForAck`
      // (which can be entered after a chaos-engine delay yields the event loop)
      // resolves immediately instead of waiting for a timeout that would be
      // logged as a false protocol violation.
      this.earlyToolAcks.add(callId);
    } else {
      this.logClient("TOOL_ACK", { call_id: callId }, "unexpected");
    }
  }

  // ─────────────────────────────────────────────────────────
  // Script execution engine
  // ─────────────────────────────────────────────────────────

  private async runScript(ws: WebSocket, script: typeof import("./scripts.js").RESPONSE_SCRIPTS[number]): Promise<void> {
    const streamId = `s_${randomUUID().slice(0, 8)}`;
    this.currentStreamId = streamId;
    this.streamEnded = false;
    const abort = new AbortController();
    this.streamAbortController = abort;
    this.isStreaming = true;

    try {
      for (const event of script.events) {
        if (abort.signal.aborted) return;
        if (ws.readyState !== WebSocket.OPEN) return;

        switch (event.kind) {
          case "context": {
            const msg: ServerMessage = {
              type: "CONTEXT_SNAPSHOT",
              seq: this.nextSeq(),
              context_id: event.context_id,
              data: event.data,
            };
            await this.sendMessage(ws, msg);
            break;
          }

          case "token": {
            const msg: ServerMessage = {
              type: "TOKEN",
              seq: this.nextSeq(),
              text: event.text,
              stream_id: streamId,
            };
            await this.sendMessage(ws, msg);
            // Token delay: 30–80ms in normal by default, override via env for tests
            const baseDelay = process.env.AGENT_SERVER_TOKEN_DELAY_MS
              ? this.TOKEN_DELAY_MS + Math.random() * 5
              : 30 + Math.random() * 50;
            await this.delay(baseDelay, abort.signal);
            break;
          }

          case "tool_call": {
            const callId = `tc_${randomUUID().slice(0, 8)}`;
            this.toolCallIds.add(callId);

            // Send TOOL_CALL
            const callMsg: ServerMessage = {
              type: "TOOL_CALL",
              seq: this.nextSeq(),
              call_id: callId,
              tool_name: event.tool_name,
              args: event.args,
              stream_id: streamId,
            };
            await this.sendMessage(ws, callMsg);

            // Wait for TOOL_ACK (with 5s timeout)
            await this.waitForAck(callId, ws);

            // Simulate tool execution delay: 800–2000ms by default, override via env for tests
            const toolExecDelay = process.env.AGENT_SERVER_TOOL_EXEC_DELAY_MS
              ? this.TOOL_EXEC_DELAY_MS + Math.random() * 5
              : 800 + Math.random() * 1200;
            await this.delay(toolExecDelay, abort.signal);

            if (abort.signal.aborted) return;
            if (ws.readyState !== WebSocket.OPEN) return;

            // Send TOOL_RESULT
            const resultMsg: ServerMessage = {
              type: "TOOL_RESULT",
              seq: this.nextSeq(),
              call_id: callId,
              result: event.result,
              stream_id: streamId,
            };
            await this.sendMessage(ws, resultMsg);

            // Brief pause before resuming tokens: 200ms by default, override via env for tests
            const toolResumeDelay = process.env.AGENT_SERVER_TOOL_RESUME_DELAY_MS
              ? this.TOOL_RESUME_DELAY_MS + Math.random() * 5
              : 200;
            await this.delay(toolResumeDelay, abort.signal);
            break;
          }
        }
      }

      // Stream end
      if (!abort.signal.aborted && ws.readyState === WebSocket.OPEN) {
        // Flush any remaining chaos buffer before sending the end marker so the
        // client receives all reordered messages prior to STREAM_END.
        if (this.chaosEngine) {
          const remaining = this.chaosEngine.flush();
          for (const msg of remaining) {
            this.rawSend(ws, msg);
          }
        }

        const endMsg: ServerMessage = {
          type: "STREAM_END",
          seq: this.nextSeq(),
          stream_id: streamId,
        };
        await this.sendMessage(ws, endMsg);

        // STREAM_END itself may have been held in the reorder buffer. Flush any
        // trailing messages so the stream actually terminates instead of hanging
        // in chaos mode.
        if (this.chaosEngine) {
          const trailing = this.chaosEngine.flush();
          for (const msg of trailing) {
            this.rawSend(ws, msg);
          }
        }
      }

      // Only mark the stream ended if we actually emitted the STREAM_END
      // message. A connection drop aborts the script before this point, leaving
      // currentStreamId set so RESUME can close the stream.
      if (this.eventHistory.some((m) => m.type === "STREAM_END" && m.stream_id === streamId)) {
        this.streamEnded = true;
        this.currentStreamId = null;
      }
    } finally {
      this.isStreaming = false;
      this.streamAbortController = null;
    }
  }

  // ─────────────────────────────────────────────────────────
  // Message sending (with chaos if enabled)
  // ─────────────────────────────────────────────────────────

  private async sendMessage(ws: WebSocket, message: ServerMessage): Promise<void> {
    if (ws.readyState !== WebSocket.OPEN) return;

    // Record in history (always the original, unchaoticised version)
    this.eventHistory.push(message);

    if (this.chaosEngine) {
      // Check for connection drop
      if (this.chaosEngine.shouldDropConnection()) {
        console.log("[chaos] Dropping connection");
        ws.terminate();
        return;
      }

      // Process through chaos pipeline
      const { messages, delayMs } = this.chaosEngine.process(message);

      if (delayMs > 0) {
        console.log(`[chaos] Latency spike: ${Math.round(delayMs)}ms`);
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      }

      for (const msg of messages) {
        this.rawSend(ws, msg);
      }
    } else {
      this.rawSend(ws, message);
    }
  }

  private rawSend(ws: WebSocket, message: ServerMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }

  // ─────────────────────────────────────────────────────────
  // Heartbeat management
  // ─────────────────────────────────────────────────────────

  private startHeartbeat(ws: WebSocket): void {
    this.stopHeartbeat();

    this.heartbeatInterval = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) {
        this.stopHeartbeat();
        return;
      }

      // Check if previous ping was answered
      if (this.pendingPing) {
        this.missedPongs++;
        this.logClient("PONG_TIMEOUT", {
          challenge: this.pendingPing.challenge,
          missed_count: this.missedPongs,
        }, "violation");

        if (this.missedPongs >= 3) {
          console.log("[agent-server] 3 missed PONGs — terminating connection");
          this.logClient("CONNECTION_TERMINATED", { reason: "missed_pongs" }, "violation");
          ws.terminate();
          this.stopHeartbeat();
          return;
        }
      }

      // Generate challenge
      let challenge = randomUUID().slice(0, 8);

      // In chaos mode, occasionally send a corrupt (empty) challenge
      if (this.chaosEngine && this.chaosEngine.shouldCorruptPing()) {
        console.log("[chaos] Sending corrupt PING (empty challenge)");
        challenge = "";
      }

      const pingMsg: ServerMessage = {
        type: "PING",
        seq: this.nextSeq(),
        challenge,
      };

      this.pingChallenges.add(challenge);
      this.pendingPing = { challenge, sentAt: Date.now() };

      // Record in history
      this.eventHistory.push(pingMsg);
      this.rawSend(ws, pingMsg);

      // Set a timeout for the PONG
      this.pongTimeoutHandle = setTimeout(() => {
        if (this.pendingPing && this.pendingPing.challenge === challenge) {
          // PONG was not received in time — will be caught on next heartbeat tick
        }
      }, this.PONG_TIMEOUT_MS);
    }, this.HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    if (this.pongTimeoutHandle) {
      clearTimeout(this.pongTimeoutHandle);
      this.pongTimeoutHandle = null;
    }
    this.pendingPing = null;
  }

  // ─────────────────────────────────────────────────────────
  // Tool ACK waiting
  // ─────────────────────────────────────────────────────────

  private waitForAck(callId: string, ws: WebSocket): Promise<void> {
    // An ack may have arrived before we could register the waiter (e.g. the
    // client acked a TOOL_CALL while the chaos engine was still delaying it).
    // Resolve instantly in that case and avoid a spurious timeout violation.
    if (this.earlyToolAcks.has(callId)) {
      this.earlyToolAcks.delete(callId);
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        if (this.pendingAcks.has(callId)) {
          // Only log a timeout as a client violation if the same connection is
          // still open. If the connection was dropped/replaced, the ack was lost
          // by the network, not missed by the client.
          if (this.activeWs === ws) {
            console.log(`[agent-server] TOOL_ACK timeout for ${callId}`);
            this.logClient("TOOL_ACK_TIMEOUT", { call_id: callId }, "violation");
          }
          this.pendingAcks.delete(callId);
          resolve();
        }
      }, 5000);

      this.pendingAcks.set(callId, { resolve, timeout });
    });
  }

  // ─────────────────────────────────────────────────────────
  // Utilities
  // ─────────────────────────────────────────────────────────

  private nextSeq(): number {
    return ++this.seq;
  }

  private delay(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      if (signal) {
        const onAbort = () => {
          clearTimeout(timer);
          reject(new DOMException("Aborted", "AbortError"));
        };
        if (signal.aborted) {
          clearTimeout(timer);
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  private abortStream(): void {
    if (this.streamAbortController) {
      this.streamAbortController.abort();
      this.streamAbortController = null;
    }
    this.isStreaming = false;

    // Clear pending ACKs
    for (const [, entry] of this.pendingAcks) {
      clearTimeout(entry.timeout);
      entry.resolve();
    }
    this.pendingAcks.clear();
  }

  private resetSession(): void {
    this.abortStream();
    this.stopHeartbeat();
    this.seq = 0;
    this.eventHistory = [];
    this.clientLog = [];
    this.missedPongs = 0;
    this.earlyToolAcks.clear();
    this.currentStreamId = null;
    this.streamEnded = false;
    if (this.chaosEngine) {
      this.chaosEngine.reset();
    }
    console.log("[agent-server] Session reset");
  }

  private logClient(type: string, data: Record<string, unknown>, verdict: string): void {
    this.clientLog.push({
      timestamp: Date.now(),
      type,
      data,
      verdict,
    });
  }
}
