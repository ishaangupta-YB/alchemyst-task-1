// @ts-check
/**
 * Full-stack chaos-mode smoke test.
 *
 * Starts the agent backend in chaos mode, starts the Next.js console server,
 * and drives the proxied /ws endpoint with a client that mimics the browser
 * controller: it reorders/deduplicates by seq, acknowledges TOOL_CALLs, answers
 * PINGs (including corrupt/empty challenges), and reconnects with RESUME after
 * a drop. It then fetches the agent server's /log and fails if any protocol
 * violations were recorded.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const http = require('http');
const path = require('path');
const WebSocket = require('ws');
const {
  BACKEND_PORT,
  UI_PORT,
  AGENT_WS_URL,
  AGENT_HEALTH_URL,
} = require('./port-config');

const ROOT = process.cwd();
const LOG_PATH = '/tmp/smoke-chaos.log';
const STARTUP_TIMEOUT_MS = 120_000;
const SHUTDOWN_TIMEOUT_MS = 15_000;
const TRIALS = parseInt(process.env.CHAOS_TRIALS || '3', 10);
const TRIAL_MS = parseInt(process.env.CHAOS_TRIAL_MS || '8000', 10);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPortListening(port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.connect(port, '127.0.0.1');
  });
}

function waitForPort(port, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tryConnect = () => {
      const socket = new net.Socket();
      socket.setTimeout(1000);
      socket.once('connect', () => {
        socket.destroy();
        resolve();
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() - start > timeoutMs) {
          reject(new Error(`Timed out waiting for port ${port}`));
          return;
        }
        setTimeout(tryConnect, 100);
      });
      socket.once('timeout', () => {
        socket.destroy();
        if (Date.now() - start > timeoutMs) {
          reject(new Error(`Timed out waiting for port ${port}`));
          return;
        }
        setTimeout(tryConnect, 100);
      });
      socket.connect(port, '127.0.0.1');
    };
    tryConnect();
  });
}

function waitForHealth(url, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      http
        .get(url, { timeout: 2000 }, (res) => {
          let body = '';
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () => {
            if (res.statusCode === 200) {
              try {
                const data = JSON.parse(body);
                if (data.agentBackendReachable === true) {
                  resolve(data);
                  return;
                }
              } catch {
                // fall through to retry
              }
            }
            retry();
          });
        })
        .on('error', retry)
        .on('timeout', function () {
          this.destroy();
          retry();
        });
    };
    const retry = () => {
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`Timed out waiting for ${url} to report a reachable backend`));
        return;
      }
      setTimeout(check, 200);
    };
    check();
  });
}

async function resetLog() {
  return new Promise((resolve) => {
    http.get(`http://127.0.0.1:${BACKEND_PORT}/reset`, () => resolve()).on('error', () => resolve());
  });
}

async function getLog() {
  return new Promise((resolve, reject) => {
    http
      .get(`http://127.0.0.1:${BACKEND_PORT}/log`, (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch {
            reject(new Error('Failed to parse /log response'));
          }
        });
      })
      .on('error', reject);
  });
}

async function runTrial(trial) {
  console.log(`[smoke-chaos] trial ${trial}/${TRIALS}`);

  let ws;
  let expectedSeq = 1;
  const buffer = new Map();
  const ackedCalls = new Set();
  const ackedPings = new Set();
  let delivered = 0;
  let reconnects = 0;
  const maxReconnects = 8;
  let done = false;

  function handleMessage(data) {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    const seq = msg.seq;
    if (typeof seq !== 'number' || seq < 1) return;
    if (seq < expectedSeq) return;

    if (msg.type === 'PING' && !ackedPings.has(seq) && ws.readyState === WebSocket.OPEN) {
      ackedPings.add(seq);
      ws.send(
        JSON.stringify({ type: 'PONG', echo: typeof msg.challenge === 'string' ? msg.challenge : '' }),
      );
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
      delivered += 1;
      if (m.type === 'TOOL_CALL' && ws.readyState === WebSocket.OPEN && !ackedCalls.has(m.call_id)) {
        ackedCalls.add(m.call_id);
        setTimeout(() => {
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'TOOL_ACK', call_id: m.call_id }));
          }
        }, 500);
      }
    }
  }

  async function connectAndResume() {
    ws = await new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${UI_PORT}/ws`);
      socket.once('open', () => resolve(socket));
      socket.once('error', reject);
    });
    ws.on('message', handleMessage);
    ws.on('close', onClose);
    ws.on('error', (err) => {
      if (!done) console.log(`  [trial ${trial}] proxy/client error: ${err.message}`);
    });
    ws.send(JSON.stringify({ type: 'RESUME', last_seq: expectedSeq - 1 }));
  }

  async function onClose() {
    if (done) return;
    reconnects += 1;
    if (reconnects > maxReconnects) {
      console.log(`  [trial ${trial}] max reconnects reached`);
      return;
    }
    await sleep(500 + Math.random() * 500);
    try {
      await connectAndResume();
    } catch (err) {
      onClose();
    }
  }

  await connectAndResume();
  ws.send(JSON.stringify({ type: 'USER_MESSAGE', content: 'analyze the correlation' }));
  await sleep(TRIAL_MS);
  done = true;
  ws.terminate();
  await sleep(200);

  const log = await getLog();
  const violations = log.filter(
    (e) => e.verdict === 'violation' || e.verdict === 'wrong_challenge' || e.verdict === 'unexpected',
  );
  console.log(`  delivered=${delivered}, reconnects=${reconnects}, violations=${violations.length}`);
  if (violations.length > 0) {
    console.log('  violations:', JSON.stringify(violations.slice(0, 3), null, 2));
  }
  return violations.length;
}

async function shutdown(child) {
  if (!child || child.killed || child.exitCode !== null) return;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // best effort
        }
      }
      resolve();
    }, SHUTDOWN_TIMEOUT_MS);

    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });

    try {
      process.kill(-child.pid, 'SIGINT');
    } catch {
      try {
        child.kill('SIGINT');
      } catch {
        // ignore
      }
    }
  });
}

async function ensurePortsFree() {
  const backendListening = await isPortListening(BACKEND_PORT);
  const uiListening = await isPortListening(UI_PORT);
  if (backendListening || uiListening) {
    throw new Error(
      `Ports are already in use: backend=${backendListening} ui=${uiListening}`,
    );
  }
}

async function assertPortsFreeAfterShutdown() {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const backendListening = await isPortListening(BACKEND_PORT);
    const uiListening = await isPortListening(UI_PORT);
    if (!backendListening && !uiListening) return;
    await sleep(100);
  }
  throw new Error(`Ports ${UI_PORT} and/or ${BACKEND_PORT} are still listening after shutdown`);
}

async function main() {
  console.log('[smoke-chaos] verifying ports are free');
  await ensurePortsFree();

  fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
  const log = fs.createWriteStream(LOG_PATH, { flags: 'w' });

  const testEnv = {
    ...process.env,
    AGENT_SERVER_HEARTBEAT_INTERVAL_MS: process.env.AGENT_SERVER_HEARTBEAT_INTERVAL_MS || '3000',
    AGENT_SERVER_PONG_TIMEOUT_MS: process.env.AGENT_SERVER_PONG_TIMEOUT_MS || '2000',
    AGENT_SERVER_TOKEN_DELAY_MS: process.env.AGENT_SERVER_TOKEN_DELAY_MS || '10',
    AGENT_SERVER_TOOL_EXEC_DELAY_MS: process.env.AGENT_SERVER_TOOL_EXEC_DELAY_MS || '100',
    AGENT_SERVER_TOOL_RESUME_DELAY_MS: process.env.AGENT_SERVER_TOOL_RESUME_DELAY_MS || '50',
  };

  console.log('[smoke-chaos] launching backend in chaos mode');
  const backend = spawn('npm', ['run', 'start:backend', '--', '--port', String(BACKEND_PORT), '--mode', 'chaos'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
    env: testEnv,
  });
  backend.stdout.pipe(log, { end: false });
  backend.stderr.pipe(log, { end: false });

  let frontend;
  try {
    await waitForPort(BACKEND_PORT, STARTUP_TIMEOUT_MS);

    console.log('[smoke-chaos] launching UI server');
    frontend = spawn('npm', ['run', 'start'], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
      env: {
        ...process.env,
        PORT: String(UI_PORT),
        AGENT_WS_URL,
        AGENT_HEALTH_URL,
      },
    });
    frontend.stdout.pipe(log, { end: false });
    frontend.stderr.pipe(log, { end: false });

    await waitForPort(UI_PORT, STARTUP_TIMEOUT_MS);
    const health = await waitForHealth(`http://127.0.0.1:${UI_PORT}/api/health`, STARTUP_TIMEOUT_MS);
    console.log('[smoke-chaos] UI ready:', JSON.stringify(health));

    let totalViolations = 0;
    for (let i = 1; i <= TRIALS; i++) {
      await resetLog();
      totalViolations += await runTrial(i);
    }

    if (totalViolations > 0) {
      throw new Error(`${totalViolations} protocol violation(s) across ${TRIALS} chaos trial(s)`);
    }
    console.log(`[smoke-chaos] all ${TRIALS} trial(s) clean`);
  } finally {
    console.log('[smoke-chaos] shutting down stack');
    await shutdown(backend);
    if (frontend) await shutdown(frontend);
    log.end();
  }

  await assertPortsFreeAfterShutdown();
  console.log('[smoke-chaos] clean shutdown verified');
  console.log(`[smoke-chaos] full log written to ${LOG_PATH}`);
}

main()
  .then(() => {
    console.log('[smoke-chaos] PASS');
    process.exit(0);
  })
  .catch((err) => {
    console.error('[smoke-chaos] FAIL:', err.message);
    process.exit(1);
  });
