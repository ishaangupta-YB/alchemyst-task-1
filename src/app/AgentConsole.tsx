'use client';

import { useRef, useState, useEffect, memo, useCallback } from 'react';
import { useAgentController } from '@/hooks/useAgentController';
import type { ControllerStatus } from '@/lib/controller';
import type { StreamBlock, StreamState, TextBlock, ToolCallBlock } from '@/lib/stream';
import ContextPanel from './ContextPanel';
import TraceTimeline from './TraceTimeline';

const WS_URL = process.env.NEXT_PUBLIC_AGENT_WS_URL ?? '/ws';

export default function AgentConsole(): JSX.Element {
  const { snapshot, sendMessage, connect, disconnect } = useAgentController(WS_URL);
  const [input, setInput] = useState('');
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);
  const [timelineOpen, setTimelineOpen] = useState(true);
  const [backendReachable, setBackendReachable] = useState<boolean | null>(null);
  const [backendMessage, setBackendMessage] = useState<string>('');
  const [buildId, setBuildId] = useState<string>('');
  const [agentUrl, setAgentUrl] = useState<string>('');
  const healthIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const isUserScrolledUpRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    const abortController = new AbortController();

    async function checkBackendHealth() {
      try {
        const response = await fetch('/api/health', {
          signal: abortController.signal,
          cache: 'no-store',
        });
        const data = await response.json();
        if (cancelled) return;

        const reachable = data.agentBackendReachable === true;
        setBackendReachable(reachable);
        setBackendMessage(
          reachable
            ? ''
            : 'Agent backend is not reachable. Start it with `npm run start:backend` (or make sure ws://localhost:4747/ws is available).',
        );
        setBuildId(typeof data.buildId === 'string' ? data.buildId : '');
        setAgentUrl(typeof data.agentUrl === 'string' ? data.agentUrl : '');
      } catch (err) {
        if (cancelled) return;
        setBackendReachable(false);
        setBackendMessage(
          'Unable to reach the console health endpoint. Is the UI server running on port 3000?',
        );
        setBuildId('');
        setAgentUrl('');
      }
    }

    checkBackendHealth();
    healthIntervalRef.current = setInterval(checkBackendHealth, 2000);

    return () => {
      cancelled = true;
      abortController.abort();
      if (healthIntervalRef.current) {
        clearInterval(healthIntervalRef.current);
        healthIntervalRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!backendReachable) return;
    connect();
    return () => disconnect();
  }, [backendReachable, connect, disconnect]);

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!input.trim()) return;
    isUserScrolledUpRef.current = false;
    sendMessage(input);
    setInput('');
  };

  const streamIds = Object.keys(snapshot.streams);

  useEffect(() => {
    const el = chatScrollRef.current;
    if (!el) return;

    const onScroll = (): void => {
      const threshold = 48;
      isUserScrolledUpRef.current =
        el.scrollHeight - el.clientHeight - el.scrollTop > threshold;
    };

    el.addEventListener('scroll', onScroll);
    return () => el.removeEventListener('scroll', onScroll);
  }, []);

  // Auto-scroll the chat to the bottom only when the user is already near the
  // bottom. This avoids fighting user scrolling and prevents unexpected layout
  // shifts when a TOOL_CALL card interrupts the token stream.
  // Use 'auto' instead of 'smooth' because 'smooth' queues overlapping scroll
  // animations when many messages arrive rapidly (common in chaos mode), which
  // makes the stream feel janky rather than fluid.
  useEffect(() => {
    if (!isUserScrolledUpRef.current) {
      chatScrollRef.current?.scrollTo({
        top: chatScrollRef.current.scrollHeight,
        behavior: 'auto',
      });
    }
  }, [snapshot.streams, snapshot.lastProcessedSeq]);

  return (
    <main
      style={{
        display: 'flex',
        flexDirection: 'row',
        height: '100vh',
        overflow: 'hidden',
      }}
    >
      <ContextPanel history={snapshot.contextHistory} />

      <section
        style={{
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          minWidth: 0,
          padding: '1rem',
          gap: '1rem',
        }}
      >
        {backendReachable !== true && (
          <div
            style={{
              padding: '0.75rem',
              borderRadius: '0.375rem',
              background: '#fef3c7',
              color: '#92400e',
              fontSize: '0.875rem',
            }}
          >
            {backendReachable === null
              ? 'Checking agent backend availability...'
              : backendMessage}
          </div>
        )}
        <header
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '0.75rem',
            border: '1px solid #e5e7eb',
            borderRadius: '0.5rem',
          }}
        >
          <h1 style={{ margin: 0, fontSize: '1.25rem' }}>Agent Console</h1>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
            <StatusBadge status={snapshot.status} />
            {snapshot.status === 'error' && (
              <button
                type="button"
                onClick={connect}
                style={{
                  padding: '0.375rem 0.75rem',
                  border: '1px solid #dc2626',
                  borderRadius: '0.375rem',
                  background: '#fff',
                  color: '#dc2626',
                  cursor: 'pointer',
                  fontSize: '0.875rem',
                }}
              >
                Reconnect
              </button>
            )}
          </div>
        </header>

        <div
          ref={chatScrollRef}
          style={{
            flex: 1,
            overflowY: 'auto',
            border: '1px solid #e5e7eb',
            borderRadius: '0.5rem',
            padding: '1rem',
            display: 'flex',
            flexDirection: 'column',
            gap: '1rem',
          }}
        >
          {streamIds.length === 0 && (
            <p style={{ color: '#6b7280' }}>Send a message to start the stream.</p>
          )}
          {streamIds.map((streamId) => (
            <StreamView
              key={streamId}
              streamId={streamId}
              state={snapshot.streams[streamId]}
              selectedBlockId={selectedBlockId}
              onSelectBlock={setSelectedBlockId}
            />
          ))}
        </div>

        <form onSubmit={handleSubmit} style={{ display: 'flex', gap: '0.5rem' }}>
          <input
            type="text"
            value={input}
            onChange={(event) => setInput(event.target.value)}
            placeholder="Ask the agent..."
            style={{
              flex: 1,
              padding: '0.75rem',
              border: '1px solid #d1d5db',
              borderRadius: '0.375rem',
              fontSize: '1rem',
            }}
          />
          <button
            type="submit"
            disabled={snapshot.status !== 'open'}
            style={{
              padding: '0.75rem 1rem',
              border: 'none',
              borderRadius: '0.375rem',
              background: snapshot.status === 'open' ? '#2563eb' : '#9ca3af',
              color: '#fff',
              cursor: snapshot.status === 'open' ? 'pointer' : 'not-allowed',
              fontSize: '1rem',
            }}
          >
            Send
          </button>
        </form>
        <footer
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            justifyContent: 'space-between',
            gap: '0.5rem',
            padding: '0.5rem 0.75rem',
            border: '1px solid #e5e7eb',
            borderRadius: '0.5rem',
            fontSize: '0.75rem',
            color: '#6b7280',
          }}
        >
          <span data-testid="agent-url">
            {agentUrl ? `Agent backend: ${agentUrl}` : 'Agent backend: unknown'}
          </span>
          <span data-testid="build-id">
            {buildId ? `Build: ${buildId.slice(0, 7)}` : 'Build: unknown'}
          </span>
        </footer>
      </section>

      <TraceTimeline
        entries={snapshot.timelineEntries}
        selectedBlockId={selectedBlockId}
        onSelectBlockId={setSelectedBlockId}
        isOpen={timelineOpen}
        onToggleOpen={() => setTimelineOpen((prev) => !prev)}
      />
    </main>
  );
}

