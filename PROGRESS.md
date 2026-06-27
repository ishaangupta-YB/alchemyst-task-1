# Progress — Agent Console

## Current phase
Phase 5 — Deliverable docs + hardening (senior review pass continuing)

## What changed this iteration
- Fixed the MED timeline issue in `src/lib/controller.ts`: server events are
  now recorded only after the reorder buffer confirms they are deliverable.
  In-order events are still recorded immediately so a `PING` precedes its
  `PONG` in the trace; duplicate and out-of-order events no longer create
  duplicate timeline rows during chaos mode.
- Added regression tests in `src/lib/__tests__/controller.test.ts` for
  duplicate-event suppression and out-of-order event deferral in the timeline.
- Updated `REVIEW.md` and `todo.md` to mark the timeline issue as fixed and
  corrected the stale unchecked state of the per-message-type validation item.
- Verified `npm run build` succeeds and `npm test` passes with 115 tests.

## Next step
Continue fixing remaining MED/LOW issues documented in `REVIEW.md`: lazy
context-diff children for large payloads, smart auto-scroll near the bottom,
remove dead `eventForServerMessage`, fix `ContextPanel` scrubber index reset,
and type `StatusBadge` exhaustively with `ControllerStatus`.
