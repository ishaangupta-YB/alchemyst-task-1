// Normal-mode end-to-end test for the deployed Agent Console.
// Connects through the UI proxy on /ws, drives several scripts, acks tool calls,
// and verifies the protocol shape. Does not start or stop any services.

const http = require('http');
const WebSocket = require('ws');

const UI_URL = process.env.UI_URL || 'http://127.0.0.1:3000';
const WS_URL = process.env.WS_URL || 'ws://127.0.0.1:3000/ws';
const BACKEND_HEALTH_URL = process.env.BACKEND_HEALTH_URL || 'http://127.0.0.1:4747/health';
const BACKEND_LOG_URL = process.env.BACKEND_LOG_URL || 'http://127.0.0.1:4747/log';

const COLORS = {
  pass: '\x1b[32m',
  fail: '\x1b[31m',
  info: '\x1b[34m',
  reset: '\x1b[0m',
};

function log(level, message) {
  const c = COLORS[level] || '';
  console.log(`${c}[${level.toUpperCase()}]${COLORS.reset} ${message}`);
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, { timeout: 5000 }, (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      })
      .on('error', reject)
      .on('timeout', function () {
        this.destroy();
        reject(new Error('HTTP request timed out'));
      });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function summarizePayload(msg) {
  if (msg.type === 'CONTEXT_SNAPSHOT') {
    const size = JSON.stringify(msg.data).length;
    return `context_id=${msg.context_id} data_bytes=${size}`;
  }
  if (msg.type === 'TOKEN') return `stream="${msg.text}"`;
  if (msg.type === 'TOOL_CALL') return `tool=${msg.tool_name} call_id=${msg.call_id}`;
  if (msg.type === 'TOOL_RESULT') return `call_id=${msg.call_id}`;
  if (msg.type === 'PING') return `challenge=${msg.challenge}`;
  if (msg.type === 'PONG') return `echo=${msg.echo}`;
  if (msg.type === 'STREAM_END') return `stream=${msg.stream_id}`;
  if (msg.type === 'ERROR') return `code=${msg.code} message=${msg.message}`;
  return JSON.stringify(msg).slice(0, 120);
}

class WsTestSession {
  constructor(label, options = {}) {
    this.label = label;
    this.expectStreamEnd = options.expectStreamEnd !== false;
    this.timeoutMs = options.timeoutMs || 30000;
    this.messages = [];
    this.errors = [];
    this.client = null;
    this.closed = false;
    this.closeCode = null;
    this.resolver = null;
  }

  violations() {
    return this.errors;
  }

