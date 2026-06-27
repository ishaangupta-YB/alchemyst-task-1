'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  filterTimelineEntries,
  type TimelineEntry,
  type TimelineFilter,
} from '@/lib/timeline';

const KIND_LABELS: Record<TimelineEntry['kind'], string> = {
  token_batch: 'Tokens',
  tool_call: 'Tool call',
  tool_result: 'Tool result',
  context_snapshot: 'Context',
  ping: 'Ping',
  pong: 'Pong',
  stream_end: 'Stream end',
  error: 'Error',
  user_message: 'User',
  tool_ack: 'Ack',
};

const KIND_ORDER: TimelineEntry['kind'][] = [
  'token_batch',
  'tool_call',
  'tool_result',
  'context_snapshot',
  'ping',
  'pong',
  'stream_end',
  'error',
  'user_message',
  'tool_ack',
];

type TraceTimelineProps = {
  entries: TimelineEntry[];
  selectedBlockId: string | null;
  onSelectBlockId: (id: string | null) => void;
  isOpen: boolean;
  onToggleOpen: () => void;
};

export default function TraceTimeline({
  entries,
  selectedBlockId,
  onSelectBlockId,
  isOpen,
  onToggleOpen,
}: TraceTimelineProps): JSX.Element {
  const [filter, setFilter] = useState<TimelineFilter>({});
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const listRef = useRef<HTMLDivElement | null>(null);
  const selectedRef = useRef<HTMLDivElement | null>(null);

  const filtered = useMemo(
    () => filterTimelineEntries(entries, filter),
    [entries, filter],
  );

  useEffect(() => {
    if (selectedBlockId && selectedRef.current) {
      selectedRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      return;
    }
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' });
  }, [filtered, selectedBlockId]);

  const toggleExpanded = (id: string): void => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const toggleKind = (kind: TimelineEntry['kind']): void => {
    setFilter((prev) => {
      const kinds = new Set(prev.kinds ?? KIND_ORDER);
      if (kinds.has(kind)) {
        kinds.delete(kind);
      } else {
        kinds.add(kind);
      }
      if (kinds.size === KIND_ORDER.length) {
        return { ...prev, kinds: undefined };
      }
      return { ...prev, kinds: Array.from(kinds) };
    });
  };

  const setQuery = (query: string): void => {
    setFilter((prev) => ({ ...prev, query }));
  };

  const panelWidth = isOpen ? 'min(28rem, 40vw)' : '2.5rem';

  return (
    <aside
      style={{
        width: panelWidth,
        borderLeft: '1px solid #e5e7eb',
        display: 'flex',
        flexDirection: 'column',
        background: '#fff',
        transition: 'width 200ms ease',
        overflow: 'hidden',
      }}
    >
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: isOpen ? '0.75rem' : '0.75rem 0.5rem',
          borderBottom: '1px solid #e5e7eb',
          minHeight: '3rem',
        }}
      >
        {isOpen && (
          <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600 }}>Trace Timeline</h2>
        )}
        <button
          onClick={onToggleOpen}
          title={isOpen ? 'Collapse timeline' : 'Expand timeline'}
          style={{
            border: 'none',
            background: 'transparent',
            cursor: 'pointer',
            fontSize: '1rem',
            padding: '0.25rem',
            transform: isOpen ? 'rotate(180deg)' : 'none',
            transition: 'transform 200ms ease',
          }}
        >
          ◀
        </button>
      </header>

      {!isOpen && (
        <div
          style={{
            writingMode: 'vertical-rl',
            textOrientation: 'mixed',
            padding: '0.75rem 0.25rem',
            fontSize: '0.75rem',
            color: '#6b7280',
            letterSpacing: '0.05em',
          }}
        >
          Trace Timeline
        </div>
      )}

      {isOpen && (
        <>
          <FilterBar filter={filter} onToggleKind={toggleKind} onQueryChange={setQuery} />
          <div
            ref={listRef}
            style={{
              flex: 1,
              overflowY: 'auto',
              padding: '0.5rem',
              display: 'flex',
              flexDirection: 'column',
              gap: '0.25rem',
            }}
          >
            {filtered.length === 0 && (
              <div style={{ color: '#9ca3af', fontSize: '0.875rem', padding: '0.5rem' }}>
                No events match the current filter.
              </div>
            )}
            {filtered.map((entry) => (
              <TimelineRow
                key={entry.id}
                entry={entry}
                isSelected={'targetId' in entry && entry.targetId === selectedBlockId}
                isExpanded={expandedIds.has(entry.id)}
                onToggleExpand={() => toggleExpanded(entry.id)}
                onSelect={() =>
                  'targetId' in entry ? onSelectBlockId(entry.targetId) : onSelectBlockId(null)
                }
                ref={
                  'targetId' in entry && entry.targetId === selectedBlockId ? selectedRef : undefined
                }
              />
            ))}
          </div>
        </>
      )}
    </aside>
  );
}

