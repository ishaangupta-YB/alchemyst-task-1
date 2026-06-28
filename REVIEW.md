# Agent Console — Senior Review

This document records issues found by reviewing the implementation against
`ASSIGNMENT.md` and `agent-server/README.md` (the authoritative sources), plus a
read-through of `agent-server/src/server.ts` to understand how the mock backend
actually verifies behaviour on the `/log` endpoint.

Severity legend:

- **BLOCKER** — causes protocol violations, data loss, or crashes in normal/chaos mode.
- **HIGH** — fails an explicit evaluation criterion or makes the state machine/protocol model wrong.
- **MED** — correctness/quality issue that can be worked around or only manifests under specific edge cases.
- **LOW** — polish, missing docs, or minor UX issues.

| Severity | Status | File:Line | Requirement violated | Concrete fix |
|---|---|---|---|---|
| BLOCKER | Fixed | `src/lib/controller.ts:240-242` | The server resets its sequence counter and event history for every new `USER_MESSAGE` (`server.ts:208-211`), but the client never resets `lastProcessedSeq`/`ReorderBuffer`. After the first turn, the next server response starts at `seq=1` and is treated as a duplicate. | Reset `lastProcessedSeq`, `buffer.reset(1)`, and the heartbeat-ack set every time `sendUserMessage` is called. Also clear pending `TOOL_ACK` timers because the server aborts the previous stream. |
| BLOCKER | Fixed | `src/lib/controller.ts:300-304`, `src/lib/controller.ts:318-329` | `PING` is handled *outside* the reorder/dedup buffer, so `lastProcessedSeq` never advances for heartbeats. The server stores `PING` in `eventHistory` (`server.ts:487`) and replays it on reconnect. Because `last_seq` excludes those `PING`s, stale heartbeats are replayed and answered, producing `unexpected` PONG entries in `/log`. | Route `PING` through `ReorderBuffer` like every other server message, but answer it immediately (so the 3s deadline is still met). Advance `lastProcessedSeq` only when the `PING` is delivered in-order by the buffer. |
| HIGH | Fixed | `src/lib/controller.ts:318-329` | Only one `pingTimer` exists; a second `PING` clears the pending timer for the first one. If two heartbeats arrive within the 100ms delay, the first PONG is never sent (`handlePong` logs `unexpected` when it finally arrives, and `missedPongs` accumulates). | Remove the single delayed timer and send one `PONG` per `PING` immediately, keyed by `seq` to suppress duplicate acks. |
| HIGH | Fixed | `src/lib/controller.ts:345-354` | `TOOL_ACK` is scheduled unconditionally for 500ms. If the `TOOL_RESULT` arrives before the timer fires, the client still sends a late `TOOL_ACK`, which the server records as `unexpected` (`server.ts:283-293`). This is the ack/result race noted in the assignment. | Cancel the `TOOL_ACK` timer for a `call_id` when its `TOOL_RESULT` is processed (or when the socket drops / a new `USER_MESSAGE` aborts the stream). |
| HIGH | Fixed | `src/lib/connection.ts:132-141` | `TOOL_RESULT_RECEIVED` always stays in `tool_call_pending`, even when no tool calls are outstanding. The README state machine and the assignment both expect `tool_call_pending → streaming` when the last pending call resolves. | Make the state machine aware of outstanding tool-call count, or have `transition` accept the current pending count and return `STREAMING`/`CONNECTED` when it drops to zero. |
| HIGH | Fixed | `src/lib/connection.ts:110-114`, `src/lib/controller.ts:167-172` | `RESUME_ACK` is not a message type in the protocol, but the state machine and controller depend on a self-generated `RESUME_ACK` event to leave the `resuming` state. This fakes protocol compliance. | Transition out of `resuming` on the first replayed server message (or immediately after sending `RESUME` if no replay is available), and remove `RESUME_ACK` from the state machine. |
| HIGH | Fixed | `src/lib/protocol.ts:117-127` | `isServerMessage` only checks `type` and integer `seq`. It does not validate the required fields for each message type (e.g., `TOKEN.text`, `TOOL_CALL.call_id`, `PING.challenge`). The rest of the code relies on those fields existing, so a malformed non-heartbeat message can corrupt stream/context state. | Add a per-message-type validator (switch on `type`) that checks all required fields and their primitive types. |
| MED | Fixed | `src/lib/controller.ts:324-364` | Duplicate/out-of-order server messages are recorded in the trace timeline *before* the reorder buffer decides whether they are deliverable. This causes duplicate `PING`, `CONTEXT_SNAPSHOT`, etc. rows in the timeline during chaos mode. | Record the event only after the buffer confirms it is not a stale/duplicate. In-order messages are recorded immediately so their client response (e.g. PONG) appears after them in the trace; duplicates are ignored and out-of-order messages are only recorded once the contiguous gap closes. |
| MED | Fixed | `src/lib/context.ts:58-74`, `src/lib/context.ts:84-131` | The diff engine eagerly builds the full recursive child array for every object node, even for collapsed subtrees. For the 500KB chaos-mode `CONTEXT_SNAPSHOT`, this creates and discards millions of diff nodes on every snapshot. | Build children lazily in the UI layer (e.g., a `getChildren(node)` helper) instead of pre-computing them in `diffJson`/`buildValueNode`. |
| MED | Fixed | `src/lib/controller.ts:225-238` | `close()` sets `closingIntentionally = true` but only calls `socket?.close()`. If no socket exists, the state machine never transitions to `closed` and the UI stays in its previous state. | Transition the connection state to `CLOSED` directly in `close()` when there is no active socket. |
| MED | Fixed | `src/app/AgentConsole.tsx:35-59` | The chat auto-scrolls on every snapshot change with `behavior: 'smooth'`. During chaos-mode bursts this fights user scrolling and can cause perceived jank/layout shift, especially when a `TOOL_CALL` card appears. | Track whether the user has scrolled up (more than 48px from the bottom). Only auto-scroll when they are near the bottom; reset the flag on send so a new user message still scrolls into view. |
| LOW | Fixed | `src/lib/connection.ts:182-195` | `eventForServerMessage` returned placeholder `streamId`, `callId` strings which are never used by the controller. It was dead code and misleading. | Removed the unused function and its `MessageType` import from `connection.ts`. |
| LOW | Fixed in iteration 11 | `src/app/ContextPanel.tsx:25-45` | Selecting a newly-arrived `context_id` resets the selection but leaves `selectedIndex` at its previous value, which may be out of range for the new context. The existing clamp effect runs later, but the initial render can show an invalid scrubber state. | Reset `selectedIndex` to the latest snapshot whenever `selectedId` changes. |
| LOW | Fixed | `src/app/AgentConsole.tsx:166-195` | `StatusBadge` accepts `status: string` and has an implicit fallback colour for unknown strings. This weakens the `ControllerStatus` contract. | Import `ControllerStatus` and provide an exhaustive `Record<ControllerStatus, string>` colour map so TypeScript checks every status at compile time and there is no hidden default. |

