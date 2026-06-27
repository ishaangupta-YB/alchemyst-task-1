import {
  ConnectionEventType,
  ConnectionState,
  transition,
} from '../connection';

describe('connection state machine', () => {
  it('starts with connect requested from idle', () => {
    const next = transition(ConnectionState.IDLE, {
      type: ConnectionEventType.CONNECT_REQUESTED,
    });
    expect(next.state).toBe(ConnectionState.CONNECTING);
  });

  it('moves from connecting to connected on socket open', () => {
    const next = transition(ConnectionState.CONNECTING, {
      type: ConnectionEventType.SOCKET_OPEN,
    });
    expect(next.state).toBe(ConnectionState.CONNECTED);
  });

  it('moves from connected to streaming on first token', () => {
    const next = transition(ConnectionState.CONNECTED, {
      type: ConnectionEventType.STREAM_START,
      streamId: 's1',
    });
    expect(next.state).toBe(ConnectionState.STREAMING);
  });

  it('pauses streaming when a tool call arrives', () => {
    const next = transition(ConnectionState.STREAMING, {
      type: ConnectionEventType.TOOL_CALL_RECEIVED,
      callId: 'tc1',
      streamId: 's1',
    });
    expect(next.state).toBe(ConnectionState.TOOL_CALL_PENDING);
  });

  it('stays in tool_call_pending when a result arrives while other calls are pending', () => {
    const next = transition(
      ConnectionState.TOOL_CALL_PENDING,
      {
        type: ConnectionEventType.TOOL_RESULT_RECEIVED,
        callId: 'tc1',
        streamId: 's1',
      },
      { pendingToolCalls: 2, hasActiveStream: true },
    );
    expect(next.state).toBe(ConnectionState.TOOL_CALL_PENDING);
  });

  it('returns to streaming when the last pending tool result arrives and a stream is active', () => {
    const next = transition(
      ConnectionState.TOOL_CALL_PENDING,
      {
        type: ConnectionEventType.TOOL_RESULT_RECEIVED,
        callId: 'tc1',
        streamId: 's1',
      },
      { pendingToolCalls: 1, hasActiveStream: true },
    );
    expect(next.state).toBe(ConnectionState.STREAMING);
  });

  it('returns to connected when the last pending tool result arrives without an active stream', () => {
    const next = transition(
      ConnectionState.TOOL_CALL_PENDING,
      {
        type: ConnectionEventType.TOOL_RESULT_RECEIVED,
        callId: 'tc1',
        streamId: 's1',
      },
      { pendingToolCalls: 1, hasActiveStream: false },
    );
    expect(next.state).toBe(ConnectionState.CONNECTED);
  });

  it('returns to connected when the stream ends', () => {
    const next = transition(ConnectionState.STREAMING, {
      type: ConnectionEventType.STREAM_END,
      streamId: 's1',
    });
    expect(next.state).toBe(ConnectionState.CONNECTED);
  });

  it('moves a reconnecting socket into resuming when it reopens', () => {
    const next = transition(ConnectionState.RECONNECTING, {
      type: ConnectionEventType.SOCKET_OPEN,
    });
    expect(next.state).toBe(ConnectionState.RESUMING);
    expect(next.effect).toBe('send_resume');
  });

  it('moves from resuming to connected when resume is sent', () => {
    const next = transition(ConnectionState.RESUMING, {
      type: ConnectionEventType.RESUME_SENT,
    });
    expect(next.state).toBe(ConnectionState.CONNECTED);
  });

  it('stays closed when close is requested', () => {
    const next = transition(ConnectionState.STREAMING, {
      type: ConnectionEventType.CLOSE_REQUESTED,
    });
    expect(next.state).toBe(ConnectionState.CLOSED);
  });

  it('moves most states to reconnecting on socket close', () => {
    for (const state of [
      ConnectionState.CONNECTING,
      ConnectionState.CONNECTED,
      ConnectionState.STREAMING,
      ConnectionState.TOOL_CALL_PENDING,
      ConnectionState.RESUMING,
    ]) {
      const next = transition(state, {
        type: ConnectionEventType.SOCKET_CLOSE,
        code: 1006,
      });
      expect(next.state).toBe(ConnectionState.RECONNECTING);
    }
  });

  it('treats a 1011 close as a fatal error instead of reconnecting', () => {
    for (const state of [
      ConnectionState.CONNECTING,
      ConnectionState.CONNECTED,
      ConnectionState.STREAMING,
      ConnectionState.TOOL_CALL_PENDING,
      ConnectionState.RESUMING,
      ConnectionState.RECONNECTING,
    ]) {
      const next = transition(state, {
        type: ConnectionEventType.SOCKET_CLOSE,
        code: 1011,
      });
      expect(next.state).toBe(ConnectionState.ERROR);
    }
  });

  it('ignores redundant connect requests', () => {
    const next = transition(ConnectionState.CONNECTED, {
      type: ConnectionEventType.CONNECT_REQUESTED,
    });
    expect(next.state).toBe(ConnectionState.CONNECTED);
  });
});
