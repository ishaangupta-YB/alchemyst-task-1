# Agent Console

A strict-TypeScript Next.js 14 (App Router) front-end for the mock agent server. It renders streaming token responses with mid-stream tool-call interruptions, keeps a live protocol trace timeline, inspects `CONTEXT_SNAPSHOT` diffs, and reconnects with seq-based state recovery when the server drops or reorders messages.

The included custom server (`server.js`) proxies browser WebSocket connections on `/ws` to `ws://localhost:4747/ws`, so the UI works through a single SSH tunnel on port `3000` without direct access to the agent server's port.

The rendering layer is plain React components driven by immutable snapshots from a single `AgentController`. All WebSocket protocol work—ordering, deduplication, heartbeats, reconnection backoff, and `RESUME`—is isolated in pure, unit-tested modules under `src/lib/`.

---

## WebSocket connection state machine

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> connecting : CONNECT_REQUESTED
    connecting --> connected : SOCKET_OPEN
    connected --> streaming : TOKEN / STREAM_START
    streaming --> tool_call_pending : TOOL_CALL_RECEIVED
    tool_call_pending --> streaming : TOOL_RESULT_RECEIVED (no other pending)
    tool_call_pending --> tool_call_pending : TOOL_CALL_RECEIVED
    streaming --> tool_call_pending : TOOL_CALL_RECEIVED
    streaming --> connected : STREAM_END
    connected --> reconnecting : SOCKET_CLOSE / SOCKET_ERROR
    streaming --> reconnecting : SOCKET_CLOSE / SOCKET_ERROR
    tool_call_pending --> reconnecting : SOCKET_CLOSE / SOCKET_ERROR
    resuming --> reconnecting : SOCKET_CLOSE / SOCKET_ERROR
    reconnecting --> resuming : SOCKET_OPEN
    resuming --> connected : RESUME_SENT
    connected --> closed : CLOSE_REQUESTED
    reconnecting --> closed : CLOSE_REQUESTED
    closed --> [*]

    note right of resuming
        RESUME(lastProcessedSeq) is sent
        immediately on the new socket.
    end note
```

---

## Run the app against the agent server

1. Start the mock backend. Either use Docker:

   ```bash
   cd agent-server
   docker build -t agent-server .
   docker run -p 4747:4747 agent-server            # normal mode
   docker run -p 4747:4747 agent-server --mode chaos  # chaos mode
   ```

   Or run it directly with Node (useful on the same EC2 instance the UI runs on):

   ```bash
   cd agent-server
   npm install
   npm run build
   npm start                        # normal mode
   npm start -- --mode chaos        # chaos mode
   ```

   If you are already in the console project directory, you can also run:

```bash
npm run start:backend            # normal mode (auto-builds the backend if needed)
npm run start:backend -- --mode chaos  # chaos mode
```

2. In another terminal, install and run the console:

```bash
npm install
npm run build
npm run start
```

   Alternatively, if you want to start both the backend and the console with a
   single command (useful for an SSH tunnel or a quick local demo), run:

```bash
npm run start:all   # builds the backend/UI, starts both services, stops both on Ctrl+C
```

`npm run start:all` waits until both the backend and the UI health endpoint report that everything is ready. Only then it prints a ready line like `[start:all] UI is ready → open http://localhost:3000/ ...`; open that URL in your browser.

   If you want the stack to stay running after you disconnect from SSH, start it as a background daemon instead:

   ```bash
   npm run start:all:bg   # starts the stack detached, writes a pidfile to /tmp
   # ... later, or from another terminal ...
   npm run stop:all:bg    # cleanly stops the daemon and clears the pidfile
   ```

   `start:all:bg` uses a controlled Node `spawn` with a pidfile and log file rather than the ad-hoc `bash -c '...' &` / `setsid` background patterns, so the services are easy to locate and stop without leaking processes. You can verify the full daemon lifecycle with `npm run test:daemon`.

