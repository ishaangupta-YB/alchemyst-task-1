import { ReorderBuffer } from './buffer';
import {
  ConnectionEventType,
  ConnectionState,
  transition,
  type ConnectionEvent,
  type TransitionContext,
} from './connection';
export { ConnectionState };
import {
  applyContextSnapshot,
  emptyContextHistory,
  type ContextHistory,
} from './context';
import {
  MessageType,
  isServerMessage,
  isPingMessage,
  isToolCallMessage,
  isToolResultMessage,
  isContextSnapshotMessage,
  type ClientMessage,
  type ServerMessage,
} from './protocol';
import { applyServerMessage, type StreamMap } from './stream';
import { appendTimelineEntry, type TimelineEntry, type TraceEvent } from './timeline';

/**
 * The WebSocket connection state from the UI's point of view. This is a
 * rendering-facing projection of the full protocol state machine in
 * `connection.ts`. Sub-states such as `streaming` and `tool_call_pending`
 * are intentionally collapsed to `open` because the rendering layer only
 * needs to know when the socket is usable.
 */
export type ControllerStatus =
  | 'idle'
  | 'connecting'
  | 'open'
  | 'reconnecting'
  | 'resuming'
  | 'closed'
  | 'error';

export type ControllerSnapshot = {
  status: ControllerStatus;
  connectionState: ConnectionState;
  error?: string;
  streams: StreamMap;
  lastProcessedSeq: number;
  contextHistory: ContextHistory;
  traceEvents: TraceEvent[];
  timelineEntries: TimelineEntry[];
};

export type SocketFactory = (url: string) => WebSocket;

export type AgentControllerOptions = {
  url: string;
  onSnapshot?: (snapshot: ControllerSnapshot) => void;
  onProtocolViolation?: (message: string) => void;
  createSocket?: SocketFactory;
  /** Maximum number of automatic reconnection attempts before giving up. */
  maxReconnectAttempts?: number;
};

/**
 * WebSocket controller for the agent console.
 *
 * Responsibilities:
 * - Maintain the socket and surface a render-friendly status.
 * - Buffer and reorder server messages using ReorderBuffer.
 * - Acknowledge TOOL_CALL with TOOL_ACK within 2 seconds.
 * - Answer PING with PONG within 3 seconds (including corrupt/empty challenge).
 *
 * The controller intentionally does not contain React code; it exposes a
 * snapshot callback that a hook or component can subscribe to.
 */
export class AgentController {
  private url: string;
  private onSnapshot?: (snapshot: ControllerSnapshot) => void;
  private onProtocolViolation?: (message: string) => void;
  private createSocket: SocketFactory;

  private socket: WebSocket | null = null;
  private connectionState = ConnectionState.IDLE;
  private status: ControllerStatus = 'idle';
  private error?: string;
  private buffer: ReorderBuffer = new ReorderBuffer();
  private streams: StreamMap = {};
  private lastProcessedSeq = 0;
  private traceEvents: TraceEvent[] = [];
  private timelineEntries: TimelineEntry[] = [];
  private nextTraceId = 1;
  private contextHistory: ContextHistory = emptyContextHistory();

  private toolAckTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Heartbeat seq values for which a PONG has already been sent. */
  private ackedPingSeqs: Set<number> = new Set();
  /** Tool calls that are still awaiting a TOOL_RESULT. */
  private pendingToolCalls: Set<string> = new Set();
  /** Whether the current stream has seen a TOKEN and not yet STREAM_END. */
  private hasActiveStream = false;
  private reconnectDelayMs = 500;
  private closingIntentionally = false;
  private reconnectAttempts = 0;
  private readonly maxReconnectAttempts: number;

  constructor(options: AgentControllerOptions) {
    this.url = options.url;
    this.onSnapshot = options.onSnapshot;
    this.onProtocolViolation = options.onProtocolViolation;
    this.createSocket = options.createSocket ?? ((url: string) => new WebSocket(url));
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? 20;
  }

