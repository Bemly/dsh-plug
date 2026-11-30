import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RagStore } from '../lib/rag-store.js';

function createStore(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rag-store-'));
  const path = join(directory, 'memory.sqlite');
  const store = RagStore.open(path);
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { store, path };
}

test('initializes the SQLite schema and pragmas', (t) => {
  const { store } = createStore(t);

  assert.equal(store.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(store.db.prepare('PRAGMA synchronous').get().synchronous, 1);
  assert.equal(store.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 3);

  const tables = store.db.prepare(`
    SELECT name FROM sqlite_master
    WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'
    ORDER BY name
  `).all().map((row) => row.name);
  for (const name of ['meta', 'entities', 'entity_aliases', 'memories', 'memory_entities', 'memory_fts']) {
    assert.ok(tables.includes(name), `missing table ${name}`);
  }

  const memoryColumns = store.db.prepare('PRAGMA table_info(memories)').all().map((row) => row.name);
  assert.deepEqual(memoryColumns, [
    'id', 'layer', 'seq', 'role', 'text', 'tags', 'files', 'images', 'embedding',
    'embedding_dim', 'pinned', 'source', 'speaker_id', 'speaker_name', 'subject_id',
    'subject_name', 'group_id', 'session_id', 'identity_source', 'created_at',
    'updated_at', 'provider', 'model',
  ]);

  assert.equal(store.getMeta('model'), 'conan-embedding-v1');
  assert.equal(store.getMeta('missing', 'fallback'), 'fallback');
  assert.deepEqual(store.getState(), { nextSeq: 1, nextShortSeq: 1, dreamState: {} });
});

test('saves, lists, finds, updates, and deletes long memories', (t) => {
  const { store } = createStore(t);
  store.saveLong({
    id: 'mem_1',
    text: '第一条长期记忆',
    tags: ['偏好', '测试'],
    files: ['/tmp/a.txt'],
    images: [{ attachmentId: 'abc123' }],
    pinned: true,
    source: 'manual',
    speakerId: 'speaker-1',
    speakerName: 'Speaker',
    subjectId: 'subject-1',
    subjectName: 'Subject',
    groupId: 'group-1',
    sessionId: 'session-1',
    identitySource: 'alias',
    provider: 'provider',
    model: 'embedding-model',
    createdAt: '2026-02-01T00:00:00.000Z',
    updatedAt: '2026-02-01T00:00:00.000Z',
  });
  store.saveLong({
    id: 'mem_2',
    text: '第二条长期记忆',
    tags: [],
    model: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });

  assert.equal(store.countLong(), 2);
  assert.deepEqual(store.listLong().map((item) => item.id), ['mem_1', 'mem_2']);
  assert.equal(store.listLong()[1].model, null);
  const found = store.findLongByText('第一条长期记忆');
  assert.equal(found.id, 'mem_1');
  assert.deepEqual(found.tags, ['偏好', '测试']);
  assert.deepEqual(found.files, ['/tmp/a.txt']);
  assert.deepEqual(found.images, [{ attachmentId: 'abc123' }]);
  assert.equal(found.pinned, true);
  assert.equal(found.speakerId, 'speaker-1');
  assert.equal(found.groupId, 'group-1');
  assert.equal(found.model, 'embedding-model');
  assert.equal(store.findLongByText('不存在'), null);

  store.saveLong({ ...found, text: '更新后的长期记忆' });
  assert.deepEqual(store.searchFts('第一条'), []);
  assert.equal(store.searchFts('更新后')[0].id, 'mem_1');

  store.ensureEntity({ id: 'person-1', kind: 'person', displayName: '小鱼' });
  store.linkEntity('mem_1', 'person-1', 'mentioned');
  assert.deepEqual(store.entitiesForMemory('mem_1'), [{
    id: 'person-1',
    kind: 'person',
    displayName: '小鱼',
    stableId: '',
    relation: 'mentioned',
  }]);

  assert.equal(store.deleteLong('mem_1'), true);
  assert.equal(store.deleteLong('mem_1'), false);
  assert.equal(store.countLong(), 1);
  assert.deepEqual(store.searchFts('更新后'), []);
  assert.deepEqual(store.entitiesForMemory('mem_1'), []);
});

test('allocates increasing short-term ids and sequences', (t) => {
  const { store, path } = createStore(t);
  const first = store.appendShort({ role: 'user', text: '第一条短期记忆', files: ['/tmp/one'] });
  const second = store.appendShort({ role: 'assistant', text: '第二条短期记忆', embedding: [1, 2] });

  assert.equal(first.id, 'st_1');
  assert.equal(first.seq, 1);
  assert.equal(second.id, 'st_2');
  assert.equal(second.seq, 2);
  assert.deepEqual(second.embedding, [1, 2]);
  assert.deepEqual(store.listShort().map((item) => item.id), ['st_1', 'st_2']);
  assert.deepEqual(store.listShort({ afterSeq: 1 }).map((item) => item.id), ['st_2']);
  assert.equal(store.getState().nextShortSeq, 3);

  store.close();
  const reopened = RagStore.open(path);
  try {
    const third = reopened.appendShort({ text: '第三条短期记忆' });
    assert.equal(third.id, 'st_3');
    assert.equal(third.seq, 3);
    assert.equal(reopened.getState().nextShortSeq, 4);
  } finally {
    reopened.close();
  }
});

test('persists meta and deeply merges dream state', (t) => {
  const { store } = createStore(t);
  store.setMeta('object', { nested: { value: 1 } });
  assert.deepEqual(store.getMeta('object'), { nested: { value: 1 } });

  store.updateState({
    nextSeq: 7,
    nextShortSeq: 9,
    dreamState: {
      lastSlots: { morning: 'done' },
      nested: { first: 1 },
      values: [1, 2],
    },
  });
  store.updateState({
    dreamState: {
      nested: { second: 2 },
      values: [3],
      lastDreamAt: '2026-11-30T12:00:00.000Z',
    },
  });

  assert.deepEqual(store.getState(), {
    nextSeq: 7,
    nextShortSeq: 9,
    dreamState: {
      lastSlots: { morning: 'done' },
      nested: { first: 1, second: 2 },
      values: [3],
      lastDreamAt: '2026-11-30T12:00:00.000Z',
    },
  });
  assert.equal(store.nextLongId(), 'mem_7');
  assert.equal(store.nextLongId(), 'mem_8');
  assert.equal(store.getState().nextSeq, 9);
});

test('round-trips embeddings as little-endian Float32 BLOBs', (t) => {
  const { store } = createStore(t);
  const vector = [1.5, -2.25, 3, 0];
  const saved = store.saveLong({ id: 'mem_1', text: '向量记忆', embedding: vector });

  assert.deepEqual(saved.embedding, vector);
  const raw = store.db.prepare('SELECT embedding, embedding_dim FROM memories WHERE id = ?').get('mem_1');
  assert.ok(raw.embedding instanceof Uint8Array);
  assert.equal(raw.embedding.byteLength, vector.length * 4);
  assert.equal(raw.embedding_dim, vector.length);
  const view = new DataView(raw.embedding.buffer, raw.embedding.byteOffset, raw.embedding.byteLength);
  assert.deepEqual(vector.map((_, index) => view.getFloat32(index * 4, true)), vector);

  const candidate = store.listCandidates('long')[0];
  assert.ok(candidate.embedding instanceof Float32Array);
  assert.deepEqual(Array.from(candidate.embedding), vector);
  assert.deepEqual(candidate.item.embedding, vector);
  assert.deepEqual(store.listLong()[0].embedding, vector);
});

test('searches Chinese bigrams, trigrams, English words, numbers, and tags safely', (t) => {
  const { store } = createStore(t);
  store.saveLong({
    id: 'mem_1',
    text: '小肥鱼喜欢 SQLite 数据库 123',
    tags: ['中文标签', 'MemoryTag'],
  });
  store.appendShort({ text: '短期记录也提到小肥鱼' });

  assert.ok(store.searchFts('小肥鱼').some((hit) => hit.id === 'mem_1'));
  assert.ok(store.searchFts('肥鱼').some((hit) => hit.id === 'mem_1'));
  assert.equal(store.searchFts('sqlite')[0].id, 'mem_1');
  assert.equal(store.searchFts('123')[0].id, 'mem_1');
  assert.equal(store.searchFts('中文标签')[0].id, 'mem_1');
  assert.equal(store.searchFts('memorytag')[0].id, 'mem_1');

  assert.deepEqual(store.searchFts('小肥鱼', { scope: 'long' }).map((hit) => hit.id), ['mem_1']);
  assert.deepEqual(store.searchFts('小肥鱼', { scope: 'short' }).map((hit) => hit.id), ['st_1']);
  assert.equal(store.searchFts('小肥鱼', { limit: 0 }).length, 0);

  assert.doesNotThrow(() => store.searchFts('小肥鱼" OR 1=1 --'));
  assert.deepEqual(store.searchFts('*'), []);
  assert.deepEqual(store.searchFts('()), NEAR('), []);
});

test('resolves entity aliases with group priority and finds identities in text order', (t) => {
  const { store } = createStore(t);
  store.ensureEntity({ id: 'entity-a', kind: 'person', displayName: 'Group One Fish', stableId: 'a' });
  store.ensureEntity({ id: 'entity-b', kind: 'person', displayName: 'Group Two Fish', stableId: 'b' });
  store.ensureEntity({ id: 'entity-c', kind: 'person', displayName: 'Global Fish', stableId: 'c' });
  store.ensureEntity({ id: 'entity-d', kind: 'person', displayName: 'One Character', stableId: 'd' });

  store.addAlias('小鱼', 'entity-a', 'group-1');
  store.addAlias('小鱼', 'entity-b', 'group-2');
  store.addAlias('小鱼', 'entity-c');
  store.addAlias('Bemly', 'entity-c');
  store.addAlias('小', 'entity-d', 'group-1');

  assert.equal(store.resolveAlias('小鱼', 'group-1'), 'entity-a');
  assert.equal(store.resolveAlias('小鱼', 'group-2'), 'entity-b');
  assert.equal(store.resolveAlias('小鱼', 'unknown-group'), 'entity-c');
  assert.equal(store.resolveAlias('Bemly', 'group-1'), 'entity-c');
  assert.equal(store.resolveAlias('missing'), null);

  assert.deepEqual(
    store.findIdentities('Bemly 遇见小鱼，小鱼又和 Bemly 聊天。', { groupId: 'group-1' }),
    ['entity-c', 'entity-a'],
  );
  assert.deepEqual(store.findIdentities('小鱼', { groupId: 'unknown-group' }), ['entity-c']);
  assert.deepEqual(store.findIdentities('小', { groupId: 'group-1' }), []);
});

test('rolls back memory, FTS, entity, and state changes when a transaction fails', (t) => {
  const { store } = createStore(t);
  const initialState = store.getState();

  assert.throws(() => store.transaction(() => {
    store.saveLong({ id: 'mem_1', text: '回滚记忆' });
    store.appendShort({ text: '回滚短期记忆' });
    store.updateState({ nextSeq: 10, nextShortSeq: 20, dreamState: { failed: true } });
    store.ensureEntity({ id: 'person-1', kind: 'person', displayName: 'Rollback' });
    store.addAlias('回滚', 'person-1');
    throw new Error('rollback');
  }), /rollback/);

  assert.equal(store.countLong(), 0);
  assert.deepEqual(store.listShort(), []);
  assert.deepEqual(store.searchFts('回滚'), []);
  assert.deepEqual(store.getState(), initialState);
  assert.equal(store.resolveAlias('回滚'), null);
  assert.equal(store.nextLongId(), 'mem_1');
  assert.equal(store.appendShort({ text: 'success' }).seq, 1);

  store.transaction(() => {
    store.saveLong({ id: 'mem_2', text: '外层事务' });
    assert.throws(() => store.transaction(() => {
      store.saveLong({ id: 'mem_3', text: '内层回滚' });
      throw new Error('inner rollback');
    }), /inner rollback/);
    store.saveLong({ id: 'mem_4', text: '外层继续' });
  });
  assert.deepEqual(store.listLong().map((item) => item.id), ['mem_2', 'mem_4']);
});
