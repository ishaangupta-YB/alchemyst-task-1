import { ReorderBuffer } from '../buffer';
import { MessageType, type TokenMessage } from '../protocol';

const token = (seq: number, text: string): TokenMessage => ({
  type: MessageType.TOKEN,
  seq,
  stream_id: 's1',
  text,
});

describe('ReorderBuffer', () => {
  it('starts empty and expects seq 1', () => {
    const buffer = new ReorderBuffer();
    expect(buffer.size()).toBe(0);
    expect(buffer.getExpectedSeq()).toBe(1);
  });

  it('delivers a single message immediately', () => {
    const buffer = new ReorderBuffer();
    const result = buffer.push(token(1, 'hello'));
    expect(result.duplicate).toBe(false);
    expect(result.delivered.map((m) => m.seq)).toEqual([1]);
    expect(buffer.getExpectedSeq()).toBe(2);
    expect(buffer.size()).toBe(0);
  });

  it('buffers messages until the expected seq arrives', () => {
    const buffer = new ReorderBuffer();
    expect(buffer.push(token(2, 'two')).delivered).toHaveLength(0);
    expect(buffer.push(token(3, 'three')).delivered).toHaveLength(0);
    expect(buffer.size()).toBe(2);

    const result = buffer.push(token(1, 'one'));
    expect(result.delivered.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(buffer.size()).toBe(0);
    expect(buffer.getExpectedSeq()).toBe(4);
  });

  it('ignores duplicate seq values', () => {
    const buffer = new ReorderBuffer();
    expect(buffer.push(token(1, 'first')).duplicate).toBe(false);
    expect(buffer.push(token(1, 'duplicate')).duplicate).toBe(true);
    expect(buffer.push(token(1, 'late')).duplicate).toBe(true);
    expect(buffer.getExpectedSeq()).toBe(2);
    expect(buffer.size()).toBe(0);
  });

  it('reorders a fully reversed sequence', () => {
    const buffer = new ReorderBuffer();
    const messages = [token(5, 'e'), token(4, 'd'), token(3, 'c'), token(2, 'b')];
    for (const message of messages) {
      expect(buffer.push(message).delivered).toHaveLength(0);
    }
    // Inserting seq 1 closes the contiguous gap and flushes 1..5 in order.
    expect(buffer.push(token(1, 'a')).delivered.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(buffer.push(token(6, 'f')).delivered.map((m) => m.seq)).toEqual([6]);
    expect(buffer.getExpectedSeq()).toBe(7);
  });

  it('handles gaps followed by a burst', () => {
    const buffer = new ReorderBuffer();
    buffer.push(token(1, 'a'));
    buffer.push(token(3, 'c'));
    buffer.push(token(5, 'e'));

    const result = buffer.push(token(2, 'b'));
    expect(result.delivered.map((m) => m.seq)).toEqual([2, 3]);
    expect(buffer.getExpectedSeq()).toBe(4);
    expect(buffer.size()).toBe(1);
  });

  it('treats messages below the expected seq as duplicates', () => {
    const buffer = new ReorderBuffer();
    buffer.push(token(1, 'a'));
    buffer.push(token(2, 'b'));
    expect(buffer.push(token(1, 'stale')).duplicate).toBe(true);
    expect(buffer.getExpectedSeq()).toBe(3);
  });

  it('can be reset to a new starting seq', () => {
    const buffer = new ReorderBuffer();
    buffer.push(token(1, 'a'));
    buffer.push(token(3, 'c'));
    buffer.reset(10);
    expect(buffer.getExpectedSeq()).toBe(10);
    expect(buffer.size()).toBe(0);
    expect(buffer.push(token(10, 'x')).delivered.map((m) => m.seq)).toEqual([10]);
  });

  it('flags duplicate seq values that are buffered before the expected seq arrives', () => {
    const buffer = new ReorderBuffer();
    expect(buffer.push(token(2, 'first 2')).duplicate).toBe(false);
    expect(buffer.push(token(2, 'duplicate 2')).duplicate).toBe(true);
    expect(buffer.size()).toBe(1);

    const flush = buffer.push(token(1, 'one'));
    expect(flush.delivered.map((m) => m.seq)).toEqual([1, 2]);
    expect(flush.delivered.map((m) => (m as TokenMessage).text)).toEqual(['one', 'first 2']);
  });

  it('returns a sorted snapshot of buffered messages', () => {
    const buffer = new ReorderBuffer();
    buffer.push(token(5, 'e'));
    buffer.push(token(2, 'b'));
    buffer.push(token(4, 'd'));

    const snapshot = buffer.snapshot();
    expect(snapshot.map((m) => m.seq)).toEqual([2, 4, 5]);
    expect(buffer.size()).toBe(3);
  });

  it('delivers multiple sequential gaps as they close', () => {
    const buffer = new ReorderBuffer();
    expect(buffer.push(token(1, 'a')).delivered.map((m) => m.seq)).toEqual([1]);
    expect(buffer.push(token(3, 'c')).delivered).toHaveLength(0);
    expect(buffer.push(token(5, 'e')).delivered).toHaveLength(0);

    expect(buffer.push(token(2, 'b')).delivered.map((m) => m.seq)).toEqual([2, 3]);
    expect(buffer.push(token(4, 'd')).delivered.map((m) => m.seq)).toEqual([4, 5]);
    expect(buffer.getExpectedSeq()).toBe(6);
    expect(buffer.size()).toBe(0);
  });
});
