# Decisions — Agent Console

## Seq ordering / dedup
I chose a `Map<number, ServerMessage>` keyed by `seq`, plus a single `nextSeq` cursor. Messages that match the cursor are emitted immediately; others are buffered. This gives O(1) insertion and contiguous O(k) delivery when a run completes. A Map handles duplicate detection naturally (`has`).

## Layout-shift prevention
The stream is modelled as an alternating sequence of `text` and `tool_call` blocks. When a `TOOL_CALL` arrives, the current streaming text block is marked `complete` (frozen in place) and a tool card is appended below it. When `TOOL_RESULT` arrives, tokens resume in a brand-new `text` block. Because existing blocks are never mutated after completion, the DOM never re-measures or rewrites already-rendered text, eliminating flicker, reflow, and duplication.

## DOM-consumed vs socket-received
The application tracks `lastProcessedSeq`: it advances only when the buffer delivers a message and React has rendered the resulting DOM update. On reconnect the controller sends `RESUME(lastProcessedSeq)`. Replayed events are fed through the same `ReorderBuffer`, so deduplication is uniform for normal and replayed traffic.

## Scale scenarios
- 50 concurrent streams: I would move from per-stream in-memory maps to a single global message buffer keyed by seq, with a virtualized timeline and context diff computed in a Web Worker.
- 100x longer responses: I would paginate/stream the message log, keep only the visible window of context data, and run JSON diff incrementally rather than over the full snapshot.

## TOOL_ACK race condition
To be documented once observed during live testing: the spec says the server waits up to 5 seconds for `TOOL_ACK`; it is possible for a connection to drop after `TOOL_CALL` but before the client sends `TOOL_ACK`, or for a late `TOOL_ACK` to arrive on a new socket after the server already considered the call timed out. Handling this cleanly requires tracking pending calls per connection and, ideally, idempotent `TOOL_ACK` semantics.
