# Progress — Agent Console

## Current phase
Phase 4 — Reconnection + state recovery (nearly complete)

## What changed this iteration
- Wired the pure connection state machine from `src/lib/connection.ts` into `AgentController`.
- Implemented unexpected-drop detection, exponential-backoff reconnection
  (500 ms → 1 s → 2 s → 4 s → cap 10 s), and an immediate non-blocking
  `reconnecting` status indicator surfaced through the `StatusBadge`.
- On reconnect the controller resets the `ReorderBuffer` to `lastProcessedSeq + 1`
  and sends `RESUME(lastProcessedSeq)` as the first client message before any
  replayed events are processed.
- Added controller tests for reconnect/reopen, exponential backoff, RESUME first-on-wire,
  duplicate-event suppression after reconnect, and intentional-close behavior.
- Verified `npm run build` and `npm test` remain green (76 tests passing).

## Next step
- Harden Phase 4 with a test covering a drop mid-tool-call and replayed `TOOL_RESULT`.
- Begin Phase 5: write `README.md` (with Mermaid state diagram), finalize
  `DECISIONS.md` required sections, expand buffer/diff edge-case tests, and run the
  final clean build check.

