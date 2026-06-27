import { type ContextSnapshotMessage } from './protocol';

/**
 * JSON values as produced by the mock agent server. Keeping the type narrower
 * than `unknown` lets the diff engine reason about shapes without casts.
 */
export type JsonPrimitive = string | number | boolean | null;
export type JsonArray = JsonValue[];
export type JsonObject = { readonly [key: string]: JsonValue };
export type JsonValue = JsonPrimitive | JsonObject | JsonArray;

export function isObject(value: JsonValue): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function deepEqual(a: JsonValue, b: JsonValue): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return a === b;

  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index] as JsonValue));
  }

  if (isObject(a) && isObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(
      (key) => key in b && deepEqual(a[key] as JsonValue, b[key] as JsonValue),
    );
  }

  return false;
}

/**
 * A single node in a recursive JSON diff tree.
 *
 * - `key`: the property name (or root marker "") for this node.
 * - `op`: how this node changed between the old and new snapshot.
 * - `oldValue` / `newValue`: populated for leaf changes and for object/array
 *   parents so the UI can show a preview even when collapsed.
 * - `children`: populated when the underlying value is an object, so nested
 *   changes can be expanded lazily. Arrays are treated as opaque leaves.
 */
export type DiffOp = 'unchanged' | 'added' | 'removed' | 'modified';

export type DiffNode = {
  key: string;
  op: DiffOp;
  oldValue?: JsonValue;
  newValue?: JsonValue;
  children: DiffNode[];
};

function valueChildren(parentKey: string, value: JsonValue, op: DiffOp): DiffNode[] {
  if (!isObject(value)) {
    return [];
  }
  return Object.keys(value)
    .sort()
    .map((key) => buildValueNode(key, value[key] as JsonValue, op));
}

function buildValueNode(key: string, value: JsonValue, op: DiffOp): DiffNode {
  return {
    key,
    op,
    ...(op === 'removed' ? { oldValue: value } : { newValue: value }),
    children: valueChildren(key, value, op),
  };
}

/**
 * Compute a recursive diff between two JSON values.
 *
 * Objects are walked key-by-key so added/removed/changed keys are reported
 * individually. Arrays are treated as opaque scalar values: if they differ,
 * the whole array is reported as modified. This avoids the index-shift
 * ambiguity that makes array diffs expensive and often confusing.
 */
export function diffJson(oldValue: JsonValue, newValue: JsonValue, key = ''): DiffNode {
  if (deepEqual(oldValue, newValue)) {
    return buildValueNode(key, newValue, 'unchanged');
  }

  if (isObject(oldValue) && isObject(newValue)) {
    const allKeys = Array.from(
      new Set([...Object.keys(oldValue), ...Object.keys(newValue)]),
    ).sort();
    const children: DiffNode[] = [];

    for (const childKey of allKeys) {
      const hasOld = childKey in oldValue;
      const hasNew = childKey in newValue;

      if (hasOld && hasNew) {
        children.push(
          diffJson(
            oldValue[childKey] as JsonValue,
            newValue[childKey] as JsonValue,
            childKey,
          ),
        );
      } else if (hasNew) {
        children.push(buildValueNode(childKey, newValue[childKey] as JsonValue, 'added'));
      } else {
        children.push(buildValueNode(childKey, oldValue[childKey] as JsonValue, 'removed'));
      }
    }

    const hasChange = children.some((child) => child.op !== 'unchanged');
    return {
      key,
      op: hasChange ? 'modified' : 'unchanged',
      oldValue,
      newValue,
      children,
    };
  }

  return {
    key,
    op: 'modified',
    oldValue,
    newValue,
    children: [],
  };
}

/**
 * A snapshot of context data captured from a server CONTEXT_SNAPSHOT message.
 */
export type ContextSnapshot = {
  seq: number;
  contextId: string;
  data: JsonValue;
  receivedAt: number;
};

/**
 * Map of context_id to the ordered list of snapshots received for that id.
 */
export type ContextHistory = {
  contexts: Record<string, ContextSnapshot[]>;
};

export function emptyContextHistory(): ContextHistory {
  return { contexts: {} };
}

export function applyContextSnapshot(
  history: ContextHistory,
  msg: ContextSnapshotMessage,
): ContextHistory {
  const existing = history.contexts[msg.context_id] ?? [];
  const snapshot: ContextSnapshot = {
    seq: msg.seq,
    contextId: msg.context_id,
    data: msg.data as JsonValue,
    receivedAt: Date.now(),
  };

  return {
    contexts: {
      ...history.contexts,
      [msg.context_id]: [...existing, snapshot],
    },
  };
}

/**
 * Return the list of context_ids known to the history, sorted for stable UI
 * rendering.
 */
export function contextIds(history: ContextHistory): string[] {
  return Object.keys(history.contexts).sort();
}

/**
 * Return the ordered snapshots for a context_id. If the context is unknown,
 * an empty array is returned.
 */
export function snapshotsForContextId(
  history: ContextHistory,
  contextId: string,
): ContextSnapshot[] {
  return history.contexts[contextId] ?? [];
}

/**
 * Compute the diff tree to display at a given snapshot index for a context.
 *
 * - Index 0 (the first snapshot) is rendered as an "added" root so every key
 *   is shown as newly introduced context.
 * - Later indexes render the diff from the previous snapshot.
 */
export function diffAtIndex(
  history: ContextHistory,
  contextId: string,
  index: number,
): DiffNode | null {
  const snapshots = snapshotsForContextId(history, contextId);
  if (index < 0 || index >= snapshots.length) {
    return null;
  }

  const current = snapshots[index];
  if (!current) return null;

  if (index === 0) {
    return buildValueNode('', current.data, 'added');
  }

  const previous = snapshots[index - 1];
  if (!previous) return null;

  return diffJson(previous.data, current.data);
}

export type SnapshotSelection = {
  contextId: string;
  index: number;
};
