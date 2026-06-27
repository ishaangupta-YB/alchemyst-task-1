# Progress — Agent Console

## Current phase
Phase 0 — Scaffold + protocol layer (complete)

## What changed this iteration
- Scaffolded a Next.js 14 App Router project in strict TypeScript.
- Added `.gitignore` covering `node_modules/`, `.next/`, build output, and coverage.
- Wrote pure protocol types in `src/lib/protocol.ts`.
- Implemented the `ReorderBuffer` in `src/lib/buffer.ts` with Map-based O(1) insertion and contiguous delivery.
- Implemented a pure connection state machine in `src/lib/connection.ts` covering idle → connecting → connected → streaming → tool_call_pending → reconnecting → resuming → closed/error.
- Added unit tests for the buffer (empty, single, duplicate, reversed, gaps) and the state machine.
- Validated `npm install`, `npm run build`, and `npm test` all pass.
- Excluded `agent-server` and `.gnhf` from `tsconfig.json` so the Next.js build does not type-check unrelated server code.

## Next step
Begin Phase 1: wire the WebSocket controller and build the streaming chat UI with mid-stream tool-call interruptions.
