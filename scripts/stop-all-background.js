// @ts-check
/**
 * Stop the detached `npm run start:all` daemon started by
 * `npm run start:all:bg`.
 */
const fs = require('fs');
const net = require('net');

const PID_PATH = process.env.START_ALL_PID || '/tmp/agent-console-start-all.pid';
const SHUTDOWN_TIMEOUT_MS = Number(process.env.STOP_ALL_TIMEOUT_MS || '15000');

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
    const backend = await isPortListening(4747);
    const ui = await isPortListening(3000);
    if (!backend && !ui) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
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

  console.log('[stop:all:bg] waiting for ports 3000 and 4747 to close');
  const clean = await waitForPortsFree(SHUTDOWN_TIMEOUT_MS);

  if (pid && !clean) {
    console.log(`[stop:all:bg] escalating to SIGKILL for process group ${pid}`);
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // ignore
    }
    await waitForPortsFree(5000);
  }

  try {
    fs.unlinkSync(PID_PATH);
  } catch {
    // ignore missing pid file
  }

  if (!(await isPortListening(3000)) && !(await isPortListening(4747))) {
    console.log('[stop:all:bg] shutdown complete');
    process.exit(0);
  } else {
    console.error('[stop:all:bg] warning: ports 3000 and/or 4747 are still in use');
    process.exit(1);
  }
}

main();
