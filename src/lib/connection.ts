/**
 * Pure connection state machine for the WebSocket lifecycle.
 *
 * The connection moves through a discrete set of states. State transitions are
 * driven by events such as user actions, socket lifecycle events, and protocol
 * messages. Keeping the machine pure makes it cheap to unit-test and keeps the
 * React layer from becoming useEffect spaghetti.
 *
 * States:
 * - idle:            no connection attempt has been made
 * - connecting:      an attempt is in progress
 * - connected:       socket is open, no active stream
 * - streaming:       tokens are being received for one or more streams
 * - tool_call_pending: at least one tool call is awaiting a result
 * - reconnecting:    the socket dropped and an exponential-backoff retry is running
 * - resuming:        socket re-opened, RESUME has been sent, awaiting replay
 * - closed:          the connection was intentionally closed by the user
 * - error:           a permanent or terminal error occurred
 */

import { MessageType } from './protocol';

export enum ConnectionState {
  IDLE = 'idle',
  CONNECTING = 'connecting',
  CONNECTED = 'connected',
  STREAMING = 'streaming',
  TOOL_CALL_PENDING = 'tool_call_pending',
  RECONNECTING = 'reconnecting',
  RESUMING = 'resuming',
  CLOSED = 'closed',
  ERROR = 'error',
}

export enum ConnectionEventType {
  CONNECT_REQUESTED = 'CONNECT_REQUESTED',
  SOCKET_OPEN = 'SOCKET_OPEN',
  SOCKET_CLOSE = 'SOCKET_CLOSE',
  SOCKET_ERROR = 'SOCKET_ERROR',
  STREAM_START = 'STREAM_START',
  TOOL_CALL_RECEIVED = 'TOOL_CALL_RECEIVED',
  TOOL_RESULT_RECEIVED = 'TOOL_RESULT_RECEIVED',
  STREAM_END = 'STREAM_END',
  RESUME_SENT = 'RESUME_SENT',
  CLOSE_REQUESTED = 'CLOSE_REQUESTED',
}

type ConnectRequestedEvent = { type: ConnectionEventType.CONNECT_REQUESTED };
type SocketOpenEvent = { type: ConnectionEventType.SOCKET_OPEN };
type SocketCloseEvent = { type: ConnectionEventType.SOCKET_CLOSE; code?: number };
type SocketErrorEvent = { type: ConnectionEventType.SOCKET_ERROR; message: string };
type StreamStartEvent = { type: ConnectionEventType.STREAM_START; streamId: string };
type ToolCallReceivedEvent = {
  type: ConnectionEventType.TOOL_CALL_RECEIVED;
  callId: string;
  streamId: string;
};
type ToolResultReceivedEvent = {
  type: ConnectionEventType.TOOL_RESULT_RECEIVED;
  callId: string;
  streamId: string;
};
type StreamEndEvent = { type: ConnectionEventType.STREAM_END; streamId: string };
type ResumeSentEvent = { type: ConnectionEventType.RESUME_SENT };
type CloseRequestedEvent = { type: ConnectionEventType.CLOSE_REQUESTED };

export type ConnectionEvent =
  | ConnectRequestedEvent
  | SocketOpenEvent
  | SocketCloseEvent
  | SocketErrorEvent
  | StreamStartEvent
  | ToolCallReceivedEvent
  | ToolResultReceivedEvent
  | StreamEndEvent
  | ResumeSentEvent
  | CloseRequestedEvent;

export type StateTransition = {
  state: ConnectionState;
  effect?: 'send_resume';
};

export type TransitionContext = {
  /** Number of tool calls that are still awaiting a TOOL_RESULT. */
  pendingToolCalls: number;
  /** Whether the current stream has seen at least one TOKEN and not yet STREAM_END. */
  hasActiveStream: boolean;
};

