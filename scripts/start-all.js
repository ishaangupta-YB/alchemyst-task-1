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

const BACKEND_PORT = 4747;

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

waitForPort(BACKEND_PORT)
  .then(() => {
    console.log(`[start:all] backend is listening on port ${BACKEND_PORT}`);
    const frontend = start('frontend', 'npm', ['run', 'start'], {
      cwd: process.cwd(),
    });

    const shutdown = (signal) => {
      console.log(`\n[start:all] received ${signal}, shutting down...`);
      backend.kill(signal);
      frontend.kill(signal);
    };

    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));

    frontend.on('exit', (code) => {
      backend.kill('SIGTERM');
      process.exit(code ?? 0);
    });

    backend.on('exit', (code) => {
      if (code !== 0 && code !== null) {
        console.error(`[start:all] backend exited unexpectedly with code ${code}`);
        frontend.kill('SIGTERM');
      }
    });
  })
  .catch((err) => {
    console.error('[start:all]', err.message);
    backend.kill('SIGTERM');
    process.exit(1);
  });
