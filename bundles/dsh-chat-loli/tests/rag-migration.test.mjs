import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { migrateLegacyJson } from '../lib/rag-migrate.js';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rag-migration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJson(filePath, value) {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function decodeEmbedding(value) {
  if (value === null || value === undefined) return null;
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Array.from({ length: bytes.byteLength / 4 }, (_, index) => view.getFloat32(index * 4, true));
}

function openDb(filePath) {
  return new DatabaseSync(filePath, { readOnly: true });
}

function memoryRow(db, id) {
  return db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
}

function entityRow(db, id) {
  return db.prepare('SELECT * FROM entities WHERE id = ?').get(id);
}

function baseItem(id, text, extra = {}) {
  return {
    id,
    text,
    tags: [],
    files: [],
    images: [],
    embedding: null,
    pinned: false,
    source: 'manual',
    createdAt: '2026-11-20T10:00:00.000Z',
    updatedAt: '2026-11-20T10:00:01.000Z',
    ...extra,
  };
}

function makeRichFixture(t) {
  const dir = tempDir(t);
  const inputPath = join(dir, 'conan-rag-loli.json');
  const outputPath = join(dir, 'rag.sqlite');
  const qqDataRoot = join(dir, 'qq-data');
  const shortTime = Date.parse('2026-11-20T10:00:03.000Z');
  const source = {
    version: 2,
    model: 'fixture-embedding',
    nextSeq: 8,
    nextShortSeq: 12,
    items: [
      baseItem('mem_1', '\u202e[群u:Alice] 长期\u200b记忆', {
        tags: ['\u202e群友身份', 'Alice'],
        files: ['/tmp/example.txt'],
        images: [{ attachmentId: 'sha256:abcdef', mediaType: 'image/webp' }],
        embedding: [0.1, -0.2, 0.3],
        pinned: true,
        provider: 'provider-a',
        model: 'llm-a',
      }),
      baseItem('mem_2', '群友Charlie 喜欢茶。', {
        tags: ['偏好', '梦境整理'],
        createdAt: '2026-11-20T10:00:04.000Z',
        updatedAt: '2026-11-20T10:00:05.000Z',
      }),
      baseItem('mem_3', '中文身份。', {
        tags: ['群友身份', '小芳'],
        embedding: [1, 0],
      }),
    ],
    shortTerm: [
      baseItem('st_4', '\u202e[Bob] 你好\u200b', {
        seq: 4,
        role: 'user',
        embedding: [1, 0],
        createdAt: '2026-11-20T10:00:00.000Z',
      }),
      baseItem('st_7', '你好呀', {
        seq: 7,
        role: 'assistant',
        createdAt: '2026-11-20T10:00:01.000Z',
      }),
      baseItem('st_9', '时间戳兜底', {
        seq: 9,
        role: 'user',
        embedding: [0, 1, 0, 1],
        createdAt: '2026-11-20T10:00:03.000Z',
      }),
    ],
    dreamState: {
      lastSlots: { '2026-11-20@12:30': true },
      lastDreamAt: '2026-11-20T12:30:00.000Z',
      lastDreamAttempt: null,
      lastDreamError: '',
      lastDreamSummary: '\u200b摘要',
      lastProcessedShortSeq: 9,
      lastProvider: 'provider-a',
      lastModel: 'llm-a',
    },
  };
  writeJson(inputPath, source);

  const memberDir = join(qqDataRoot, '表情包');
  mkdirSync(memberDir, { recursive: true });
  writeFileSync(join(memberDir, 'group-members.jsonl'), [
    JSON.stringify({ ts: 1, gid: 'group-A', mid: 'stable-alice', name: '\u202eAlice\u200b' }),
    JSON.stringify({ ts: 2, gid: 'group-A', mid: 'stable-bob', name: 'Bob' }),
    JSON.stringify({ ts: 3, gid: 'group-A', mid: 'stable-fang', name: '小芳' }),
    '',
  ].join('\n'), 'utf8');

  const historyDir = join(qqDataRoot, '.qqbot', 'msg-history', 'group_group-A');
  mkdirSync(historyDir, { recursive: true });
  writeFileSync(join(historyDir, '2026-11-20.jsonl'), [
    JSON.stringify({ id: 'h1', s: 'self', n: 'Bot', t: Date.parse('2026-11-20T10:00:01.500Z'), k: 'text', x: '你好呀', me: true }),
    JSON.stringify({ id: 'h2', s: 'stable-carol', n: 'Carol', t: shortTime + 2000, k: 'text', x: '时间戳兜底' }),
    '',
  ].join('\n'), 'utf8');
  return { dir, inputPath, outputPath, qqDataRoot, source };
}

test('migrates every long and short record with identities, timestamps, embeddings, and validation', async (t) => {
  const fixture = makeRichFixture(t);
  const result = await migrateLegacyJson({
    inputPath: fixture.inputPath,
    outputPath: fixture.outputPath,
    qqDataRoot: fixture.qqDataRoot,
    logger: { info() {} },
  });

  assert.equal(result.longCount, 3);
  assert.equal(result.shortCount, 3);
  assert.equal(result.totalCount, 6);
  assert.equal(result.entityCount, 6);
  assert.equal(result.relationCount, 6);
  assert.equal(result.validation.ok, true);
  assert.equal(result.validation.maxShortSeq, 9);
  assert.equal(result.validation.textSha256Checked, 6);
  assert.equal(result.validation.embeddingChecked, 6);
  assert.equal(result.deletedJson, false);

  const db = openDb(fixture.outputPath);
  t.after(() => db.close());
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM memories').get().count, 6);
  assert.deepEqual(result.validation.longIds, ['mem_1', 'mem_2', 'mem_3']);
  assert.deepEqual(result.validation.shortIds, ['st_4', 'st_7', 'st_9']);

  const mem1 = memoryRow(db, 'mem_1');
  assert.equal(mem1.text, '[群u:Alice] 长期记忆');
  assert.equal(sha256(mem1.text), sha256('[群u:Alice] 长期记忆'));
  assert.deepEqual(JSON.parse(mem1.tags), ['群友身份', 'Alice']);
  assert.deepEqual(JSON.parse(mem1.files), ['/tmp/example.txt']);
  assert.deepEqual(JSON.parse(mem1.images), [{ attachmentId: 'sha256:abcdef', mediaType: 'image/webp' }]);
  assert.equal(mem1.embedding_dim, 3);
  assert.deepEqual(decodeEmbedding(mem1.embedding), Array.from(Float32Array.from([0.1, -0.2, 0.3])));
  assert.equal(mem1.pinned, 1);
  assert.equal(mem1.source, 'manual');
  assert.equal(mem1.created_at, fixture.source.items[0].createdAt);
  assert.equal(mem1.updated_at, fixture.source.items[0].updatedAt);
  assert.equal(mem1.provider, 'provider-a');
  assert.equal(mem1.model, 'llm-a');
  assert.equal(mem1.group_id, 'group-A');
  assert.equal(mem1.session_id, null);
  assert.equal(mem1.speaker_id, 'stable-alice');
  assert.equal(mem1.subject_id, 'stable-alice');
  assert.equal(mem1.speaker_name, 'Alice');
  assert.equal(mem1.identity_source, 'migration');

  const mem2 = memoryRow(db, 'mem_2');
  assert.equal(mem2.group_id, '');
  assert.equal(mem2.embedding, null);
  assert.equal(mem2.embedding_dim, 0);
  const charlieEntityId = `name:${sha256('charlie').slice(0, 16)}`;
  assert.equal(entityRow(db, charlieEntityId).id, charlieEntityId);

  const st4 = memoryRow(db, 'st_4');
  assert.equal(st4.text, '[Bob] 你好');
  assert.equal(st4.seq, 4);
  assert.equal(st4.role, 'user');
  assert.equal(st4.group_id, 'group-A');
  assert.deepEqual(decodeEmbedding(st4.embedding), [1, 0]);

  const st7 = memoryRow(db, 'st_7');
  assert.equal(st7.seq, 7);
  assert.equal(st7.role, 'assistant');
  assert.equal(st7.group_id, 'group-A');
  assert.equal(st7.speaker_id, 'self');
  assert.equal(st7.subject_id, 'self');

  const st9 = memoryRow(db, 'st_9');
  assert.equal(st9.seq, 9);
  assert.equal(st9.group_id, 'group-A');
  assert.equal(st9.embedding_dim, 4);
  assert.deepEqual(decodeEmbedding(st9.embedding), [0, 1, 0, 1]);

  assert.equal(entityRow(db, 'stable-alice').stable_id, 'stable-alice');
  assert.equal(entityRow(db, 'stable-bob').stable_id, 'stable-bob');
  assert.equal(entityRow(db, 'stable-fang').stable_id, 'stable-fang');
  assert.equal(entityRow(db, 'stable-carol').stable_id, 'stable-carol');
  assert.equal(entityRow(db, 'self').kind, 'assistant');
  assert.equal(entityRow(db, 'self').stable_id, '');
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM entities WHERE id LIKE '%legacy_unattributed%' OR stable_id LIKE '%legacy_unattributed%'").get().count, 0);

  const relation = (memoryId, entityId) => db.prepare(
    'SELECT relation FROM memory_entities WHERE memory_id = ? AND entity_id = ?',
  ).get(memoryId, entityId);
  assert.equal(relation('mem_1', 'stable-alice').relation, 'identity');
  assert.equal(relation('st_4', 'stable-bob').relation, 'identity');
  assert.equal(relation('st_7', 'self').relation, 'identity');
  assert.equal(relation('st_9', 'stable-carol').relation, 'identity');

  assert.ok(db.prepare("SELECT 1 AS ok FROM entity_aliases WHERE alias = 'Alice' AND entity_id = 'stable-alice' AND group_id = ''").get());
  assert.ok(db.prepare("SELECT 1 AS ok FROM entity_aliases WHERE alias = 'alice' AND entity_id = 'stable-alice' AND group_id = ''").get());
  assert.ok(db.prepare("SELECT 1 AS ok FROM entity_aliases WHERE alias = '小芳' AND entity_id = 'stable-fang' AND group_id = ''").get());

  const meta = (key) => JSON.parse(db.prepare('SELECT value FROM meta WHERE key = ?').get(key).value);
  assert.equal(meta('model'), 'fixture-embedding');
  assert.equal(meta('nextSeq'), 8);
  assert.equal(meta('nextShortSeq'), 12);
  assert.deepEqual(meta('dreamState'), {
    ...fixture.source.dreamState,
    lastDreamSummary: '摘要',
  });
});

test('does not turn system prefixes into person identities', async (t) => {
  const dir = tempDir(t);
  const inputPath = join(dir, 'input.json');
  const outputPath = join(dir, 'output.sqlite');
  writeJson(inputPath, {
    version: 2,
    model: 'fixture-embedding',
    nextSeq: 1,
    nextShortSeq: 3,
    items: [],
    shortTerm: [
      { id: 'st_1', seq: 1, role: 'user', text: '[2026-11-20 周五 10:00] 普通消息', createdAt: '2026-11-20T10:00:00.000Z' },
      { id: 'st_2', seq: 2, role: 'user', text: '[Fatal error! #1124ab]: 普通消息', createdAt: '2026-11-20T10:00:01.000Z' },
    ],
    dreamState: {},
  });
  const result = await migrateLegacyJson({ inputPath, outputPath, logger: { info() {} } });
  assert.equal(result.entityCount, 0);
  assert.equal(result.relationCount, 0);
  const db = openDb(outputPath);
  t.after(() => db.close());
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memories WHERE (speaker_id IS NOT NULL AND speaker_id != '') OR (subject_id IS NOT NULL AND subject_id != '')").get().count, 0);
});

test('does not bind an ambiguous nickname to a stable id', async (t) => {
  const dir = tempDir(t);
  const inputPath = join(dir, 'input.json');
  const outputPath = join(dir, 'output.sqlite');
  const qqDataRoot = join(dir, 'qq');
  writeJson(inputPath, {
    version: 2,
    model: 'fixture-embedding',
    nextSeq: 2,
    nextShortSeq: 1,
    items: [baseItem('mem_1', '[Same] 同名', { tags: ['群友身份', 'Same'] })],
    shortTerm: [],
    dreamState: {},
  });
  const memberDir = join(qqDataRoot, '表情包');
  mkdirSync(memberDir, { recursive: true });
  writeFileSync(join(memberDir, 'group-members.jsonl'), [
    JSON.stringify({ gid: 'group-A', mid: 'stable-a', name: 'Same' }),
    JSON.stringify({ gid: 'group-B', mid: 'stable-b', name: 'Same' }),
    '',
  ].join('\n'), 'utf8');

  const result = await migrateLegacyJson({
    inputPath,
    outputPath,
    qqDataRoot,
    logger: { info() {} },
  });
  assert.equal(result.entityCount, 1);
  assert.match(result.validation.longIds[0], /^mem_/);

  const db = openDb(outputPath);
  t.after(() => db.close());
  const entity = db.prepare('SELECT * FROM entities').get();
  assert.match(entity.id, /^name:[a-f0-9]{16}$/);
  assert.equal(entity.stable_id, '');
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM entities WHERE stable_id IN ('stable-a', 'stable-b')").get().count, 0);
  assert.equal(db.prepare('SELECT entity_id FROM memory_entities').get().entity_id, entity.id);
});

test('delete-json writes the required backup and removes JSON only after DB validation', async (t) => {
  const dir = tempDir(t);
  const inputPath = join(dir, 'input.json');
  const outputPath = join(dir, 'output.sqlite');
  const source = {
    version: 2,
    model: 'fixture-embedding',
    nextSeq: 2,
    nextShortSeq: 2,
    items: [baseItem('mem_1', '保留长期')],
    shortTerm: [baseItem('st_1', '保留短期', { seq: 1, role: 'user' })],
    dreamState: {},
  };
  writeJson(inputPath, source);
  const original = readFileSync(inputPath, 'utf8');
  let backupPath = null;
  t.after(() => {
    if (backupPath) rmSync(backupPath, { force: true });
  });

  const result = await migrateLegacyJson({
    inputPath,
    outputPath,
    deleteJson: true,
    logger: { info() {} },
  });
  backupPath = result.backupPath;

  assert.equal(result.deletedJson, true);
  assert.equal(existsSync(inputPath), false);
  assert.match(result.backupPath, /^\/tmp\/conan-rag-loli\.before-sqlite-\d+\.json$/);
  assert.equal(readFileSync(result.backupPath, 'utf8'), original);
  assert.equal(result.validation.totalCount, 2);

  const db = openDb(outputPath);
  t.after(() => db.close());
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM memories').get().count, 2);
});

test('dry-run plans the migration without writing SQLite or deleting JSON', async (t) => {
  const dir = tempDir(t);
  const inputPath = join(dir, 'input.json');
  const outputPath = join(dir, 'nested', 'output.sqlite');
  writeJson(inputPath, {
    version: 2,
    model: 'fixture-embedding',
    nextSeq: 2,
    nextShortSeq: 2,
    items: [baseItem('mem_1', '长期')],
    shortTerm: [baseItem('st_1', '[Dry] 短期', { seq: 1, role: 'user' })],
    dreamState: {},
  });

  const result = await migrateLegacyJson({
    inputPath,
    outputPath,
    deleteJson: true,
    dryRun: true,
    logger: { info() {} },
  });
  assert.equal(result.dryRun, true);
  assert.equal(result.deletedJson, false);
  assert.equal(result.backupPath, null);
  assert.equal(result.totalCount, 2);
  assert.equal(result.validation.ok, true);
  assert.equal(existsSync(outputPath), false);
  assert.equal(existsSync(join(dir, 'nested')), false);
  assert.equal(existsSync(inputPath), true);
});

test('CLI dry-run emits a machine-readable report without creating SQLite', (t) => {
  const dir = tempDir(t);
  const inputPath = join(dir, 'input.json');
  const outputPath = join(dir, 'output.sqlite');
  writeJson(inputPath, {
    version: 2,
    model: 'fixture-embedding',
    nextSeq: 1,
    nextShortSeq: 1,
    items: [],
    shortTerm: [],
    dreamState: {},
  });
  const scriptPath = fileURLToPath(new URL('../scripts/migrate-rag-json-to-sqlite.mjs', import.meta.url));
  const stdout = execFileSync(process.execPath, [
    scriptPath,
    '--input', inputPath,
    '--output', outputPath,
    '--dry-run',
  ], { encoding: 'utf8' });
  const result = JSON.parse(stdout);
  assert.equal(result.dryRun, true);
  assert.equal(result.totalCount, 0);
  assert.equal(existsSync(outputPath), false);
});
