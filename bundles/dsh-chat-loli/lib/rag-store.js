import { DatabaseSync } from 'node:sqlite';

const DEFAULT_MODEL = 'conan-embedding-v1';
const SCHEMA_VERSION = 3;

const MEMORY_COLUMNS = [
  'id',
  'layer',
  'seq',
  'role',
  'text',
  'tags',
  'files',
  'images',
  'embedding',
  'embedding_dim',
  'pinned',
  'source',
  'speaker_id',
  'speaker_name',
  'subject_id',
  'subject_name',
  'group_id',
  'session_id',
  'identity_source',
  'created_at',
  'updated_at',
  'provider',
  'model',
];

const INSERT_MEMORY_SQL = `
  INSERT INTO memories (${MEMORY_COLUMNS.join(', ')})
  VALUES (${MEMORY_COLUMNS.map(() => '?').join(', ')})
  ON CONFLICT(id) DO UPDATE SET
    layer = excluded.layer,
    seq = excluded.seq,
    role = excluded.role,
    text = excluded.text,
    tags = excluded.tags,
    files = excluded.files,
    images = excluded.images,
    embedding = excluded.embedding,
    embedding_dim = excluded.embedding_dim,
    pinned = excluded.pinned,
    source = excluded.source,
    speaker_id = excluded.speaker_id,
    speaker_name = excluded.speaker_name,
    subject_id = excluded.subject_id,
    subject_name = excluded.subject_name,
    group_id = excluded.group_id,
    session_id = excluded.session_id,
    identity_source = excluded.identity_source,
    created_at = excluded.created_at,
    updated_at = excluded.updated_at,
    provider = excluded.provider,
    model = excluded.model
`;

const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const LATIN_OR_NUMBER_RUN = /[\p{Script=Latin}\p{Number}]+/gu;

function nowIso() {
  return new Date().toISOString();
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function deepMerge(base, patch) {
  const result = isPlainObject(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    result[key] = isPlainObject(value)
      ? deepMerge(isPlainObject(result[key]) ? result[key] : {}, value)
      : value;
  }
  return result;
}

function normalizeScope(scope) {
  return scope === 'long' || scope === 'short' ? scope : 'all';
}

function nullableString(value) {
  return value === undefined || value === null ? null : String(value);
}

function firstDefined(...values) {
  return values.find((value) => value !== undefined && value !== null);
}

function jsonArrayText(value) {
  if (Array.isArray(value)) return JSON.stringify(value);
  if (value === undefined || value === null) return '[]';
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return JSON.stringify(parsed);
    } catch {
      // Treat a non-JSON string as one tag/path/value.
    }
    return JSON.stringify([value]);
  }
  return JSON.stringify([value]);
}

function parseJsonArray(value) {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function ftsKeywords(...values) {
  const tokens = new Set();
  for (const value of values) {
    const text = String(value ?? '');
    for (const match of text.matchAll(CJK_RUN)) {
      const characters = Array.from(match[0]);
      if (characters.length === 1) {
        tokens.add(characters[0]);
        continue;
      }
      tokens.add(characters.join(''));
      for (let index = 0; index < characters.length - 1; index += 1) {
        tokens.add(characters.slice(index, index + 2).join(''));
      }
      for (let index = 0; index < characters.length - 2; index += 1) {
        tokens.add(characters.slice(index, index + 3).join(''));
      }
    }
    for (const match of text.matchAll(LATIN_OR_NUMBER_RUN)) {
      tokens.add(match[0]);
    }
  }
  return [...tokens].join(' ');
}

function buildMatchQuery(query) {
  const keywords = ftsKeywords(query);
  if (!keywords) return null;
  return keywords
    .split(' ')
    .filter(Boolean)
    .map((token) => `"${token.replace(/"/g, '""')}"`)
    .join(' AND ');
}

function encodeEmbedding(value) {
  if (value === undefined || value === null) return { blob: null, dimension: 0 };
  let vector;
  if (value instanceof Float32Array) {
    vector = value;
  } else if (Array.isArray(value)) {
    vector = Float32Array.from(value);
  } else if (ArrayBuffer.isView(value)) {
    vector = Float32Array.from(value);
  } else {
    throw new TypeError('embedding must be an array or typed array');
  }

  const bytes = new Uint8Array(vector.length * Float32Array.BYTES_PER_ELEMENT);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < vector.length; index += 1) {
    view.setFloat32(index * Float32Array.BYTES_PER_ELEMENT, vector[index], true);
  }
  return { blob: bytes, dimension: vector.length };
}