## Issues fixed in this iteration

- Hardened `isServerMessage` in `src/lib/protocol.ts` so it validates every
  required field for each server message type (`seq >= 1`, string ids, object
  payloads, etc.). Corrupt `PING` messages with an empty challenge still pass,
  but malformed `TOKEN`, `TOOL_CALL`, `TOOL_RESULT`, `CONTEXT_SNAPSHOT`,
  `STREAM_END`, and `ERROR` messages are rejected and reported as protocol
  violations instead of reaching the renderer or corrupting stream/context
  state.
- Added `src/lib/__tests__/protocol.test.ts` with exhaustive validation cases
  and a controller regression test that asserts malformed server messages
  trigger `onProtocolViolation`.

- `src/lib/controller.ts` now routes `PING` through the reorder buffer while
  sending `PONG` immediately (one PONG per `PING`, with duplicate suppression).
  `lastProcessedSeq` advances when the `PING` is delivered in order, preventing
  stale heartbeat replays after reconnects.
- `sendUserMessage` now resets the client-side sequence tracker (`lastProcessedSeq`,
  `ReorderBuffer`, heartbeat ack set) and clears pending `TOOL_ACK` timers to match
  the server's per-turn reset.
- `processDeliveredMessage` cancels a pending `TOOL_ACK` timer when the matching
  `TOOL_RESULT` is processed, fixing the ack/result race.
- Removed the fake `RESUME_ACK` event from `src/lib/connection.ts`. The state
  machine now transitions out of `resuming` on the real client-side
  `RESUME_SENT` event, and the controller no longer fabricates a protocol
  acknowledgement.
- Fixed `src/lib/connection.ts` so that `TOOL_RESULT_RECEIVED` uses the caller's
  outstanding tool-call count and active-stream flag to decide between
  `tool_call_pending`, `streaming`, and `connected`. The controller feeds these
  values from a `pendingToolCalls` set and a `hasActiveStream` flag.
- `processDeliveredMessage` now drives the connection state machine from server
  messages (`STREAM_START`, `TOOL_CALL_RECEIVED`, `TOOL_RESULT_RECEIVED`,
  `STREAM_END`) so that sub-states (`streaming`, `tool_call_pending`) are no
  longer stale.
- Added regression tests in `src/lib/__tests__/controller.test.ts` and
  `src/lib/__tests__/connection.test.ts` for the above.

### Iteration 4

- Fixed `AgentController.close()` so it transitions the state machine to
  `CLOSED` and cancels the reconnect timer when no socket exists. Previously,
  calling `close()` while in `RECONNECTING` left the UI waiting for the timer
  and opened a new connection instead of stopping.