  private emitSnapshot(): void {
    this.onSnapshot?.({
      status: this.status,
      connectionState: this.connectionState,
      error: this.error,
      streams: this.streams,
      lastProcessedSeq: this.lastProcessedSeq,
      contextHistory: this.contextHistory,
      traceEvents: this.traceEvents,
      timelineEntries: this.timelineEntries,
    });
  }

  private static mapStatus(state: ConnectionState): ControllerStatus {
    switch (state) {
      case ConnectionState.IDLE:
        return 'idle';
      case ConnectionState.CONNECTING:
        return 'connecting';
      case ConnectionState.CONNECTED:
      case ConnectionState.STREAMING:
      case ConnectionState.TOOL_CALL_PENDING:
        return 'open';
      case ConnectionState.RECONNECTING:
        return 'reconnecting';
      case ConnectionState.RESUMING:
        return 'resuming';
      case ConnectionState.CLOSED:
        return 'closed';
      case ConnectionState.ERROR:
        return 'error';
    }
  }

  private setConnectionState(state: ConnectionState, error?: string): void {
    this.connectionState = state;
    this.status = AgentController.mapStatus(state);
    this.error = error;
    this.emitSnapshot();
  }

  private transition(
    event: ConnectionEvent,
    error?: string,
    context?: TransitionContext,
  ): void {
    const result = transition(this.connectionState, event, context);
    this.setConnectionState(result.state, error);
    if (result.effect === 'send_resume') {
      this.sendResume();
    }
  }

  connect(): void {
    if (this.socket) return;

    this.cancelReconnect();
    this.closingIntentionally = false;
    // A manual connect from a terminal state is a fresh attempt (e.g. the user
    // or the health poller saw the backend recover after a run of failures).
    // Reset the reconnect budget so the controller does not immediately error
    // out again due to a previously exhausted cap.
    if (
      this.connectionState === ConnectionState.ERROR ||
      this.connectionState === ConnectionState.CLOSED
    ) {
      this.reconnectAttempts = 0;
      this.reconnectDelayMs = 500;
    }
    this.transition({ type: ConnectionEventType.CONNECT_REQUESTED });
    const socket = this.createSocket(this.url);
    this.socket = socket;
    let sawOpen = false;

    socket.addEventListener('open', () => {
      sawOpen = true;
      // Server replays missed events after RESUME, so reset the buffer to the
      // next expected sequence before sending it.
      if (this.connectionState === ConnectionState.RECONNECTING) {
        this.buffer.reset(this.lastProcessedSeq + 1);
      }
      this.transition({ type: ConnectionEventType.SOCKET_OPEN });
      this.reconnectDelayMs = 500;
      this.reconnectAttempts = 0;
      if (this.connectionState === ConnectionState.RESUMING) {
        // RESUME is sent automatically by the SOCKET_OPEN transition's effect.
        // Leave the resuming state as soon as the RESUME message has been sent;
        // the protocol does not define a RESUME_ACK message.
        this.transition({ type: ConnectionEventType.RESUME_SENT });
      }
    });

    socket.addEventListener('close', (event: CloseEvent) => {
      this.socket = null;
      this.clearTimers();
      this.cancelReconnect();
      if (this.closingIntentionally) {
        this.closingIntentionally = false;
        this.transition({ type: ConnectionEventType.CLOSE_REQUESTED });
      } else {
        // A close that fires before the socket ever opened on a fresh
        // connection attempt usually means the backend refused or aborted the
        // handshake (e.g. the proxy rejected the upgrade because the agent
        // server is down). Without this guard the controller treats the 1006
        // "WebSocket is closed before the connection is established" event as
        // retryable and loops forever. We use the reconnect attempt counter to
        // identify a fresh attempt: scheduled retries have a non-zero counter,
        // so transient handshake failures during backoff still get retried.
        const fatal =
          event.code === 1011 ||
          event.reason === 'agent backend unreachable' ||
          (!sawOpen && this.reconnectAttempts === 0);
        const fatalError =
          event.reason || 'WebSocket closed before connection established';
        this.transition(
          { type: ConnectionEventType.SOCKET_CLOSE, code: event.code },
          fatal ? fatalError : undefined,
        );
        // The pure state machine only maps 1011 to ERROR. Override it for the
        // other fatal cases so the UI lands in a stable error state.
        if (
          fatal &&
          this.connectionState !== ConnectionState.ERROR &&
          this.connectionState !== ConnectionState.CLOSED
        ) {
          this.setConnectionState(ConnectionState.ERROR, fatalError);
        } else if (!fatal) {
          this.scheduleReconnect();
        }
      }
    });

    socket.addEventListener('error', () => {
      // The close event always follows error and already decides whether to
      // reconnect, so do not schedule another attempt here. Also avoid
      // transitioning out of a terminal state if close fired first.
      if (
        this.connectionState === ConnectionState.CLOSED ||
        this.connectionState === ConnectionState.ERROR
      ) {
        return;
      }
      this.transition({
        type: ConnectionEventType.SOCKET_ERROR,
        message: 'WebSocket error',
      });
    });

    socket.addEventListener('message', (event) => {
      this.handleMessage(event);
    });
  }