function FilterBar({
  filter,
  onToggleKind,
  onQueryChange,
}: {
  filter: TimelineFilter;
  onToggleKind: (kind: TimelineEntry['kind']) => void;
  onQueryChange: (query: string) => void;
}): JSX.Element {
  const activeKinds = new Set(filter.kinds ?? KIND_ORDER);

  return (
    <div
      style={{
        borderBottom: '1px solid #e5e7eb',
        padding: '0.5rem',
        display: 'flex',
        flexDirection: 'column',
        gap: '0.5rem',
      }}
    >
      <input
        type="text"
        placeholder="Search events..."
        onChange={(event) => onQueryChange(event.target.value)}
        style={{
          padding: '0.375rem 0.5rem',
          border: '1px solid #d1d5db',
          borderRadius: '0.25rem',
          fontSize: '0.875rem',
        }}
      />
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.25rem' }}>
        {KIND_ORDER.map((kind) => (
          <button
            key={kind}
            onClick={() => onToggleKind(kind)}
            style={{
              fontSize: '0.65rem',
              padding: '0.125rem 0.375rem',
              borderRadius: '9999px',
              border: '1px solid #d1d5db',
              background: activeKinds.has(kind) ? '#eff6ff' : '#f9fafb',
              color: activeKinds.has(kind) ? '#1e40af' : '#6b7280',
              cursor: 'pointer',
            }}
          >
            {KIND_LABELS[kind]}
          </button>
        ))}
      </div>
    </div>
  );
}

