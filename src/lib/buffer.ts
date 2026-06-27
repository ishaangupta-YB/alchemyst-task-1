import type { ServerMessage } from './protocol';

/**
 * Reorder/deduplication buffer for server messages.
 *
 * In chaos mode the server can deliver messages with shuffled sequence
 * numbers and duplicate a given `seq`. This buffer stores out-of-order
 * messages and releases them only when a contiguous run starting from the
 * next expected sequence number is available.
 *
 * Design notes:
 * - O(1) insertion via a Map keyed by `seq`.
 * - O(k) delivery when a contiguous block of k messages becomes available.
 * - Duplicate insertions are silently ignored and reported separately so
 *   callers can decide whether to log them.
 */
export type BufferPushResult = {
  delivered: ServerMessage[];
  duplicate: boolean;
};

export class ReorderBuffer {
  private nextSeq: number;
  private buffer: Map<number, ServerMessage> = new Map();

  constructor(initialSeq = 1) {
    this.nextSeq = initialSeq;
  }

  getExpectedSeq(): number {
    return this.nextSeq;
  }

  size(): number {
    return this.buffer.size;
  }

  /**
   * Insert a message into the buffer. Messages whose `seq` is below the
   * current expectation are considered duplicates; messages whose `seq`
   * is above the expectation are buffered until the gap closes.
   */
  push(message: ServerMessage): BufferPushResult {
    const seq = message.seq;

    if (seq < this.nextSeq) {
      return { delivered: [], duplicate: true };
    }

    if (this.buffer.has(seq)) {
      return { delivered: [], duplicate: true };
    }

    if (seq > this.nextSeq) {
      this.buffer.set(seq, message);
      return { delivered: [], duplicate: false };
    }

    // seq === nextSeq: deliver this message and any contiguous successors.
    const delivered: ServerMessage[] = [message];
    this.nextSeq += 1;

    while (this.buffer.has(this.nextSeq)) {
      const next = this.buffer.get(this.nextSeq);
      if (next) {
        delivered.push(next);
        this.buffer.delete(this.nextSeq);
      }
      this.nextSeq += 1;
    }

    return { delivered, duplicate: false };
  }

  /**
   * Drain all buffered messages, sorted by sequence number. Useful for
   * diagnostics or before resetting the buffer during reconnection.
   */
  snapshot(): ServerMessage[] {
    const entries = Array.from(this.buffer.entries());
    entries.sort((a, b) => a[0] - b[0]);
    return entries.map((entry) => entry[1]);
  }

  reset(nextSeq = 1): void {
    this.nextSeq = nextSeq;
    this.buffer.clear();
  }
}