  async run(sendFn) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.client.terminate();
        reject(new Error(`${this.label}: timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);

      this.resolver = (result) => {
        clearTimeout(timer);
        resolve(result);
      };

      this.client = new WebSocket(WS_URL);

      this.client.on('open', async () => {
        try {
          await sendFn(this);
        } catch (err) {
          this.client.terminate();
          this.resolver({ ok: false, error: err.message });
        }
      });

      this.client.on('message', (data) => {
        let msg;
        try {
          msg = JSON.parse(data.toString());
        } catch {
          this.errors.push(`non-JSON frame: ${data.toString().slice(0, 80)}`);
          return;
        }
        this.messages.push(msg);

        if (msg.type === 'PING') {
          this.client.send(JSON.stringify({ type: 'PONG', echo: msg.challenge }));
        }
        if (msg.type === 'TOOL_CALL') {
          this.client.send(JSON.stringify({ type: 'TOOL_ACK', call_id: msg.call_id }));
        }
        if (msg.type === 'STREAM_END') {
          this.client.close(1000, 'test done');
        }
      });

      this.client.on('close', (code) => {
        this.closed = true;
        this.closeCode = code;
        if (this.expectStreamEnd && !this.messages.some((m) => m.type === 'STREAM_END')) {
          this.resolver({
            ok: false,
            session: this,
            error: `${this.label}: connection closed before STREAM_END (code ${code})`,
          });
          return;
        }
        this.resolver({ ok: true, session: this });
      });

      this.client.on('error', (err) => {
        this.errors.push(`ws error: ${err.message}`);
      });
    });
  }

  send(message) {
    this.client.send(JSON.stringify(message));
  }

  countType(type) {
    return this.messages.filter((m) => m.type === type).length;
  }
}

async function runAllTests() {
  console.log('');
  log('info', `Connecting via ${WS_URL}`);

  const health = await httpGet(`${UI_URL}/api/health`);
  log('info', `UI /api/health status=${health.status} body=${health.body.slice(0, 240)}`);
  const healthData = JSON.parse(health.body);
  if (!healthData.agentBackendReachable) {
    throw new Error('UI reports agent backend unreachable');
  }

  const backendHealth = await httpGet(BACKEND_HEALTH_URL);
  log('info', `Backend /health status=${backendHealth.status} body=${backendHealth.body}`);

  const tests = [];

  const t1 = await new WsTestSession('hello-greeting').run((session) => {
    session.send({ type: 'USER_MESSAGE', content: 'hello' });
  });
  tests.push({ name: 'hello greeting', ok: t1.ok, session: t1.session });

  const t2 = await new WsTestSession('report-toolcall').run((session) => {
    session.send({ type: 'USER_MESSAGE', content: 'report' });
  });
  tests.push({ name: 'report single tool call', ok: t2.ok, session: t2.session });

  const t3 = await new WsTestSession('multi-tool-analysis').run((session) => {
    session.send({ type: 'USER_MESSAGE', content: 'analyze' });
  });
  tests.push({ name: 'multi-tool analysis', ok: t3.ok, session: t3.session });

  const t4 = await new WsTestSession('large-context-schema', { timeoutMs: 45000 }).run((session) => {
    session.send({ type: 'USER_MESSAGE', content: 'schema' });
  });
  tests.push({ name: 'large context schema', ok: t4.ok, session: t4.session });

  const t5 = await new Promise(async (resolve) => {
    const first = new WsTestSession('resume-first-half', { expectStreamEnd: false, timeoutMs: 20000 });
    let lastSeqBeforeClose = 0;

    const firstResult = await first.run((session) => {
      session.client.on('message', (data) => {
        try {
          const msg = JSON.parse(data.toString());
          lastSeqBeforeClose = msg.seq;
          if (msg.type === 'TOOL_RESULT' && session.countType('TOOL_RESULT') >= 1) {
            session.client.close(1001, 'test disconnect');
          }
        } catch {}
      });
      session.send({ type: 'USER_MESSAGE', content: 'long detailed document' });
    });

    if (!firstResult.ok) {
      resolve({ ok: false, error: firstResult.error, session: { messages: first.messages, countType: () => 0, violations: () => first.violations() } });
      return;
    }

    await sleep(500);

    const second = new WsTestSession('resume-reconnect', { timeoutMs: 20000 });
    const secondResult = await second.run((session) => {
      session.send({ type: 'RESUME', last_seq: lastSeqBeforeClose });
    });

    const combinedMessages = [...first.messages, ...second.messages];
    const resumedStreamEnd = second.messages.some((m) => m.type === 'STREAM_END');
    resolve({
      ok: secondResult.ok && resumedStreamEnd,
      error: secondResult.ok ? undefined : secondResult.error,
      name: 'resume after disconnect',
      session: {
        messages: combinedMessages,
        countType: (t) => combinedMessages.filter((m) => m.type === t).length,
        violations: () => [...first.violations(), ...second.violations()],
      },
      extra: { lastSeq: lastSeqBeforeClose, resumedStreamEnd },
    });
  });
  tests.push({ name: t5.name, session: t5.session, ok: t5.ok, error: t5.error, extra: t5.extra });

  console.log('');
  log('info', '=== NORMAL MODE TEST RESULTS ===');

  try {
    for (const t of tests) {
      const s = t.session;
      if (!s || !Array.isArray(s.messages)) {
        log('fail', `BROKEN TEST ENTRY: ${t.name} (no session.messages)`);
        continue;
      }
      const ok = t.ok !== undefined ? t.ok : s.messages.some((m) => m.type === 'STREAM_END');
      const color = ok ? 'pass' : 'fail';
      log(color, `${ok ? 'PASS' : 'FAIL'}: ${t.name}`);
      log('info', `  frames=${s.messages.length} TOKEN=${s.countType('TOKEN')} TOOL_CALL=${s.countType('TOOL_CALL')} TOOL_RESULT=${s.countType('TOOL_RESULT')} CONTEXT=${s.countType('CONTEXT_SNAPSHOT')} STREAM_END=${s.countType('STREAM_END')}`);
      if (t.error) log('fail', `  error: ${t.error}`);
      if (t.extra) log('info', `  extra: ${JSON.stringify(t.extra)}`);
      const v = s.violations ? s.violations() : [];
      if (v.length) log('fail', `  violations: ${v.join('; ')}`);
    }
  } catch (loopErr) {
    log('fail', `Result printer error: ${loopErr.message}`);
    console.log(loopErr.stack);
  }

  console.log('');
  log('info', '=== Sample frames (hello) ===');
  tests[0]?.session?.messages?.slice(0, 8).forEach((m) => {
    console.log(`  [seq=${m.seq}] ${m.type} ${summarizePayload(m)}`);
  });

  log('info', '=== Sample frames (report) ===');
  tests[1].session.messages.forEach((m) => {
    console.log(`  [seq=${m.seq}] ${m.type} ${summarizePayload(m)}`);
  });

  const logRes = await httpGet(BACKEND_LOG_URL);
  const logData = JSON.parse(logRes.body);
  const violations = logData.filter((e) => e.verdict === 'violation' || e.verdict === 'wrong_challenge' || e.verdict === 'unexpected');
  console.log('');
  log('info', `Backend client log entries: ${logData.length}, violations: ${violations.length}`);
  if (violations.length) {
    violations.slice(0, 10).forEach((e) => {
      log('fail', `  violation: ${e.type} ${JSON.stringify(e.data)}`);
    });
  }

  const anyFailed = tests.some((t) => {
    if (!t.session || !Array.isArray(t.session.messages)) return true;
    return !(t.ok !== undefined ? t.ok : t.session.messages.some((m) => m.type === 'STREAM_END'));
  });
  return anyFailed ? 1 : 0;
}

runAllTests()
  .then((code) => {
    process.exit(code);
  })
  .catch((err) => {
    log('fail', `Test runner error: ${err.message}`);
    process.exit(1);
  });
