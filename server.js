// @ts-check
/**
 * Custom Next.js server that also proxies WebSocket connections on `/ws` to
 * the mock agent server. This lets the UI be used through a single SSH tunnel
 * (or any reverse proxy) on port 3000 without needing direct access to port
 * 4747.
 */
const { createServer } = require('http');
const { parse } = require('url');
const next = require('next');
const WebSocket = require('ws');

const dev = process.env.NODE_ENV !== 'production';
const port = parseInt(process.env.PORT || '3000', 10);
const agentUrl = process.env.AGENT_WS_URL || 'ws://localhost:4747/ws';

const app = next({ dev });
const handle = app.getRequestHandler();

app.prepare().then(() => {
  const server = createServer((req, res) => {
    const parsedUrl = parse(req.url, true);
    handle(req, res, parsedUrl).catch((err) => {
      console.error('Error handling request:', err);
      res.statusCode = 500;
      res.end('Internal server error');
    });
  });

  const wss = new WebSocket.Server({ server, path: '/ws' });

  wss.on('connection', (clientSocket) => {
    const backendSocket = new WebSocket(agentUrl);

    let backendOpen = false;
    /** @type {Array<{ data: import('ws').RawData; isBinary: boolean }>} */
    const pending = [];

    const closeBackend = () => {
      if (backendSocket.readyState !== WebSocket.CLOSED) {
        backendSocket.terminate();
      }
    };

    const closeClient = () => {
      if (clientSocket.readyState !== WebSocket.CLOSED) {
        clientSocket.terminate();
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

    clientSocket.on('close', closeBackend);
    clientSocket.on('error', (err) => {
      console.error('Client WS error:', err);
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

    backendSocket.on('close', closeClient);
    backendSocket.on('error', (err) => {
      console.error('Backend WS error:', err);
      closeClient();
    });
  });

  server.listen(port, (err) => {
    if (err) throw err;
    console.log(
      `> Ready on http://localhost:${port} in ${dev ? 'dev' : 'production'} mode (agent WS: ${agentUrl})`,
    );
  });
});
