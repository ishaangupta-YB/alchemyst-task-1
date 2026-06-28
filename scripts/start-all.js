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
const {
  BACKEND_PORT,
  UI_PORT,
  AGENT_WS_URL,
  AGENT_HEALTH_URL,
} = require('./port-config');

const UI_HOST = process.env.HOST || 'localhost';
const UI_HEALTH_URL = `http://${UI_HOST}:${UI_PORT}/api/health`;

// The previous stuck iteration ran `setsid bash -c 'npm run start:all ...'`
// without a TTY, which caused the orchestrator to hang while waiting for the
// foreground launcher to exit. The foreground launcher must either be run
// interactively or explicitly opted in via START_ALL_ALLOW_NON_TTY.
if (
  !process.stdin.isTTY &&
  !process.stdout.isTTY &&
  !process.stderr.isTTY &&
  process.env.START_ALL_ALLOW_NON_TTY !== '1'
) {
  console.error(
    '[start:all] This is a foreground launcher. Run it in a terminal so Ctrl+C can stop it.',
  );
  console.error(
    '[start:all] Do not background it with setsid, nohup, or shell redirects (> log 2>&1 &).',
  );
  console.error(
    '[start:all] For background / headless operation, use: npm run start:all:bg',
  );
  console.error(
    '[start:all] To run without a TTY anyway, set START_ALL_ALLOW_NON_TTY=1.',
  );
  process.exit(1);
}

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
  // Run each child in its own process group so we can signal the whole subtree
  // (npm wrapper -> node script -> actual server) without killing ourselves.
  const child = spawn(command, args, {
    stdio: 'inherit',
    detached: true,
    ...options,
  });
  child.on('error', (err) => {
    console.error(`[${name}] failed to start:`, err.message);
    finalizeShutdown(1);
  });
  return child;
}

const backend = start('backend', 'npm', ['run', 'start:backend', '--', '--port', String(BACKEND_PORT)], {
  cwd: process.cwd(),
});

/** @type {import('child_process').ChildProcess | undefined} */
let frontend;
let shuttingDown = false;

/**
 * Stop both children and exit with the requested code. This waits for the
 * children to actually terminate so we don't orphan the backend if the
 * frontend exits first (or vice versa). A 10s grace period is enforced before
 * escalating to SIGKILL.
 */
function finalizeShutdown(exitCode) {
  if (shuttingDown) return;
  shuttingDown = true;

  try {
    process.kill(-backend.pid, 'SIGTERM');
  } catch {
    // ignore
  }
  if (frontend) {
    try {
      process.kill(-frontend.pid, 'SIGTERM');
    } catch {
      // ignore
    }
  }

  let remaining = 2;
  if (!backend.pid || backend.exitCode !== null || backend.signalCode !== null) remaining--;
  if (!frontend || !frontend.pid || frontend.exitCode !== null || frontend.signalCode !== null) remaining--;

  if (remaining <= 0) {
    process.exit(exitCode);
  }

  const timer = setTimeout(() => {
    try {
      process.kill(-backend.pid, 'SIGKILL');
    } catch {}
    try {
      if (frontend) process.kill(-frontend.pid, 'SIGKILL');
    } catch {}
    process.exit(exitCode);
  }, 10000);

  const maybeExit = () => {
    remaining--;
    if (remaining <= 0) {
      clearTimeout(timer);
      process.exit(exitCode);
    }
  };

  backend.once('exit', maybeExit);
  if (frontend) frontend.once('exit', maybeExit);
}

process.on('SIGINT', () => finalizeShutdown(130));
process.on('SIGTERM', () => finalizeShutdown(143));

backend.on('exit', (code, signal) => {
  if (shuttingDown) return;
  if (code !== 0 && code !== null) {
    console.error(`[start:all] backend exited unexpectedly with code ${code}`);
    finalizeShutdown(code);
  } else if (signal) {
    console.error(`[start:all] backend killed by signal ${signal}`);
    finalizeShutdown(1);
  }
});

waitForPort(BACKEND_PORT)
  .then(() => {
    console.log(`[start:all] backend is listening on port ${BACKEND_PORT}`);
    frontend = start('frontend', 'npm', ['run', 'start'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PORT: String(UI_PORT),
        AGENT_WS_URL,
        AGENT_HEALTH_URL,
      },
    });

    frontend.on('exit', (code, signal) => {
      if (shuttingDown) return;
      console.log(`[start:all] frontend exited (${code ?? signal}), stopping backend...`);
      finalizeShutdown(code ?? (signal ? 1 : 0));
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
    finalizeShutdown(1);
  });
