// @ts-check
/**
 * Custom Next.js server that also proxies WebSocket connections on `/ws` to
 * the mock agent server. This lets the UI be used through a single SSH tunnel
 * (or any reverse proxy) on port 3000 without needing direct access to port
 * 4747.
 */
const { createServer, get } = require('http');
const { parse } = require('url');
const { readFileSync } = require('fs');
const { join } = require('path');
const { execSync } = require('child_process');
const next = require('next');
const WebSocket = require('ws');

const dev = process.env.NODE_ENV !== 'production';
const port = parseInt(process.env.PORT || '3000', 10);
// Omit host by default so Node binds in dual-stack mode (all IPv4 and IPv6
// interfaces) when available. This works around browsers/SSH tunnels that
// resolve "localhost" to ::1, while still supporting IPv4-only hosts.
const host = process.env.HOST || undefined;
const agentUrl = process.env.AGENT_WS_URL || 'ws://127.0.0.1:4747/ws';

function deriveHealthUrl(wsUrl) {
  try {
    const u = new URL(wsUrl);
    const protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
    return `${protocol}//${u.host}/health`;
  } catch {
    return 'http://127.0.0.1:4747/health';
  }
}

const agentHealthUrl = process.env.AGENT_HEALTH_URL || deriveHealthUrl(agentUrl);

/** Best-effort Next.js build id for diagnosing stale production bundles. */
function getBuildId() {
  try {
    return readFileSync(join(process.cwd(), '.next', 'BUILD_ID'), 'utf8').trim();
  } catch {
    return null;
  }
}

const app = next({ dev });
const handle = app.getRequestHandler();

/**
 * Non-blocking probe that checks whether the agent backend is reachable via
 * its HTTP /health endpoint. We deliberately use HTTP instead of opening a
 * WebSocket to the agent backend because the agent server is single-session:
 * each new WebSocket connection evicts the previous one, so a health probe
 * over /ws would kick an active browser connection off and cause an infinite
 * reconnect loop in the UI.
 */
function pingBackend(url) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve(false);
    }, 3000);

    get(url, { timeout: 3000 }, (res) => {
      clearTimeout(timer);
      resolve(res.statusCode === 200);
      res.resume();
    }).on('error', () => {
      clearTimeout(timer);
      resolve(false);
    }).on('timeout', function () {
      this.destroy();
      resolve(false);
    });
  });
}

