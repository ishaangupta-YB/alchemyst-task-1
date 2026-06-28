# Agent Console — TODO

## Phase 0 — Scaffold + protocol layer
- [x] Scaffold Next.js 14 App Router with strict TypeScript
- [x] Add `.gitignore` (node_modules, .next, build output, coverage)
- [x] Write protocol types module
- [x] Implement reorder/dedup buffer
- [x] Write buffer unit tests
- [x] Implement WebSocket connection state machine
- [x] Write state machine unit tests
- [x] Validate `npm install`, `npm run build`, `npm test`

## Phase 1 — Streaming chat + tool-call interruptions
- [x] Build client WebSocket controller
- [x] Render incremental token stream
- [x] Freeze in-progress text on TOOL_CALL and render tool card
- [x] Send TOOL_ACK within 2 seconds
- [x] Resume stream on TOOL_RESULT without duplication
- [x] Support sequential tool calls

## Phase 2 — Agent trace timeline
- [x] Collapsible side panel of protocol events
- [x] Batch consecutive TOKEN rows with count/duration
- [x] Link TOOL_CALL/TOOL_RESULT by call_id
- [x] Bidirectional click-to-highlight
- [x] Filter bar by event type and content search

## Phase 3 — Context inspector
- [x] Syntax-highlighted JSON tree for CONTEXT_SNAPSHOT
- [x] Compute/display diff between snapshots
- [x] Lazy expansion for large payloads
- [x] History scrubber per context_id

## Phase 4 — Reconnection + state recovery
- [x] Exponential-backoff reconnect indicator
- [x] Send RESUME on reconnect with last fully-processed seq
- [x] Replay and deduplicate events; stitch into DOM
- [x] Preserve tool card waiting state across drops
- [x] Heartbeat PONG and corrupt PING handling

## Phase 5 — Deliverable docs + hardening
- [x] `README.md` with architecture summary, Mermaid state diagram, run instructions
- [x] `DECISIONS.md` with required sections including TOOL_ACK race condition
- [x] Expand buffer/diff engine edge-case tests
- [x] Final clean build + test check
- [x] Create `.AGENT_DONE`

## Senior review fixes
- [x] Remove fake `RESUME_ACK`; transition out of `resuming` on `RESUME_SENT`
- [x] Track outstanding tool-call count so `tool_call_pending` returns to streaming/connected correctly
- [x] Per-message-type protocol validation
- [x] Stop recording duplicate/out-of-order server events in the visible timeline
- [ ] Lazy context diff children for large payloads (left for human triage)
- [x] Close state transition when no socket exists
- [x] Auto-scroll only when user is near bottom
- [ ] Remove dead `eventForServerMessage` placeholder helpers (left for human triage)
- [x] Fix `ContextPanel` scrubber index reset to the latest snapshot when the selected context changes
- [x] Type `StatusBadge` with `ControllerStatus` exhaustively
