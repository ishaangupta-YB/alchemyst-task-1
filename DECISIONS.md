# Decisions — Agent Console

## Seq ordering / dedup
I chose a `Map<number, ServerMessage>` keyed by `seq`, plus a single `nextSeq` cursor. Messages that match the cursor are emitted immediately; others are buffered. This gives O(1) insertion and contiguous O(k) delivery when a run completes. A Map handles duplicate detection naturally (`has`).

## Context inspection and diffing
`CONTEXT_SNAPSHOT` messages are stored per `context_id` in an ordered list. The diff engine recursively walks object keys and reports `added`, `removed`, `modified`, or `unchanged` for each node. Arrays are treated as opaque scalar values: if they differ, the whole array is marked modified rather than trying to align indices, which avoids expensive and often misleading array diffing.

To keep large (500KB+) payloads interactive, the diff tree renders collapsed by default. Only the top-level keys are visible initially; the user expands nodes on demand. This caps first-render DOM cost regardless of payload size and avoids the need for a heavyweight virtualization library in this phase.

## Layout-shift prevention
The stream is modelled as an alternating sequence of `text` and `tool_call` blocks. When a `TOOL_CALL` arrives, the current streaming text block is marked `complete` (frozen in place) and a tool card is appended below it. When `TOOL_RESULT` arrives, tokens resume in a brand-new `text` block. Because existing blocks are never mutated after completion, the DOM never re-measures or rewrites already-rendered text, eliminating flicker, reflow, and duplication.

## Trace timeline batching
Timeline rows are built incrementally in the controller so the React list does not grow on every token. Consecutive `TOKEN` events for the same `stream_id` are merged into a single `token_batch` entry with count, duration, and accumulated text. All other protocol events become individual rows. This keeps the render cost bounded even at 30+ events per second.

## Bidirectional highlight
Every chat block has a stable `id`: `TextBlock` ids are derived from `stream_id` and the first token `seq`, while `ToolCallBlock` ids reuse `call_id`. Timeline entries store a `targetId` pointing back to the corresponding chat block. A shared `selectedBlockId` state in `AgentConsole` lets either panel highlight and scroll to the matching element in the other.

## DOM-consumed vs socket-received
The application tracks `lastProcessedSeq`: it advances only when the buffer delivers a message and the stream reducer has incorporated it into the render model. On reconnect the controller sends `RESUME(lastProcessedSeq)`. Replayed events are fed through the same `ReorderBuffer`, so deduplication is uniform for normal and replayed traffic.

## Reconnection state machine and backoff
The controller drives the pure state machine in `src/lib/connection.ts`. An unexpected `close` or `error` transitions the connection to `RECONNECTING`, surfaces a non-blocking `reconnecting` status in the UI, and schedules a reconnect attempt. Backoff starts at 500 ms and doubles each failed attempt, capped at 10 s; a successful open resets the base delay. When a reconnect opens, the controller resets the reorder buffer to `lastProcessedSeq + 1` and sends `RESUME` as the first message, ensuring the UI never sees replayed events that were already rendered. The protocol does not define a `RESUME_ACK`, so the controller treats the send itself as the acknowledgement and moves to `CONNECTED`, ready to process replay.

## Scale scenarios
- 50 concurrent streams: I would move from per-stream in-memory maps to a single global message buffer keyed by seq, with a virtualized timeline and context diff computed in a Web Worker.
- 100x longer responses: I would paginate/stream the message log, keep only the visible window of context data, and run JSON diff incrementally rather than over the full snapshot.

## TOOL_ACK race condition
The spec says the server waits up to 5 seconds for `TOOL_ACK`; it is possible for a connection to drop after `TOOL_CALL` but before the client sends `TOOL_ACK`, or for a late `TOOL_ACK` to arrive on a new socket after the server already considered the call timed out. Handling this cleanly requires tracking pending calls per connection and, ideally, idempotent `TOOL_ACK` semantics. The current controller sends `TOOL_ACK` from a timer as soon as the `TOOL_CALL` is processed; a drop cancels the timer, so a late ack is not sent on the new socket.