The console first checks `/api/health`, then auto-connects to `/ws` only when the agent backend is reachable. The custom server proxies `/ws` to `ws://localhost:4747/ws`, so only port `3000` needs to be reachable.

   If the agent server is not running, the UI shows a clear banner instead of attempting to connect, and keeps polling `/api/health` until the backend comes online. Once the backend is reachable, the console connects automatically. The proxy also returns a fatal `1011 agent backend unreachable` close frame for any direct `/ws` connections, so the controller stops retrying instead of looping.

   You can verify the setup at any time with the `/api/health` endpoint:

   ```bash
   curl http://localhost:3000/api/health
   # expected: {"status":"ok","agentBackendReachable":true, "agentUrl":"ws://127.0.0.1:4747/ws", ...}
   ```

   If `agentBackendReachable` is `false`, the console will not be able to connect: make sure the agent server is running on `ws://127.0.0.1:4747/ws` before opening the UI.

    To override the backend URL (for example when the agent server runs elsewhere), set `AGENT_WS_URL` before starting:

    ```bash
    AGENT_WS_URL=ws://127.0.0.1:4747/ws npm run start
    ```

    The console probes the backend's HTTP `/health` endpoint to decide whether it is reachable. If the HTTP health endpoint does not match the WebSocket URL (for example a separate health server), set `AGENT_HEALTH_URL` as well:

    ```bash
    AGENT_WS_URL=ws://127.0.0.1:4747/ws AGENT_HEALTH_URL=http://127.0.0.1:4747/health npm run start
    ```

     The UI server listens on all interfaces (IPv4 and IPv6) by default so it works with any SSH tunnel target. To make it listen on a specific interface, set `HOST` before starting:

     ```bash
     HOST=127.0.0.1 npm run start   # only accept IPv4 loopback connections
     HOST=::1 npm run start          # only accept IPv6 loopback connections
     ```

     To run the stack on non-default ports, set `PORT`, `AGENT_SERVER_PORT`, and `AGENT_SERVER_INTEGRATION_PORT`:

     ```bash
     PORT=3001 AGENT_SERVER_PORT=4750 npm run start:all
     PORT=3001 AGENT_SERVER_PORT=4750 AGENT_SERVER_INTEGRATION_PORT=4749 npm run test:all
     ```

      All launchers, smoke tests, cleanup scripts, and the agent-server integration tests read these variables. `server.js` and the mock backend also fall back to `AGENT_SERVER_PORT` when `AGENT_WS_URL` or `--port` are not provided.

      For verification runs, `npm run test:all` uses faster mock-backend timing overrides (`AGENT_SERVER_HEARTBEAT_INTERVAL_MS`, `AGENT_SERVER_PONG_TIMEOUT_MS`, `AGENT_SERVER_TOKEN_DELAY_MS`, `AGENT_SERVER_TOOL_EXEC_DELAY_MS`, `AGENT_SERVER_TOOL_RESUME_DELAY_MS`) so the full suite completes within the default shell timeout without changing production defaults.

    To make the browser connect to a different WebSocket URL directly instead of using the proxy, set `NEXT_PUBLIC_AGENT_WS_URL` before building:

   ```bash
   NEXT_PUBLIC_AGENT_WS_URL=ws://localhost:4747/ws npm run build
   NEXT_PUBLIC_AGENT_WS_URL=ws://localhost:4747/ws npm run start
   ```

4. Verify protocol compliance with the server log:

```bash
curl http://localhost:4747/log
```

---

## Screenshots

Screenshots and the chaos-mode screen recording are added separately before submission.

- `screenshots/stream-with-toolcall.png` — streamed response with an in-progress tool-call card.
- `screenshots/trace-timeline.png` — trace timeline with batched token rows and linked tool-call entries.
- `screenshots/context-diff.png` — context inspector showing a diff between two snapshots.

---

## Project structure

```
src/
  app/             Next.js App Router page + React UI components
  hooks/           React hooks that wire controllers to the UI
  lib/
    buffer.ts      Reorder/dedup buffer for out-of-order seq values
    connection.ts  Pure connection state machine
    context.ts     JSON diff engine and context history
    controller.ts  WebSocket controller: reconnect, heartbeat, RESUME, snapshots
    protocol.ts    WebSocket message types and parsers
    stream.ts      Stream state reducer (text + tool-call blocks)
    timeline.ts    Trace-event reducer and filter helpers
```

---

## Tests

```bash
npm test             # Jest unit tests for buffer, connection, stream, timeline, context, controller
npm run typecheck    # Project-wide TypeScript type check (src + scripts + tests)
npm run build:backend        # Strict TypeScript build of the mock agent server
npm run test:agent-server    # Mock backend integration tests (connect, stream, tool calls, heartbeat, RESUME, large context)
npm run build        # Strict TypeScript/production build of the Next.js UI
npm run test:smoke           # End-to-end: starts backend + UI in the foreground, proxies a USER_MESSAGE via /ws, then shuts both down cleanly
npm run test:smoke:chaos     # End-to-end chaos-mode regression: runs the backend with random delays/drops/duplicates through the UI proxy and asserts zero protocol violations
npm run test:controller:chaos # Controller chaos-mode regression: drives the real browser AgentController against the chaos backend and asserts no controller or server violations
npm run test:docker:chaos    # Docker chaos-mode regression: builds the agent-server image and runs the chaos client against the containerised backend
npm run test:daemon          # End-to-end: starts/stops the background daemon and verifies no leaked ports or pidfile
npm run test:stuck-recovery  # Regression: seeds the legacy `setsid` pid/log files and verifies start:all:bg cleans them up
npm run test:setsid-guard    # Regression: reproduces the stuck `setsid` invocation and verifies the TTY guard rejects it immediately
npm run test:redirect-guard  # Regression: reproduces the exact bare-redirect `&` background command that hung iteration 36
npm run test:nohup-guard        # Regression: verifies the `nohup ... &` background variant is also rejected immediately
npm run test:start-all-teardown # Regression: kills the backend under `npm run start:all` and verifies the UI server is cleaned up too
npm run test:all                # Runs all of the above verification steps sequentially, plus the agent-server chaos regression test
```

---

## Technology choices

- Next.js 14 with the **App Router**.
- TypeScript **strict** mode; `any` is allowed only in `src/types/escape-hatch.ts`, which is currently unused.
- No AI chat or streaming libraries; the renderer is built from scratch.
- Protocol handling is fully separate from React rendering.
