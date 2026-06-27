/**
 * Pure protocol types for the agent-server WebSocket protocol.
 *
 * The server sends messages with a monotonically increasing `seq`. In normal
 * mode the sequence is ordered and gapless; in chaos mode messages can arrive
 * out of order or duplicated. All message shapes are captured here so that the
 * rest of the application can depend on a single source of truth.
 */

export enum MessageType {
  // client -> server
  USER_MESSAGE = 'USER_MESSAGE',
  PONG = 'PONG',
  RESUME = 'RESUME',
  TOOL_ACK = 'TOOL_ACK',

  // server -> client
  TOKEN = 'TOKEN',
  TOOL_CALL = 'TOOL_CALL',
  TOOL_RESULT = 'TOOL_RESULT',
  CONTEXT_SNAPSHOT = 'CONTEXT_SNAPSHOT',
  PING = 'PING',
  STREAM_END = 'STREAM_END',
  ERROR = 'ERROR',
}

type BaseMessage = {
  type: MessageType;
};

export type SeqMessage = BaseMessage & {
  seq: number;
};

// Client -> Server messages

export type UserMessage = BaseMessage & {
  type: MessageType.USER_MESSAGE;
  content: string;
};

export type PongMessage = BaseMessage & {
  type: MessageType.PONG;
  echo: string;
};

export type ResumeMessage = BaseMessage & {
  type: MessageType.RESUME;
  last_seq: number;
};

export type ToolAckMessage = BaseMessage & {
  type: MessageType.TOOL_ACK;
  call_id: string;
};

export type ClientMessage =
  | UserMessage
  | PongMessage
  | ResumeMessage
  | ToolAckMessage;

// Server -> Client messages

export type TokenMessage = SeqMessage & {
  type: MessageType.TOKEN;
  stream_id: string;
  text: string;
};

export type ToolCallMessage = SeqMessage & {
  type: MessageType.TOOL_CALL;
  stream_id: string;
  call_id: string;
  tool_name: string;
  args: Record<string, unknown>;
};

export type ToolResultMessage = SeqMessage & {
  type: MessageType.TOOL_RESULT;
  stream_id: string;
  call_id: string;
  result: Record<string, unknown>;
};

export type ContextSnapshotMessage = SeqMessage & {
  type: MessageType.CONTEXT_SNAPSHOT;
  context_id: string;
  data: Record<string, unknown>;
};

export type PingMessage = SeqMessage & {
  type: MessageType.PING;
  challenge: string;
};

export type StreamEndMessage = SeqMessage & {
  type: MessageType.STREAM_END;
  stream_id: string;
};

export type ErrorMessage = SeqMessage & {
  type: MessageType.ERROR;
  code: string;
  message: string;
};

export type ServerMessage =
  | TokenMessage
  | ToolCallMessage
  | ToolResultMessage
  | ContextSnapshotMessage
  | PingMessage
  | StreamEndMessage
  | ErrorMessage;

export function isServerMessage(value: unknown): value is ServerMessage {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const msg = value as Record<string, unknown>;
  return (
    typeof msg.type === 'string' &&
    typeof msg.seq === 'number' &&
    Number.isInteger(msg.seq)
  );
}

export function isPingMessage(msg: ServerMessage): msg is PingMessage {
  return msg.type === MessageType.PING;
}

export function isToolCallMessage(msg: ServerMessage): msg is ToolCallMessage {
  return msg.type === MessageType.TOOL_CALL;
}

export function isToolResultMessage(msg: ServerMessage): msg is ToolResultMessage {
  return msg.type === MessageType.TOOL_RESULT;
}

export function isContextSnapshotMessage(
  msg: ServerMessage,
): msg is ContextSnapshotMessage {
  return msg.type === MessageType.CONTEXT_SNAPSHOT;
}
