# Progress — Agent Console

## Current phase
Phase 1 — Streaming chat + mid-stream tool-call interruptions (complete)

## What changed this iteration
- Implemented the WebSocket `AgentController` class, separating protocol handling from rendering. It uses `ReorderBuffer` for ordering/dedup, schedules `PONG` for every `PING` (including corrupt/empty challenges), and schedules `TOOL_ACK` within 500ms of each `TOOL_CALL`.
- Implemented the pure stream reducer in `src/lib/stream.ts`, representing each response as an alternating list of `text` and `tool_call` blocks. This guarantees text is frozen in place when a tool call interrupts and resumes in a new block after the result, avoiding duplication or reflow.
- Built a minimal chat UI (`AgentConsole`) that auto-connects, displays status, renders incremental tokens, shows pending/completed tool cards, and supports sending `USER_MESSAGE`.
- Added controller unit tests with a mocked WebSocket covering connection, `USER_MESSAGE`, `PING`/`PONG`, corrupt `PING`, `TOOL_ACK`, and deduplication.
- Verified `npm run dev` serves the page (HTTP 200) and confirmed the real backend streams messages for the "report" keyword.
- Validated `npm run build` and `npm test` pass.

## Next step
Begin Phase 2: build the agent trace timeline (collapsible side panel, batched token rows, linked tool call/result rows, bidirectional highlight, filter bar).
