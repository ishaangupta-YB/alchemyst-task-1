import {
  MessageType,
  type ClientMessage,
  type ServerMessage,
  type TokenMessage,
} from './protocol';
import { textBlockId } from './stream';

/**
 * A single protocol event captured from either direction on the WebSocket.
 * These raw events are kept for diagnostics and are collapsed into timeline
 * entries for rendering.
 */
export type TraceEvent =
  | {
      direction: 'server';
      id: string;
      seq: number;
      payload: ServerMessage;
      timestamp: number;
    }
  | {
      direction: 'client';
      id: string;
      payload: ClientMessage;
      timestamp: number;
    };

export type TokenBatchEntry = {
  kind: 'token_batch';
  id: string;
  streamId: string;
  startSeq: number;
  endSeq: number;
  count: number;
  text: string;
  startTime: number;
  endTime: number;
  targetId: string;
};

export type ToolCallEntry = {
  kind: 'tool_call';
  id: string;
  callId: string;
  streamId: string;
  seq: number;
  toolName: string;
  args: Record<string, unknown>;
  timestamp: number;
  targetId: string;
};

export type ToolResultEntry = {
  kind: 'tool_result';
  id: string;
  callId: string;
  streamId: string;
  seq: number;
  result: Record<string, unknown>;
  timestamp: number;
  targetId: string;
};

export type ContextSnapshotEntry = {
  kind: 'context_snapshot';
  id: string;
  seq: number;
  contextId: string;
  data: Record<string, unknown>;
  timestamp: number;
};

export type PingEntry = {
  kind: 'ping';
  id: string;
  seq: number;
  challenge: string;
  timestamp: number;
};

export type PongEntry = {
  kind: 'pong';
  id: string;
  echo: string;
  timestamp: number;
};

export type StreamEndEntry = {
  kind: 'stream_end';
  id: string;
  seq: number;
  streamId: string;
  timestamp: number;
};

export type ErrorEntry = {
  kind: 'error';
  id: string;
  seq: number;
  code: string;
  message: string;
  timestamp: number;
};

/**
 * UserMessage and TOOL_ACK are also protocol events, but the timeline focuses
 * on the agent's work. USER_MESSAGE is mostly useful for completeness; PONG is
 * required because heartbeat compliance is part of the evaluation.
 */
export type UserMessageEntry = {
  kind: 'user_message';
  id: string;
  content: string;
  timestamp: number;
};

export type ToolAckEntry = {
  kind: 'tool_ack';
  id: string;
  callId: string;
  timestamp: number;
};

export type TimelineEntry =
  | TokenBatchEntry
  | ToolCallEntry
  | ToolResultEntry
  | ContextSnapshotEntry
  | PingEntry
  | PongEntry
  | StreamEndEntry
  | ErrorEntry
  | UserMessageEntry
  | ToolAckEntry;

function isTokenMessage(msg: ServerMessage): msg is TokenMessage {
  return msg.type === MessageType.TOKEN;
}

/**
 * Build a timeline entry incrementally from a single trace event. Consecutive
 * server TOKEN events for the same stream_id are merged into one batch entry
 * so the timeline list does not grow on every token.
 */
