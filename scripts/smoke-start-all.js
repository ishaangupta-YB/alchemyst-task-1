// @ts-check
/**
 * End-to-end smoke test for `npm run start:all`.
 *
 * Starts the full stack (agent backend + Next.js UI), verifies the UI's
 * /api/health endpoint reports a reachable backend, runs a WebSocket message
 * through the single-port /ws proxy, then shuts the stack down and confirms
 * nothing is left listening on ports 3000/4747.
 *
 * This is intentionally a foreground, self-cleaning test so it can be run from
 * CI / verification scripts without leaking background processes.
 */
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const http = require('http');
const path = require('path');
const WebSocket = require('ws');

const ROOT = process.cwd();
const BACKEND_PORT = 4747;
const UI_PORT = process.env.PORT || '3000';
const UI_HOST = process.env.HOST || 'localhost';
const UI_HEALTH_URL = `http://${UI_HOST}:${UI_PORT}/api/health`;
const WS_URL = `ws://${UI_HOST}:${UI_PORT}/ws`;
const LOG_PATH = '/tmp/smoke-start-all.log';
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
        setTimeout(tryConnect, 300);
      });
      socket.once('timeout', () => {
        socket.destroy();
        if (Date.now() - start > timeoutMs) {
          reject(new Error(`Timed out waiting for port ${port}`));
          return;
        }
        setTimeout(tryConnect, 300);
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

      if (data.toString().includes('STREAM_END') || seen.has('STREAM_END')) {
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
      // Kill the entire process group so the backend, frontend and any npm
      // wrappers all receive the signal together.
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
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('Ports 3000 and/or 4747 are still listening after shutdown');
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
        'Run a fresh build before smoke-testing.',
    );
  }
}

async function main() {
  console.log('[smoke] verifying ports are free');
  await ensurePortsFree();

  fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
  const log = fs.createWriteStream(LOG_PATH, { flags: 'w' });

  console.log('[smoke] launching npm run start:all');
  const child = spawn('npm', ['run', 'start:all'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
    env: {
      ...process.env,
      START_ALL_ALLOW_NON_TTY: '1',
    },
  });
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });

  try {
    await waitForPort(BACKEND_PORT, STARTUP_TIMEOUT_MS);
    console.log('[smoke] backend port is open');

    await waitForPort(UI_PORT, STARTUP_TIMEOUT_MS);
    const health = await waitForHealth(UI_HEALTH_URL, STARTUP_TIMEOUT_MS);
    assertBuildIdMatchesHead(health);
    console.log('[smoke] UI is ready:', JSON.stringify(health));

    await runWsSmoke(WS_URL);
    console.log('[smoke] WebSocket proxy flow OK');
  } finally {
    console.log('[smoke] shutting down stack');
    await shutdown(child);
    log.end();
  }

  await assertPortsFreeAfterShutdown();
  console.log('[smoke] clean shutdown verified');
  console.log(`[smoke] full log written to ${LOG_PATH}`);
}

main()
  .then(() => {
    console.log('[smoke] PASS');
    process.exit(0);
  })
  .catch((err) => {
    console.error('[smoke] FAIL:', err.message);
    process.exit(1);
  });
