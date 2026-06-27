import { ReorderBuffer } from './buffer';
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
  isContextSnapshotMessage,
  type ClientMessage,
  type ServerMessage,
} from './protocol';
import { applyServerMessage, type StreamMap } from './stream';
import { appendTimelineEntry, type TimelineEntry, type TraceEvent } from './timeline';

/**
 * The WebSocket connection state from the UI's point of view. This is a
 * simplified rendering-facing view; the full protocol state machine lives in
 * `connection.ts` and can be integrated later for reconnection logic.
 */
export type ControllerStatus =
  | 'idle'
  | 'connecting'
  | 'open'
  | 'closed'
  | 'error';

export type ControllerSnapshot = {
  status: ControllerStatus;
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
  private status: ControllerStatus = 'idle';
  private error?: string;
  private buffer: ReorderBuffer = new ReorderBuffer();
  private streams: StreamMap = {};
  private lastProcessedSeq = 0;
  private traceEvents: TraceEvent[] = [];
  private timelineEntries: TimelineEntry[] = [];
  private nextTraceId = 1;
  private contextHistory: ContextHistory = emptyContextHistory();

  private pingTimer: ReturnType<typeof setTimeout> | null = null;
  private toolAckTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();

  constructor(options: AgentControllerOptions) {
    this.url = options.url;
    this.onSnapshot = options.onSnapshot;
    this.onProtocolViolation = options.onProtocolViolation;
    this.createSocket = options.createSocket ?? ((url: string) => new WebSocket(url));
  }

  private emitSnapshot(): void {
    this.onSnapshot?.({
      status: this.status,
      error: this.error,
      streams: this.streams,
      lastProcessedSeq: this.lastProcessedSeq,
      contextHistory: this.contextHistory,
      traceEvents: this.traceEvents,
      timelineEntries: this.timelineEntries,
    });
  }

  private setStatus(status: ControllerStatus, error?: string): void {
    this.status = status;
    this.error = error;
    this.emitSnapshot();
  }

  connect(): void {
    if (this.socket) return;

    this.setStatus('connecting');
    const socket = this.createSocket(this.url);
    this.socket = socket;

    socket.addEventListener('open', () => {
      this.setStatus('open');
    });

    socket.addEventListener('close', () => {
      this.socket = null;
      this.clearTimers();
      this.setStatus('closed');
    });

    socket.addEventListener('error', () => {
      this.setStatus('error', 'WebSocket error');
    });

    socket.addEventListener('message', (event) => {
      this.handleMessage(event);
    });
  }

  getSnapshot(): ControllerSnapshot {
    return {
      status: this.status,
      error: this.error,
      streams: this.streams,
      lastProcessedSeq: this.lastProcessedSeq,
      contextHistory: this.contextHistory,
      traceEvents: this.traceEvents,
      timelineEntries: this.timelineEntries,
    };
  }

  close(): void {
    this.socket?.close();
    this.socket = null;
    this.clearTimers();
    this.setStatus('closed');
  }

  sendUserMessage(content: string): void {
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
    if (this.pingTimer) {
      clearTimeout(this.pingTimer);
      this.pingTimer = null;
    }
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

    this.recordServerEvent(parsed);

    if (isPingMessage(parsed)) {
      this.handlePing(parsed);
      this.emitSnapshot();
      return;
    }

    const result = this.buffer.push(parsed);
    if (result.duplicate) {
      this.emitSnapshot();
      return;
    }

    for (const message of result.delivered) {
      this.processDeliveredMessage(message);
    }
    this.emitSnapshot();
  }

  private handlePing(message: ServerMessage & { challenge: string }): void {
    // Schedule the PONG inside a timer so we measure from receipt. The server
    // allows up to 3 seconds; we answer well inside that even if the main
    // thread is busy rendering.
    if (this.pingTimer) {
      clearTimeout(this.pingTimer);
    }
    this.pingTimer = setTimeout(() => {
      this.send({ type: MessageType.PONG, echo: message.challenge ?? '' });
      this.pingTimer = null;
    }, 100);
  }

  private processDeliveredMessage(message: ServerMessage): void {
    this.lastProcessedSeq = message.seq;

    if (isContextSnapshotMessage(message)) {
      this.contextHistory = applyContextSnapshot(this.contextHistory, message);
    }

    if (isToolCallMessage(message)) {
      this.scheduleToolAck(message.call_id);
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
