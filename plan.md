# plan.md — Agent Console build plan (STRICT, follow phase by phase)

You are building the "Agent Console" described in `ASSIGNMENT.md` (committed at repo root).
Read `ASSIGNMENT.md` and `agent-server/README.md` end-to-end before writing any code.
The mock backend runs at `ws://localhost:4747/ws` (health: `http://localhost:4747/health`,
event log: `http://localhost:4747/log`). It is already running in **normal** mode.

## Hard rules (from the assignment — do not violate)
- Next.js 14+ **App Router only** (no Pages Router).
- TypeScript **strict mode** (`"strict": true`). **No `any`** outside one clearly documented
  escape-hatch file. **No `@ts-ignore`**.
- **No AI chat component libraries**, no `ai`/`vercel/ai` streaming helpers, no langchain.
  Build the streaming renderer from scratch.
- App must build clean with `npm install && npm run build && npm run start`. No manual steps,
  no missing env vars.
- Separate protocol handling from rendering. Use a real connection **state machine**, not
  `useEffect` spaghetti.

## Working discipline (every iteration)
1. Do the **smallest** next step that compiles and keeps `npm run build` + `npm test` green.
2. Commit that step (gnhf commits automatically on success).
3. Update `PROGRESS.md` (what changed, current phase, what's next) and `todo.md` (checklist).
4. Keep a running `DECISIONS.md` (required deliverable) as you make design choices.
5. If something fails: **do not abort**. Append the error + your diagnosis to `PROGRESS.md`,
   try an alternative approach next iteration, and leave the working tree building.
6. Never leave the repo in a non-building state at the end of an iteration. If a change
   doesn't compile, fix it or revert just that change before finishing the iteration.
7. Maintain a proper `.gitignore` (must ignore `node_modules/`, `.next/`, build output) so the
   working tree stays clean between runs.

## Phases (do them in order; do not skip ahead)

### Phase 0 — Scaffold + protocol layer
- Scaffold Next.js 14 App Router + strict TS (Tailwind is fine).
- Add `.gitignore` (node_modules, .next, coverage).
- Write the protocol types (all message types + seq semantics) in a pure module.
- Build the **reorder/dedup buffer** (pure, no React) and **unit-test it**: empty, single,
  duplicate seq, fully reversed sequence, gaps.
- Build the WebSocket **connection state machine** (connected → streaming →
  tool_call_pending → reconnecting → resuming) as a pure module with tests.
- `npm run build` + `npm test` must pass before leaving this phase.

### Phase 1 — Task 1: streaming chat + mid-stream tool-call interruptions
- Incremental token rendering (no batching).
- On `TOOL_CALL`: freeze in-progress text (no flicker/reflow/layout shift), render a tool card.
- Send `TOOL_ACK` within 2s of each `TOOL_CALL`.
- On `TOOL_RESULT`: update card, resume tokens with no gap/duplication.
- Multiple sequential tool calls stack, not overwrite.

### Phase 2 — Task 2: agent trace timeline
- Collapsible side panel, every protocol event as a row, auto-updating, scrollable.
- Batch consecutive TOKEN events into one expandable row ("Streamed N tokens (Xs)").
- Link TOOL_CALL/TOOL_RESULT by call_id (line/indent).
- Bidirectional click-to-highlight between chat and timeline.
- Must not jank at 30+ events/sec (do NOT re-render the whole list per token).
- Filter bar: by event type + content search.

### Phase 3 — Task 3: context inspector
- Render CONTEXT_SNAPSHOT.data as a syntax-highlighted tree.
- On next snapshot (same context_id): compute + display diff (added/removed/changed), highlighted.
- Stay interactive for 500KB+ payloads (virtualisation / lazy expansion).
- History scrubber: step backward/forward through snapshots per context_id with diffs.

### Phase 4 — Task 4: reconnection + state recovery
- On drop: non-blocking reconnect indicator within 500ms; chat stays interactive.
- Exponential backoff: 500ms, 1s, 2s, 4s, capped at 10s.
- First message on reconnect = `RESUME` with last fully-processed seq.
- Process replayed events in seq order, dedup, stitch into DOM with no visible jumps.
- Drop mid-tool-call: card stays in "waiting" state, result renders on replay.
- Heartbeats: PONG within 3s for every PING; handle corrupt PING (empty challenge) without crashing.

### Phase 5 — Deliverable docs + hardening
- `README.md`: 2-3 sentence architecture summary, a **Mermaid state-machine diagram**, run
  instructions against agent-server. (Screenshots/recording are done by the human afterwards.)
- `DECISIONS.md` (1-2 pages): seq ordering/dedup data structure + why; layout-shift prevention
  strategy; reconnection recovery (DOM-consumed vs socket-received); 50-concurrent-streams
  scenario; 100x-longer-responses scenario. **Bonus: document the TOOL_ACK timeout race
  condition in the protocol if you find it.**
- Expand tests around the reorder buffer and diff engine edge cases.
- Final check: clean clone builds and runs; `npm run build` + `npm test` green.

## Completion signal
When ALL phases are complete AND `npm run build` succeeds AND `npm test` passes AND
`README.md` + `DECISIONS.md` exist with the required sections, create an empty file
`.AGENT_DONE` at the repo root and set `should_fully_stop` to true in your output.
Do NOT create `.AGENT_DONE` before everything above is actually true.

