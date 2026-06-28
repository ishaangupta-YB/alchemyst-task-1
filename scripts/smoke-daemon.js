// @ts-check
/**
 * End-to-end smoke test for the background daemon (`npm run start:all:bg`).
 *
 * Verifies that the detached daemon start/stop scripts work end-to-end:
 * starts the stack in the background, confirms /api/health reports a reachable
 * backend, proxies a USER_MESSAGE through the single-port /ws proxy, then stops
 * the daemon and asserts that ports 3000/4747 are released and the pidfile is
 * removed.
 *
 * This is a regression test for the original `setsid bash -c 'npm run start:all'
 * &` pattern that left a stuck background process and caused the orchestrator
 * to abort the previous run.
 */
const { spawn, execFileSync, execSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const WebSocket = require('ws');

const ROOT = process.cwd();
const BACKEND_PORT = 4747;
const UI_PORT = process.env.PORT || '3000';
const UI_HOST = process.env.HOST || 'localhost';
const UI_HEALTH_URL = `http://${UI_HOST}:${UI_PORT}/api/health`;
const WS_URL = `ws://${UI_HOST}:${UI_PORT}/ws`;
const PID_PATH = process.env.START_ALL_PID || '/tmp/agent-console-start-all.pid';
const LOG_PATH = process.env.START_ALL_LOG || '/tmp/agent-console-start-all.log';
const STARTUP_TIMEOUT_MS = 180_000;
const SHUTDOWN_TIMEOUT_MS = 15_000;
const WS_TIMEOUT_MS = 15_000;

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

async function ensurePortsFree() {
  const backendListening = await isPortListening(BACKEND_PORT);
  const uiListening = await isPortListening(UI_PORT);
  if (backendListening || uiListening) {
    throw new Error(
      `Ports are already in use: backend=${backendListening} ui=${uiListening}`,
    );
  }
}

function getGitHead() {
  try {
    return execSync('git rev-parse HEAD', {
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
      .toString()
      .trim();
  } catch {
    return null;
  }
}

function assertBuildIdMatchesHead(health) {
  const head = getGitHead();
  if (!head || !health.buildId) return;
  if (
    head !== health.buildId &&
    !head.startsWith(health.buildId) &&
    !health.buildId.startsWith(head)
  ) {
    throw new Error(
      `Production BUILD_ID (${health.buildId}) does not match current git HEAD (${head}). ` +
        'Run a fresh build before running the daemon smoke test.',
    );
  }
}

function waitForHealth(url, timeoutMs) {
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
      setTimeout(check, 500);
    };
    check();
  });
}

function runWsSmoke(url, timeoutMs = WS_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const seen = new Set();
    let opened = false;

    const client = new WebSocket(url);
    const timer = setTimeout(() => {
      client.terminate();
      reject(new Error(`WebSocket smoke timed out (seen: ${[...seen].join(', ') || 'none'})`));
    }, timeoutMs);

    client.on('open', () => {
      opened = true;
      client.send(JSON.stringify({ type: 'USER_MESSAGE', content: 'hello' }));
    });

    client.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type) seen.add(msg.type);
      } catch {
        // ignore non-JSON frames
      }
      if (seen.has('STREAM_END')) {
        clearTimeout(timer);
        client.close();
      }
    });

    client.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    client.on('close', (code) => {
      clearTimeout(timer);
      if (!opened) {
        reject(new Error(`WebSocket closed before opening (code ${code})`));
        return;
      }
      const required = ['CONTEXT_SNAPSHOT', 'TOKEN', 'STREAM_END'];
      const missing = required.filter((t) => !seen.has(t));
      if (missing.length > 0) {
        reject(new Error(`Missing expected message types: ${missing.join(', ')}`));
        return;
      }
      resolve();
    });
  });
}

async function stopDaemon() {
  try {
    execFileSync('npm', ['run', 'stop:all:bg'], { cwd: ROOT, stdio: 'inherit' });
  } catch {
    // stop script already reports failures; fall through to port checks
  }

  const deadline = Date.now() + SHUTDOWN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const backendListening = await isPortListening(BACKEND_PORT);
    const uiListening = await isPortListening(UI_PORT);
    if (!backendListening && !uiListening) return;
    await new Promise((r) => setTimeout(r, 300));
  }

  throw new Error('Ports 3000 and/or 4747 are still listening after stop');
}

async function startDaemon() {
  return new Promise((resolve, reject) => {
    const child = spawn('npm', ['run', 'start:all:bg'], {
      cwd: ROOT,
      stdio: 'inherit',
    });
    const timeout = setTimeout(() => {
      child.kill('SIGINT');
      reject(new Error('start:all:bg did not exit after launching the daemon'));
    }, STARTUP_TIMEOUT_MS);

    child.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });

    child.on('exit', (code) => {
      clearTimeout(timeout);
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`start:all:bg exited with code ${code}`));
      }
    });
  });
}

async function main() {
  console.log('[daemon-smoke] cleaning any existing daemon');
  await stopDaemon();

  console.log('[daemon-smoke] verifying ports are free');
  await ensurePortsFree();

  if (fs.existsSync(PID_PATH)) {
    throw new Error(`Stale pidfile exists: ${PID_PATH}`);
  }

  console.log('[daemon-smoke] launching background daemon');
  await startDaemon();

  if (!fs.existsSync(PID_PATH)) {
    throw new Error(`Daemon did not write pidfile: ${PID_PATH}`);
  }

  let health;
  try {
    health = await waitForHealth(UI_HEALTH_URL, STARTUP_TIMEOUT_MS);
    assertBuildIdMatchesHead(health);
    console.log('[daemon-smoke] UI is ready:', JSON.stringify(health));

    await runWsSmoke(WS_URL);
    console.log('[daemon-smoke] WebSocket proxy flow OK');
  } finally {
    console.log('[daemon-smoke] stopping background daemon');
    await stopDaemon();
  }

  if (fs.existsSync(PID_PATH)) {
    throw new Error(`Pidfile was not removed: ${PID_PATH}`);
  }

  await ensurePortsFree();
  console.log('[daemon-smoke] clean shutdown verified');
  console.log(`[daemon-smoke] full log written to ${LOG_PATH}`);
}

main()
  .then(() => {
    console.log('[daemon-smoke] PASS');
    process.exit(0);
  })
  .catch((err) => {
    console.error('[daemon-smoke] FAIL:', err.message);
    process.exit(1);
  });