function decodeEmbedding(value, asTypedArray = false) {
  if (value === undefined || value === null) return null;
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  if (bytes.byteLength % Float32Array.BYTES_PER_ELEMENT !== 0) {
    throw new Error('Invalid embedding BLOB length');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const vector = new Float32Array(bytes.byteLength / Float32Array.BYTES_PER_ELEMENT);
  for (let index = 0; index < vector.length; index += 1) {
    vector[index] = view.getFloat32(index * Float32Array.BYTES_PER_ELEMENT, true);
  }
  return asTypedArray ? vector : Array.from(vector);
}

function rowToItem(row, { typedEmbedding = false } = {}) {
  return {
    id: row.id,
    layer: row.layer,
    seq: row.seq,
    role: row.role,
    text: row.text,
    tags: parseJsonArray(row.tags),
    files: parseJsonArray(row.files),
    images: parseJsonArray(row.images),
    embedding: decodeEmbedding(row.embedding, typedEmbedding),
    embeddingDim: row.embedding_dim,
    pinned: Boolean(row.pinned),
    source: row.source,
    speakerId: row.speaker_id,
    speakerName: row.speaker_name,
    subjectId: row.subject_id,
    subjectName: row.subject_name,
    groupId: row.group_id,
    sessionId: row.session_id,
    identitySource: row.identity_source,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    provider: row.provider,
    model: row.model,
  };
}

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value >= 1 ? value : fallback;
}

