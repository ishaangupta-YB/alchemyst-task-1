// @ts-check
/**
 * Single-command launcher for local development / SSH-tunnel use.
 *
 * Starts the mock agent backend, waits for it to be reachable, then starts the
 * Next.js console. Both services run in the foreground with their normal
 * output, and Ctrl+C stops them together.
 */
const { spawn } = require('child_process');
const net = require('net');
const http = require('http');

const BACKEND_PORT = 4747;
const UI_PORT = process.env.PORT || '3000';
const UI_HOST = process.env.HOST || '127.0.0.1';
const UI_HEALTH_URL = `http://${UI_HOST}:${UI_PORT}/api/health`;

function waitForPort(port, timeoutMs = 30000) {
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
        } else {
          setTimeout(tryConnect, 300);
        }
      });
      socket.once('timeout', () => {
        socket.destroy();
        if (Date.now() - start > timeoutMs) {
          reject(new Error(`Timed out waiting for port ${port}`));
        } else {
          setTimeout(tryConnect, 300);
        }
      });
      socket.connect(port, '127.0.0.1');
    };
    tryConnect();
  });
}

function waitForHealth(url, timeoutMs = 120000) {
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
                // ignore malformed body and retry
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

function start(name, command, args, options) {
  const child = spawn(command, args, {
    stdio: 'inherit',
    ...options,
  });
  child.on('error', (err) => {
    console.error(`[${name}] failed to start:`, err.message);
    process.exit(1);
  });
  return child;
}

const backend = start('backend', 'npm', ['run', 'start:backend'], {
  cwd: process.cwd(),
});

/** @type {import('child_process').ChildProcess | undefined} */
let frontend;
let shuttingDown = false;

const shutdown = (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[start:all] received ${signal}, shutting down...`);
  backend.kill(signal);
  if (frontend) {
    frontend.kill(signal);
  }
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

backend.on('exit', (code) => {
  if (code !== 0 && code !== null && !shuttingDown) {
    console.error(`[start:all] backend exited unexpectedly with code ${code}`);
    if (frontend) {
      frontend.kill('SIGTERM');
    }
  }
});

waitForPort(BACKEND_PORT)
  .then(() => {
    console.log(`[start:all] backend is listening on port ${BACKEND_PORT}`);
    frontend = start('frontend', 'npm', ['run', 'start'], {
      cwd: process.cwd(),
    });

    frontend.on('exit', (code) => {
      backend.kill('SIGTERM');
      process.exit(code ?? 0);
    });

    return waitForPort(UI_PORT, 120000)
      .then(() => waitForHealth(UI_HEALTH_URL))
      .then((health) => {
        const displayHost = UI_HOST === '0.0.0.0' || UI_HOST === '::' ? 'localhost' : UI_HOST;
        console.log(
          `[start:all] UI is ready → open http://${displayHost}:${UI_PORT}/ (build ${health.buildId?.slice(0, 7) ?? 'unknown'})`,
        );
      });
  })
  .catch((err) => {
    console.error('[start:all]', err.message);
    backend.kill('SIGTERM');
    if (frontend) {
      frontend.kill('SIGTERM');
    }
    process.exit(1);
  });
