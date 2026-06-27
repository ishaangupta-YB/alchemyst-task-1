'use client';

import { useRef, useState, useEffect } from 'react';
import { useAgentController } from '@/hooks/useAgentController';
import type { StreamBlock, StreamState, TextBlock, ToolCallBlock } from '@/lib/stream';
import ContextPanel from './ContextPanel';
import TraceTimeline from './TraceTimeline';

export default function AgentConsole(): JSX.Element {
  const { snapshot, sendMessage, connect, disconnect } = useAgentController(
    'ws://localhost:4747/ws',
  );
  const [input, setInput] = useState('');
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);
  const [timelineOpen, setTimelineOpen] = useState(true);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    connect();
    return () => disconnect();
  }, [connect, disconnect]);

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!input.trim()) return;
    sendMessage(input);
    setInput('');
  };

  const streamIds = Object.keys(snapshot.streams);

  // Auto-scroll the chat to the bottom as new content streams in.
  useEffect(() => {
    chatScrollRef.current?.scrollTo({
      top: chatScrollRef.current.scrollHeight,
      behavior: 'smooth',
    });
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

function StatusBadge({ status }: { status: string }): JSX.Element {
  const color =
    status === 'open'
      ? '#16a34a'
      : status === 'connecting' || status === 'resuming'
        ? '#ca8a04'
        : status === 'reconnecting'
          ? '#9333ea'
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
          onSelect={() => onSelectBlock(block.id)}
        />
      ))}
    </article>
  );
}

function BlockView({
  block,
  isSelected,
  onSelect,
}: {
  block: StreamBlock;
  isSelected: boolean;
  onSelect: () => void;
}): JSX.Element {
  if (block.kind === 'text') {
    return <TextBlockView block={block} isSelected={isSelected} onSelect={onSelect} />;
  }
  return <ToolCallView block={block} isSelected={isSelected} onSelect={onSelect} />;
}

function TextBlockView({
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
}

function ToolCallView({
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
}