const TimelineRow = React.memo(
  React.forwardRef<HTMLDivElement, {
    entry: TimelineEntry;
    isSelected: boolean;
    isExpanded: boolean;
    onToggleExpand: () => void;
    onSelect: () => void;
  }>(function TimelineRow({ entry, isSelected, isExpanded, onToggleExpand, onSelect }, ref) {
    const baseStyle: React.CSSProperties = {
      padding: '0.5rem',
      borderRadius: '0.375rem',
      fontSize: '0.8rem',
      cursor: 'pointer',
      border: '1px solid transparent',
      background: isSelected ? '#eff6ff' : '#f9fafb',
      borderColor: isSelected ? '#3b82f6' : 'transparent',
    };

    switch (entry.kind) {
      case 'token_batch':
        return (
          <div ref={ref} style={baseStyle} onClick={onSelect}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <span
                style={{
                  fontSize: '0.65rem',
                  padding: '0.125rem 0.375rem',
                  borderRadius: '9999px',
                  background: '#dbeafe',
                  color: '#1e40af',
                }}
              >
                Tokens
              </span>
              <span style={{ fontWeight: 500 }}>
                Streamed {entry.count} token{entry.count === 1 ? '' : 's'} (
                {((entry.endTime - entry.startTime) / 1000).toFixed(2)}s)
              </span>
              <button
                onClick={(event) => {
                  event.stopPropagation();
                  onToggleExpand();
                }}
                style={{
                  marginLeft: 'auto',
                  border: 'none',
                  background: 'transparent',
                  cursor: 'pointer',
                  fontSize: '0.75rem',
                  color: '#6b7280',
                }}
              >
                {isExpanded ? 'Collapse' : 'Expand'}
              </button>
            </div>
            {isExpanded && (
              <pre
                style={{
                  margin: '0.5rem 0 0',
                  padding: '0.5rem',
                  background: '#fff',
                  borderRadius: '0.25rem',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  fontSize: '0.75rem',
                  maxHeight: '10rem',
                  overflow: 'auto',
                }}
              >
                {entry.text}
              </pre>
            )}
          </div>
        );

      case 'tool_call':
        return (
          <div ref={ref} style={baseStyle} onClick={onSelect}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <span
                style={{
                  fontSize: '0.65rem',
                  padding: '0.125rem 0.375rem',
                  borderRadius: '9999px',
                  background: '#fef3c7',
                  color: '#92400e',
                }}
              >
                Tool
              </span>
              <span style={{ fontWeight: 600 }}>{entry.toolName}</span>
              <span style={{ color: '#6b7280', fontSize: '0.7rem' }}>call {entry.callId}</span>
            </div>
            <pre
              style={{
                margin: '0.25rem 0 0',
                fontSize: '0.75rem',
                background: '#fff',
                padding: '0.375rem',
                borderRadius: '0.25rem',
                overflow: 'auto',
              }}
            >
              {JSON.stringify(entry.args, null, 2)}
            </pre>
          </div>
        );

      case 'tool_result':
        return (
          <div
            ref={ref}
            style={{
              ...baseStyle,
              marginLeft: '1rem',
              borderLeft: '2px solid #22c55e',
            }}
            onClick={onSelect}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <span
                style={{
                  fontSize: '0.65rem',
                  padding: '0.125rem 0.375rem',
                  borderRadius: '9999px',
                  background: '#dcfce7',
                  color: '#166534',
                }}
              >
                Result
              </span>
              <span style={{ fontSize: '0.7rem', color: '#6b7280' }}>{entry.callId}</span>
            </div>
            <pre
              style={{
                margin: '0.25rem 0 0',
                fontSize: '0.75rem',
                background: '#fff',
                padding: '0.375rem',
                borderRadius: '0.25rem',
                overflow: 'auto',
              }}
            >
              {JSON.stringify(entry.result, null, 2)}
            </pre>
          </div>
        );

      case 'tool_ack':
        return (
          <div
            style={{
              ...baseStyle,
              marginLeft: '1rem',
              borderLeft: '2px solid #a855f7',
              opacity: 0.8,
            }}
          >
            <span
              style={{
                fontSize: '0.65rem',
                padding: '0.125rem 0.375rem',
                borderRadius: '9999px',
                background: '#f3e8ff',
                color: '#6b21a8',
              }}
            >
              Ack
            </span>{' '}
            <span style={{ fontSize: '0.7rem', color: '#6b7280' }}>{entry.callId}</span>
          </div>
        );

      case 'context_snapshot':
        return (
          <div style={baseStyle}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <span
                style={{
                  fontSize: '0.65rem',
                  padding: '0.125rem 0.375rem',
                  borderRadius: '9999px',
                  background: '#e0e7ff',
                  color: '#3730a3',
                }}
              >
                Context
              </span>
              <span style={{ fontSize: '0.75rem' }}>{entry.contextId}</span>
            </div>
          </div>
        );

      case 'ping':
        return (
          <div style={{ ...baseStyle, opacity: 0.7 }}>
            <span
              style={{
                fontSize: '0.65rem',
                padding: '0.125rem 0.375rem',
                borderRadius: '9999px',
                background: '#fee2e2',
                color: '#991b1b',
              }}
            >
              Ping
            </span>{' '}
            <span style={{ fontFamily: 'monospace', fontSize: '0.75rem' }}>
              {entry.challenge || '(empty)'}
            </span>
          </div>
        );

      case 'pong':
        return (
          <div style={{ ...baseStyle, opacity: 0.7 }}>
            <span
              style={{
                fontSize: '0.65rem',
                padding: '0.125rem 0.375rem',
                borderRadius: '9999px',
                background: '#dcfce7',
                color: '#166534',
              }}
            >
              Pong
            </span>{' '}
            <span style={{ fontFamily: 'monospace', fontSize: '0.75rem' }}>
              {entry.echo || '(empty)'}
            </span>
          </div>
        );

      case 'stream_end':
        return (
          <div style={{ ...baseStyle, opacity: 0.7 }}>
            <span
              style={{
                fontSize: '0.65rem',
                padding: '0.125rem 0.375rem',
                borderRadius: '9999px',
                background: '#f3f4f6',
                color: '#374151',
              }}
            >
              End
            </span>{' '}
            <span style={{ fontSize: '0.75rem' }}>{entry.streamId}</span>
          </div>
        );

      case 'error':
        return (
          <div style={{ ...baseStyle, background: '#fef2f2', borderColor: '#fca5a5' }}>
            <span
              style={{
                fontSize: '0.65rem',
                padding: '0.125rem 0.375rem',
                borderRadius: '9999px',
                background: '#fee2e2',
                color: '#991b1b',
              }}
            >
              Error
            </span>{' '}
            <span style={{ fontWeight: 600 }}>{entry.code}</span>{' '}
            <span style={{ fontSize: '0.75rem' }}>{entry.message}</span>
          </div>
        );

      case 'user_message':
        return (
          <div style={{ ...baseStyle, opacity: 0.8 }}>
            <span
              style={{
                fontSize: '0.65rem',
                padding: '0.125rem 0.375rem',
                borderRadius: '9999px',
                background: '#e5e7eb',
                color: '#374151',
              }}
            >
              User
            </span>{' '}
            <span style={{ fontSize: '0.8rem' }}>{entry.content}</span>
          </div>
        );
    }
  }),
);