const STATUS_COLOR: Record<ControllerStatus, string> = {
  idle: '#6b7280',
  connecting: '#ca8a04',
  open: '#16a34a',
  reconnecting: '#9333ea',
  resuming: '#ca8a04',
  closed: '#6b7280',
  error: '#dc2626',
};

function StatusBadge({ status }: { status: ControllerStatus }): JSX.Element {
  const color = STATUS_COLOR[status];

  return (
    <span
      style={{
        padding: '0.25rem 0.75rem',
        borderRadius: '9999px',
        background: color + '20',
        color,
        fontSize: '0.875rem',
        fontWeight: 600,
        textTransform: 'uppercase',
      }}
    >
      {status}
    </span>
  );
}

function StreamView({
  streamId,
  state,
  selectedBlockId,
  onSelectBlock,
}: {
  streamId: string;
  state: StreamState;
  selectedBlockId: string | null;
  onSelectBlock: (id: string) => void;
}): JSX.Element {
  return (
    <article
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: '0.75rem',
        padding: '1rem',
        border: '1px solid #e5e7eb',
        borderRadius: '0.5rem',
        background: '#f9fafb',
      }}
    >
      <header style={{ fontSize: '0.75rem', color: '#6b7280' }}>{streamId}</header>
      {state.blocks.map((block) => (
        <BlockView
          key={block.id}
          block={block}
          isSelected={block.id === selectedBlockId}
          onSelectBlock={onSelectBlock}
        />
      ))}
    </article>
  );
}

