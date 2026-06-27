import { AgentController } from '../controller';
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
} {
  let socket: MockWebSocket;
  const snapshots: ReturnType<AgentController['getSnapshot']>[] = [];

  const controller = new AgentController({
    url: 'ws://localhost:4747/ws',
    createSocket: (url: string) => {
      socket = new MockWebSocket(url);
      return socket as unknown as WebSocket;
    },
    onSnapshot: (snapshot) => snapshots.push(snapshot),
  });

  if (autoConnect) {
    controller.connect();
  }

  return { controller, socket: socket!, snapshots };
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
});
