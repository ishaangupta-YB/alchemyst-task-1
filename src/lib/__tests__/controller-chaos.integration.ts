/**
 * @jest-environment node
 *
 * Chaos-mode integration test for the real browser AgentController.
 *
 * This drives the actual controller code that runs in the UI against a real
 * agent-server backend running in chaos mode. It verifies that the controller
 * survives randomised delays, drops, duplicates, corrupt heartbeats and
 * reconnections without producing server protocol violations or controller-side
 * protocol errors, and that the rendered stream model ends in a consistent
 * state.
 */

import { spawn, ChildProcess } from 'child_process';
import http from 'http';
import net from 'net';
import path from 'path';
import WebSocket from 'ws';
import { AgentController, ControllerSnapshot } from '@/lib/controller';

// Make the browser WebSocket implementation available to the controller in Node.
(globalThis as typeof globalThis & { WebSocket: typeof WebSocket }).WebSocket = WebSocket;

function httpGet(url: string, timeoutMs = 2_000): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`HTTP request to ${url} timed out`));
    });
  });
}

function isPortListening(port: number, timeoutMs = 1_000): Promise<boolean> {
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

const ROOT = path.resolve(__dirname, '../../..');
const PORT = parseInt(process.env.AGENT_SERVER_CONTROLLER_CHAOS_PORT || '4746', 10);
const HEALTH_URL = `http://127.0.0.1:${PORT}/health`;
const LOG_URL = `http://127.0.0.1:${PORT}/log`;
const RESET_URL = `http://127.0.0.1:${PORT}/reset`;
const WS_URL = `ws://127.0.0.1:${PORT}/ws`;

const FAST_TIMING = {
  AGENT_SERVER_HEARTBEAT_INTERVAL_MS: '1500',
  AGENT_SERVER_PONG_TIMEOUT_MS: '1000',
  AGENT_SERVER_TOKEN_DELAY_MS: '5',
  AGENT_SERVER_TOOL_EXEC_DELAY_MS: '50',
  AGENT_SERVER_TOOL_RESUME_DELAY_MS: '20',
} as const;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHealth(timeoutMs = 30_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const { status } = await httpGet(HEALTH_URL, 1_000);
      if (status === 200) return;
    } catch {
      // not ready yet
    }
    await sleep(100);
  }
  throw new Error(`agent-server did not become ready on port ${PORT}`);
}

async function getLog(): Promise<Array<{ verdict?: string; type?: string; data?: unknown }>> {
  const { status, body } = await httpGet(LOG_URL);
  if (status !== 200) throw new Error(`Failed to fetch /log: ${status}`);
  return JSON.parse(body) as Array<{ verdict?: string; type?: string; data?: unknown }>;
}

async function resetLog(): Promise<void> {
  try {
    await httpGet(RESET_URL, 2_000);
  } catch {
    // best effort; tests should not fail because of a stale reset
  }
}

function startServer(): ChildProcess {
  const cwd = path.join(ROOT, 'agent-server');
  // eslint-disable-next-line no-console
  console.log(`[test] spawning ${process.execPath} agent-server/dist/index.js in ${cwd}`);
  const server = spawn(process.execPath, ['dist/index.js', '--port', String(PORT), '--mode', 'chaos'], {
    cwd,
    stdio: 'pipe',
    env: {
      ...process.env,
      ...FAST_TIMING,
    },
  });

  server.stdout?.on('data', (chunk: Buffer) => {
    process.stdout.write(`[server] ${chunk.toString()}`);
  });
  server.stderr?.on('data', (chunk: Buffer) => {
    process.stderr.write(`[server] ${chunk.toString()}`);
  });
  server.on('exit', (code) => {
    // eslint-disable-next-line no-console
    console.log(`[test] agent-server exited with code ${code}`);
  });
  server.on('error', (err) => {
    // eslint-disable-next-line no-console
    console.error(`[test] agent-server spawn error: ${err.message}`);
  });

  return server;
}

function snapshotHasEndedStream(snapshot: ControllerSnapshot): boolean {
  return Object.values(snapshot.streams).some((stream) => stream.ended);
}

