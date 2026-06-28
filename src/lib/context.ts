import { type ContextSnapshotMessage } from './protocol';

/**
 * JSON values as produced by the mock agent server. Keeping the type narrower
 * than `unknown` lets the diff engine reason about shapes without casts.
 */
export type JsonPrimitive = string | number | boolean | null;
export type JsonArray = JsonValue[];
export type JsonObject = { readonly [key: string]: JsonValue };
export type JsonValue = JsonPrimitive | JsonObject | JsonArray;

export function isObject(value: JsonValue | undefined): value is JsonObject {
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
 *
 * Children are no longer pre-computed. The UI expands a node lazily through
 * `getChildren(node)`, which derives child nodes from `oldValue`/`newValue`
 * and `op` on demand. This keeps the initial diff computation cheap for
 * large 500KB+ snapshots while preserving the same rendering semantics.
 */
export type DiffOp = 'unchanged' | 'added' | 'removed' | 'modified';

export type DiffNode = {
  key: string;
  op: DiffOp;
  oldValue?: JsonValue;
  newValue?: JsonValue;
};

function buildValueNode(key: string, value: JsonValue, op: DiffOp): DiffNode {
  return {
    key,
    op,
    ...(op === 'removed' ? { oldValue: value } : { newValue: value }),
  };
}

/**
 * Lazily compute the child diff nodes for an expandable object node.
 *
 * Arrays remain opaque leaves, matching the diff policy in `diffJson`.
 */
export function getChildren(node: DiffNode): DiffNode[] {
  const { op, oldValue, newValue } = node;

  if (op === 'added') {
    if (isObject(newValue)) {
      return Object.keys(newValue)
        .sort()
        .map((childKey) => buildValueNode(childKey, newValue[childKey] as JsonValue, 'added'));
    }
    return [];
  }

  if (op === 'removed') {
    if (isObject(oldValue)) {
      return Object.keys(oldValue)
        .sort()
        .map((childKey) => buildValueNode(childKey, oldValue[childKey] as JsonValue, 'removed'));
    }
    return [];
  }

  if (op === 'unchanged') {
    const value = newValue ?? oldValue;
    if (isObject(value)) {
      return Object.keys(value)
        .sort()
        .map((childKey) => buildValueNode(childKey, value[childKey] as JsonValue, 'unchanged'));
    }
    return [];
  }

  // modified: descend into both objects key-by-key. If the values are not both
  // objects, there are no children (the node is a leaf change).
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

    return children;
  }

  return [];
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
    // Only determine whether the object changed; the per-key diff is built
    // lazily by `getChildren(node)` when the user expands the node.
    const oldKeys = Object.keys(oldValue);
    const newKeys = Object.keys(newValue);
    let hasChange = oldKeys.length !== newKeys.length;

    if (!hasChange) {
      for (const objectKey of oldKeys) {
        if (!deepEqual(oldValue[objectKey] as JsonValue, newValue[objectKey] as JsonValue)) {
          hasChange = true;
          break;
        }
      }
    }

    return {
      key,
      op: hasChange ? 'modified' : 'unchanged',
      oldValue,
      newValue,
    };
  }

  return {
    key,
    op: 'modified',
    oldValue,
    newValue,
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