export class RagStore {
  constructor(path, { model = DEFAULT_MODEL } = {}) {
    if (typeof path !== 'string' || path.length === 0) {
      throw new TypeError('RagStore path must be a non-empty string');
    }
    this.model = model;
    this.db = new DatabaseSync(path);
    this._savepointId = 0;
    try {
      this._initialize();
      const storedModel = this.getMeta('model', model);
      if (typeof storedModel === 'string' && storedModel) this.model = storedModel;
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  static open(path, options) {
    return new RagStore(path, options);
  }

  _assertOpen() {
    if (!this.db || !this.db.isOpen) throw new Error('RagStore is closed');
  }

  _initialize() {
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = NORMAL');
    this.db.exec('PRAGMA foreign_keys = ON');

    this.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS entities (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          display_name TEXT NOT NULL,
          stable_id TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS entity_aliases (
          alias TEXT NOT NULL,
          entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
          group_id TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (alias, group_id)
        );

        CREATE TABLE IF NOT EXISTS memories (
          id TEXT PRIMARY KEY,
          layer TEXT NOT NULL CHECK (layer IN ('long', 'short')),
          seq INTEGER,
          role TEXT,
          text TEXT NOT NULL DEFAULT '',
          tags TEXT NOT NULL DEFAULT '[]',
          files TEXT NOT NULL DEFAULT '[]',
          images TEXT NOT NULL DEFAULT '[]',
          embedding BLOB,
          embedding_dim INTEGER NOT NULL DEFAULT 0,
          pinned INTEGER NOT NULL DEFAULT 0,
          source TEXT,
          speaker_id TEXT,
          speaker_name TEXT,
          subject_id TEXT,
          subject_name TEXT,
          group_id TEXT NOT NULL DEFAULT '',
          session_id TEXT,
          identity_source TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          provider TEXT,
          model TEXT,
          UNIQUE (layer, seq)
        );

        CREATE INDEX IF NOT EXISTS idx_memories_layer_created
          ON memories(layer, created_at);
        CREATE INDEX IF NOT EXISTS idx_memories_layer_seq
          ON memories(layer, seq);
        CREATE INDEX IF NOT EXISTS idx_memories_group
          ON memories(group_id);
        CREATE INDEX IF NOT EXISTS idx_memories_text
          ON memories(text);

        CREATE TABLE IF NOT EXISTS memory_entities (
          memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
          entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
          relation TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (memory_id, entity_id)
        );

        CREATE INDEX IF NOT EXISTS idx_memory_entities_entity
          ON memory_entities(entity_id);

        CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
          memory_id UNINDEXED,
          layer UNINDEXED,
          text,
          keywords,
          tags,
          tokenize = 'unicode61 remove_diacritics 2'
        );

        PRAGMA user_version = ${SCHEMA_VERSION};
      `);

      this.db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)').run('model', JSON.stringify(this.model));
      this.db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)').run('nextSeq', '1');
      this.db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)').run('nextShortSeq', '1');
      this.db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)').run('dreamState', '{}');
    });

    this._reconcileCounters();
  }

  _reconcileCounters() {
    const currentLong = positiveInteger(this.getMeta('nextSeq', 1), 1);
    const currentShort = positiveInteger(this.getMeta('nextShortSeq', 1), 1);
    let nextLong = currentLong;
    let nextShort = currentShort;

    const longRows = this.db.prepare("SELECT id FROM memories WHERE layer = 'long'").all();
    for (const row of longRows) {
      const match = /^mem_(\d+)$/.exec(row.id);
      if (match) nextLong = Math.max(nextLong, Number(match[1]) + 1);
    }

    const shortRow = this.db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM memories WHERE layer = 'short'").get();
    nextShort = Math.max(nextShort, Number(shortRow.next) || 1);

    if (nextLong !== currentLong) this.setMeta('nextSeq', nextLong);
    if (nextShort !== currentShort) this.setMeta('nextShortSeq', nextShort);
  }

  close() {
    if (!this.db || !this.db.isOpen) return;
    try {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
    } finally {
      this.db.close();
    }
  }

  transaction(fn) {
    this._assertOpen();
    if (typeof fn !== 'function') throw new TypeError('transaction callback must be a function');
    const nested = this.db.isTransaction;
    const savepoint = `rag_store_${++this._savepointId}`;
    this.db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN');
    try {
      const result = fn(this);
      if (result && typeof result.then === 'function') {
        throw new TypeError('transaction callback must be synchronous');
      }
      this.db.exec(nested ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT');
      return result;
    } catch (error) {
      try {
        if (nested) {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
        } else if (this.db.isTransaction) {
          this.db.exec('ROLLBACK');
        }
      } catch {
        // Preserve the original transaction error.
      }
      throw error;
    }
  }

  getMeta(key, fallback = null) {
    this._assertOpen();
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(String(key));
    if (!row) return fallback;
    try {
      return JSON.parse(row.value);
    } catch {
      return row.value;
    }
  }

  setMeta(key, value) {
    this._assertOpen();
    const serialized = JSON.stringify(value);
    this.db.prepare(`
      INSERT INTO meta(key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(String(key), serialized === undefined ? 'null' : serialized);
    return value;
  }

  getState() {
    const dreamState = this.getMeta('dreamState', {});
    return {
      nextSeq: positiveInteger(this.getMeta('nextSeq', 1), 1),
      nextShortSeq: positiveInteger(this.getMeta('nextShortSeq', 1), 1),
      dreamState: isPlainObject(dreamState) ? dreamState : {},
    };
  }

  updateState(patch = {}) {
    this._assertOpen();
    if (!isPlainObject(patch)) throw new TypeError('state patch must be an object');
    return this.transaction(() => {
      const current = this.getState();
      const nextSeq = patch.nextSeq === undefined ? current.nextSeq : patch.nextSeq;
      const nextShortSeq = patch.nextShortSeq === undefined ? current.nextShortSeq : patch.nextShortSeq;
      if (!Number.isSafeInteger(nextSeq) || nextSeq < 1) {
        throw new TypeError('nextSeq must be a positive safe integer');
      }
      if (!Number.isSafeInteger(nextShortSeq) || nextShortSeq < 1) {
        throw new TypeError('nextShortSeq must be a positive safe integer');
      }
      const dreamState = patch.dreamState === undefined
        ? current.dreamState
        : deepMerge(current.dreamState, isPlainObject(patch.dreamState) ? patch.dreamState : {});
      this.setMeta('nextSeq', nextSeq);
      this.setMeta('nextShortSeq', nextShortSeq);
      this.setMeta('dreamState', dreamState);
      return this.getState();
    });
  }

  listLong() {
    this._assertOpen();
    return this.db.prepare("SELECT * FROM memories WHERE layer = 'long' ORDER BY rowid ASC")
      .all()
      .map((row) => rowToItem(row));
  }

  listShort({ afterSeq = 0 } = {}) {
    this._assertOpen();
    const after = Number.isFinite(Number(afterSeq)) ? Math.floor(Number(afterSeq)) : 0;
    return this.db.prepare(`
      SELECT * FROM memories
      WHERE layer = 'short' AND seq > ?
      ORDER BY seq ASC
    `).all(after).map((row) => rowToItem(row));
  }

  countLong() {
    this._assertOpen();
    return Number(this.db.prepare("SELECT COUNT(*) AS count FROM memories WHERE layer = 'long'").get().count);
  }

  nextLongId() {
    this._assertOpen();
    return this.transaction(() => {
      let next = positiveInteger(this.getMeta('nextSeq', 1), 1);
      const rows = this.db.prepare("SELECT id FROM memories WHERE layer = 'long'").all();
      for (const row of rows) {
        const match = /^mem_(\d+)$/.exec(row.id);
        if (match) next = Math.max(next, Number(match[1]) + 1);
      }
      while (this.db.prepare('SELECT 1 AS present FROM memories WHERE id = ?').get(`mem_${next}`)) {
        next += 1;
      }
      this.setMeta('nextSeq', next + 1);
      return `mem_${next}`;
    });
  }

  saveLong(item) {
    this._assertOpen();
    if (!item || typeof item !== 'object') throw new TypeError('memory item must be an object');
    if (typeof item.id !== 'string' || item.id.length === 0) {
      throw new TypeError('long memory id is required');
    }
    return this.transaction(() => {
      this._writeMemory(item, 'long', null, item.id);
      const match = /^mem_(\d+)$/.exec(item.id);
      if (match) {
        const current = positiveInteger(this.getMeta('nextSeq', 1), 1);
        const candidate = Number(match[1]) + 1;
        if (candidate > current) this.setMeta('nextSeq', candidate);
      }
      return this._memoryById(item.id);
    });
  }

  appendShort(item = {}) {
    this._assertOpen();
    if (!item || typeof item !== 'object') throw new TypeError('memory item must be an object');
    return this.transaction(() => {
      const maxRow = this.db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM memories WHERE layer = 'short'").get();
      const seq = Math.max(
        positiveInteger(this.getMeta('nextShortSeq', 1), 1),
        Number(maxRow.next) || 1,
      );
      const id = `st_${seq}`;
      this._writeMemory(item, 'short', seq, id);
      this.setMeta('nextShortSeq', seq + 1);
      return this._memoryById(id);
    });
  }

  _writeMemory(item, layer, seq, id) {
    const existing = this.db.prepare('SELECT created_at FROM memories WHERE id = ?').get(id);
    const timestamp = nowIso();
    const createdAt = firstDefined(item.createdAt, item.created_at, existing?.created_at, timestamp);
    const updatedAt = firstDefined(item.updatedAt, item.updated_at, timestamp);
    const embedding = encodeEmbedding(item.embedding);
    const tagsText = jsonArrayText(item.tags);
    const filesText = jsonArrayText(item.files);
    const imagesText = jsonArrayText(item.images);
    const tags = parseJsonArray(tagsText);
    const pinned = item.pinned === true || item.pinned === 1 || item.pinned === 'true';

    this.db.prepare(INSERT_MEMORY_SQL).run(
      id,
      layer,
      seq,
      nullableString(item.role),
      String(item.text ?? ''),
      tagsText,
      filesText,
      imagesText,
      embedding.blob,
      embedding.dimension,
      pinned ? 1 : 0,
      nullableString(item.source),
      nullableString(firstDefined(item.speakerId, item.speaker_id)),
      nullableString(firstDefined(item.speakerName, item.speaker_name)),
      nullableString(firstDefined(item.subjectId, item.subject_id)),
      nullableString(firstDefined(item.subjectName, item.subject_name)),
      String(firstDefined(item.groupId, item.group_id, '')),
      nullableString(firstDefined(item.sessionId, item.session_id)),
      nullableString(firstDefined(item.identitySource, item.identity_source)),
      String(createdAt),
      String(updatedAt),
      nullableString(item.provider),
      nullableString(item.model === undefined ? this.model : item.model),
    );

    this.db.prepare('DELETE FROM memory_fts WHERE memory_id = ?').run(id);
    this.db.prepare(`
      INSERT INTO memory_fts(memory_id, layer, text, keywords, tags)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      id,
      layer,
      String(item.text ?? ''),
      ftsKeywords(item.text, tags.map((tag) => String(tag)).join(' ')),
      tagsText,
    );
  }

  _memoryById(id) {
    const row = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
    return row ? rowToItem(row) : null;
  }

  deleteLong(id) {
    this._assertOpen();
    return this.transaction(() => {
      const row = this.db.prepare("SELECT id FROM memories WHERE id = ? AND layer = 'long'").get(String(id));
      if (!row) return false;
      this.db.prepare('DELETE FROM memory_fts WHERE memory_id = ?').run(row.id);
      this.db.prepare('DELETE FROM memory_entities WHERE memory_id = ?').run(row.id);
      this.db.prepare("DELETE FROM memories WHERE id = ? AND layer = 'long'").run(row.id);
      return true;
    });
  }

  findLongByText(text) {
    this._assertOpen();
    const row = this.db.prepare(`
      SELECT * FROM memories
      WHERE layer = 'long' AND text = ?
      ORDER BY rowid ASC
      LIMIT 1
    `).get(String(text ?? ''));
    return row ? rowToItem(row) : null;
  }

  listCandidates(scope = 'all') {
    this._assertOpen();
    const normalized = normalizeScope(scope);
    const where = normalized === 'all' ? '' : 'WHERE layer = ?';
    const params = normalized === 'all' ? [] : [normalized];
    const rows = this.db.prepare(`SELECT * FROM memories ${where} ORDER BY rowid ASC`).all(...params);
    return rows.map((row) => {
      const item = rowToItem(row);
      return {
        ...item,
        layer: row.layer,
        item,
        embedding: decodeEmbedding(row.embedding, true),
      };
    });
  }

  searchFts(query, { scope = 'all', limit = 50 } = {}) {
    this._assertOpen();
    const match = buildMatchQuery(String(query ?? ''));
    if (!match) return [];
    const max = Number.isFinite(Number(limit)) ? Math.max(0, Math.floor(Number(limit))) : 50;
    if (max === 0) return [];
    const normalized = normalizeScope(scope);
    const rows = this.db.prepare(`
      SELECT memory_fts.memory_id AS id,
             memory_fts.layer AS layer,
             bm25(memory_fts) AS score
      FROM memory_fts
      JOIN memories AS memories ON memories.id = memory_fts.memory_id
      WHERE memory_fts MATCH ?
        AND (? = 'all' OR memories.layer = ?)
      ORDER BY score ASC, memories.rowid ASC
      LIMIT ?
    `).all(match, normalized, normalized, max);
    return rows.map((row) => ({
      id: row.id,
      layer: row.layer,
      score: Number(row.score),
    }));
  }

  ensureEntity({ id, kind, displayName, stableId = '' }) {
    this._assertOpen();
    if (typeof id !== 'string' || id.length === 0) throw new TypeError('entity id is required');
    const createdAt = nowIso();
    this.db.prepare(`
      INSERT INTO entities(id, kind, display_name, stable_id, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        kind = excluded.kind,
        display_name = excluded.display_name,
        stable_id = excluded.stable_id
    `).run(
      id,
      String(kind ?? ''),
      String(displayName ?? id),
      String(stableId ?? ''),
      createdAt,
    );
    const row = this.db.prepare('SELECT * FROM entities WHERE id = ?').get(id);
    return {
      id: row.id,
      kind: row.kind,
      displayName: row.display_name,
      stableId: row.stable_id,
      createdAt: row.created_at,
    };
  }

  addAlias(alias, entityId, groupId = '') {
    this._assertOpen();
    const normalizedAlias = String(alias ?? '').trim();
    if (!normalizedAlias) throw new TypeError('alias must not be empty');
    if (typeof entityId !== 'string' || entityId.length === 0) {
      throw new TypeError('entityId must be a non-empty string');
    }
    this.db.prepare(`
      INSERT INTO entity_aliases(alias, entity_id, group_id)
      VALUES (?, ?, ?)
      ON CONFLICT(alias, group_id) DO UPDATE SET entity_id = excluded.entity_id
    `).run(normalizedAlias, entityId, String(groupId ?? ''));
    return entityId;
  }

  resolveAlias(alias, groupId = '') {
    this._assertOpen();
    const normalizedAlias = String(alias ?? '').trim();
    if (!normalizedAlias) return null;
    const group = String(groupId ?? '');
    if (group) {
      const scoped = this.db.prepare(`
        SELECT entity_id FROM entity_aliases
        WHERE alias = ? AND group_id = ?
      `).get(normalizedAlias, group);
      if (scoped) return scoped.entity_id;
    }
    const global = this.db.prepare(`
      SELECT entity_id FROM entity_aliases
      WHERE alias = ? AND group_id = ''
    `).get(normalizedAlias);
    return global?.entity_id ?? null;
  }

  findIdentities(text, { groupId = '' } = {}) {
    this._assertOpen();
    const source = String(text ?? '');
    if (!source) return [];
    const group = String(groupId ?? '');
    const rows = this.db.prepare(`
      SELECT alias, entity_id, group_id
      FROM entity_aliases
      WHERE group_id = '' OR group_id = ?
      ORDER BY CASE WHEN group_id = ? THEN 0 ELSE 1 END, rowid ASC
    `).all(group, group);

    const globalAliases = new Map();
    const groupAliases = new Map();
    for (const row of rows) {
      if (row.group_id === group && group !== '') {
        if (!groupAliases.has(row.alias)) groupAliases.set(row.alias, row.entity_id);
      } else if (row.group_id === '' && !globalAliases.has(row.alias)) {
        globalAliases.set(row.alias, row.entity_id);
      }
    }
    const effectiveAliases = new Map(globalAliases);
    for (const [alias, entityId] of groupAliases) effectiveAliases.set(alias, entityId);

    const matches = [];
    let order = 0;
    for (const [alias, entityId] of effectiveAliases) {
      if (Array.from(alias).length < 2) continue;
      let fromIndex = 0;
      while (fromIndex <= source.length) {
        const index = source.indexOf(alias, fromIndex);
        if (index === -1) break;
        matches.push({
          index,
          length: alias.length,
          entityId,
          priority: groupAliases.has(alias) ? 0 : 1,
          order: order++,
        });
        fromIndex = index + 1;
      }
    }
    matches.sort((left, right) =>
      left.index - right.index
      || left.priority - right.priority
      || right.length - left.length
      || left.order - right.order,
    );

    const seen = new Set();
    const identities = [];
    for (const match of matches) {
      if (seen.has(match.entityId)) continue;
      seen.add(match.entityId);
      identities.push(match.entityId);
    }
    return identities;
  }

  linkEntity(memoryId, entityId, relation) {
    this._assertOpen();
    this.db.prepare(`
      INSERT INTO memory_entities(memory_id, entity_id, relation)
      VALUES (?, ?, ?)
      ON CONFLICT(memory_id, entity_id) DO UPDATE SET relation = excluded.relation
    `).run(String(memoryId), String(entityId), String(relation ?? ''));
  }

  entitiesForMemory(memoryId) {
    this._assertOpen();
    return this.db.prepare(`
      SELECT entities.id,
             entities.kind,
             entities.display_name,
             entities.stable_id,
             memory_entities.relation
      FROM memory_entities
      JOIN entities ON entities.id = memory_entities.entity_id
      WHERE memory_entities.memory_id = ?
      ORDER BY memory_entities.rowid ASC
    `).all(String(memoryId)).map((row) => ({
      id: row.id,
      kind: row.kind,
      displayName: row.display_name,
      stableId: row.stable_id,
      relation: row.relation,
    }));
  }
}
