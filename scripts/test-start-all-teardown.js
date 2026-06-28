// @ts-check
/**
 * Regression test for the foreground `npm run start:all` child-teardown path.
 *
 * Iteration 37 hardened the launcher so it waits for both children to terminate
 * before exiting. This test verifies that when the agent backend is killed
 * unexpectedly, the launcher terminates the UI server as well and leaves no
 * listeners on ports 3000 or 4747.
 */
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const { BACKEND_PORT, UI_PORT } = require('./port-config');

const ROOT = process.cwd();
const LOG_PATH = '/tmp/start-all-teardown.log';
const PID_PATH = '/tmp/start-all-teardown.pid';
const HEALTH_TIMEOUT_MS = 120000;
const EXIT_TIMEOUT_MS = 20000;
const PORTS_FREE_TIMEOUT_MS = 10000;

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
  const backend = await isPortListening(BACKEND_PORT);
  const ui = await isPortListening(UI_PORT);
  if (backend || ui) {
    throw new Error(`ports are already in use: backend=${backend} ui=${ui}`);
  }
}

function removeIfExists(path) {
  try {
    fs.unlinkSync(path);
  } catch {
    // ignore missing
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForProcessExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return !isProcessAlive(pid);
}

async function waitForPortsFree(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isPortListening(BACKEND_PORT)) && !(await isPortListening(UI_PORT))) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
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

function pidOnPort(port) {
  return new Promise((resolve) => {
    execFile(
      'fuser',
      [`${port}/tcp`],
      { timeout: 5000, killSignal: 'SIGKILL' },
      (err, stdout) => {
        if (err) return resolve(null);
        const pids = stdout.trim().split(/\s+/).filter(Boolean).map(Number);
        resolve(pids[0] || null);
      },
    );
  });
}

async function killGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // ignore
    }
  }
}

async function main() {
  console.log('[start-all-teardown] verifying clean state');
  await ensurePortsFree();
  removeIfExists(LOG_PATH);
  removeIfExists(PID_PATH);

  console.log('[start-all-teardown] launching npm run start:all');
  const child = spawn('npm', ['run', 'start:all'], {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', fs.openSync(LOG_PATH, 'w'), fs.openSync(LOG_PATH, 'a')],
    env: {
      ...process.env,
      START_ALL_ALLOW_NON_TTY: '1',
    },
  });

  if (!child.pid) {
    throw new Error('failed to launch start:all');
  }

  fs.writeFileSync(PID_PATH, String(child.pid));

  try {
    const health = await waitForHealth(`http://localhost:${UI_PORT}/api/health`, HEALTH_TIMEOUT_MS);
    console.log('[start-all-teardown] UI is ready:', JSON.stringify(health));
  } catch (err) {
    throw new Error(`stack did not become healthy: ${err.message}`);
  }

  const backendPid = await pidOnPort(BACKEND_PORT);
  if (!backendPid) {
    throw new Error(`could not find backend listener on port ${BACKEND_PORT}`);
  }

  console.log(`[start-all-teardown] killing backend ${backendPid} to simulate a crash`);
  try {
    process.kill(backendPid, 'SIGKILL');
  } catch (err) {
    throw new Error(`failed to kill backend: ${err.message}`);
  }

  console.log('[start-all-teardown] waiting for launcher to exit');
  const exited = await waitForProcessExit(child.pid, EXIT_TIMEOUT_MS);
  if (!exited) {
    await killGroup(child.pid, 'SIGKILL');
    throw new Error(`launcher did not exit within ${EXIT_TIMEOUT_MS}ms after backend was killed`);
  }

  console.log('[start-all-teardown] waiting for ports to clear');
  const portsFree = await waitForPortsFree(PORTS_FREE_TIMEOUT_MS);
  if (!portsFree) {
    throw new Error(`ports ${UI_PORT} and/or ${BACKEND_PORT} are still listening after launcher exited`);
  }

  removeIfExists(LOG_PATH);
  removeIfExists(PID_PATH);

  console.log('[start-all-teardown] PASS: backend crash cleaned up both services');
}

main().catch((err) => {
  console.error('[start-all-teardown] FAIL:', err.message);
  try {
    const pid = fs.existsSync(PID_PATH)
      ? Number(fs.readFileSync(PID_PATH, 'utf8').trim())
      : 0;
    if (pid) {
      killGroup(pid, 'SIGKILL');
    }
  } catch {
    // ignore
  }
  try {
    execFile('fuser', ['-k', `${UI_PORT}/tcp`], () => {});
    execFile('fuser', ['-k', `${BACKEND_PORT}/tcp`], () => {});
  } catch {
    // ignore
  }
  removeIfExists(LOG_PATH);
  removeIfExists(PID_PATH);
  process.exit(1);
});
