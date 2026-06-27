# Progress — Agent Console

## Current phase
Phase 2 — Agent trace timeline (complete)

## What changed this iteration
- Added a pure trace/timeline model in `src/lib/timeline.ts` that captures both server and client protocol events and incrementally collapses consecutive `TOKEN` events into batched rows.
- Extended `ControllerSnapshot` with `traceEvents` and `timelineEntries`; the controller now records every server message and every sent client message (PONG, TOOL_ACK, USER_MESSAGE) as trace events.
- Added stable `id` fields to `TextBlock` and `ToolCallBlock` so chat elements and timeline rows can refer to each other for bidirectional highlight.
- Built `TraceTimeline.tsx`: a collapsible side panel with a filter bar (kind toggles + text search), auto-updating scroll, expandable token-batch rows, and visually linked TOOL_CALL / TOOL_ACK / TOOL_RESULT rows grouped by `call_id`.
- Updated `AgentConsole.tsx` to render the chat and timeline side-by-side and support bidirectional click-to-highlight: clicking a chat block selects it and scrolls the timeline, and clicking a timeline row selects and highlights the corresponding chat block.
- Added unit tests for `timeline.ts` (batching, filtering, call grouping) and controller tests verifying trace event recording for both server and client events.
- Verified `npm run build` and `npm test` remain green.

## Next step
Begin Phase 3: build the context inspector with syntax-highlighted JSON tree, snapshot diffs, lazy expansion for large payloads, and a history scrubber per `context_id`.