  getSnapshot(): ControllerSnapshot {
    return {
      status: this.status,
      connectionState: this.connectionState,
      error: this.error,
      streams: this.streams,
      lastProcessedSeq: this.lastProcessedSeq,
      contextHistory: this.contextHistory,
      traceEvents: this.traceEvents,
      timelineEntries: this.timelineEntries,
    };
  }

  close(): void {
    this.closingIntentionally = true;
    this.cancelReconnect();
    if (this.socket) {
      this.socket.close();
    } else {
      // No active socket (e.g. we are waiting in RECONNECTING). Transition
      // directly to CLOSED so the UI does not get stuck.
      this.clearTimers();
      this.transition({ type: ConnectionEventType.CLOSE_REQUESTED });
      this.closingIntentionally = false;
    }
  }

  private sendResume(): void {
    this.send({ type: MessageType.RESUME, last_seq: this.lastProcessedSeq });
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.closingIntentionally) return;

    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.setConnectionState(
        ConnectionState.ERROR,
        'Too many reconnection attempts; refresh to retry.',
      );
      return;
    }

    this.reconnectAttempts += 1;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, this.reconnectDelayMs);

    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 10000);
  }

  sendUserMessage(content: string): void {
    // Guard against sending while the socket is not open. In chaos mode the
    // connection can drop between the UI enabling the send button and this
    // method running; resetting sequence state before checking the socket would
    // corrupt the next RESUME (it would request a replay from seq 0).
    if (this.socket?.readyState !== WebSocket.OPEN) {
      return;
    }

    // The server resets seq and event history for every new user message
    // (server.ts:208-211). Reset the client-side sequence tracker too, and
    // drop pending acknowledgements for the previous aborted stream.
    this.clearTimers();
    this.lastProcessedSeq = 0;
    this.buffer.reset(1);
    this.ackedPingSeqs.clear();
    this.pendingToolCalls.clear();
    this.hasActiveStream = false;
    this.send({ type: MessageType.USER_MESSAGE, content });
  }

  private send(message: ClientMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(message));
      this.recordClientEvent(message);
    }
  }

  private recordServerEvent(message: ServerMessage): void {
    const event: TraceEvent = {
      direction: 'server',
      id: `srv-${this.nextTraceId++}`,
      seq: message.seq,
      payload: message,
      timestamp: Date.now(),
    };
    this.traceEvents = [...this.traceEvents, event];
    this.timelineEntries = appendTimelineEntry(this.timelineEntries, event);
  }

  private recordClientEvent(message: ClientMessage): void {
    const event: TraceEvent = {
      direction: 'client',
      id: `cli-${this.nextTraceId++}`,
      payload: message,
      timestamp: Date.now(),
    };
    this.traceEvents = [...this.traceEvents, event];
    this.timelineEntries = appendTimelineEntry(this.timelineEntries, event);
    this.emitSnapshot();
  }

  private clearTimers(): void {
    this.toolAckTimers.forEach((timer) => clearTimeout(timer));
    this.toolAckTimers.clear();
  }

  private handleMessage(event: MessageEvent<unknown>): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(event.data));
    } catch {
      this.onProtocolViolation?.('Malformed JSON from server');
      return;
    }

    if (!isServerMessage(parsed)) {
      this.onProtocolViolation?.('Invalid server message shape');
      return;
    }

    const expectedSeq = this.buffer.getExpectedSeq();
    const isInOrder = parsed.seq === expectedSeq;

    // Record in-order server events immediately so that, for example, an
    // incoming PING appears in the trace before the outgoing PONG that replies
    // to it. Duplicates and out-of-order messages are not recorded here; they
    // are only promoted to the timeline once the reorder buffer delivers them.
    if (isInOrder) {
      this.recordServerEvent(parsed);
    }

    if (isPingMessage(parsed)) {
      // Answer heartbeats immediately. We keep a Set keyed by seq so we never
      // send duplicate PONGs for duplicate PINGs. The PING still goes through
      // the reorder buffer below so lastProcessedSeq advances in order.
      if (!this.ackedPingSeqs.has(parsed.seq)) {
        const challenge = typeof parsed.challenge === 'string' ? parsed.challenge : '';
        this.send({ type: MessageType.PONG, echo: challenge });
        this.ackedPingSeqs.add(parsed.seq);
      }
    }

    const result = this.buffer.push(parsed);
    if (result.duplicate) {
      return;
    }

    for (const message of result.delivered) {
      // The in-order message was already recorded above so the client event
      // (e.g. PONG) appears after it in the trace.
      if (message.seq === parsed.seq && isInOrder) {
        this.processDeliveredMessage(message);
      } else {
        this.recordServerEvent(message);
        this.processDeliveredMessage(message);
      }
    }
    this.emitSnapshot();
  }

  private processDeliveredMessage(message: ServerMessage): void {
    this.lastProcessedSeq = message.seq;

    if (message.type === MessageType.TOKEN) {
      if (!this.hasActiveStream) {
        this.transition({
          type: ConnectionEventType.STREAM_START,
          streamId: message.stream_id,
        });
        this.hasActiveStream = true;
      }
    }

    if (isContextSnapshotMessage(message)) {
      this.contextHistory = applyContextSnapshot(this.contextHistory, message);
    }

    if (isToolCallMessage(message)) {
      this.pendingToolCalls.add(message.call_id);
      this.transition(
        {
          type: ConnectionEventType.TOOL_CALL_RECEIVED,
          callId: message.call_id,
          streamId: message.stream_id,
        },
        undefined,
        {
          pendingToolCalls: this.pendingToolCalls.size,
          hasActiveStream: this.hasActiveStream,
        },
      );
      this.scheduleToolAck(message.call_id);
    }

    if (isToolResultMessage(message)) {
      // If the acknowledgment timer is still pending, the result arrived
      // before the UI-level 500ms ack window. Sending TOOL_ACK after the
      // result is logged by the server as "unexpected".
      const timer = this.toolAckTimers.get(message.call_id);
      if (timer) {
        clearTimeout(timer);
        this.toolAckTimers.delete(message.call_id);
      }

      const hadPending = this.pendingToolCalls.has(message.call_id);
      this.transition(
        {
          type: ConnectionEventType.TOOL_RESULT_RECEIVED,
          callId: message.call_id,
          streamId: message.stream_id,
        },
        undefined,
        {
          pendingToolCalls: hadPending
            ? this.pendingToolCalls.size - 1
            : this.pendingToolCalls.size,
          hasActiveStream: this.hasActiveStream,
        },
      );
      this.pendingToolCalls.delete(message.call_id);
    }

    if (message.type === MessageType.STREAM_END) {
      this.hasActiveStream = false;
      this.transition({
        type: ConnectionEventType.STREAM_END,
        streamId: message.stream_id,
      });
    }

    this.streams = applyServerMessage(this.streams, message);
  }

  private scheduleToolAck(callId: string): void {
    if (this.toolAckTimers.has(callId)) return;

    const timer = setTimeout(() => {
      this.send({ type: MessageType.TOOL_ACK, call_id: callId });
      this.toolAckTimers.delete(callId);
    }, 500);

    this.toolAckTimers.set(callId, timer);
  }
}
