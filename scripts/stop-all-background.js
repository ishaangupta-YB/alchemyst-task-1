// @ts-check
/**
 * Stop the detached `npm run start:all` daemon started by
 * `npm run start:all:bg`.
 */
const { execFile } = require('child_process');
const fs = require('fs');
const net = require('net');

const {
  BACKEND_PORT,
  UI_PORT,
  AGENT_SERVER_INTEGRATION_PORT,
} = require('./port-config');

const PID_PATH = process.env.START_ALL_PID || '/tmp/agent-console-start-all.pid';
const SHUTDOWN_TIMEOUT_MS = Number(process.env.STOP_ALL_TIMEOUT_MS || '15000');

// Legacy paths used by the stuck `setsid bash -c 'npm run start:all ...' &` run.
const LEGACY_PID_PATH = '/tmp/startall.pid';
const LEGACY_LOG_PATH = '/tmp/startall.log';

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

async function waitForPortsFree(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const backend = await isPortListening(BACKEND_PORT);
    const ui = await isPortListening(UI_PORT);
    const integration = await isPortListening(AGENT_SERVER_INTEGRATION_PORT);
    if (!backend && !ui && !integration) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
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

async function cleanupPortsByFuser(timeoutMs = 10000) {
  const occupied = [];
  for (const port of [BACKEND_PORT, UI_PORT, AGENT_SERVER_INTEGRATION_PORT]) {
    if (await isPortListening(port)) occupied.push(port);
  }
  if (occupied.length === 0) return true;

  console.log(`[stop:all:bg] cleaning listeners on ports ${occupied.join(', ')}`);
  for (const port of occupied) {
    await killListenersOnPort(port, 'SIGTERM');
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const stillOccupied = [];
    for (const port of occupied) {
      if (await isPortListening(port)) stillOccupied.push(port);
    }
    if (stillOccupied.length === 0) return true;
    await new Promise((r) => setTimeout(r, 300));
  }

  const stillOccupied = [];
  for (const port of occupied) {
    if (await isPortListening(port)) stillOccupied.push(port);
  }
  if (stillOccupied.length > 0) {
    console.log(`[stop:all:bg] escalating to SIGKILL on ports ${stillOccupied.join(', ')}`);
    for (const port of stillOccupied) {
      await killListenersOnPort(port, 'SIGKILL');
    }
    await new Promise((r) => setTimeout(r, 1000));
  }

  return (
    !(await isPortListening(BACKEND_PORT)) &&
    !(await isPortListening(UI_PORT)) &&
    !(await isPortListening(AGENT_SERVER_INTEGRATION_PORT))
  );
}

async function main() {
  let pid;
  try {
    pid = Number(fs.readFileSync(PID_PATH, 'utf8').trim());
  } catch {
    pid = undefined;
  }

  if (pid) {
    console.log(`[stop:all:bg] sending SIGINT to daemon process group ${pid}`);
    try {
      process.kill(-pid, 'SIGINT');
    } catch (err) {
      console.log(`[stop:all:bg] could not signal group ${pid}: ${err.message}`);
    }
  } else {
    console.log('[stop:all:bg] no pid file found; will wait for ports to clear');
  }

  console.log(`[stop:all:bg] waiting for ports ${UI_PORT}, ${BACKEND_PORT}, and ${AGENT_SERVER_INTEGRATION_PORT} to close`);
  let clean = await waitForPortsFree(SHUTDOWN_TIMEOUT_MS);

  if (pid && !clean) {
    console.log(`[stop:all:bg] escalating to SIGKILL for process group ${pid}`);
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // ignore
    }
    clean = await waitForPortsFree(5000);
  }

  if (!clean) {
    clean = await cleanupPortsByFuser();
  }

  try {
    fs.unlinkSync(PID_PATH);
  } catch {
    // ignore missing pid file
  }

  for (const legacyPath of [LEGACY_PID_PATH, LEGACY_LOG_PATH]) {
    try {
      fs.unlinkSync(legacyPath);
    } catch {
      // ignore missing legacy files
    }
  }

  if (clean) {
    console.log('[stop:all:bg] shutdown complete');
    process.exit(0);
  } else {
    console.error(`[stop:all:bg] warning: ports ${UI_PORT}, ${BACKEND_PORT}, and/or ${AGENT_SERVER_INTEGRATION_PORT} are still in use`);
    process.exit(1);
  }
}

main();