app.prepare().then(async () => {
  const startupBackendReachable = await pingBackend(agentHealthUrl);
  const buildId = getBuildId();

  if (!dev) {
    if (!buildId) {
      console.error(
        'FATAL: No production build found (.next/BUILD_ID is missing). ' +
          'Run `npm run build` before `npm run start`, or use `npm run start:all`.',
      );
      process.exit(1);
    }
    try {
      const head = execSync('git rev-parse HEAD', {
        timeout: 5000,
        stdio: ['pipe', 'pipe', 'ignore'],
      })
        .toString()
        .trim();
      if (head !== buildId && !head.startsWith(buildId) && !buildId.startsWith(head)) {
        console.error(
          `FATAL: Production build id (${buildId}) does not match the current git HEAD (${head}). ` +
            'The bundle in .next is stale and may still contain the old WebSocket client code. ' +
            'Run `npm run build` (or `npm run start`) to rebuild before serving in production.',
        );
        process.exit(1);
      }
    } catch {
      // git not available; ignore and keep running
    }
  }

  const server = createServer(async (req, res) => {
    const parsedUrl = parse(req.url, true);
    if (parsedUrl.pathname === '/api/health') {
      // Re-ping the backend on every health check so the result reflects the
      // current state, not just the moment the UI server started.
      const backendReachable = await pingBackend(agentHealthUrl);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      const boundAddress = server.address();
      res.end(
        JSON.stringify({
          status: 'ok',
          agentBackendReachable: backendReachable,
          agentUrl,
          host: boundAddress?.address ?? host ?? 'all interfaces',
          port,
          websocketPath: '/ws',
          buildId,
        }),
      );
      return;
    }
    handle(req, res, parsedUrl).catch((err) => {
      console.error('Error handling request:', err);
      res.statusCode = 500;
      res.end('Internal server error');
    });
  });

  const wss = new WebSocket.Server({ server, path: '/ws' });

  wss.on('connection', (clientSocket, req) => {
    const clientAddr = req.socket.remoteAddress || 'unknown';
    console.log(`> WebSocket client connected on /ws from ${clientAddr}`);

    const backendSocket = new WebSocket(agentUrl);

    let backendOpen = false;
    /** @type {Array<{ data: import('ws').RawData; isBinary: boolean }>} */
    const pending = [];

    clientSocket.on('close', (code, reason) => {
      console.log(
        `< WebSocket client disconnected (${code}${reason ? ` - ${reason}` : ''})`,
      );
    });

    const closeBackend = () => {
      if (backendSocket.readyState !== WebSocket.CLOSED) {
        backendSocket.terminate();
      }
    };

    const closeClient = (code = 1000, reason = '') => {
      if (clientSocket.readyState === WebSocket.CLOSED) return;

      const doClose = () => {
        if (clientSocket.readyState === WebSocket.OPEN) {
          if (code === 1011 || reason === 'agent backend unreachable') {
            console.warn(`< Closing /ws client (${code} ${reason})`);
          }
          clientSocket.close(code, reason);
        }
      };

      const runDoClose = () => {
        if (code === 1011 || reason === 'agent backend unreachable') {
          // Give the browser a brief tick to finish its side of the handshake
          // and emit the open event before we send the fatal close frame.
          // Without this, the close frame can beat the open event over a slow
          // or proxied link (e.g. an SSH tunnel) and the browser reports an
          // ambiguous 1006 "closed before connection established" instead of
          // the intended 1011 "agent backend unreachable", which in turn makes
          // the controller retry instead of stopping.
          setTimeout(doClose, 150);
        } else {
          doClose();
        }
      };

      // If the browser hasn't finished its handshake yet, wait for the server-
      // side 'open' event before sending the close frame. Closing a socket that
      // is still handshaking makes some browsers log "WebSocket is closed
      // before the connection is established" and report an ambiguous 1006
      // close code, which breaks the controller's "1011 = fatal" handling and
      // can cause an infinite reconnect loop.
      if (clientSocket.readyState === WebSocket.CONNECTING) {
        const onOpen = () => {
          clearTimeout(fallbackTimer);
          runDoClose();
        };
        const fallbackTimer = setTimeout(() => {
          clientSocket.off('open', onOpen);
          if (clientSocket.readyState === WebSocket.CONNECTING) {
            clientSocket.terminate();
          }
        }, 5000);
        clientSocket.once('open', onOpen);
      } else {
        runDoClose();
      }
    };

    const flushPending = () => {
      for (const item of pending) {
        if (backendSocket.readyState === WebSocket.OPEN) {
          backendSocket.send(item.data, { binary: item.isBinary });
        }
      }
      pending.length = 0;
    };

    clientSocket.on('message', (data, isBinary) => {
      if (backendOpen && backendSocket.readyState === WebSocket.OPEN) {
        backendSocket.send(data, { binary: isBinary });
      } else {
        pending.push({ data, isBinary });
      }
    });

    clientSocket.on('close', () => {
      closeBackend();
    });
    clientSocket.on('error', (err) => {
      console.error('Client WS error:', err.message);
      closeBackend();
    });

    backendSocket.on('open', () => {
      backendOpen = true;
      flushPending();
    });

    backendSocket.on('message', (data, isBinary) => {
      if (clientSocket.readyState === WebSocket.OPEN) {
        clientSocket.send(data, { binary: isBinary });
      }
    });

    backendSocket.on('close', () => {
      // If the backend never managed to open, the connection failure should be
      // treated as "unreachable" so the client stops retrying instead of seeing
      // a generic 1000 close that triggers reconnect loops.
      if (backendOpen) {
        closeClient(1000, 'agent backend closed');
      } else {
        closeClient(1011, 'agent backend unreachable');
      }
    });
    backendSocket.on('error', (err) => {
      console.error('Backend WS error:', err.message);
      closeClient(1011, 'agent backend unreachable');
    });
  });

  server.listen(port, host, (err) => {
    if (err) throw err;
    const boundAddress = server.address();
    const displayHost =
      boundAddress?.address === '0.0.0.0' || boundAddress?.address === '::'
        ? 'localhost'
        : (boundAddress?.address ?? host ?? 'localhost');
    console.log(
      `> Ready on http://${displayHost}:${port} in ${dev ? 'dev' : 'production'} mode (agent WS: ${agentUrl})`,
    );
    if (!startupBackendReachable) {
      console.warn(
        `⚠️  Agent backend at ${agentUrl} is not reachable. Browser WebSocket connections to /ws will close immediately. Make sure the agent server is running.`,
      );
    }
  });
});
