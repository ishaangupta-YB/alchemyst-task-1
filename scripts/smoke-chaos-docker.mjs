// @ts-check
/**
 * Docker chaos-mode regression test.
 *
 * Builds the agent-server Docker image, runs it in chaos mode, and drives it
 * with the same controller-style client used by the local chaos integration
 * test. The test fails if the server logs any protocol violations.
 *
 * This verifies that the chaos-mode fixes work in the containerised build and
 * not only against the local Node server.
 */
import { spawn } from 'child_process';
import net from 'net';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const IMAGE_TAG = process.env.AGENT_SERVER_DOCKER_IMAGE || 'agent-server';
const CONTAINER_NAME = process.env.AGENT_SERVER_DOCKER_CONTAINER || 'agent-chaos-test';
const HOST_PORT = parseInt(process.env.AGENT_SERVER_DOCKER_PORT || '4750', 10);
const HEALTH_URL = `http://127.0.0.1:${HOST_PORT}/health`;

const STARTUP_TIMEOUT_MS = 120_000;
const SHUTDOWN_TIMEOUT_MS = 15_000;
const CHAOS_TRIALS = parseInt(process.env.AGENT_SERVER_DOCKER_TRIALS || '3', 10);
const CHAOS_TRIAL_MS = parseInt(process.env.AGENT_SERVER_DOCKER_TRIAL_MS || '8000', 10);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

async function assertPortFree() {
  if (await isPortListening(HOST_PORT)) {
    throw new Error(`Port ${HOST_PORT} is already in use`);
  }
}

async function waitForHealth(url, timeoutMs = 120_000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      http
        .get(url, { timeout: 2000 }, (res) => {
          let body = '';
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () => {
            if (res.statusCode === 200) {
              try {
                const data = JSON.parse(body);
                if (data.status === 'ok') {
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
        reject(new Error(`Timed out waiting for ${url}`));
        return;
      }
      setTimeout(check, 200);
    };
    check();
  });
}

function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const { capture = false, stream = false } = options;
    const stdio = capture || stream ? 'pipe' : 'inherit';
    const child = spawn(command, args, {
      cwd: ROOT,
      stdio,
    });

    let stdout = '';
    let stderr = '';

    if (child.stdout) {
      child.stdout.on('data', (data) => {
        stdout += data.toString();
        if (stream) process.stdout.write(data);
      });
    }
    if (child.stderr) {
      child.stderr.on('data', (data) => {
        stderr += data.toString();
        if (stream) process.stderr.write(data);
      });
    }

    child.on('exit', (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`Command "${command} ${args.join(' ')}" exited with code ${code}`));
      }
    });

    child.on('error', reject);
  });
}

async function cleanupContainer() {
  try {
    await runCommand('docker', ['stop', '-t', '2', CONTAINER_NAME], { capture: true });
  } catch {
    try {
      await runCommand('docker', ['rm', '-f', CONTAINER_NAME], { capture: true });
    } catch {
      // best effort
    }
  }
}

async function runChaosTest() {
  const env = {
    ...process.env,
    AGENT_SERVER_CHAOS_EXTERNAL: 'true',
    AGENT_SERVER_CHAOS_PORT: String(HOST_PORT),
    AGENT_SERVER_CHAOS_TRIALS: String(CHAOS_TRIALS),
    AGENT_SERVER_CHAOS_TRIAL_MS: String(CHAOS_TRIAL_MS),
    AGENT_SERVER_HEARTBEAT_INTERVAL_MS: process.env.AGENT_SERVER_HEARTBEAT_INTERVAL_MS || '3000',
    AGENT_SERVER_PONG_TIMEOUT_MS: process.env.AGENT_SERVER_PONG_TIMEOUT_MS || '2000',
    AGENT_SERVER_TOKEN_DELAY_MS: process.env.AGENT_SERVER_TOKEN_DELAY_MS || '10',
    AGENT_SERVER_TOOL_EXEC_DELAY_MS: process.env.AGENT_SERVER_TOOL_EXEC_DELAY_MS || '100',
    AGENT_SERVER_TOOL_RESUME_DELAY_MS: process.env.AGENT_SERVER_TOOL_RESUME_DELAY_MS || '50',
  };

  return new Promise((resolve, reject) => {
    const child = spawn('node', ['agent-server/chaos-test.mjs'], {
      cwd: ROOT,
      stdio: 'pipe',
      env,
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data) => {
      stdout += data.toString();
      process.stdout.write(data);
    });
    child.stderr.on('data', (data) => {
      stderr += data.toString();
      process.stderr.write(data);
    });

    child.on('exit', (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`Docker chaos test exited with code ${code}`));
      }
    });

    child.on('error', reject);
  });
}

async function main() {
  console.log('[smoke-chaos-docker] verifying ports are free');
  await assertPortFree();

  let containerId = '';
  let chaosPassed = false;

  const cleanup = async () => {
    if (containerId) {
      console.log('[smoke-chaos-docker] stopping container');
      await cleanupContainer();
    }
  };

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  try {
    console.log(`[smoke-chaos-docker] building Docker image ${IMAGE_TAG}`);
    await runCommand('docker', ['build', '-t', IMAGE_TAG, 'agent-server'], { stream: true });

    console.log(`[smoke-chaos-docker] starting container on port ${HOST_PORT}`);
    const { stdout } = await runCommand(
      'docker',
      [
        'run',
        '-d',
        '--rm',
        '--name',
        CONTAINER_NAME,
        '-p',
        `${HOST_PORT}:4747`,
        IMAGE_TAG,
        '--mode',
        'chaos',
      ],
      { capture: true },
    );
    containerId = stdout.trim();
    console.log(`[smoke-chaos-docker] container ${containerId.slice(0, 12)} running`);

    await waitForHealth(HEALTH_URL, STARTUP_TIMEOUT_MS);
    console.log('[smoke-chaos-docker] container health check passed');

    await runChaosTest();
    chaosPassed = true;
  } finally {
    await cleanup();
  }

  await sleep(200);
  if (await isPortListening(HOST_PORT)) {
    throw new Error(`Port ${HOST_PORT} is still listening after container shutdown`);
  }

  if (chaosPassed) {
    console.log('[smoke-chaos-docker] PASS');
    process.exit(0);
  }
}

main().catch((err) => {
  console.error('[smoke-chaos-docker] FAIL:', err.message);
  process.exit(1);
});