const BlockView = memo(function BlockView({
  block,
  isSelected,
  onSelectBlock,
}: {
  block: StreamBlock;
  isSelected: boolean;
  onSelectBlock: (id: string) => void;
}): JSX.Element {
  const onSelect = useCallback(() => onSelectBlock(block.id), [onSelectBlock, block.id]);
  if (block.kind === 'text') {
    return <TextBlockView block={block} isSelected={isSelected} onSelect={onSelect} />;
  }
  return <ToolCallView block={block} isSelected={isSelected} onSelect={onSelect} />;
});

const TextBlockView = memo(function TextBlockView({
  block,
  isSelected,
  onSelect,
}: {
  block: TextBlock;
  isSelected: boolean;
  onSelect: () => void;
}): JSX.Element {
  return (
    <div
      data-block-id={block.id}
      onClick={onSelect}
      style={{
        whiteSpace: 'pre-wrap',
        lineHeight: 1.6,
        padding: '0.5rem',
        borderRadius: '0.375rem',
        background: '#fff',
        border: `2px solid ${isSelected ? '#3b82f6' : '#e5e7eb'}`,
        cursor: 'pointer',
      }}
    >
      {block.text}
      {block.status === 'streaming' && <span style={{ opacity: 0.6 }}>▋</span>}
    </div>
  );
});

const ToolCallView = memo(function ToolCallView({
  block,
  isSelected,
  onSelect,
}: {
  block: ToolCallBlock;
  isSelected: boolean;
  onSelect: () => void;
}): JSX.Element {
  return (
    <div
      data-block-id={block.id}
      onClick={onSelect}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: '0.5rem',
        padding: '0.75rem',
        borderRadius: '0.375rem',
        background: '#eff6ff',
        border: `2px solid ${isSelected ? '#3b82f6' : '#bfdbfe'}`,
        cursor: 'pointer',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
        <span style={{ fontSize: '0.875rem', fontWeight: 600, color: '#1e40af' }}>
          {block.tool_name}
        </span>
        <span
          style={{
            fontSize: '0.75rem',
            padding: '0.125rem 0.5rem',
            borderRadius: '9999px',
            background: block.status === 'pending' ? '#fef3c7' : '#dcfce7',
            color: block.status === 'pending' ? '#92400e' : '#166534',
          }}
        >
          {block.status === 'pending' ? 'waiting' : 'done'}
        </span>
      </div>
      <pre
        style={{
          margin: 0,
          fontSize: '0.75rem',
          background: '#fff',
          padding: '0.5rem',
          borderRadius: '0.25rem',
          overflow: 'auto',
        }}
      >
        {JSON.stringify(block.args, null, 2)}
      </pre>
      {block.status === 'complete' && (
        <pre
          style={{
            margin: 0,
            fontSize: '0.75rem',
            background: '#f0fdf4',
            padding: '0.5rem',
            borderRadius: '0.25rem',
            overflow: 'auto',
          }}
        >
          {JSON.stringify(block.result, null, 2)}
        </pre>
      )}
    </div>
  );
});
