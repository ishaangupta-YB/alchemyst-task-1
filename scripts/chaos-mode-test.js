// Chaos-mode test through the deployed UI proxy on /ws.
// Does not start or stop any services — it expects the backend to already be
// running in chaos mode and the UI to be listening on port 3000.

const http = require('http');
const WebSocket = require('ws');

const WS_URL = process.env.WS_URL || 'ws://127.0.0.1:3000/ws';
const BACKEND_LOG_URL = process.env.BACKEND_LOG_URL || 'http://127.0.0.1:4747/log';
const BACKEND_RESET_URL = process.env.BACKEND_RESET_URL || 'http://127.0.0.1:4747/reset';
const TRIALS = parseInt(process.env.CHAOS_TRIALS || '3', 10);
const TRIAL_MS = parseInt(process.env.CHAOS_TRIAL_MS || '12000', 10);

const COLORS = {
  pass: '\x1b[32m',
  fail: '\x1b[31m',
  info: '\x1b[34m',
  reset: '\x1b[0m',
};

function log(level, message) {
  const c = COLORS[level] || '';
  console.log(`${c}[${level.toUpperCase()}]${COLORS.reset} ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, { timeout: 5000 }, (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      })
      .on('error', reject)
      .on('timeout', function () {
        this.destroy();
        reject(new Error('HTTP timeout'));
      });
  });
}

async function resetLog() {
  try {
    await httpGet(BACKEND_RESET_URL);
  } catch {}
}

async function getLog() {
  const res = await httpGet(BACKEND_LOG_URL);
  return JSON.parse(res.body);
}

async function runTrial(trial) {
  let ws;
  let expectedSeq = 1;
  const buffer = new Map();
  const ackedCalls = new Set();
  const ackedPings = new Set();
  let delivered = 0;
  let reconnects = 0;
  const maxReconnects = 10;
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

    // Answer heartbeats immediately, even while buffering earlier messages.
    if (msg.type === 'PING' && !ackedPings.has(seq) && ws.readyState === WebSocket.OPEN) {
      ackedPings.add(seq);
      ws.send(JSON.stringify({ type: 'PONG', echo: typeof msg.challenge === 'string' ? msg.challenge : '' }));
    }

    if (seq < expectedSeq) return; // duplicate

    if (seq > expectedSeq) {
      buffer.set(seq, msg);
      return;
    }

    // Deliver this message and any buffered successors in seq order.
    const batch = [msg];
    expectedSeq += 1;
    while (buffer.has(expectedSeq)) {
      batch.push(buffer.get(expectedSeq));
      buffer.delete(expectedSeq);
      expectedSeq += 1;
    }

    for (const m of batch) {
      delivered += 1;
      if (m.type === 'TOOL_CALL' && !ackedCalls.has(m.call_id) && ws.readyState === WebSocket.OPEN) {
        ackedCalls.add(m.call_id);
        // Slight delay to mimic UI rendering time.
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
      const socket = new WebSocket(WS_URL);
      socket.on('error', reject);
      socket.on('open', () => resolve(socket));
    });
    ws.on('message', handleMessage);
    ws.on('close', onClose);
    ws.on('error', (err) => {
      if (!done) log('fail', `  [trial ${trial}] ws error: ${err.message}`);
    });
    ws.send(JSON.stringify({ type: 'RESUME', last_seq: expectedSeq - 1 }));
  }

  async function onClose() {
    if (done) return;
    reconnects += 1;
    if (reconnects > maxReconnects) {
      log('fail', `  [trial ${trial}] max reconnects reached`);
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

  const backendLog = await getLog();
  const violations = backendLog.filter(
    (e) => e.verdict === 'violation' || e.verdict === 'wrong_challenge' || e.verdict === 'unexpected',
  );
  log('info', `  trial ${trial}: delivered=${delivered}, reconnects=${reconnects}, violations=${violations.length}`);
  if (violations.length > 0) {
    violations.slice(0, 5).forEach((v) => log('fail', `    ${JSON.stringify(v)}`));
  }
  return violations.length;
}

async function main() {
  log('info', `Chaos proxy test: ${WS_URL}`);
  log('info', `Trials: ${TRIALS}, duration each: ${TRIAL_MS}ms`);

  const health = await httpGet('http://127.0.0.1:3000/api/health');
  log('info', `UI health: ${health.body}`);

  let totalViolations = 0;
  for (let i = 1; i <= TRIALS; i++) {
    await resetLog();
    totalViolations += await runTrial(i);
  }

  console.log('');
  if (totalViolations === 0) {
    log('pass', `All ${TRIALS} chaos trial(s) through the proxy passed with zero violations.`);
  } else {
    log('fail', `${totalViolations} violation(s) across ${TRIALS} chaos trial(s).`);
  }
  process.exit(totalViolations > 0 ? 1 : 0);
}

main().catch((err) => {
  log('fail', `Test runner error: ${err.message}`);
  process.exit(1);
});
