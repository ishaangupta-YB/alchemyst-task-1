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
- [ ] Build client WebSocket controller
- [ ] Render incremental token stream
- [ ] Freeze in-progress text on TOOL_CALL and render tool card
- [ ] Send TOOL_ACK within 2 seconds
- [ ] Resume stream on TOOL_RESULT without duplication
- [ ] Support sequential tool calls

## Phase 2 — Agent trace timeline
- [ ] Collapsible side panel of protocol events
- [ ] Batch consecutive TOKEN rows with count/duration
- [ ] Link TOOL_CALL/TOOL_RESULT by call_id
- [ ] Bidirectional click-to-highlight
- [ ] Filter bar by event type and content search

## Phase 3 — Context inspector
- [ ] Syntax-highlighted JSON tree for CONTEXT_SNAPSHOT
- [ ] Compute/display diff between snapshots
- [ ] Lazy expansion for large payloads
- [ ] History scrubber per context_id

## Phase 4 — Reconnection + state recovery
- [ ] Exponential-backoff reconnect indicator
- [ ] Send RESUME on reconnect with last fully-processed seq
- [ ] Replay and deduplicate events; stitch into DOM
- [ ] Preserve tool card waiting state across drops
- [ ] Heartbeat PONG and corrupt PING handling

## Phase 5 — Deliverable docs + hardening
- [ ] `README.md` with architecture summary, Mermaid state diagram, run instructions
- [ ] `DECISIONS.md` with required sections including TOOL_ACK race condition
- [ ] Expand buffer/diff engine edge-case tests
- [ ] Final clean build + test check
- [ ] Create `.AGENT_DONE`
