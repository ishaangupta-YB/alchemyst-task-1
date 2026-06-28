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
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');

const ROOT = process.cwd();
const UI_HOST = process.env.HOST || '127.0.0.1';
const UI_PORT = process.env.PORT || '3000';
const LOG_PATH = process.env.START_ALL_LOG || '/tmp/agent-console-start-all.log';
const PID_PATH = process.env.START_ALL_PID || '/tmp/agent-console-start-all.pid';
const STARTUP_TIMEOUT_MS = Number(process.env.START_ALL_TIMEOUT_MS || '180000');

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
      const b = await isPortListening(4747);
      const u = await isPortListening(3000);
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

async function main() {
  fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
  const out = fs.openSync(LOG_PATH, 'w');

  const child = spawn('npm', ['run', 'start:all'], {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', out, out],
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

  const healthUrl = `http://${UI_HOST}:${UI_PORT}/api/health`;
  try {
    const health = await waitForHealth(healthUrl, STARTUP_TIMEOUT_MS);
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
