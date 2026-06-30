import { AgentController, ConnectionState } from '../controller';
import { MessageType, type ServerMessage } from '../protocol';

class MockWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];

  constructor(public url: string) {
    super();
  }

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    this.sent.push(String(data));
  }

  close(): void {
    this.readyState = MockWebSocket.CLOSED;
    this.dispatchEvent(new CloseEvent('close'));
  }
}

function createController(autoConnect = true): {
  controller: AgentController;
  socket: MockWebSocket;
  snapshots: ReturnType<AgentController['getSnapshot']>[];
  sockets: MockWebSocket[];
} {
  let socket: MockWebSocket;
  const sockets: MockWebSocket[] = [];
  const snapshots: ReturnType<AgentController['getSnapshot']>[] = [];

  const controller = new AgentController({
    url: 'ws://localhost:4747/ws',
    createSocket: (url: string) => {
      socket = new MockWebSocket(url);
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
    onSnapshot: (snapshot) => snapshots.push(snapshot),
  });

  if (autoConnect) {
    controller.connect();
  }

  return { controller, socket: socket!, sockets, snapshots };
}

function createReconnectController(maxReconnectAttempts?: number): {
  controller: AgentController;
  sockets: MockWebSocket[];
  snapshots: ReturnType<AgentController['getSnapshot']>[];
} {
  const sockets: MockWebSocket[] = [];
  const snapshots: ReturnType<AgentController['getSnapshot']>[] = [];

  const controller = new AgentController({
    url: 'ws://localhost:4747/ws',
    createSocket: (url: string) => {
      const socket = new MockWebSocket(url);
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
    onSnapshot: (snapshot) => snapshots.push(snapshot),
    maxReconnectAttempts,
  });

  return { controller, sockets, snapshots };
}

function serverMessage(message: ServerMessage): MessageEvent {
  return new MessageEvent('message', { data: JSON.stringify(message) });
}

function openSocket(socket: MockWebSocket): void {
  socket.readyState = MockWebSocket.OPEN;
  socket.dispatchEvent(new Event('open'));
}

describe('AgentController', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('connects and reports an open status', () => {
    const { controller, socket, snapshots } = createController();
    controller.connect();
    expect(snapshots.at(-1)?.status).toBe('connecting');

    openSocket(socket);
    expect(snapshots.at(-1)?.status).toBe('open');
  });

  it('sends USER_MESSAGE through the socket', () => {
    const { controller, socket } = createController();
    openSocket(socket);

    controller.sendUserMessage('hello');
    expect(socket.sent).toHaveLength(1);
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: MessageType.USER_MESSAGE,
      content: 'hello',
    });
  });

  it('replies to PING with PONG echoing the challenge', () => {
    const { controller, socket } = createController();
    openSocket(socket);

    socket.dispatchEvent(serverMessage({ type: MessageType.PING, seq: 1, challenge: 'abc123' }));
    jest.advanceTimersByTime(150);

    expect(socket.sent).toHaveLength(1);
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: MessageType.PONG,
      echo: 'abc123',
    });
  });

  it('replies to a corrupt PING without crashing', () => {
    const { controller, socket } = createController();
    openSocket(socket);

    socket.dispatchEvent(
      serverMessage({ type: MessageType.PING, seq: 1, challenge: '' }),
    );
    jest.advanceTimersByTime(150);

    expect(socket.sent).toHaveLength(1);
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: MessageType.PONG,
      echo: '',
    });
  });

  it('sends TOOL_ACK within 2 seconds of a TOOL_CALL', () => {
    const { controller, socket } = createController();
    openSocket(socket);

    socket.dispatchEvent(
      serverMessage({
        type: MessageType.TOOL_CALL,
        seq: 1,
        stream_id: 's1',
        call_id: 'tc1',
        tool_name: 'lookup',
        args: { query: 'revenue' },
      }),
    );

    jest.advanceTimersByTime(600);
    expect(socket.sent).toHaveLength(1);
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: MessageType.TOOL_ACK,
      call_id: 'tc1',
    });
  });

  it('cancels TOOL_ACK when TOOL_RESULT arrives first', () => {
    const { socket } = createController();
    openSocket(socket);

    socket.dispatchEvent(
      serverMessage({
        type: MessageType.TOOL_CALL,
        seq: 1,
        stream_id: 's1',
        call_id: 'tc1',
        tool_name: 'lookup',
        args: { query: 'revenue' },
      }),
    );
    socket.dispatchEvent(
      serverMessage({
        type: MessageType.TOOL_RESULT,
        seq: 2,
        stream_id: 's1',
        call_id: 'tc1',
        result: { value: '23%' },
      }),
    );

    jest.advanceTimersByTime(600);
    expect(socket.sent).toHaveLength(0);
  });

  it('resets sequence tracking for each USER_MESSAGE', () => {
    const { controller, socket, snapshots } = createController();
    openSocket(socket);

    controller.sendUserMessage('first');
    socket.dispatchEvent(
      serverMessage({ type: MessageType.TOKEN, seq: 1, stream_id: 's1', text: 'A' }),
    );
    expect(snapshots.at(-1)?.lastProcessedSeq).toBe(1);

    controller.sendUserMessage('second');
    // The server restarts seq at 1 for the new turn. The client must not treat
    // the new response as a duplicate of the previous turn.
    socket.dispatchEvent(
      serverMessage({ type: MessageType.TOKEN, seq: 1, stream_id: 's2', text: 'B' }),
    );
    const latest = snapshots.at(-1);
    expect(latest?.lastProcessedSeq).toBe(1);
    expect(latest?.streams.s2?.blocks[0]).toMatchObject({
      kind: 'text',
      text: 'B',
    });
  });

  it('delivers ordered TOKEN messages to the snapshot', () => {
    const { controller, socket, snapshots } = createController();
    openSocket(socket);

    socket.dispatchEvent(serverMessage({ type: MessageType.TOKEN, seq: 1, stream_id: 's1', text: 'Hello' }));
    socket.dispatchEvent(serverMessage({ type: MessageType.TOKEN, seq: 2, stream_id: 's1', text: ' world' }));

    const latest = snapshots.at(-1);
    expect(latest?.streams.s1.blocks).toHaveLength(1);
    expect(latest?.streams.s1.blocks[0]).toMatchObject({ kind: 'text', text: 'Hello world' });
    expect(latest?.lastProcessedSeq).toBe(2);
  });

  it('deduplicates a duplicate seq value', () => {
    const { controller, socket, snapshots } = createController();
    openSocket(socket);

    socket.dispatchEvent(serverMessage({ type: MessageType.TOKEN, seq: 1, stream_id: 's1', text: 'A' }));
    socket.dispatchEvent(serverMessage({ type: MessageType.TOKEN, seq: 1, stream_id: 's1', text: 'B' }));

    expect(snapshots.at(-1)?.streams.s1.blocks[0]).toMatchObject({ text: 'A' });
  });

  it('does not record duplicate server events in the timeline', () => {
    const { socket, snapshots } = createController();
    openSocket(socket);

    socket.dispatchEvent(serverMessage({ type: MessageType.TOKEN, seq: 1, stream_id: 's1', text: 'A' }));
    socket.dispatchEvent(serverMessage({ type: MessageType.TOKEN, seq: 1, stream_id: 's1', text: 'B' }));

    const latest = snapshots.at(-1);
    expect(latest?.traceEvents).toHaveLength(1);
    expect(latest?.timelineEntries).toHaveLength(1);
    expect(latest?.timelineEntries[0]).toMatchObject({ kind: 'token_batch', count: 1 });
  });

  it('records out-of-order server events only after they are deliverable', () => {
    const { socket, snapshots } = createController();
    openSocket(socket);

    socket.dispatchEvent(serverMessage({ type: MessageType.TOKEN, seq: 2, stream_id: 's1', text: ' world' }));

    const afterOutOfOrder = snapshots.at(-1);
    expect(afterOutOfOrder?.streams.s1).toBeUndefined();
    expect(afterOutOfOrder?.traceEvents).toHaveLength(0);
    expect(afterOutOfOrder?.timelineEntries).toHaveLength(0);

    socket.dispatchEvent(serverMessage({ type: MessageType.TOKEN, seq: 1, stream_id: 's1', text: 'Hello' }));

    const latest = snapshots.at(-1);
    expect(latest?.streams.s1.blocks[0]).toMatchObject({ text: 'Hello world' });
    expect(latest?.traceEvents).toHaveLength(2);
    expect(latest?.timelineEntries).toHaveLength(1);
    expect(latest?.timelineEntries[0]).toMatchObject({ kind: 'token_batch', count: 2 });
  });

  it('records server events as trace events', () => {
    const { socket, snapshots } = createController();
    openSocket(socket);

    socket.dispatchEvent(serverMessage({ type: MessageType.TOKEN, seq: 1, stream_id: 's1', text: 'A' }));
    socket.dispatchEvent(serverMessage({ type: MessageType.TOKEN, seq: 2, stream_id: 's1', text: 'B' }));

    const latest = snapshots.at(-1);
    expect(latest?.traceEvents).toHaveLength(2);
    expect(latest?.traceEvents.every((event) => event.direction === 'server')).toBe(true);
    expect(latest?.timelineEntries).toHaveLength(1);
    expect(latest?.timelineEntries[0]).toMatchObject({ kind: 'token_batch', count: 2 });
  });

  it('records client PONG events as trace events', () => {
    const { socket, snapshots } = createController();
    openSocket(socket);

    socket.dispatchEvent(serverMessage({ type: MessageType.PING, seq: 1, challenge: 'abc' }));
    jest.advanceTimersByTime(150);

    const latest = snapshots.at(-1);
    expect(latest?.traceEvents).toHaveLength(2);
    expect(latest?.traceEvents[0]?.direction).toBe('server');
    expect(latest?.traceEvents[1]).toMatchObject({ direction: 'client', payload: { type: MessageType.PONG, echo: 'abc' } });
  });

  it('tracks connection sub-states end-to-end through tool call interruption and resume', () => {
    const { socket, snapshots } = createController();
    openSocket(socket);
    expect(snapshots.at(-1)?.connectionState).toBe(ConnectionState.CONNECTED);

    socket.dispatchEvent(
      serverMessage({ type: MessageType.TOKEN, seq: 1, stream_id: 's1', text: 'Hello' }),
    );
    expect(snapshots.at(-1)?.connectionState).toBe(ConnectionState.STREAMING);

    socket.dispatchEvent(
      serverMessage({
        type: MessageType.TOOL_CALL,
        seq: 2,
        stream_id: 's1',
        call_id: 'tc1',
        tool_name: 'lookup',
        args: { query: 'revenue' },
      }),
    );
    expect(snapshots.at(-1)?.connectionState).toBe(ConnectionState.TOOL_CALL_PENDING);

    socket.dispatchEvent(
      serverMessage({
        type: MessageType.TOOL_RESULT,
        seq: 3,
        stream_id: 's1',
        call_id: 'tc1',
        result: { value: '23%' },
      }),
    );
    expect(snapshots.at(-1)?.connectionState).toBe(ConnectionState.STREAMING);

    socket.dispatchEvent(serverMessage({ type: MessageType.STREAM_END, seq: 4, stream_id: 's1' }));
    expect(snapshots.at(-1)?.connectionState).toBe(ConnectionState.CONNECTED);
  });

  it('answers every PING with an immediate PONG', () => {
    const { socket } = createController();
    openSocket(socket);

    socket.dispatchEvent(serverMessage({ type: MessageType.PING, seq: 1, challenge: 'first' }));
    socket.dispatchEvent(serverMessage({ type: MessageType.PING, seq: 2, challenge: 'second' }));

    expect(socket.sent).toHaveLength(2);
    expect(JSON.parse(socket.sent[0])).toEqual({ type: MessageType.PONG, echo: 'first' });
    expect(JSON.parse(socket.sent[1])).toEqual({ type: MessageType.PONG, echo: 'second' });
  });

  it('advances lastProcessedSeq for PING messages', () => {
    const { socket, snapshots } = createController();
    openSocket(socket);

    socket.dispatchEvent(serverMessage({ type: MessageType.PING, seq: 1, challenge: 'abc' }));
    expect(snapshots.at(-1)?.lastProcessedSeq).toBe(1);
  });

  it('does not send duplicate PONGs for duplicate PINGs', () => {
    const { socket } = createController();
    openSocket(socket);

    socket.dispatchEvent(serverMessage({ type: MessageType.PING, seq: 1, challenge: 'abc' }));
    socket.dispatchEvent(serverMessage({ type: MessageType.PING, seq: 1, challenge: 'abc' }));

    expect(socket.sent).toHaveLength(1);
  });

  it('stores CONTEXT_SNAPSHOT messages in context history', () => {
    const { socket, snapshots } = createController();
    openSocket(socket);

    socket.dispatchEvent(
      serverMessage({
        type: MessageType.CONTEXT_SNAPSHOT,
        seq: 1,
        context_id: 'ctx_01',
        data: { report: 'Q3', sections: ['revenue'] },
      }),
    );

    const latest = snapshots.at(-1);
    expect(latest?.contextHistory.contexts.ctx_01).toHaveLength(1);
    expect(latest?.contextHistory.contexts.ctx_01?.[0]?.data).toEqual({
      report: 'Q3',
      sections: ['revenue'],
    });
  });

  it('reports a protocol violation for a malformed server message', () => {
    const violations: string[] = [];
    const sockets: MockWebSocket[] = [];
    const controller = new AgentController({
      url: 'ws://localhost:4747/ws',
      createSocket: (url: string) => {
        const socket = new MockWebSocket(url);
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
      onProtocolViolation: (message) => violations.push(message),
    });
    controller.connect();

    const socket = sockets[0];
    openSocket(socket);

    socket.dispatchEvent(
      serverMessage({
        type: MessageType.TOKEN,
        seq: 1,
        // Missing stream_id and text on purpose.
      } as unknown as ServerMessage),
    );

    expect(violations).toContain('Invalid server message shape');
  });

  describe('reconnection', () => {
    it('enters reconnecting after an unexpected close and reopens', () => {
      const { socket, sockets, snapshots } = createController();
      openSocket(socket);
      expect(snapshots.at(-1)?.status).toBe('open');

      socket.dispatchEvent(new CloseEvent('close'));
      expect(snapshots.at(-1)?.status).toBe('reconnecting');

      jest.advanceTimersByTime(500);
      openSocket(sockets[sockets.length - 1]);
      expect(snapshots.at(-1)?.status).toBe('open');
    });

    it('does not reconnect after an intentional close', () => {
      const { controller, socket, snapshots } = createController();
      openSocket(socket);
      expect(snapshots.at(-1)?.status).toBe('open');

      controller.close();
      expect(snapshots.at(-1)?.status).toBe('closed');

      jest.advanceTimersByTime(120000);
      expect(snapshots.at(-1)?.status).toBe('closed');
    });

    it('does not reconnect when the close event fires before the open event on the first connection', () => {
      const { controller, sockets, snapshots } = createReconnectController();
      controller.connect();
      // The browser reports "WebSocket is closed before the connection is
      // established" when the close event fires before open. This must be
      // treated as fatal so the UI does not loop forever.
      sockets[0].dispatchEvent(new CloseEvent('close', { code: 1006 }));

      expect(snapshots.at(-1)?.status).toBe('error');
      expect(snapshots.at(-1)?.error).toBe(
        'WebSocket closed before connection established',
      );

      jest.advanceTimersByTime(120000);
      expect(sockets.length).toBe(1);
      expect(snapshots.at(-1)?.status).toBe('error');
    });

    it('does not reconnect when close-before-open fires after a manual reconnect from error', () => {
      const { controller, sockets, snapshots } = createReconnectController();
      controller.connect();
      sockets[0].dispatchEvent(
        new CloseEvent('close', { code: 1006, reason: 'first handshake failed' }),
      );
      expect(snapshots.at(-1)?.status).toBe('error');

      // A manual reconnect (e.g. the Reconnect button or health poller) gets a
      // fresh retry budget, but if the handshake fails before open again it is
      // still fatal and must not spin into a timed reconnect loop.
      controller.connect();
      sockets[1].dispatchEvent(
        new CloseEvent('close', { code: 1006, reason: 'second handshake failed' }),
      );
      expect(snapshots.at(-1)?.status).toBe('error');
      expect(snapshots.at(-1)?.error).toBe('second handshake failed');

      jest.advanceTimersByTime(120000);
      expect(sockets.length).toBe(2);
      expect(snapshots.at(-1)?.status).toBe('error');
    });

    it('does not reconnect after a 1011 backend-unreachable close', () => {
      const { socket, sockets, snapshots } = createController();
      openSocket(socket);
      expect(snapshots.at(-1)?.status).toBe('open');

      socket.dispatchEvent(
        new CloseEvent('close', {
          code: 1011,
          reason: 'agent backend unreachable',
        }),
      );
      expect(snapshots.at(-1)?.status).toBe('error');
      expect(snapshots.at(-1)?.error).toBe('agent backend unreachable');

      // No reconnect timer should fire.
      jest.advanceTimersByTime(120000);
      expect(snapshots.at(-1)?.status).toBe('error');
      expect(sockets.length).toBe(1);
    });

    it('does not reconnect when 1011 close fires before the error event', () => {
      const { socket, sockets, snapshots } = createController();
      openSocket(socket);
      expect(snapshots.at(-1)?.status).toBe('open');

      // Some WebSocket implementations emit close before error. The controller
      // must still treat 1011 as fatal and must not let a late error event
      // start a reconnect loop.
      socket.dispatchEvent(
        new CloseEvent('close', {
          code: 1011,
          reason: 'agent backend unreachable',
        }),
      );
      socket.dispatchEvent(new Event('error'));

      expect(snapshots.at(-1)?.status).toBe('error');

      jest.advanceTimersByTime(120000);
      expect(snapshots.at(-1)?.status).toBe('error');
      expect(sockets.length).toBe(1);
    });

    it('transitions to closed when close() is called while reconnecting', () => {
      const { controller, socket, snapshots } = createController();
      openSocket(socket);
      socket.dispatchEvent(new CloseEvent('close'));
      expect(snapshots.at(-1)?.status).toBe('reconnecting');

      controller.close();
      expect(snapshots.at(-1)?.status).toBe('closed');

      // The reconnect timer must be cancelled so we do not open a new socket.
      jest.advanceTimersByTime(120000);
      expect(snapshots.at(-1)?.status).toBe('closed');
    });

    it('sends RESUME as the first message after reconnect', () => {
      const { controller, socket, sockets, snapshots } = createController();
      openSocket(socket);

      controller.sendUserMessage('hello');
      socket.sent = [];

      socket.dispatchEvent(
        serverMessage({
          type: MessageType.TOKEN,
          seq: 1,
          stream_id: 's1',
          text: 'Hello',
        }),
      );
      socket.dispatchEvent(
        serverMessage({
          type: MessageType.TOKEN,
          seq: 2,
          stream_id: 's1',
          text: ' world',
        }),
      );
      expect(snapshots.at(-1)?.lastProcessedSeq).toBe(2);

      socket.dispatchEvent(new CloseEvent('close'));
      jest.advanceTimersByTime(500);
      const newSocket = sockets[sockets.length - 1];
      openSocket(newSocket);

      expect(newSocket.sent[0]).toEqual(
        JSON.stringify({ type: MessageType.RESUME, last_seq: 2 }),
      );
    });

    it('resets the reconnect budget when connect() is called after a fatal error', () => {
      const { controller, sockets, snapshots } = createReconnectController(2);
      controller.connect();
      openSocket(sockets[0]);

      // Fail two reconnect attempts to exhaust the budget.
      sockets[0].dispatchEvent(new CloseEvent('close'));
      for (let i = 0; i < 2; i += 1) {
        jest.advanceTimersToNextTimer();
        sockets[sockets.length - 1].dispatchEvent(new CloseEvent('close'));
      }
      jest.runOnlyPendingTimers();
      expect(snapshots.at(-1)?.status).toBe('error');
      expect(sockets.length).toBe(3);

      // A new manual connect (e.g. triggered by the health poller after the
      // backend recovers) should get a fresh retry budget.
      controller.connect();
      openSocket(sockets[3]);
      expect(snapshots.at(-1)?.status).toBe('open');

      // A subsequent drop should reconnect again, not immediately run out of budget.
      sockets[3].dispatchEvent(new CloseEvent('close'));
      expect(snapshots.at(-1)?.status).toBe('reconnecting');
      jest.advanceTimersToNextTimer();
      expect(sockets.length).toBe(5);
    });

    it('gives up after the configured number of reconnection attempts', () => {
      const { controller, sockets, snapshots } = createReconnectController(3);
      controller.connect();
      openSocket(sockets[0]);
      expect(snapshots.at(-1)?.status).toBe('open');

      // Trigger three failed reconnect attempts without any of them opening.
      sockets[0].dispatchEvent(new CloseEvent('close'));
      for (let i = 0; i < 3; i += 1) {
        jest.advanceTimersToNextTimer();
        expect(snapshots.at(-1)?.status).toBe('reconnecting');
        sockets[sockets.length - 1].dispatchEvent(new CloseEvent('close'));
      }

      // The next failure should exceed the limit and stop retrying.
      jest.runOnlyPendingTimers();
      expect(snapshots.at(-1)?.status).toBe('error');
      expect(snapshots.at(-1)?.error).toMatch(/Too many reconnection attempts/);

      // Initial socket + three reconnect attempts; no further sockets created.
      expect(sockets.length).toBe(4);
      jest.advanceTimersByTime(120000);
      expect(snapshots.at(-1)?.status).toBe('error');
      expect(sockets.length).toBe(4);
    });

    it('uses exponential backoff capped at 10 seconds', () => {
      const { controller, sockets, snapshots } = createReconnectController();
      controller.connect();
      openSocket(sockets[0]);
      sockets[0].dispatchEvent(new CloseEvent('close'));
      expect(snapshots.at(-1)?.status).toBe('reconnecting');

      const delays: number[] = [];
      for (let i = 0; i < 7; i += 1) {
        const before = jest.now();
        jest.advanceTimersToNextTimer();
        const after = jest.now();
        delays.push(after - before);
        // Fail the new connection attempt before it opens so the backoff keeps
        // increasing. On a real network we would only increase after a failed
        // attempt; this mirrors a connection that closes immediately.
        sockets[sockets.length - 1].dispatchEvent(new CloseEvent('close'));
      }

      expect(delays).toEqual([500, 1000, 2000, 4000, 8000, 10000, 10000]);
    });

    it('deduplicates replayed events after reconnect', () => {
      const { controller, socket, sockets } = createController();
      openSocket(socket);
      controller.sendUserMessage('report');

      socket.dispatchEvent(
        serverMessage({
          type: MessageType.TOKEN,
          seq: 1,
          stream_id: 's1',
          text: 'Before',
        }),
      );

      socket.dispatchEvent(new CloseEvent('close'));
      jest.advanceTimersByTime(500);
      const newSocket = sockets[sockets.length - 1];
      openSocket(newSocket);

      // Simulate the server replaying the already-processed token.
      newSocket.dispatchEvent(
        serverMessage({
          type: MessageType.TOKEN,
          seq: 1,
          stream_id: 's1',
          text: 'Replayed',
        }),
      );

      // The replayed token must not re-enter the stream.
      expect(controller.getSnapshot().streams.s1.blocks[0]).toMatchObject({
        text: 'Before',
      });
    });

    it('keeps a pending tool card across a reconnect and completes it on replay', () => {
      const { controller, socket, sockets } = createController();
      openSocket(socket);
      controller.sendUserMessage('lookup');

      socket.dispatchEvent(
        serverMessage({
          type: MessageType.TOOL_CALL,
          seq: 1,
          stream_id: 's1',
          call_id: 'tc1',
          tool_name: 'lookup_metric',
          args: { metric: 'revenue' },
        }),
      );
      expect(controller.getSnapshot().streams.s1.blocks[0]).toMatchObject({
        kind: 'tool_call',
        status: 'pending',
      });

      socket.dispatchEvent(new CloseEvent('close'));
      jest.advanceTimersByTime(500);
      const newSocket = sockets[sockets.length - 1];
      openSocket(newSocket);

      // Server replays the result for the pending call.
      newSocket.dispatchEvent(
        serverMessage({
          type: MessageType.TOOL_RESULT,
          seq: 2,
          stream_id: 's1',
          call_id: 'tc1',
          result: { value: '23%' },
        }),
      );

      expect(controller.getSnapshot().streams.s1.blocks[0]).toMatchObject({
        kind: 'tool_call',
        status: 'complete',
        result: { value: '23%' },
      });
    });

    it('deduplicates replayed events including interleaved PINGs', () => {
      const { controller, socket, sockets } = createController();
      openSocket(socket);
      controller.sendUserMessage('hello');

      // Normal ordered delivery: token, heartbeat, token.
      socket.dispatchEvent(
        serverMessage({ type: MessageType.TOKEN, seq: 1, stream_id: 's1', text: 'Hello' }),
      );
      socket.dispatchEvent(serverMessage({ type: MessageType.PING, seq: 2, challenge: 'abc' }));
      socket.dispatchEvent(
        serverMessage({ type: MessageType.TOKEN, seq: 3, stream_id: 's1', text: ' world' }),
      );

      expect(controller.getSnapshot().lastProcessedSeq).toBe(3);
      expect(sockets[0].sent.filter((m) => JSON.parse(m).type === MessageType.PONG)).toHaveLength(1);

      const beforeReconnect = controller.getSnapshot();
      expect(beforeReconnect.streams.s1.blocks[0]).toMatchObject({ text: 'Hello world' });
      const timelineCountBeforeReconnect = beforeReconnect.timelineEntries.length;
      const traceCountBeforeReconnect = beforeReconnect.traceEvents.length;

      // Connection drops and reconnects; the server replays everything.
      socket.dispatchEvent(new CloseEvent('close'));
      jest.advanceTimersByTime(500);
      const newSocket = sockets[sockets.length - 1];
      openSocket(newSocket);

      expect(JSON.parse(newSocket.sent[0])).toEqual({ type: MessageType.RESUME, last_seq: 3 });

      newSocket.dispatchEvent(
        serverMessage({ type: MessageType.TOKEN, seq: 1, stream_id: 's1', text: 'Replayed' }),
      );
      newSocket.dispatchEvent(serverMessage({ type: MessageType.PING, seq: 2, challenge: 'abc' }));
      newSocket.dispatchEvent(
        serverMessage({ type: MessageType.TOKEN, seq: 3, stream_id: 's1', text: 'Dup' }),
      );

      // Replayed duplicates must not change the stream or timeline, and the
      // replayed PING must not produce a second PONG. The RESUME itself is a
      // legitimate new client trace event, so the trace count grows by one.
      const afterReplay = controller.getSnapshot();
      expect(afterReplay.streams.s1.blocks[0]).toMatchObject({ text: 'Hello world' });
      expect(afterReplay.timelineEntries).toHaveLength(timelineCountBeforeReconnect);
      expect(afterReplay.traceEvents).toHaveLength(traceCountBeforeReconnect + 1);
      expect(afterReplay.traceEvents.at(-1)).toMatchObject({
        direction: 'client',
        payload: { type: MessageType.RESUME, last_seq: 3 },
      });
      expect(
        newSocket.sent.filter((m) => JSON.parse(m).type === MessageType.PONG),
      ).toHaveLength(0);
    });

    it('does not corrupt resumption state if sendUserMessage races with a socket close', () => {
      const { controller, socket, sockets } = createController();
      openSocket(socket);
      controller.sendUserMessage('first');

      socket.dispatchEvent(
        serverMessage({ type: MessageType.TOKEN, seq: 1, stream_id: 's1', text: 'A' }),
      );
      expect(controller.getSnapshot().lastProcessedSeq).toBe(1);

      // Simulate chaos dropping the connection right after the send button was
      // enabled but before sendUserMessage executes.
      socket.dispatchEvent(new CloseEvent('close'));
      controller.sendUserMessage('second');

      // The message must not have been sent and seq state must stay intact so
      // the upcoming RESUME requests the correct replay point.
      expect(controller.getSnapshot().lastProcessedSeq).toBe(1);

      jest.advanceTimersByTime(500);
      const newSocket = sockets[sockets.length - 1];
      openSocket(newSocket);

      expect(JSON.parse(newSocket.sent[0])).toEqual({ type: MessageType.RESUME, last_seq: 1 });
    });
  });
});