- Added a regression test in `src/lib/__tests__/controller.test.ts` verifying
  that `close()` during `RECONNECTING` transitions to `closed` and does not
  reconnect.
- Corrected the Mermaid state-machine diagram in `README.md`: the transition
  out of `resuming` now labels the real `RESUME_SENT` event instead of the
  removed `RESUME_ACK`.

### Iteration 5

- Fixed timeline recording in `src/lib/controller.ts` so that only
  non-duplicate, deliverable server events are promoted to the trace timeline.
  In-order messages are recorded immediately (so an incoming `PING` appears
  before its outgoing `PONG`), while duplicate `seq` values are ignored and
  out-of-order messages are recorded only when the gap closes and the reorder
  buffer delivers them.
- Added regression tests in `src/lib/__tests__/controller.test.ts` verifying
  that duplicate server events do not create duplicate timeline entries and
  that out-of-order messages are only recorded once they become deliverable.

### Iteration 7

- Exposed the underlying `ConnectionState` on `ControllerSnapshot` so sub-states
  such as `streaming` and `tool_call_pending` are observable for debugging and
  end-to-end testing. Updated `useAgentController.ts` to initialise the new
  field.
- Added a controller end-to-end test verifying the sub-state transitions
  `connected → streaming → tool_call_pending → streaming → connected` through a
  mid-stream tool call interruption and resume.
- Added a controller end-to-end test for reconnect replay that includes an
  interleaved `PING`: replayed `TOKEN` and `PING` events are deduplicated and
  the replayed heartbeat does not produce a second `PONG`.

### Iteration 9

- Hardened the `StatusBadge` component in `src/app/AgentConsole.tsx` so its
  `status` prop is typed as `ControllerStatus` and a `Record<ControllerStatus,
  string>` colour map exhaustively covers every status at compile time,
  removing the implicit grey fallback for unknown strings.
- Updated the chat auto-scroll behaviour in `src/app/AgentConsole.tsx` to track
  whether the user has scrolled away from the bottom and to skip `scrollTo`
  when they are not near the bottom. This prevents the chat from fighting user
  scrolling and reduces layout-shift/jank when a `TOOL_CALL` card interrupts a
  token stream. Sending a new message resets the flag so the conversation still
  scrolls into view.

### Lazy context diff children fix

- Replaced the eager `children: DiffNode[]` property in `src/lib/context.ts`
  with a lazy `getChildren(node)` helper. `diffJson` now only determines whether
  a value changed; the per-key child diff tree is built on demand when the UI
  expands a node. This avoids allocating and discarding millions of `DiffNode`
  objects for large, collapsed subtrees in chaos-mode `CONTEXT_SNAPSHOT`
  payloads.
- Updated `src/app/ContextPanel.tsx` to derive `children` via `getChildren(node)`
  and memoize the result per node, preserving the existing expand/collapse UX.
- Updated `src/lib/__tests__/context.test.ts` to exercise the lazy children API.

## Test gaps observed

None remaining.

## Iteration 8 — Final verification

- `npm install`: up to date, 366 packages audited.
- `npm run build`: succeeded (Next.js 14.2.35, compiled successfully, static pages prerendered).
- `npm test`: 9 suites passed, **131 tests** passing.

No new BLOCKER/HIGH issues were introduced; the remaining documented MED/LOW items are still left for human triage.

## Iteration 9 — Verification

- `npm install`: up to date, 366 packages audited.
- `npm run build`: succeeded (Next.js 14.2.35, compiled successfully, static pages prerendered).
- `npm test`: 9 suites passed, **131 tests** passing.

## Iteration 10 — Final verification and deliverable sign-off

- Re-read `ASSIGNMENT.md`, `agent-server/README.md`, `plan.md`, and every project source file under `src/`.
- Verified `tsconfig.json` has `strict: true`, no `any` types outside `src/types/escape-hatch.ts`, and no `@ts-ignore` / `@ts-expect-error` usage.
- Verified the app is App-Router only (`src/app/`, no `pages/`) and has no AI chat/streaming library dependencies.
- `npm install`: up to date, 366 packages audited.
- `npm run build`: succeeded (Next.js 14.2.35, compiled successfully, static pages prerendered).
- `npm test`: 9 suites passed, **131 tests** passing.
- `.AGENT_DONE` already exists; this iteration confirms the review deliverable is complete and `should_fully_stop` should be set to `true`.

## Completion status

All **BLOCKER**, **HIGH**, and **MED** issues identified in this review have been fixed, regression tests have been added, the two previously observed controller test gaps are now covered, and `npm run build` + `npm test` remain green (131 tests passing). The dead `eventForServerMessage` helper has also been removed and context diff children are now built lazily.

