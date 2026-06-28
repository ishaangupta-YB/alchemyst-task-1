// @ts-check
/**
 * Daemon wrapper for `npm run start:all`.
 *
 * Starts the full stack (agent backend + Next.js UI) as a detached background
 * process, writes the launcher PID to a pidfile, and exits immediately. This
 * avoids the fragile `setsid bash -c '...' &` pattern that caused the previous
 * iteration to hang while still making the stack easy to run over an SSH tunnel
 * on EC2.
 */
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');

const { BACKEND_PORT, UI_PORT } = require('./port-config');

const ROOT = process.cwd();
const UI_HOST = process.env.HOST || 'localhost';
const LOG_PATH = process.env.START_ALL_LOG || '/tmp/agent-console-start-all.log';
const PID_PATH = process.env.START_ALL_PID || '/tmp/agent-console-start-all.pid';
const STARTUP_TIMEOUT_MS = Number(process.env.START_ALL_TIMEOUT_MS || '180000');

// Legacy paths used by the stuck `setsid bash -c 'npm run start:all ...' &` run.
const LEGACY_PID_PATH = '/tmp/startall.pid';
const LEGACY_LOG_PATH = '/tmp/startall.log';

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

async function stopDaemon(pid) {
  return new Promise((resolve) => {
    try {
      process.kill(-pid, 'SIGINT');
    } catch {
      // ignore
    }
    const deadline = Date.now() + 10000;
    const poll = async () => {
    const b = await isPortListening(BACKEND_PORT);
    const u = await isPortListening(UI_PORT);
      if (!b && !u) {
        resolve();
        return;
      }
      if (Date.now() > deadline) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // best effort
        }
        resolve();
        return;
      }
      setTimeout(poll, 300);
    };
    poll();
  });
}

function isPortListening(port) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(1000);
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

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function cleanupLegacyStuckDaemon() {
  let legacyPid;
  try {
    legacyPid = Number(fs.readFileSync(LEGACY_PID_PATH, 'utf8').trim());
  } catch {
    legacyPid = undefined;
  }

  if (legacyPid && isProcessAlive(legacyPid)) {
    console.log(
      `[start:all:bg] cleaning up legacy stuck daemon ${legacyPid} from ${LEGACY_PID_PATH}`,
    );
    try {
      process.kill(-legacyPid, 'SIGTERM');
      await new Promise((r) => setTimeout(r, 1000));
    } catch {
      // ignore
    }
    try {
      process.kill(-legacyPid, 'SIGKILL');
    } catch {
      // ignore
    }
  }

  for (const path of [LEGACY_PID_PATH, LEGACY_LOG_PATH]) {
    try {
      fs.unlinkSync(path);
    } catch {
      // ignore missing files
    }
  }
}

function killListenersOnPort(port, signal = 'SIGTERM') {
  return new Promise((resolve) => {
    const flag = signal === 'SIGKILL' ? '-KILL' : '-TERM';
    execFile(
      'fuser',
      ['-k', flag, `${port}/tcp`],
      { timeout: 10000, killSignal: 'SIGKILL' },
      () => resolve(),
    );
  });
}

async function ensurePortsFree(timeoutMs = 15000) {
  const occupied = [];
  for (const port of [BACKEND_PORT, UI_PORT]) {
    if (await isPortListening(port)) occupied.push(port);
  }
  if (occupied.length === 0) return;

  console.log(`[start:all:bg] cleaning stale listeners on ports ${occupied.join(', ')}`);
  for (const port of occupied) {
    await killListenersOnPort(port, 'SIGTERM');
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const stillOccupied = [];
    for (const port of occupied) {
      if (await isPortListening(port)) stillOccupied.push(port);
    }
    if (stillOccupied.length === 0) return;
    await new Promise((r) => setTimeout(r, 300));
  }

  const stillOccupied = [];
  for (const port of occupied) {
    if (await isPortListening(port)) stillOccupied.push(port);
  }
  if (stillOccupied.length > 0) {
    console.log(`[start:all:bg] escalating to SIGKILL on ports ${stillOccupied.join(', ')}`);
    for (const port of stillOccupied) {
      await killListenersOnPort(port, 'SIGKILL');
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function main() {
  let existingPid;
  try {
    existingPid = Number(fs.readFileSync(PID_PATH, 'utf8').trim());
  } catch {
    existingPid = undefined;
  }

  if (existingPid && isProcessAlive(existingPid)) {
    console.log(`[start:all:bg] stopping existing daemon ${existingPid}`);
    await stopDaemon(existingPid);
    try {
      fs.unlinkSync(PID_PATH);
    } catch {
      // ignore
    }
  }

  await cleanupLegacyStuckDaemon();

  await ensurePortsFree();

  fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
  const out = fs.openSync(LOG_PATH, 'w');

  const child = spawn('npm', ['run', 'start:all'], {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', out, out],
    env: {
      ...process.env,
      START_ALL_ALLOW_NON_TTY: '1',
      PORT: String(UI_PORT),
      AGENT_SERVER_PORT: String(BACKEND_PORT),
    },
  });

  if (!child.pid) {
    console.error('[start:all:bg] failed to start daemon');
    process.exit(1);
  }

  child.on('error', async (err) => {
    console.error('[start:all:bg] daemon process error:', err.message);
    await stopDaemon(child.pid);
    try {
      fs.unlinkSync(PID_PATH);
    } catch {
      // ignore
    }
    process.exit(1);
  });

  child.unref();
  fs.writeFileSync(PID_PATH, String(child.pid));

  // If the launcher is interrupted while waiting for the daemon to become
  // healthy, stop the partially-started child so it doesn't leak.
  let startupInterrupted = false;
  const interruptHandler = async () => {
    if (startupInterrupted) return;
    startupInterrupted = true;
    console.error('\n[start:all:bg] interrupted during startup; stopping daemon...');
    if (child.pid) {
      await stopDaemon(child.pid);
    }
    try {
      fs.unlinkSync(PID_PATH);
    } catch {
      // ignore
    }
    process.exit(130);
  };
  process.once('SIGINT', interruptHandler);
  process.once('SIGTERM', interruptHandler);

  const healthUrl = `http://${UI_HOST}:${UI_PORT}/api/health`;
  try {
    const health = await waitForHealth(healthUrl, STARTUP_TIMEOUT_MS);
    // Once the daemon is healthy, the launcher exits normally and the detached
    // child is left running. Remove the signal handlers so they don't stop the
    // daemon when this short-lived parent exits.
    process.off('SIGINT', interruptHandler);
    process.off('SIGTERM', interruptHandler);
    console.log(`[start:all:bg] daemon pid ${child.pid} is ready`);
    console.log(`[start:all:bg] UI  → http://${UI_HOST}:${UI_PORT}/`);
    console.log(`[start:all:bg] log → ${LOG_PATH}`);
    console.log(`[start:all:bg] stop → npm run stop:all:bg`);
    console.log(`[start:all:bg] health → ${JSON.stringify(health)}`);
  } catch (err) {
    console.error('[start:all:bg] daemon did not become healthy:', err.message);
    await stopDaemon(child.pid);
    try {
      fs.unlinkSync(PID_PATH);
    } catch {
      // ignore
    }
    process.exit(1);
  }
}

main();
