'use client';

import { useRef, useState, useEffect } from 'react';
import { useAgentController } from '@/hooks/useAgentController';
import { MessageType } from '@/lib/protocol';
import type { StreamBlock, StreamState, ToolCallBlock } from '@/lib/stream';

export default function AgentConsole(): JSX.Element {
  const { snapshot, sendMessage, connect, disconnect } = useAgentController(
    'ws://localhost:4747/ws',
  );
  const [input, setInput] = useState('');
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    connect();
    return () => disconnect();
  }, [connect, disconnect]);

  useEffect(() => {
    scrollRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [snapshot.streams, snapshot.lastProcessedSeq]);

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!input.trim()) return;
    sendMessage(input);
    setInput('');
  };

  const streamIds = Object.keys(snapshot.streams);

  return (
    <main
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100vh',
        maxWidth: '48rem',
        margin: '0 auto',
        padding: '1rem',
        gap: '1rem',
      }}
    >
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
        <StatusBadge status={snapshot.status} />
      </header>

      <section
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
          <StreamView key={streamId} streamId={streamId} state={snapshot.streams[streamId]} />
        ))}
        <div ref={scrollRef} />
      </section>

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
    </main>
  );
}

function StatusBadge({ status }: { status: string }): JSX.Element {
  const color =
    status === 'open'
      ? '#16a34a'
      : status === 'connecting'
        ? '#ca8a04'
        : status === 'error'
          ? '#dc2626'
          : '#6b7280';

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

function StreamView({ streamId, state }: { streamId: string; state: StreamState }): JSX.Element {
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
      {state.blocks.map((block, index) => (
        <BlockView key={`${block.kind}-${index}`} block={block} />
      ))}
    </article>
  );
}

function BlockView({ block }: { block: StreamBlock }): JSX.Element {
  if (block.kind === 'text') {
    return <TextBlockView block={block} />;
  }
  return <ToolCallView block={block} />;
}

function TextBlockView({ block }: { block: Extract<StreamBlock, { kind: 'text' }> }): JSX.Element {
  return (
    <div
      style={{
        whiteSpace: 'pre-wrap',
        lineHeight: 1.6,
        padding: '0.5rem',
        borderRadius: '0.375rem',
        background: '#fff',
        border: '1px solid #e5e7eb',
      }}
    >
      {block.text}
      {block.status === 'streaming' && <span style={{ opacity: 0.6 }}>▋</span>}
    </div>
  );
}

function ToolCallView({ block }: { block: ToolCallBlock }): JSX.Element {
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: '0.5rem',
        padding: '0.75rem',
        borderRadius: '0.375rem',
        background: '#eff6ff',
        border: '1px solid #bfdbfe',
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
}
