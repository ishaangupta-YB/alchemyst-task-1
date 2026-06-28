'use client';

import React, { useEffect, useMemo, useState } from 'react';
import {
  contextIds,
  diffAtIndex,
  getChildren,
  snapshotsForContextId,
  type ContextHistory,
  type DiffNode,
  type DiffOp,
  type JsonValue,
} from '@/lib/context';

type ContextPanelProps = {
  history: ContextHistory;
};

export default function ContextPanel({ history }: ContextPanelProps): JSX.Element {
  const ids = useMemo(() => contextIds(history), [history]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedIndex, setSelectedIndex] = useState<number>(0);
  const [isOpen, setIsOpen] = useState(true);

  // Keep the selected context in sync with incoming ids.
  useEffect(() => {
    if (ids.length === 0) {
      setSelectedId(null);
      setSelectedIndex(0);
      return;
    }
    if (!selectedId || !ids.includes(selectedId)) {
      const nextId = ids[0] ?? null;
      setSelectedId(nextId);
      if (nextId) {
        const snaps = snapshotsForContextId(history, nextId);
        setSelectedIndex(Math.max(0, snaps.length - 1));
      } else {
        setSelectedIndex(0);
      }
    }
  }, [ids, selectedId, history]);

  // Snap to the latest snapshot when the selected context grows.
  const snapshots = selectedId ? snapshotsForContextId(history, selectedId) : [];
  useEffect(() => {
    if (snapshots.length > 0) {
      setSelectedIndex((prev) => Math.min(prev, snapshots.length - 1));
    } else {
      setSelectedIndex(0);
    }
  }, [snapshots.length]);

  const diff = useMemo(
    () => (selectedId ? diffAtIndex(history, selectedId, selectedIndex) : null),
    [history, selectedId, selectedIndex],
  );

  const panelWidth = isOpen ? 'min(26rem, 35vw)' : '2.5rem';

  return (
    <aside
      style={{
        width: panelWidth,
        borderRight: '1px solid #e5e7eb',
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
        {isOpen && <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600 }}>Context</h2>}
        <button
          onClick={() => setIsOpen((prev) => !prev)}
          title={isOpen ? 'Collapse context panel' : 'Expand context panel'}
          style={{
            border: 'none',
            background: 'transparent',
            cursor: 'pointer',
            fontSize: '1rem',
            padding: '0.25rem',
            transform: isOpen ? 'rotate(0deg)' : 'rotate(180deg)',
            transition: 'transform 200ms ease',
          }}
        >
          ▶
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
          Context
        </div>
      )}

      {isOpen && (
        <div
          style={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          }}
        >
          {ids.length === 0 ? (
            <div style={{ padding: '1rem', color: '#6b7280', fontSize: '0.875rem' }}>
              No context snapshots received yet.
            </div>
          ) : (
            <>
              <div
                style={{
                  display: 'flex',
                  borderBottom: '1px solid #e5e7eb',
                  overflowX: 'auto',
                }}
              >
                {ids.map((id) => (
                  <button
                    key={id}
                    onClick={() => {
                      setSelectedId(id);
                      const snaps = snapshotsForContextId(history, id);
                      setSelectedIndex(Math.max(0, snaps.length - 1));
                    }}
                    style={{
                      padding: '0.5rem 0.75rem',
                      border: 'none',
                      background: id === selectedId ? '#eff6ff' : '#fff',
                      color: id === selectedId ? '#1e40af' : '#374151',
                      borderBottom:
                        id === selectedId ? '2px solid #3b82f6' : '2px solid transparent',
                      cursor: 'pointer',
                      fontSize: '0.8rem',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {id}
                  </button>
                ))}
              </div>

              <Scrubber
                index={selectedIndex}
                count={snapshots.length}
                seq={snapshots[selectedIndex]?.seq}
                onChange={setSelectedIndex}
              />

              <div style={{ flex: 1, overflow: 'auto', padding: '0.5rem' }}>
                {diff ? (
                  <DiffTree node={diff} />
                ) : (
                  <div style={{ color: '#6b7280', fontSize: '0.875rem' }}>
                    Select a snapshot to inspect.
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </aside>
  );
}

function Scrubber({
  index,
  count,
  seq,
  onChange,
}: {
  index: number;
  count: number;
  seq?: number;
  onChange: (index: number) => void;
}): JSX.Element {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: '0.5rem',
        padding: '0.5rem 0.75rem',
        borderBottom: '1px solid #e5e7eb',
        fontSize: '0.8rem',
      }}
    >
      <button
        onClick={() => onChange(Math.max(0, index - 1))}
        disabled={index <= 0}
        style={{
          border: '1px solid #d1d5db',
          background: '#fff',
          borderRadius: '0.25rem',
          cursor: index <= 0 ? 'not-allowed' : 'pointer',
          padding: '0.25rem 0.5rem',
        }}
      >
        ◀
      </button>
      <span style={{ flex: 1, textAlign: 'center', color: '#374151' }}>
        {index + 1} / {count} {seq !== undefined ? `(seq ${seq})` : ''}
      </span>
      <button
        onClick={() => onChange(Math.min(count - 1, index + 1))}
        disabled={index >= count - 1}
        style={{
          border: '1px solid #d1d5db',
          background: '#fff',
          borderRadius: '0.25rem',
          cursor: index >= count - 1 ? 'not-allowed' : 'pointer',
          padding: '0.25rem 0.5rem',
        }}
      >
        ▶
      </button>
    </div>
  );
}

function DiffTree({ node }: { node: DiffNode }): JSX.Element {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const toggle = (key: string): void => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  return (
    <div style={{ fontFamily: 'monospace', fontSize: '0.8rem' }}>
      <DiffNodeView node={node} path='' expanded={expanded} onToggle={toggle} />
    </div>
  );
}

function DiffNodeView({
  node,
  path,
  expanded,
  onToggle,
}: {
  node: DiffNode;
  path: string;
  expanded: Set<string>;
  onToggle: (key: string) => void;
}): JSX.Element {
  const nodePath = path ? `${path}.${node.key}` : node.key || 'root';
  const children = useMemo(() => getChildren(node), [node]);
  const isExpandable = children.length > 0;
  const isExpanded = expanded.has(nodePath);

  const preview = isExpandable
    ? node.op === 'removed'
      ? formatCollapsedCount(node.oldValue)
      : formatCollapsedCount(node.newValue)
    : null;

  return (
    <div
      style={{
        marginLeft: path ? '0.75rem' : 0,
        borderLeft: path ? '1px dashed #e5e7eb' : 'none',
        paddingLeft: path ? '0.25rem' : 0,
      }}
    >
      <div
        onClick={() => isExpandable && onToggle(nodePath)}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: '0.25rem',
          padding: '0.125rem 0.25rem',
          borderRadius: '0.25rem',
          cursor: isExpandable ? 'pointer' : 'default',
          background: diffBackground(node.op),
        }}
      >
        {isExpandable && (
          <span style={{ fontSize: '0.65rem', color: '#6b7280', userSelect: 'none' }}>
            {isExpanded ? '▼' : '▶'}
          </span>
        )}
        <span style={{ color: '#374151' }}>{node.key || 'context'}</span>
        <span style={{ color: '#9ca3af' }}>:</span>
        {isExpandable ? (
          <span style={{ color: '#6b7280', fontSize: '0.75rem' }}>{preview}</span>
        ) : (
          <ValueView op={node.op} value={node.newValue ?? node.oldValue} />
        )}
        <span style={{ marginLeft: 'auto', fontSize: '0.65rem' }}>{opLabel(node.op)}</span>
      </div>

      {isExpandable && isExpanded && (
        <div>
          {children.map((child) => (
            <DiffNodeView
              key={child.key}
              node={child}
              path={nodePath}
              expanded={expanded}
              onToggle={onToggle}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function formatCollapsedCount(value: JsonValue | undefined): string {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const keys = Object.keys(value);
    return `{${keys.length} key${keys.length === 1 ? '' : 's'}}`;
  }
  if (Array.isArray(value)) {
    return `[${value.length} item${value.length === 1 ? '' : 's'}]`;
  }
  return '';
}

function ValueView({
  value,
  op,
}: {
  value: JsonValue | undefined;
  op: DiffOp;
}): React.ReactNode {
  if (value === null) {
    return <span style={{ color: '#9ca3af' }}>null</span>;
  }
  if (typeof value === 'boolean') {
    return (
      <span style={{ color: diffForeground(op, 'boolean') }}>{value ? 'true' : 'false'}</span>
    );
  }
  if (typeof value === 'number') {
    return <span style={{ color: diffForeground(op, 'number') }}>{value}</span>;
  }
  if (typeof value === 'string') {
    return (
      <span style={{ color: diffForeground(op, 'string'), wordBreak: 'break-word' }}>
        &quot;{truncateString(value)}&quot;
      </span>
    );
  }
  if (Array.isArray(value)) {
    return (
      <span style={{ color: '#6b7280' }}>
        [{value.length} item{value.length === 1 ? '' : 's'}]
      </span>
    );
  }
  if (value !== undefined) {
    return (
      <span style={{ color: '#6b7280' }}>
        {`{${Object.keys(value).length} key${Object.keys(value).length === 1 ? '' : 's'}}`}
      </span>
    );
  }
  return null;
}

function truncateString(value: string, max = 240): string {
  if (value.length <= max) return value;
  return value.slice(0, max) + '…';
}

function diffBackground(op: DiffOp): string {
  switch (op) {
    case 'added':
      return '#dcfce7';
    case 'removed':
      return '#fee2e2';
    case 'modified':
      return '#fef3c7';
    default:
      return 'transparent';
  }
}

function diffForeground(op: DiffOp, kind: 'string' | 'number' | 'boolean'): string {
  if (op === 'removed') return '#991b1b';
  if (op === 'added') return '#166534';
  switch (kind) {
    case 'string':
      return '#166534';
    case 'number':
      return '#1d4ed8';
    case 'boolean':
      return '#7e22ce';
  }
}

function opLabel(op: DiffOp): string {
  switch (op) {
    case 'added':
      return '+ added';
    case 'removed':
      return '− removed';
    case 'modified':
      return '~ changed';
    default:
      return '';
  }
}
