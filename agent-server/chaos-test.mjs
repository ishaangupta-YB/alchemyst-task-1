// Chaos-mode integration test for the agent server.
//
// This test starts the backend in chaos mode and drives it with a client that
// mimics the browser controller: it reorders out-of-order messages,
// deduplicates by seq, acknowledges TOOL_CALLs, answers PINGs (including
// corrupt/empty challenges), and reconnects with RESUME after a drop.
//
// It runs several trials with different random chaos configs and fails if the
// server logs any protocol violations (wrong_challenge, unexpected, or any
// verdict labelled "violation").

import { spawn } from "child_process";
import WebSocket from "ws";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTERNAL = process.env.AGENT_SERVER_CHAOS_EXTERNAL === "true";
const PORT = parseInt(process.env.AGENT_SERVER_CHAOS_PORT || '4749', 10);
const WS_URL = `ws://localhost:${PORT}/ws`;
const HTTP_URL = `http://localhost:${PORT}`;
const TRIALS = parseInt(process.env.AGENT_SERVER_CHAOS_TRIALS || '5', 10);
const TRIAL_MS = parseInt(process.env.AGENT_SERVER_CHAOS_TRIAL_MS || '12000', 10);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForReady() {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${HTTP_URL}/health`);
      if (res.ok) return;
    } catch {}
    await sleep(100);
  }
  throw new Error("agent-server did not become ready in time");
}

async function resetLog() {
  try {
    await fetch(`${HTTP_URL}/reset`);
  } catch {}
}

async function getLog() {
  const res = await fetch(`${HTTP_URL}/log`);
  if (!res.ok) return [];
  return res.json();
}

function makeWs() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

async function runTrial(trial) {
  console.log(`\n── Chaos trial ${trial}/${TRIALS} ──`);

  let ws;
  let expectedSeq = 1;
  const buffer = new Map();
  const ackedCalls = new Set();
  const ackedPings = new Set();
  let deliveredCount = 0;
  let reconnectAttempts = 0;
  const maxReconnects = 8;
  let done = false;

  async function connectAndResume() {
    ws = await makeWs();
    ws.on("message", handleRawMessage);
    ws.on("close", onClose);
    ws.on("error", (err) => {
      // ws errors are followed by close; logged only for diagnostics.
      if (!done) console.log(`  [trial ${trial}] ws error: ${err.message}`);
    });
    ws.send(JSON.stringify({ type: "RESUME", last_seq: expectedSeq - 1 }));
  }

  function handleRawMessage(data) {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }

    const seq = msg.seq;
    if (typeof seq !== "number" || seq < 1) return;

    if (seq < expectedSeq) {
      // Duplicate — ignore
      return;
    }

    // Answer heartbeats immediately, even if they arrive out of order, so the
    // server does not time out while earlier messages are stuck in the reorder
    // buffer. Track acked seq values so duplicates are not answered twice.
    if (msg.type === "PING" && !ackedPings.has(seq) && ws.readyState === WebSocket.OPEN) {
      ackedPings.add(seq);
      ws.send(JSON.stringify({ type: "PONG", echo: typeof msg.challenge === "string" ? msg.challenge : "" }));
    }

    if (seq > expectedSeq) {
      buffer.set(seq, msg);
      return;
    }

    const batch = [msg];
    expectedSeq += 1;
    while (buffer.has(expectedSeq)) {
      batch.push(buffer.get(expectedSeq));
      buffer.delete(expectedSeq);
      expectedSeq += 1;
    }

    for (const m of batch) {
      deliveredCount += 1;
      if (m.type === "TOOL_CALL" && !ackedCalls.has(m.call_id)) {
        ackedCalls.add(m.call_id);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "TOOL_ACK", call_id: m.call_id }));
        }
      }
      // PONGs are answered immediately on arrival; no action needed here.
    }
  }

  async function onClose() {
    if (done) return;
    reconnectAttempts += 1;
    if (reconnectAttempts > maxReconnects) {
      console.log(`  [trial ${trial}] max reconnects reached`);
      return;
    }
    await sleep(500 + Math.random() * 500);
    try {
      await connectAndResume();
    } catch (err) {
      console.log(`  [trial ${trial}] reconnect failed: ${err.message}`);
      onClose();
    }
  }

  await connectAndResume();
  ws.send(JSON.stringify({ type: "USER_MESSAGE", content: "analyze the correlation" }));

  await sleep(TRIAL_MS);
  done = true;
  try {
    ws.close();
  } catch {}

  console.log(`  delivered=${deliveredCount}, reconnects=${reconnectAttempts}, lastSeq=${expectedSeq - 1}`);
}

async function main() {
  const env = {
    ...process.env,
    AGENT_SERVER_HEARTBEAT_INTERVAL_MS: process.env.AGENT_SERVER_HEARTBEAT_INTERVAL_MS || "3000",
    AGENT_SERVER_PONG_TIMEOUT_MS: process.env.AGENT_SERVER_PONG_TIMEOUT_MS || "2000",
    AGENT_SERVER_TOKEN_DELAY_MS: process.env.AGENT_SERVER_TOKEN_DELAY_MS || "10",
    AGENT_SERVER_TOOL_EXEC_DELAY_MS: process.env.AGENT_SERVER_TOOL_EXEC_DELAY_MS || "100",
    AGENT_SERVER_TOOL_RESUME_DELAY_MS: process.env.AGENT_SERVER_TOOL_RESUME_DELAY_MS || "50",
  };

  let server;
  if (EXTERNAL) {
    console.log(`Running chaos trials against external agent server at ${HTTP_URL}...`);
  } else {
    console.log("Starting agent-server chaos integration tests...");
    server = spawn("node", ["dist/index.js", "--port", String(PORT), "--mode", "chaos"], {
      cwd: __dirname,
      env,
      stdio: "pipe",
    });

    let serverOutput = "";
    server.stdout.on("data", (d) => {
      const line = d.toString();
      serverOutput += line;
      // Print chaos-specific lines so the output stays readable and useful.
      for (const segment of line.split("\n")) {
        if (segment.includes("[chaos]") || segment.includes("Dropping connection") || segment.includes("Resume from")) {
          console.log(`  [server] ${segment.trim()}`);
        }
      }
    });
    server.stderr.on("data", (d) => {
      const line = d.toString();
      serverOutput += line;
      console.log(`  [server err] ${line.trim()}`);
    });
  }

  try {
    await waitForReady();

    let totalViolations = 0;
    for (let i = 1; i <= TRIALS; i++) {
      await resetLog();
      await runTrial(i);
      const log = await getLog();
      const violations = log.filter(
        (e) => e.verdict === "violation" || e.verdict === "wrong_challenge" || e.verdict === "unexpected",
      );
      if (violations.length > 0) {
        totalViolations += violations.length;
        console.log(`  ✗ Trial ${i} produced ${violations.length} violation(s):`);
        for (const v of violations.slice(0, 5)) {
          console.log(`    ${JSON.stringify(v)}`);
        }
      } else {
        console.log(`  ✓ Trial ${i} clean`);
      }
    }

    console.log("\n" + "═".repeat(50));
    if (totalViolations === 0) {
      console.log(`✓ All ${TRIALS} chaos trial(s) passed with zero violations.`);
    } else {
      console.log(`✗ ${totalViolations} total violation(s) across ${TRIALS} trial(s).`);
    }
    console.log("═".repeat(50));

    if (server) server.kill("SIGTERM");
    process.exit(totalViolations > 0 ? 1 : 0);
  } catch (err) {
    console.error("\nTest runner error:", err);
    if (server) server.kill("SIGTERM");
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
