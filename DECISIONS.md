# Decisions — Agent Console

## State management strategy

React renders an immutable `ControllerSnapshot` produced by `AgentController`. The controller owns all WebSocket state: it parses messages, updates the stream/context/timeline reducers, tracks `lastProcessedSeq`, and schedules heartbeats, `TOOL_ACK`s, and reconnects. UI components only read from the snapshot and call controller methods. This keeps protocol logic out of `useEffect` chains and makes every non-trivial state transition unit-testable without a browser.

TypeScript is configured in strict mode. The only permitted `any` escape hatch lives in `src/types/escape-hatch.ts` and is currently unused. No AI chat or streaming libraries were used; the renderer is built from scratch so that every frame of streaming, tool-call, and reconnection behaviour is explicit and testable.

## Seq-based ordering and deduplication

I chose a `Map<number, ServerMessage>` keyed by `seq`, plus a single `nextSeq` cursor. Messages that match the cursor are delivered immediately; higher `seq` values are buffered; duplicates and stale values (seq < cursor) are reported and dropped. This gives O(1) insertion, O(k) contiguous delivery, and naturally handles duplicates because `Map.has(seq)` is a constant-time check.

The same buffer is used during normal streaming and during replay after reconnection, so deduplication is uniform. The controller advances `nextSeq` only after the reducer has fully incorporated a message into the snapshot, so the cursor always represents what the DOM has consumed.

## Preventing layout shift during tool-call interruptions

The stream is modelled as an alternating sequence of `text` and `tool_call` blocks. When a `TOOL_CALL` arrives, the current streaming text block is marked `complete` (frozen in place) and a tool card is appended below it. When `TOOL_RESULT` arrives, tokens resume in a brand-new `text` block. Because completed blocks are never mutated again, the browser never re-measures already-rendered text. Each block gets a stable id derived from `stream_id` and the first token `seq` (or the `call_id` for tool cards), which makes click-to-highlight and reconnection replay straightforward.

## Trace timeline batching

Timeline rows are built incrementally inside the controller so the React list does not grow on every token. Consecutive `TOKEN` events for the same `stream_id` are merged into a single `token_batch` entry that carries count, duration, and accumulated text. All other protocol events become individual rows. This keeps the render cost bounded even at 30+ events per second. `TOOL_CALL` and `TOOL_RESULT` rows share the same `call_id` so the UI can link them visually.

## Bidirectional highlight

Every chat block has a stable id. Timeline entries store a `targetId` pointing back to the corresponding chat block. A shared `selectedBlockId` state in `AgentConsole` lets either panel highlight and scroll to the matching element in the other.

## Context inspection and diffing

`CONTEXT_SNAPSHOT` messages are stored per `context_id` in an ordered list. The diff engine recursively walks object keys and reports `added`, `removed`, `modified`, or `unchanged` for each node. Arrays are treated as opaque scalar values: if they differ, the whole array is reported `modified` rather than trying to align indices. This avoids expensive and often misleading array diffing.

The first snapshot for a context is rendered as an `added` root so the user sees a meaningful tree instead of a raw baseline. For large (500KB+) payloads, the diff tree renders collapsed by default; only top-level keys are visible initially and the user expands nodes on demand. This caps first-render DOM cost without requiring a heavy virtualization library.

## Reconnection and state recovery

The application tracks `lastProcessedSeq`: it advances only when the buffer has delivered a message and the stream/context reducers have incorporated it into the snapshot. This is the only number that matters for state recovery, because it reflects what the DOM has consumed rather than what the socket has received.

On an unexpected `close` or `error`, the controller transitions to `RECONNECTING` and schedules an exponential-backoff retry (500 ms → 1 s → 2 s → 4 s, capped at 10 s). When a new socket opens, the controller resets the `ReorderBuffer` to `lastProcessedSeq + 1` and sends `RESUME(lastProcessedSeq)` as the very first message. Replayed events are then fed through the same buffer and reducers, so already-processed events are deduplicated exactly like duplicates in chaos mode.

If the connection drops while a tool call is pending, the frozen text and pending card stay in the snapshot. When the replayed `TOOL_RESULT` arrives, the controller updates the same `call_id` block and resumes the stream, so no text is lost or duplicated.

The protocol does not define a `RESUME_ACK`, so the controller treats the `RESUME` send itself as the acknowledgement and moves to `CONNECTED` ready to process replay. This keeps the client compliant while avoiding a nonexistent message type.

## Heartbeat handling

Every `PING` schedules a `PONG` response that echoes the `challenge` string verbatim. If a `PING` arrives with an empty or missing challenge, the `PONG` echoes the empty string, so the client does not crash and the server still sees a response.

## Identified protocol issue: TOOL_ACK race condition

The spec says the server waits up to 5 seconds for `TOOL_ACK`. If the connection drops after `TOOL_CALL` but before the client sends `TOOL_ACK`, or if a slow client sends `TOOL_ACK` after the server has already timed out, the same tool result can be re-sent on the new connection. The current controller sends `TOOL_ACK` immediately when a `TOOL_CALL` is processed, and it cancels the timer on disconnect so a late ack is not sent on the wrong socket. A cleaner fix would be idempotent `TOOL_ACK` semantics and per-connection pending-call tracking, but that would require a protocol change.

## Scale scenarios

### 50 concurrent agent streams on one screen

I would move from per-stream in-memory maps to a single global message buffer keyed by `seq`, add a virtualized timeline, run JSON diff in a Web Worker to avoid blocking the main thread, and debounce snapshot updates so the UI does not re-render for every token.

### 100x longer responses (document generation)

I would paginate or window the message log, keep only the visible context data in memory, and run JSON diff incrementally or as a streaming diff rather than over the full snapshot. I would also add a "copy rendered output" action and render only the last few hundred text blocks by default, with a load-more control.
