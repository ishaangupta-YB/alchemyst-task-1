import { applyServerMessage } from '../stream';
import { MessageType } from '../protocol';
import type { ServerMessage } from '../protocol';

function token(seq: number, streamId: string, text: string): ServerMessage {
  return {
    type: MessageType.TOKEN,
    seq,
    stream_id: streamId,
    text,
  };
}

function toolCall(
  seq: number,
  streamId: string,
  callId: string,
  toolName: string,
): ServerMessage {
  return {
    type: MessageType.TOOL_CALL,
    seq,
    stream_id: streamId,
    call_id: callId,
    tool_name: toolName,
    args: { query: toolName },
  };
}

function toolResult(
  seq: number,
  streamId: string,
  callId: string,
  result: Record<string, unknown>,
): ServerMessage {
  return {
    type: MessageType.TOOL_RESULT,
    seq,
    stream_id: streamId,
    call_id: callId,
    result,
  };
}

function streamEnd(seq: number, streamId: string): ServerMessage {
  return {
    type: MessageType.STREAM_END,
    seq,
    stream_id: streamId,
  };
}

describe('applyServerMessage', () => {
  it('starts a new text block on the first token', () => {
    const state = applyServerMessage({}, token(1, 's1', 'Hello'));
    expect(state.s1.blocks).toHaveLength(1);
    expect(state.s1.blocks[0]).toMatchObject({
      kind: 'text',
      text: 'Hello',
      status: 'streaming',
    });
  });

  it('appends consecutive tokens to the same streaming block', () => {
    let state = applyServerMessage({}, token(1, 's1', 'Hello'));
    state = applyServerMessage(state, token(2, 's1', ' world'));
    expect(state.s1.blocks).toHaveLength(1);
    expect(state.s1.blocks[0]).toMatchObject({
      kind: 'text',
      text: 'Hello world',
      status: 'streaming',
    });
  });

  it('freezes the current text block when TOOL_CALL arrives', () => {
    let state = applyServerMessage({}, token(1, 's1', 'Revenue grew '));
    state = applyServerMessage(state, toolCall(2, 's1', 'tc1', 'lookup_metric'));
    expect(state.s1.blocks).toHaveLength(2);
    expect(state.s1.blocks[0]).toMatchObject({
      kind: 'text',
      text: 'Revenue grew ',
      status: 'complete',
    });
    expect(state.s1.blocks[1]).toMatchObject({
      kind: 'tool_call',
      call_id: 'tc1',
      status: 'pending',
    });
  });

  it('resumes text in a new block after TOOL_RESULT', () => {
    let state = applyServerMessage({}, token(1, 's1', 'Revenue grew '));
    state = applyServerMessage(state, toolCall(2, 's1', 'tc1', 'lookup_metric'));
    state = applyServerMessage(state, toolResult(3, 's1', 'tc1', { value: '23%' }));
    state = applyServerMessage(state, token(4, 's1', '23%'));

    expect(state.s1.blocks).toHaveLength(3);
    expect(state.s1.blocks[0]).toMatchObject({ kind: 'text', text: 'Revenue grew ', status: 'complete' });
    expect(state.s1.blocks[1]).toMatchObject({
      kind: 'tool_call',
      call_id: 'tc1',
      status: 'complete',
      result: { value: '23%' },
    });
    expect(state.s1.blocks[2]).toMatchObject({ kind: 'text', text: '23%', status: 'streaming' });
  });

  it('handles two sequential tool calls without overwriting', () => {
    let state = applyServerMessage({}, token(1, 's1', 'A'));
    state = applyServerMessage(state, toolCall(2, 's1', 'tc1', 'first'));
    state = applyServerMessage(state, toolResult(3, 's1', 'tc1', { value: 1 }));
    state = applyServerMessage(state, token(4, 's1', 'B'));
    state = applyServerMessage(state, toolCall(5, 's1', 'tc2', 'second'));
    state = applyServerMessage(state, toolResult(6, 's1', 'tc2', { value: 2 }));

    expect(state.s1.blocks.map((b) => b.kind)).toEqual([
      'text',
      'tool_call',
      'text',
      'tool_call',
    ]);
    expect(state.s1.blocks[1]).toMatchObject({ call_id: 'tc1', status: 'complete' });
    expect(state.s1.blocks[3]).toMatchObject({ call_id: 'tc2', status: 'complete' });
  });

  it('keeps a tool call pending until its matching result arrives', () => {
    let state = applyServerMessage({}, toolCall(1, 's1', 'tc1', 'lookup'));
    const pendingBlock = state.s1.blocks[0];
    expect(pendingBlock.kind).toBe('tool_call');
    if (pendingBlock.kind !== 'tool_call') throw new Error('type guard');
    expect(pendingBlock.status).toBe('pending');
    expect(pendingBlock.result).toBeUndefined();

    state = applyServerMessage(state, toolResult(2, 's1', 'tc1', { value: 'x' }));
    expect(state.s1.blocks[0]).toMatchObject({ status: 'complete', result: { value: 'x' } });
  });

  it('ignores results for unknown call ids', () => {
    let state = applyServerMessage({}, toolCall(1, 's1', 'tc1', 'lookup'));
    state = applyServerMessage(state, toolResult(2, 's1', 'tc2', { value: 'x' }));
    expect(state.s1.blocks[0]).toMatchObject({ status: 'pending' });
  });

  it('marks streaming text complete on STREAM_END', () => {
    let state = applyServerMessage({}, token(1, 's1', 'Done'));
    state = applyServerMessage(state, streamEnd(2, 's1'));
    expect(state.s1.ended).toBe(true);
    expect(state.s1.blocks[0]).toMatchObject({ status: 'complete' });
  });

  it('keeps independent streams isolated', () => {
    let state = applyServerMessage({}, token(1, 's1', 'A'));
    state = applyServerMessage(state, token(2, 's2', 'B'));
    expect(state.s1.blocks[0]).toMatchObject({ text: 'A' });
    expect(state.s2.blocks[0]).toMatchObject({ text: 'B' });
  });
});
