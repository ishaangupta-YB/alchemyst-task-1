import {
  applyContextSnapshot,
  deepEqual,
  diffAtIndex,
  diffJson,
  emptyContextHistory,
  getChildren,
  type JsonValue,
} from '../context';
import { MessageType } from '../protocol';

describe('deepEqual', () => {
  it('considers identical primitives equal', () => {
    expect(deepEqual(1, 1)).toBe(true);
    expect(deepEqual('a', 'a')).toBe(true);
    expect(deepEqual(true, true)).toBe(true);
    expect(deepEqual(null, null)).toBe(true);
  });

  it('distinguishes primitives of different types', () => {
    expect(deepEqual(1, '1')).toBe(false);
    expect(deepEqual(0, false)).toBe(false);
    expect(deepEqual(null, undefined as unknown as JsonValue)).toBe(false);
  });

  it('compares objects recursively', () => {
    expect(deepEqual({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true);
    expect(deepEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);
  });

  it('compares arrays element-wise', () => {
    expect(deepEqual([1, 2, 3], [1, 2, 3])).toBe(true);
    expect(deepEqual([1, 2, 3], [1, 2, 4])).toBe(false);
    expect(deepEqual([1, [2]], [1, [2]])).toBe(true);
  });
});

describe('diffJson', () => {
  it('reports unchanged for identical primitives', () => {
    const diff = diffJson(5, 5);
    expect(diff.op).toBe('unchanged');
    expect(getChildren(diff)).toEqual([]);
  });

  it('reports added for a root value when old is empty-ish', () => {
    // This path is exercised via diffAtIndex(index=0), but diffJson itself
    // compares the two values; here old is null and new is an object.
    const diff = diffJson(null, { a: 1 });
    expect(diff.op).toBe('modified');
    expect(diff.oldValue).toBe(null);
    expect(diff.newValue).toEqual({ a: 1 });
  });

  it('reports removed keys', () => {
    const diff = diffJson({ a: 1, b: 2 }, { a: 1 });
    expect(diff.op).toBe('modified');
    const bNode = getChildren(diff).find((child) => child.key === 'b');
    expect(bNode?.op).toBe('removed');
    expect(bNode?.oldValue).toBe(2);
  });

  it('reports added keys', () => {
    const diff = diffJson({ a: 1 }, { a: 1, b: 2 });
    expect(diff.op).toBe('modified');
    const bNode = getChildren(diff).find((child) => child.key === 'b');
    expect(bNode?.op).toBe('added');
    expect(bNode?.newValue).toBe(2);
  });

  it('reports changed values', () => {
    const diff = diffJson({ a: 1 }, { a: 2 });
    expect(diff.op).toBe('modified');
    const aNode = getChildren(diff).find((child) => child.key === 'a');
    expect(aNode?.op).toBe('modified');
    expect(aNode?.oldValue).toBe(1);
    expect(aNode?.newValue).toBe(2);
  });

  it('handles nested object changes', () => {
    const diff = diffJson(
      { user: { name: 'Ada', age: 30 } },
      { user: { name: 'Ada', age: 31 } },
    );
    expect(diff.op).toBe('modified');
    const userNode = getChildren(diff).find((child) => child.key === 'user');
    expect(userNode?.op).toBe('modified');
    const ageNode = (userNode ? getChildren(userNode) : []).find((child) => child.key === 'age');
    expect(ageNode?.op).toBe('modified');
    expect(ageNode?.oldValue).toBe(30);
    expect(ageNode?.newValue).toBe(31);
  });

  it('treats differing arrays as modified leaves', () => {
    const diff = diffJson([1, 2], [1, 2, 3]);
    expect(diff.op).toBe('modified');
    expect(getChildren(diff)).toEqual([]);
    expect(diff.oldValue).toEqual([1, 2]);
    expect(diff.newValue).toEqual([1, 2, 3]);
  });

  it('reports unchanged for deeply equal objects', () => {
    const diff = diffJson({ a: { b: [{ c: 1 }] } }, { a: { b: [{ c: 1 }] } });
    expect(diff.op).toBe('unchanged');
  });
});

describe('ContextHistory', () => {
  it('starts empty', () => {
    expect(emptyContextHistory()).toEqual({ contexts: {} });
  });

  it('appends a snapshot for a new context id', () => {
    const msg = {
      type: MessageType.CONTEXT_SNAPSHOT as const,
      seq: 1,
      context_id: 'ctx_01',
      data: { report: 'Q3' },
    };
    const next = applyContextSnapshot(emptyContextHistory(), msg);
    expect(next.contexts.ctx_01).toHaveLength(1);
    expect(next.contexts.ctx_01?.[0]?.seq).toBe(1);
    expect(next.contexts.ctx_01?.[0]?.contextId).toBe('ctx_01');
  });

  it('keeps snapshots for different context ids separate', () => {
    const a = {
      type: MessageType.CONTEXT_SNAPSHOT as const,
      seq: 1,
      context_id: 'ctx_a',
      data: {},
    };
    const b = {
      type: MessageType.CONTEXT_SNAPSHOT as const,
      seq: 2,
      context_id: 'ctx_b',
      data: {},
    };
    const next = applyContextSnapshot(applyContextSnapshot(emptyContextHistory(), a), b);
    expect(next.contexts.ctx_a).toHaveLength(1);
    expect(next.contexts.ctx_b).toHaveLength(1);
  });

  it('preserves previous snapshots when appending', () => {
    const first = {
      type: MessageType.CONTEXT_SNAPSHOT as const,
      seq: 1,
      context_id: 'ctx_01',
      data: { a: 1 },
    };
    const second = {
      type: MessageType.CONTEXT_SNAPSHOT as const,
      seq: 2,
      context_id: 'ctx_01',
      data: { a: 2 },
    };
    const history = applyContextSnapshot(
      applyContextSnapshot(emptyContextHistory(), first),
      second,
    );
    expect(history.contexts.ctx_01).toHaveLength(2);
    expect(history.contexts.ctx_01?.[1]?.data).toEqual({ a: 2 });
  });
});

describe('diffAtIndex', () => {
  it('returns null for an unknown context', () => {
    expect(diffAtIndex(emptyContextHistory(), 'missing', 0)).toBeNull();
  });

  it('renders the first snapshot as added', () => {
    const msg = {
      type: MessageType.CONTEXT_SNAPSHOT as const,
      seq: 1,
      context_id: 'ctx_01',
      data: { report: 'Q3', sections: ['revenue'] },
    };
    const history = applyContextSnapshot(emptyContextHistory(), msg);
    const diff = diffAtIndex(history, 'ctx_01', 0);
    expect(diff?.op).toBe('added');
    expect(diff?.newValue).toEqual(msg.data);
  });

  it('computes a diff against the previous snapshot', () => {
    const first = {
      type: MessageType.CONTEXT_SNAPSHOT as const,
      seq: 1,
      context_id: 'ctx_01',
      data: { report: 'Q3', sections: ['revenue'] },
    };
    const second = {
      type: MessageType.CONTEXT_SNAPSHOT as const,
      seq: 2,
      context_id: 'ctx_01',
      data: { report: 'Q3', sections: ['revenue', 'ops'], pages: 47 },
    };
    const history = applyContextSnapshot(
      applyContextSnapshot(emptyContextHistory(), first),
      second,
    );
    const diff = diffAtIndex(history, 'ctx_01', 1);
    expect(diff?.op).toBe('modified');
    const pagesNode = (diff ? getChildren(diff) : []).find((child) => child.key === 'pages');
    const sectionsNode = (diff ? getChildren(diff) : []).find((child) => child.key === 'sections');
    expect(pagesNode?.op).toBe('added');
    expect(sectionsNode?.op).toBe('modified');
  });

  it('diffs objects with no shared keys as all added/removed', () => {
    const diff = diffJson({ a: 1, b: 2 }, { c: 3, d: 4 });
    expect(diff.op).toBe('modified');
    expect(getChildren(diff).map((child) => [child.key, child.op])).toEqual([
      ['a', 'removed'],
      ['b', 'removed'],
      ['c', 'added'],
      ['d', 'added'],
    ]);
  });

  it('reports type changes as modified leaves', () => {
    const diff = diffJson({ value: 1 }, { value: '1' });
    const valueNode = getChildren(diff).find((child) => child.key === 'value');
    expect(valueNode?.op).toBe('modified');
    expect(valueNode?.oldValue).toBe(1);
    expect(valueNode?.newValue).toBe('1');
    expect((valueNode ? getChildren(valueNode) : [])).toEqual([]);
  });

  it('handles empty objects and arrays', () => {
    expect(diffJson({}, {}).op).toBe('unchanged');
    expect(diffJson([], []).op).toBe('unchanged');
    expect(diffJson({}, { a: 1 }).op).toBe('modified');
    expect(diffJson({ a: 1 }, {}).op).toBe('modified');
  });

  it('reports nested object additions and removals', () => {
    const diff = diffJson(
      { user: { name: 'Ada' } },
      { user: { name: 'Ada', age: 36 }, org: 'Alchemyst' },
    );
    expect(diff.op).toBe('modified');
    const orgNode = getChildren(diff).find((child) => child.key === 'org');
    expect(orgNode?.op).toBe('added');

    const userNode = getChildren(diff).find((child) => child.key === 'user');
    const ageNode = (userNode ? getChildren(userNode) : []).find((child) => child.key === 'age');
    expect(ageNode?.op).toBe('added');
  });

  it('keeps unrelated nested branches unchanged', () => {
    const diff = diffJson(
      { a: { deep: { value: 1 } }, b: 2 },
      { a: { deep: { value: 1 } }, b: 3 },
    );
    expect(diff.op).toBe('modified');
    const aNode = getChildren(diff).find((child) => child.key === 'a');
    expect(aNode?.op).toBe('unchanged');
    const bNode = getChildren(diff).find((child) => child.key === 'b');
    expect(bNode?.op).toBe('modified');
  });

  it('returns null for out-of-range snapshot indexes', () => {
    const msg = {
      type: MessageType.CONTEXT_SNAPSHOT as const,
      seq: 1,
      context_id: 'ctx_01',
      data: { report: 'Q3' },
    };
    const history = applyContextSnapshot(emptyContextHistory(), msg);
    expect(diffAtIndex(history, 'ctx_01', -1)).toBeNull();
    expect(diffAtIndex(history, 'ctx_01', 5)).toBeNull();
  });
});
