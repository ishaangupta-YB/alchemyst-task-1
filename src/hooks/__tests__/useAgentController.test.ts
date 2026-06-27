import React, { useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useAgentController } from '../useAgentController';

class MockWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = MockWebSocket.CONNECTING;
  url: string;
  constructor(url: string) {
    super();
    this.url = url;
    MockWebSocket.createdUrls.push(url);
    setTimeout(() => {
      this.readyState = MockWebSocket.OPEN;
      this.dispatchEvent(new Event('open'));
    }, 10);
  }
  close() {
    this.readyState = MockWebSocket.CLOSED;
    MockWebSocket.closedUrls.push(this.url);
  }
  send() {
    // no-op
  }

  static createdUrls: string[] = [];
  static closedUrls: string[] = [];
  static reset() {
    this.createdUrls = [];
    this.closedUrls = [];
  }
}

describe('useAgentController', () => {
  const originalWebSocket = global.WebSocket;

  beforeAll(() => {
    global.WebSocket = MockWebSocket as unknown as typeof WebSocket;
  });

  afterAll(() => {
    global.WebSocket = originalWebSocket;
  });

  beforeEach(() => {
    MockWebSocket.reset();
  });

  it('does not reconnect on every snapshot update when auto-connecting', async () => {
    let statuses: string[] = [];

    function App() {
      const { snapshot, connect, disconnect } = useAgentController('/ws');
      useEffect(() => {
        connect();
        return () => disconnect();
      }, [connect, disconnect]);

      statuses.push(snapshot.status);
      return null;
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    root.render(React.createElement(App));

    await new Promise<void>((resolve) => setTimeout(resolve, 200));

    root.unmount();
    container.remove();

    expect(MockWebSocket.createdUrls.length).toBeLessThanOrEqual(1);
    expect(MockWebSocket.closedUrls.length).toBeLessThanOrEqual(1);
    expect(statuses).toContain('connecting');
  });
});
