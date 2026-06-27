import { MessageType, isServerMessage } from '../protocol';

describe('isServerMessage', () => {
  it('accepts a complete TOKEN message', () => {
    expect(
      isServerMessage({
        type: MessageType.TOKEN,
        seq: 1,
        stream_id: 's1',
        text: 'hello',
      }),
    ).toBe(true);
  });

  it('accepts a complete TOOL_CALL message', () => {
    expect(
      isServerMessage({
        type: MessageType.TOOL_CALL,
        seq: 2,
        stream_id: 's1',
        call_id: 'tc1',
        tool_name: 'lookup',
        args: { query: 'revenue' },
      }),
    ).toBe(true);
  });

  it('accepts a complete TOOL_RESULT message', () => {
    expect(
      isServerMessage({
        type: MessageType.TOOL_RESULT,
        seq: 3,
        stream_id: 's1',
        call_id: 'tc1',
        result: { value: '23%' },
      }),
    ).toBe(true);
  });

  it('accepts a complete CONTEXT_SNAPSHOT message', () => {
    expect(
      isServerMessage({
        type: MessageType.CONTEXT_SNAPSHOT,
        seq: 4,
        context_id: 'ctx_01',
        data: { report: 'Q3' },
      }),
    ).toBe(true);
  });

  it('accepts a PING message including an empty challenge', () => {
    expect(
      isServerMessage({
        type: MessageType.PING,
        seq: 5,
        challenge: '',
      }),
    ).toBe(true);
  });

  it('accepts a STREAM_END message', () => {
    expect(
      isServerMessage({
        type: MessageType.STREAM_END,
        seq: 6,
        stream_id: 's1',
      }),
    ).toBe(true);
  });

  it('accepts an ERROR message', () => {
    expect(
      isServerMessage({
        type: MessageType.ERROR,
        seq: 7,
        code: 'E_INTERNAL',
        message: 'something went wrong',
      }),
    ).toBe(true);
  });

  it('rejects non-objects', () => {
    expect(isServerMessage('hello')).toBe(false);
    expect(isServerMessage(123)).toBe(false);
    expect(isServerMessage(null)).toBe(false);
    expect(isServerMessage(undefined)).toBe(false);
    expect(isServerMessage([])).toBe(false);
  });

  it('rejects messages missing type', () => {
    expect(isServerMessage({ seq: 1, text: 'hello' })).toBe(false);
  });

  it('rejects messages with non-integer or out-of-range seq', () => {
    expect(isServerMessage({ type: MessageType.TOKEN, seq: 1.5, stream_id: 's1', text: 'x' })).toBe(
      false,
    );
    expect(isServerMessage({ type: MessageType.TOKEN, seq: '1', stream_id: 's1', text: 'x' })).toBe(
      false,
    );
    expect(isServerMessage({ type: MessageType.TOKEN, seq: 0, stream_id: 's1', text: 'x' })).toBe(
      false,
    );
    expect(isServerMessage({ type: MessageType.TOKEN, seq: -1, stream_id: 's1', text: 'x' })).toBe(
      false,
    );
  });

  it('rejects TOKEN messages missing required fields', () => {
    expect(isServerMessage({ type: MessageType.TOKEN, seq: 1, stream_id: 's1' })).toBe(false);
    expect(isServerMessage({ type: MessageType.TOKEN, seq: 1, text: 'hello' })).toBe(false);
  });

  it('rejects TOOL_CALL messages missing required fields or wrong types', () => {
    expect(
      isServerMessage({
        type: MessageType.TOOL_CALL,
        seq: 1,
        stream_id: 's1',
        call_id: 'tc1',
        tool_name: 'lookup',
      }),
    ).toBe(false);
    expect(
      isServerMessage({
        type: MessageType.TOOL_CALL,
        seq: 1,
        stream_id: 's1',
        call_id: 'tc1',
        tool_name: 'lookup',
        args: ['invalid'],
      }),
    ).toBe(false);
  });

  it('rejects TOOL_RESULT messages missing required fields or wrong types', () => {
    expect(
      isServerMessage({
        type: MessageType.TOOL_RESULT,
        seq: 1,
        stream_id: 's1',
        call_id: 'tc1',
      }),
    ).toBe(false);
    expect(
      isServerMessage({
        type: MessageType.TOOL_RESULT,
        seq: 1,
        stream_id: 's1',
        call_id: 'tc1',
        result: 'plain',
      }),
    ).toBe(false);
  });

  it('rejects CONTEXT_SNAPSHOT messages missing required fields or wrong types', () => {
    expect(
      isServerMessage({
        type: MessageType.CONTEXT_SNAPSHOT,
        seq: 1,
        context_id: 'ctx_01',
      }),
    ).toBe(false);
    expect(
      isServerMessage({
        type: MessageType.CONTEXT_SNAPSHOT,
        seq: 1,
        context_id: 'ctx_01',
        data: [1, 2, 3],
      }),
    ).toBe(false);
  });

  it('rejects PING messages missing challenge', () => {
    expect(isServerMessage({ type: MessageType.PING, seq: 1 })).toBe(false);
  });

  it('rejects STREAM_END messages missing stream_id', () => {
    expect(isServerMessage({ type: MessageType.STREAM_END, seq: 1 })).toBe(false);
  });

  it('rejects ERROR messages missing required fields', () => {
    expect(isServerMessage({ type: MessageType.ERROR, seq: 1, code: 'E_CODE' })).toBe(false);
    expect(isServerMessage({ type: MessageType.ERROR, seq: 1, message: 'oops' })).toBe(false);
  });

  it('rejects unknown message types', () => {
    expect(isServerMessage({ type: 'UNKNOWN', seq: 1 })).toBe(false);
  });
});
