import {
  MessageType,
  type ServerMessage,
  type StreamEndMessage,
  type TokenMessage,
  type ToolCallMessage,
  type ToolResultMessage,
} from './protocol';

/**
 * A block of streamed text. The `streaming` status means tokens can still
 * append to it; `complete` means the block has been closed by a tool call,
 * stream end, or another boundary. Keeping completed text blocks immutable
 * prevents accidental duplication when the stream resumes after a tool call.
 */
export type TextBlock = {
  kind: 'text';
  id: string;
  stream_id: string;
  text: string;
  status: 'streaming' | 'complete';
};

/**
 * A tool call rendered inside a stream. Status `pending` until the matching
 * TOOL_RESULT arrives; then it becomes `complete` and stores the result.
 */
export type ToolCallBlock = {
  kind: 'tool_call';
  id: string;
  stream_id: string;
  call_id: string;
  tool_name: string;
  args: Record<string, unknown>;
  status: 'pending' | 'complete';
  result?: Record<string, unknown>;
};

export type StreamBlock = TextBlock | ToolCallBlock;

export type StreamState = {
  blocks: StreamBlock[];
  ended: boolean;
};

export type StreamMap = Record<string, StreamState>;

export function textBlockId(streamId: string, seq: number): string {
  return `${streamId}-text-${seq}`;
}

function textBlock(streamId: string, seq: number, text: string): TextBlock {
  return {
    kind: 'text',
    id: textBlockId(streamId, seq),
    stream_id: streamId,
    text,
    status: 'streaming',
  };
}

function toolCallBlock(msg: ToolCallMessage): ToolCallBlock {
  return {
    kind: 'tool_call',
    id: msg.call_id,
    stream_id: msg.stream_id,
    call_id: msg.call_id,
    tool_name: msg.tool_name,
    args: msg.args,
    status: 'pending',
  };
}

function streamOrCreate(state: StreamMap, streamId: string): StreamState {
  return state[streamId] ?? { blocks: [], ended: false };
}

function closeStreamingText(blocks: StreamBlock[]): StreamBlock[] {
  if (blocks.length === 0) return blocks;
  const last = blocks[blocks.length - 1];
  if (last?.kind === 'text' && last.status === 'streaming') {
    const copy = [...blocks];
    copy[copy.length - 1] = { ...last, status: 'complete' };
    return copy;
  }
  return blocks;
}

function appendToken(state: StreamMap, msg: TokenMessage): StreamMap {
  let streamState = streamOrCreate(state, msg.stream_id);

  const lastBlock = streamState.blocks[streamState.blocks.length - 1];
  let nextBlocks: StreamBlock[];

  if (lastBlock?.kind === 'text' && lastBlock.status === 'streaming') {
    nextBlocks = [...streamState.blocks];
    const textBlock = nextBlocks[nextBlocks.length - 1] as TextBlock;
    nextBlocks[nextBlocks.length - 1] = {
      ...textBlock,
      text: textBlock.text + msg.text,
    };
  } else {
    nextBlocks = [
      ...streamState.blocks,
      textBlock(msg.stream_id, msg.seq, msg.text),
    ];
  }

  return {
    ...state,
    [msg.stream_id]: { ...streamState, blocks: nextBlocks },
  };
}

function appendToolCall(state: StreamMap, msg: ToolCallMessage): StreamMap {
  let streamState = streamOrCreate(state, msg.stream_id);

  const nextBlocks = closeStreamingText(streamState.blocks);
  nextBlocks.push(toolCallBlock(msg));

  return {
    ...state,
    [msg.stream_id]: { ...streamState, blocks: nextBlocks },
  };
}

function completeToolCall(state: StreamMap, msg: ToolResultMessage): StreamMap {
  const streamState = state[msg.stream_id];
  if (!streamState) return state;

  const callIndex = streamState.blocks.findIndex(
    (block): block is ToolCallBlock =>
      block.kind === 'tool_call' &&
      block.call_id === msg.call_id &&
      block.status === 'pending',
  );

  if (callIndex === -1) return state;

  const nextBlocks = [...streamState.blocks];
  nextBlocks[callIndex] = {
    ...nextBlocks[callIndex],
    status: 'complete',
    result: msg.result,
  } as ToolCallBlock;

  return {
    ...state,
    [msg.stream_id]: { ...streamState, blocks: nextBlocks },
  };
}

function markStreamEnd(state: StreamMap, msg: StreamEndMessage): StreamMap {
  const streamState = state[msg.stream_id];
  if (!streamState) return state;

  return {
    ...state,
    [msg.stream_id]: {
      ...streamState,
      ended: true,
      blocks: closeStreamingText(streamState.blocks),
    },
  };
}

/**
 * Apply one server message to the stream model. This reducer is pure: it does
 * not know about React or WebSockets and can be unit-tested against every
 * message type. It maintains the invariant that text and tool-call blocks
 * alternate within a stream, so tool-call interruptions freeze text in place
 * and resumed tokens never duplicate or rewrite previous text.
 */
export function applyServerMessage(state: StreamMap, msg: ServerMessage): StreamMap {
  switch (msg.type) {
    case MessageType.TOKEN:
      return appendToken(state, msg);
    case MessageType.TOOL_CALL:
      return appendToolCall(state, msg);
    case MessageType.TOOL_RESULT:
      return completeToolCall(state, msg);
    case MessageType.STREAM_END:
      return markStreamEnd(state, msg);
    default:
      return state;
  }
}