function runTrial(trialNumber: number): Promise<{
  ended: boolean;
  serverViolations: unknown[];
  controllerViolations: string[];
  finalSnapshot: ControllerSnapshot;
  log: Array<{ verdict?: string; type?: string; data?: unknown }>;
}> {
  return new Promise((resolve) => {
    const controllerViolations: string[] = [];
    const controller = new AgentController({
      url: WS_URL,
      maxReconnectAttempts: 20,
      onProtocolViolation: (message) => controllerViolations.push(message),
    });

    let messageSent = false;
    let settled = false;
    const start = Date.now();
    const trialTimeoutMs = 60_000;

    const settle = async (ended: boolean) => {
      if (settled) return;
      settled = true;
      clearInterval(poller);
      clearInterval(openPoller);

      // Give any in-flight PONG/TOOL_ACK a moment to land before reading the log.
      await sleep(500);
      const log = await getLog().catch(() => []);
      const serverViolations = log.filter(
        (entry) =>
          entry.verdict === 'violation' ||
          entry.verdict === 'wrong_challenge' ||
          entry.verdict === 'unexpected',
      );
      const finalSnapshot = controller.getSnapshot();
      controller.close();
      resolve({ ended, serverViolations, controllerViolations, finalSnapshot, log });
    };

    const openPoller = setInterval(() => {
      const status = controller.getSnapshot().status;
      if (!messageSent && status === 'open') {
        messageSent = true;
        controller.sendUserMessage('analyze the correlation');
      }
      if (status === 'error') {
        void settle(false);
      }
    }, 100);

    const poller = setInterval(() => {
      const snapshot = controller.getSnapshot();
      if (snapshot.status === 'error') {
        void settle(false);
        return;
      }
      if (snapshotHasEndedStream(snapshot)) {
        void settle(true);
        return;
      }
      if (Date.now() - start > trialTimeoutMs) {
        void settle(false);
      }
    }, 200);

    controller.connect();
  });
}

describe('AgentController chaos integration', () => {
  let server: ChildProcess;

  beforeAll(async () => {
    const occupied = await isPortListening(PORT);
    if (occupied) {
      throw new Error(`Port ${PORT} is already in use; another agent-server process may be running`);
    }
    server = startServer();
    await waitForHealth();
  }, 60_000);

  afterAll(async () => {
    if (server && !server.killed) {
      server.kill('SIGTERM');
      await sleep(500);
      if (!server.killed) {
        server.kill('SIGKILL');
      }
    }
  });

  it(
    'keeps the real controller and the server violation-free across chaos trials',
    async () => {
      const trials = parseInt(process.env.AGENT_SERVER_CONTROLLER_CHAOS_TRIALS || '3', 10);
      let totalServerViolations = 0;
      let totalControllerViolations = 0;

      for (let i = 1; i <= trials; i++) {
        await resetLog();
        const { ended, serverViolations, controllerViolations, finalSnapshot, log } = await runTrial(i);

        const streamSummary = Object.entries(finalSnapshot.streams)
          .map(([id, s]) => `${id}: ended=${s.ended} blocks=${s.blocks.length}`)
          .join(', ');
        const summary = `trial ${i}/${trials}: status=${finalSnapshot.status} streams=[${streamSummary}] serverViolations=${serverViolations.length} controllerViolations=${controllerViolations.length}`;
        // eslint-disable-next-line no-console
        console.log(summary);

        if (!ended) {
          // eslint-disable-next-line no-console
          console.log(
            'last server log entries:',
            JSON.stringify(log.slice(-30), null, 2),
          );
          // eslint-disable-next-line no-console
          console.log('controller lastProcessedSeq:', finalSnapshot.lastProcessedSeq);
          // eslint-disable-next-line no-console
          console.log('controller traceEvents:', finalSnapshot.traceEvents.slice(-20));
          // eslint-disable-next-line no-console
          console.log('controller timelineEntries:', finalSnapshot.timelineEntries.slice(-20));
        }

        if (serverViolations.length > 0) {
          // eslint-disable-next-line no-console
          console.log('server violations:', JSON.stringify(serverViolations.slice(0, 3), null, 2));
        }
        if (controllerViolations.length > 0) {
          // eslint-disable-next-line no-console
          console.log('controller violations:', controllerViolations.slice(0, 3));
        }

        totalServerViolations += serverViolations.length;
        totalControllerViolations += controllerViolations.length;

        expect(ended).toBe(true);
        expect(finalSnapshot.status).not.toBe('error');
      }

      expect(totalServerViolations).toBe(0);
      expect(totalControllerViolations).toBe(0);
    },
    180_000,
  );
});