export function appendTimelineEntry(
  entries: TimelineEntry[],
  event: TraceEvent,
): TimelineEntry[] {
  if (event.direction === 'server') {
    const msg = event.payload;

    if (isTokenMessage(msg)) {
      const last = entries[entries.length - 1];
      if (last?.kind === 'token_batch' && last.streamId === msg.stream_id) {
      const updated: TokenBatchEntry = {
        ...last,
        endSeq: msg.seq,
        count: last.count + 1,
        text: last.text + msg.text,
        endTime: event.timestamp,
      };
        return [...entries.slice(0, -1), updated];
      }
      return [
        ...entries,
        {
          kind: 'token_batch',
          id: event.id,
          streamId: msg.stream_id,
          startSeq: msg.seq,
          endSeq: msg.seq,
          count: 1,
          text: msg.text,
          startTime: event.timestamp,
          endTime: event.timestamp,
          targetId: textBlockId(msg.stream_id, msg.seq),
        },
      ];
    }

    switch (msg.type) {
      case MessageType.TOOL_CALL:
        return [
          ...entries,
        {
          kind: 'tool_call',
          id: event.id,
          callId: msg.call_id,
          streamId: msg.stream_id,
          seq: msg.seq,
          toolName: msg.tool_name,
          args: msg.args,
          timestamp: event.timestamp,
          targetId: msg.call_id,
        },
        ];

      case MessageType.TOOL_RESULT:
        return [
          ...entries,
          {
          kind: 'tool_result',
          id: event.id,
          callId: msg.call_id,
          streamId: msg.stream_id,
          seq: msg.seq,
          result: msg.result,
          timestamp: event.timestamp,
          targetId: msg.call_id,
        },
        ];

      case MessageType.CONTEXT_SNAPSHOT:
        return [
          ...entries,
          {
            kind: 'context_snapshot',
            id: event.id,
            seq: msg.seq,
            contextId: msg.context_id,
            data: msg.data,
            timestamp: event.timestamp,
          },
        ];

      case MessageType.PING:
        return [
          ...entries,
          {
            kind: 'ping',
            id: event.id,
            seq: msg.seq,
            challenge: msg.challenge,
            timestamp: event.timestamp,
          },
        ];

      case MessageType.STREAM_END:
        return [
          ...entries,
          {
            kind: 'stream_end',
            id: event.id,
            seq: msg.seq,
            streamId: msg.stream_id,
            timestamp: event.timestamp,
          },
        ];

      case MessageType.ERROR:
        return [
          ...entries,
          {
            kind: 'error',
            id: event.id,
            seq: msg.seq,
            code: msg.code,
            message: msg.message,
            timestamp: event.timestamp,
          },
        ];
    }
  }

  const clientMsg = event.payload;

  if (clientMsg.type === MessageType.PONG) {
    return [
      ...entries,
      {
        kind: 'pong',
        id: event.id,
        echo: clientMsg.echo,
        timestamp: event.timestamp,
      },
    ];
  }

  if (clientMsg.type === MessageType.USER_MESSAGE) {
    return [
      ...entries,
      {
        kind: 'user_message',
        id: event.id,
        content: clientMsg.content,
        timestamp: event.timestamp,
      },
    ];
  }

  if (clientMsg.type === MessageType.TOOL_ACK) {
    return [
      ...entries,
      {
        kind: 'tool_ack',
        id: event.id,
        callId: clientMsg.call_id,
        timestamp: event.timestamp,
      },
    ];
  }

  return entries;
}

export type TimelineFilter = {
  kinds?: TimelineEntry['kind'][];
  query?: string;
};

function entrySearchText(entry: TimelineEntry): string {
  switch (entry.kind) {
    case 'token_batch':
      return entry.text;
    case 'tool_call':
      return `${entry.toolName} ${JSON.stringify(entry.args)}`;
    case 'tool_result':
      return JSON.stringify(entry.result);
    case 'context_snapshot':
      return JSON.stringify(entry.data);
    case 'ping':
      return entry.challenge;
    case 'pong':
      return entry.echo;
    case 'stream_end':
      return entry.streamId;
    case 'error':
      return `${entry.code} ${entry.message}`;
    case 'user_message':
      return entry.content;
    case 'tool_ack':
      return entry.callId;
  }
}

/**
 * Filter a flat list of timeline entries. Supports both type filtering and
 * free-text search. The empty filter returns the original list unchanged.
 */
export function filterTimelineEntries(
  entries: TimelineEntry[],
  filter: TimelineFilter,
): TimelineEntry[] {
  const { kinds, query } = filter;
  const normalized = query?.trim().toLowerCase();

  if (!kinds && !normalized) {
    return entries;
  }

  return entries.filter((entry) => {
    if (kinds && !kinds.includes(entry.kind)) {
      return false;
    }
    if (normalized && !entrySearchText(entry).toLowerCase().includes(normalized)) {
      return false;
    }
    return true;
  });
}

/**
 * Group tool-call-related entries (call, ack, result) by call_id. The returned
 * map lets the UI visually link a TOOL_CALL to its corresponding TOOL_ACK and
 * TOOL_RESULT without re-scanning the list on every render.
 */
export type CallGroup = {
  call?: ToolCallEntry;
  ack?: ToolAckEntry;
  result?: ToolResultEntry;
};

export function groupCallsById(entries: TimelineEntry[]): Map<string, CallGroup> {
  const groups = new Map<string, CallGroup>();

  for (const entry of entries) {
    if (entry.kind === 'tool_call') {
      const group = groups.get(entry.callId) ?? {};
      group.call = entry;
      groups.set(entry.callId, group);
    } else if (entry.kind === 'tool_result') {
      const group = groups.get(entry.callId) ?? {};
      group.result = entry;
      groups.set(entry.callId, group);
    } else if (entry.kind === 'tool_ack') {
      const group = groups.get(entry.callId) ?? {};
      group.ack = entry;
      groups.set(entry.callId, group);
    }
  }

  return groups;
}
