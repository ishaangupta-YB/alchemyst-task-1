// @ts-check
/**
 * Regression test for the stuck `setsid bash -c 'npm run start:all ...' &` run.
 *
 * Iteration 28 added a non-TTY guard to the foreground `npm run start:all`
 * launcher so the exact invocation that caused the previous run to hang now
 * exits immediately with a helpful message. This test reproduces that invocation
 * and verifies the guard rejects it before any services start.
 */
const { execSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const { BACKEND_PORT, UI_PORT } = require('./port-config');

const ROOT = process.cwd();
const LOG_PATH = '/tmp/startall-guard-test.log';
const PID_PATH = '/tmp/startall-guard-test.pid';
const GUARD_TIMEOUT_MS = 5000;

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

async function waitForPortsFree(timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isPortListening(BACKEND_PORT)) && !(await isPortListening(UI_PORT))) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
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
  console.log('[setsid-guard] verifying clean state');
  await ensurePortsFree();
  removeIfExists(LOG_PATH);
  removeIfExists(PID_PATH);

  // Reproduce the exact invocation that hung the previous run.
  console.log('[setsid-guard] launching the stuck-run invocation');
  execSync(
    `setsid bash -c 'npm run start:all > "${LOG_PATH}" 2>&1' & echo $! > "${PID_PATH}"`,
    {
      cwd: ROOT,
      shell: 'bash',
      env: process.env,
      stdio: 'ignore',
    },
  );

  let pid;
  try {
    pid = Number(fs.readFileSync(PID_PATH, 'utf8').trim());
  } catch (err) {
    throw new Error(`could not read pidfile: ${err.message}`);
  }
  if (!pid) {
    throw new Error('setsid launcher did not write a pid');
  }

  console.log(`[setsid-guard] launcher pid ${pid}; waiting for guard to reject it`);
  const exited = await waitForProcessExit(pid, GUARD_TIMEOUT_MS);

  if (!exited) {
    console.error(`[setsid-guard] launcher ${pid} is still alive; killing it`);
    await killGroup(pid, 'SIGTERM');
    await new Promise((r) => setTimeout(r, 1000));
    await killGroup(pid, 'SIGKILL');
    throw new Error(
      `setsid launcher ${pid} did not exit within ${GUARD_TIMEOUT_MS}ms; ` +
        'the TTY guard failed to block the stuck invocation',
    );
  }

  if (!(await waitForPortsFree())) {
    // The guard should have prevented any services from starting, but if
    // something leaked, clean it up before failing.
    try {
      execSync('npm run stop:all:bg', { cwd: ROOT, stdio: 'inherit' });
    } catch {
      // ignore cleanup failures
    }
    throw new Error(`ports ${UI_PORT} and/or ${BACKEND_PORT} are listening after the setsid launcher exited`);
  }

  const log = fs.readFileSync(LOG_PATH, 'utf8');
  if (!log.includes('This is a foreground launcher')) {
    throw new Error('guard message not found in launcher log');
  }

  removeIfExists(LOG_PATH);
  removeIfExists(PID_PATH);

  console.log('[setsid-guard] PASS: stuck invocation was rejected immediately');
}

main().catch((err) => {
  console.error('[setsid-guard] FAIL:', err.message);
  try {
    const pid = fs.existsSync(PID_PATH)
      ? Number(fs.readFileSync(PID_PATH, 'utf8').trim())
      : 0;
    if (pid) {
      process.kill(-pid, 'SIGKILL');
      process.kill(pid, 'SIGKILL');
    }
  } catch {
    // ignore
  }
  removeIfExists(LOG_PATH);
  removeIfExists(PID_PATH);
  process.exit(1);
});
