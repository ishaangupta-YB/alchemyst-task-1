import { MessageType } from '../protocol';
import type { ClientMessage, ServerMessage, TokenMessage } from '../protocol';
import {
  appendTimelineEntry,
  filterTimelineEntries,
  groupCallsById,
  type TimelineEntry,
  type TraceEvent,
} from '../timeline';

function serverEvent(seq: number, payload: ServerMessage): TraceEvent {
  return {
    direction: 'server',
    id: `srv-${seq}`,
    seq,
    payload,
    timestamp: 1000 + seq,
  };
}

function clientEvent(id: string, payload: ClientMessage): TraceEvent {
  return {
    direction: 'client',
    id,
    payload,
    timestamp: 2000,
  };
}

function token(seq: number, streamId: string, text: string): TokenMessage {
  return {
    type: MessageType.TOKEN,
    seq,
    stream_id: streamId,
    text,
  };
}

describe('appendTimelineEntry', () => {
  it('creates a token batch for the first token', () => {
    const entries = appendTimelineEntry([], serverEvent(1, token(1, 's1', 'Hello')));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: 'token_batch',
      streamId: 's1',
      count: 1,
      text: 'Hello',
      startSeq: 1,
      endSeq: 1,
    });
  });

  it('merges consecutive tokens for the same stream', () => {
    let entries: TimelineEntry[] = [];
    entries = appendTimelineEntry(entries, serverEvent(1, token(1, 's1', 'Hello')));
    entries = appendTimelineEntry(entries, serverEvent(2, token(2, 's1', ' world')));
    entries = appendTimelineEntry(entries, serverEvent(3, token(3, 's1', '!')));

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: 'token_batch',
      streamId: 's1',
      count: 3,
      text: 'Hello world!',
      startSeq: 1,
      endSeq: 3,
    });
  });

  it('starts a new batch when the stream_id changes', () => {
    let entries: TimelineEntry[] = [];
    entries = appendTimelineEntry(entries, serverEvent(1, token(1, 's1', 'A')));
    entries = appendTimelineEntry(entries, serverEvent(2, token(2, 's2', 'B')));

    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ streamId: 's1', count: 1, text: 'A' });
    expect(entries[1]).toMatchObject({ streamId: 's2', count: 1, text: 'B' });
  });

  it('starts a new batch after a non-token event on the same stream', () => {
    let entries: TimelineEntry[] = [];
    entries = appendTimelineEntry(entries, serverEvent(1, token(1, 's1', 'A')));
    entries = appendTimelineEntry(
      entries,
      serverEvent(2, {
        type: MessageType.TOOL_CALL,
        seq: 2,
        stream_id: 's1',
        call_id: 'tc1',
        tool_name: 'lookup',
        args: {},
      }),
    );
    entries = appendTimelineEntry(entries, serverEvent(3, token(3, 's1', 'B')));

    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({ kind: 'token_batch', count: 1, text: 'A' });
    expect(entries[1]).toMatchObject({ kind: 'tool_call', callId: 'tc1' });
    expect(entries[2]).toMatchObject({ kind: 'token_batch', count: 1, text: 'B' });
  });

  it('creates a ping entry', () => {
    const entries = appendTimelineEntry(
      [],
      serverEvent(5, { type: MessageType.PING, seq: 5, challenge: 'abc' }),
    );
    expect(entries[0]).toMatchObject({ kind: 'ping', seq: 5, challenge: 'abc' });
  });

  it('creates a pong entry from a client event', () => {
    const entries = appendTimelineEntry(
      [],
      clientEvent('cli-1', { type: MessageType.PONG, echo: 'abc' }),
    );
    expect(entries[0]).toMatchObject({ kind: 'pong', echo: 'abc' });
  });

  it('creates a user_message entry', () => {
    const entries = appendTimelineEntry(
      [],
      clientEvent('cli-1', { type: MessageType.USER_MESSAGE, content: 'hello' }),
    );
    expect(entries[0]).toMatchObject({ kind: 'user_message', content: 'hello' });
  });

  it('creates a tool_ack entry', () => {
    const entries = appendTimelineEntry(
      [],
      clientEvent('cli-1', { type: MessageType.TOOL_ACK, call_id: 'tc1' }),
    );
    expect(entries[0]).toMatchObject({ kind: 'tool_ack', callId: 'tc1' });
  });
});

describe('filterTimelineEntries', () => {
  const entries: TimelineEntry[] = [
    { kind: 'token_batch', id: '1', streamId: 's1', startSeq: 1, endSeq: 1, count: 1, text: 'hello world', startTime: 1, endTime: 1, targetId: 't1' },
    { kind: 'tool_call', id: '2', callId: 'tc1', streamId: 's1', seq: 2, toolName: 'lookup', args: { query: 'revenue' }, timestamp: 2, targetId: 'tc1' },
    { kind: 'tool_result', id: '3', callId: 'tc1', streamId: 's1', seq: 3, result: { value: 42 }, timestamp: 3, targetId: 'tc1' },
    { kind: 'ping', id: '4', seq: 4, challenge: 'abc', timestamp: 4 },
  ];

  it('returns the original list when no filter is provided', () => {
    expect(filterTimelineEntries(entries, {})).toBe(entries);
  });

  it('filters by kind', () => {
    const result = filterTimelineEntries(entries, { kinds: ['tool_call', 'tool_result'] });
    expect(result).toHaveLength(2);
    expect(result[0].kind).toBe('tool_call');
    expect(result[1].kind).toBe('tool_result');
  });

  it('filters by query text', () => {
    const result = filterTimelineEntries(entries, { query: 'revenue' });
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ kind: 'tool_call', toolName: 'lookup' });
  });

  it('matches across all entry text', () => {
    const result = filterTimelineEntries(entries, { query: '42' });
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ kind: 'tool_result' });
  });

  it('combines kind and query filters', () => {
    const result = filterTimelineEntries(entries, {
      kinds: ['tool_call', 'tool_result'],
      query: 'value',
    });
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ kind: 'tool_result' });
  });
});

describe('groupCallsById', () => {
  it('links tool_call, tool_ack, and tool_result by call_id', () => {
    const entries: TimelineEntry[] = [
      {
        kind: 'tool_call',
        id: '1',
        callId: 'tc1',
        streamId: 's1',
        seq: 1,
        toolName: 'lookup',
        args: {},
        timestamp: 1,
        targetId: 'tc1',
      },
      { kind: 'tool_ack', id: '2', callId: 'tc1', timestamp: 2 },
      {
        kind: 'tool_result',
        id: '3',
        callId: 'tc1',
        streamId: 's1',
        seq: 3,
        result: { value: 1 },
        timestamp: 3,
        targetId: 'tc1',
      },
    ];

    const groups = groupCallsById(entries);
    expect(groups.size).toBe(1);
    const group = groups.get('tc1');
    expect(group?.call).toMatchObject({ kind: 'tool_call', seq: 1 });
    expect(group?.ack).toMatchObject({ kind: 'tool_ack' });
    expect(group?.result).toMatchObject({ kind: 'tool_result', seq: 3 });
  });
});
