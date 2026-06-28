// @ts-check
/**
 * Regression test for the stuck `setsid bash -c 'npm run start:all ...' &` run.
 *
 * The previous run got stuck after it used `setsid` to launch the stack in the
 * background and left `/tmp/startall.pid` + `/tmp/startall.log` behind. This
 * test deliberately seeds those legacy artifacts along with a fake long-running
 * "stuck" process and verifies that `npm run start:all:bg` discovers, kills,
 * and removes them before starting the real daemon.
 */
const { spawn, execFileSync, execSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const http = require('http');
const { BACKEND_PORT, UI_PORT } = require('./port-config');

const ROOT = process.cwd();
const LEGACY_PID_PATH = '/tmp/startall.pid';
const LEGACY_LOG_PATH = '/tmp/startall.log';
const PID_PATH = process.env.START_ALL_PID || '/tmp/agent-console-start-all.pid';
const LOG_PATH = process.env.START_ALL_LOG || '/tmp/agent-console-start-all.log';
const UI_HEALTH_URL = `http://${process.env.HOST || 'localhost'}:${UI_PORT}/api/health`;
const STARTUP_TIMEOUT_MS = 180_000;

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
        reject(new Error(`timed out waiting for ${url}`));
        return;
      }
      setTimeout(check, 500);
    };
    check();
  });
}

function startDaemon() {
  return new Promise((resolve, reject) => {
    const child = spawn('npm', ['run', 'start:all:bg'], {
      cwd: ROOT,
      stdio: 'inherit',
    });
    const timer = setTimeout(() => {
      child.kill('SIGINT');
      reject(new Error('start:all:bg did not become ready'));
    }, STARTUP_TIMEOUT_MS);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`start:all:bg exited with code ${code}`));
    });
  });
}

function stopDaemon() {
  try {
    execFileSync('npm', ['run', 'stop:all:bg'], { cwd: ROOT, stdio: 'inherit' });
  } catch {
    // stop script already reports failures; fall through to checks
  }
}

async function waitForPortsFree(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isPortListening(BACKEND_PORT)) && !(await isPortListening(UI_PORT))) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

function removeIfExists(path) {
  try {
    fs.unlinkSync(path);
  } catch {
    // ignore missing
  }
}

async function main() {
  console.log('[stuck-recovery] verifying clean state');
  await ensurePortsFree();

  // Ensure no legacy files from a previous run.
  removeIfExists(LEGACY_PID_PATH);
  removeIfExists(LEGACY_LOG_PATH);
  removeIfExists(PID_PATH);
  removeIfExists(LOG_PATH);

  // Seed the exact legacy state that caused the previous run to get stuck:
  // a long-running process and the legacy pid/log files it left behind.
  console.log('[stuck-recovery] seeding legacy stuck artifacts');
  const fakeDaemon = execSync('setsid sleep 3600 > /dev/null 2>&1 & echo $!', {
    cwd: ROOT,
    shell: 'bash',
    encoding: 'utf8',
  })
    .trim();
  const fakePid = Number(fakeDaemon);
  if (!fakePid) {
    throw new Error(`could not create fake stuck process; got ${fakeDaemon}`);
  }
  fs.writeFileSync(LEGACY_PID_PATH, String(fakePid));
  fs.writeFileSync(LEGACY_LOG_PATH, 'legacy stuck run log\n');

  try {
    console.log(`[stuck-recovery] fake stuck process ${fakePid} seeded with legacy files`);

    console.log('[stuck-recovery] launching start:all:bg (should clean legacy state)');
    await startDaemon();

    console.log('[stuck-recovery] verifying new daemon is healthy');
    await waitForHealth(UI_HEALTH_URL, STARTUP_TIMEOUT_MS);

    if (fs.existsSync(LEGACY_PID_PATH)) {
      throw new Error(`legacy pidfile was not removed: ${LEGACY_PID_PATH}`);
    }
    if (fs.existsSync(LEGACY_LOG_PATH)) {
      throw new Error(`legacy logfile was not removed: ${LEGACY_LOG_PATH}`);
    }

    try {
      process.kill(fakePid, 0);
      throw new Error(`fake stuck process ${fakePid} is still alive`);
    } catch (err) {
      if (err.code !== 'ESRCH') throw err;
      // process is gone; expected
    }

    console.log('[stuck-recovery] legacy state cleaned correctly');
  } finally {
    console.log('[stuck-recovery] stopping new daemon');
    stopDaemon();
    removeIfExists(LEGACY_PID_PATH);
    removeIfExists(LEGACY_LOG_PATH);
  }

  if (fs.existsSync(PID_PATH)) {
    throw new Error(`new pidfile was not removed: ${PID_PATH}`);
  }

  if (!(await waitForPortsFree())) {
    throw new Error(`ports ${UI_PORT} and/or ${BACKEND_PORT} are still in use after cleanup`);
  }

  console.log('[stuck-recovery] PASS');
}

main().catch((err) => {
  console.error('[stuck-recovery] FAIL:', err.message);
  // Best-effort cleanup on failure so we do not leave processes behind.
  try {
    execFileSync('npm', ['run', 'stop:all:bg'], { cwd: ROOT, stdio: 'inherit' });
  } catch {
    // ignore
  }
  removeIfExists(LEGACY_PID_PATH);
  removeIfExists(LEGACY_LOG_PATH);
  process.exit(1);
});