export function transition(
  state: ConnectionState,
  event: ConnectionEvent,
  context?: TransitionContext,
): StateTransition {
  switch (event.type) {
    case ConnectionEventType.CONNECT_REQUESTED:
      if (state === ConnectionState.IDLE || state === ConnectionState.CLOSED) {
        return { state: ConnectionState.CONNECTING };
      }
      return { state };

    case ConnectionEventType.SOCKET_OPEN:
      if (state === ConnectionState.RECONNECTING) {
        return { state: ConnectionState.RESUMING, effect: 'send_resume' };
      }
      return { state: ConnectionState.CONNECTED };

    case ConnectionEventType.RESUME_SENT:
      if (state === ConnectionState.RESUMING) {
        return { state: ConnectionState.CONNECTED };
      }
      return { state };

    case ConnectionEventType.STREAM_START:
      if (
        state === ConnectionState.CONNECTED ||
        state === ConnectionState.STREAMING ||
        state === ConnectionState.TOOL_CALL_PENDING
      ) {
        return { state: ConnectionState.STREAMING };
      }
      return { state };

    case ConnectionEventType.TOOL_CALL_RECEIVED:
      if (state === ConnectionState.STREAMING || state === ConnectionState.CONNECTED) {
        return { state: ConnectionState.TOOL_CALL_PENDING };
      }
      return { state };

    case ConnectionEventType.TOOL_RESULT_RECEIVED: {
      // The caller tracks the actual outstanding count and active-stream flag.
      const pending = context?.pendingToolCalls ?? 1;
      const remaining = Math.max(pending - 1, 0);

      if (state === ConnectionState.TOOL_CALL_PENDING) {
        if (remaining > 0) {
          return { state: ConnectionState.TOOL_CALL_PENDING };
        }
        return {
          state: context?.hasActiveStream
            ? ConnectionState.STREAMING
            : ConnectionState.CONNECTED,
        };
      }
      if (state === ConnectionState.STREAMING) {
        return { state };
      }
      return { state };
    }

    case ConnectionEventType.STREAM_END:
      if (state === ConnectionState.TOOL_CALL_PENDING) {
        return { state };
      }
      return { state: ConnectionState.CONNECTED };

    case ConnectionEventType.SOCKET_CLOSE:
      if (state === ConnectionState.CLOSED) {
        return { state };
      }
      // 1011 is used by the proxy when the agent backend is unreachable.
      // Retrying immediately is pointless and spammy, so treat it as fatal.
      if (event.code === 1011) {
        return { state: ConnectionState.ERROR };
      }
      if (
        state === ConnectionState.CONNECTING ||
        state === ConnectionState.CONNECTED ||
        state === ConnectionState.STREAMING ||
        state === ConnectionState.TOOL_CALL_PENDING ||
        state === ConnectionState.RESUMING
      ) {
        return { state: ConnectionState.RECONNECTING };
      }
      return { state };

    case ConnectionEventType.SOCKET_ERROR:
      if (state === ConnectionState.CLOSED) {
        return { state };
      }
      return { state: ConnectionState.RECONNECTING };

    case ConnectionEventType.CLOSE_REQUESTED:
      return { state: ConnectionState.CLOSED };

    default:
      return { state };
  }
}

/**
 * Reason about whether a given server message should advance the connection
 * state. The actual state transition still happens through `transition`.
 */
export function eventForServerMessage(type: MessageType): ConnectionEvent | null {
  switch (type) {
    case MessageType.TOKEN:
      return { type: ConnectionEventType.STREAM_START, streamId: '' };
    case MessageType.TOOL_CALL:
      return { type: ConnectionEventType.TOOL_CALL_RECEIVED, callId: '', streamId: '' };
    case MessageType.TOOL_RESULT:
      return { type: ConnectionEventType.TOOL_RESULT_RECEIVED, callId: '', streamId: '' };
    case MessageType.STREAM_END:
      return { type: ConnectionEventType.STREAM_END, streamId: '' };
    default:
      return null;
  }
}
