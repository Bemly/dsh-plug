import { createHash } from 'node:crypto';
import {
  constants as fsConstants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { RagStore } from './rag-store.js';

export const DEFAULT_RAG_MODEL = 'conan-embedding-v1';

const BIDI_CONTROLS = /[\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u206f]/g;
const LATIN_WORD = /[\p{Script=Latin}\p{Number}]+(?:[._-][\p{Script=Latin}\p{Number}]+)*/gu;
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const LATIN_OR_NUMBER = /[\p{Script=Latin}\p{Number}_]/u;
const HISTORY_WINDOW_MS = 5_000;

const DEFAULT_DREAM_STATE = {
  lastSlots: {},
  lastDreamAt: null,
  lastDreamAttempt: null,
  lastDreamError: '',
  lastDreamSummary: '',
  lastProcessedShortSeq: 0,
  lastProvider: null,
  lastModel: null,
};

export function cleanBidiText(value) {
  return String(value ?? '').replace(BIDI_CONTROLS, '');
}

function cleanNickname(value) {
  return cleanBidiText(value).replace(/\s+/g, ' ').trim();
}

function looksLikeIdentityName(value) {
  const name = cleanNickname(value);
  return name.length >= 2 && name.length <= 80 &&
    !/^\d{4}-\d{2}-\d{2}/.test(name) &&
    !/Image:|系统提示|系统|图片|表情|附件|引用|文件|消息|历史|当前|插话|群友|Fatal error|https?:\/|[\r\n]/i.test(name) &&
    !/^(?:self|bot|机器人|小肥鱼|小鱼|unknown|undefined|null)$/i.test(name);
}

function normalizeAlias(value) {
  return cleanNickname(value).normalize('NFKC').toLowerCase();
}

function aliasVariants(value) {
  const full = cleanNickname(value);
  if (!full) return [];
  const normalized = normalizeAlias(full);
  const variants = [];
  const seen = new Set();
  const add = (alias) => {
    const cleaned = cleanNickname(alias);
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    variants.push(cleaned);
  };
  add(full);
  if (normalized) add(normalized);
  const compact = full.replace(/[^\p{L}\p{N}]/gu, '');
  if (compact) add(compact);
  for (const match of full.matchAll(LATIN_WORD)) add(match[0]);
  if (!/[\p{Script=Latin}\p{Number}]/u.test(full)) {
    for (const match of full.matchAll(CJK_RUN)) add(match[0]);
  }
  return variants;
}

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function nameEntityId(name) {
  return `name:${sha256(normalizeAlias(name)).slice(0, 16)}`;
}

function asString(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

function firstString(...values) {
  for (const value of values) {
    const text = asString(value);
    if (text) return text;
  }
  return '';
}

function parseTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value > 1e9 ? value * 1000 : value;
  }
  const text = asString(value);
  if (!text) return null;
  if (/^\d+(?:\.\d+)?$/.test(text)) return parseTimestamp(Number(text));
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function cleanJsonStrings(value) {
  if (typeof value === 'string') return cleanBidiText(value);
  if (Array.isArray(value)) return value.map(cleanJsonStrings);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, child] of Object.entries(value)) out[key] = cleanJsonStrings(child);
    return out;
  }
  return value;
}

function maxSeq(records) {
  let max = null;
  for (const record of records) {
    if (record?.seq === null || record?.seq === undefined || record?.seq === '') continue;
    const seq = Number(record.seq);
    if (Number.isFinite(seq) && (max === null || seq > max)) max = seq;
  }
  return max;
}

function normalizeSource(raw, fallbackModel) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('RAG JSON 顶层必须是对象');
  }
  if (raw.version !== 2) throw new Error(`不支持的 RAG JSON version: ${String(raw.version)}`);
  if (!Array.isArray(raw.items)) throw new Error('RAG JSON 缺少 items 数组');
  if (!Array.isArray(raw.shortTerm)) throw new Error('RAG JSON 缺少 shortTerm 数组');

  const ids = new Set();
  const normalizeRecords = (records, label) => records.map((record, index) => {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new Error(`${label}[${index}] 必须是对象`);
    }
    const id = asString(record.id);
    if (!id) throw new Error(`${label}[${index}] 缺少 id`);
    if (ids.has(id)) throw new Error(`RAG JSON 存在重复 id: ${id}`);
    ids.add(id);
    if (typeof record.text !== 'string') throw new Error(`${label}[${index}] 的 text 必须是字符串`);
    if (record.embedding !== undefined && record.embedding !== null && !Array.isArray(record.embedding)) {
      throw new Error(`${label}[${index}] 的 embedding 必须是数组或 null`);
    }
    if (label === 'shortTerm' && (!Number.isSafeInteger(record.seq) || record.seq < 1)) {
      throw new Error(`shortTerm[${index}] 的 seq 必须是正整数`);
    }
    return record;
  });

  const items = normalizeRecords(raw.items, 'items');
  const shortTerm = normalizeRecords(raw.shortTerm, 'shortTerm');
  const model = firstString(raw.model, fallbackModel, DEFAULT_RAG_MODEL);
  const dreamState = raw.dreamState && typeof raw.dreamState === 'object' && !Array.isArray(raw.dreamState)
    ? raw.dreamState
    : DEFAULT_DREAM_STATE;
  const nextSeq = typeof raw.nextSeq === 'number' && Number.isFinite(raw.nextSeq)
    ? raw.nextSeq
    : items.length + 1;
  const shortMax = maxSeq(shortTerm);
  const nextShortSeq = typeof raw.nextShortSeq === 'number' && Number.isFinite(raw.nextShortSeq)
    ? raw.nextShortSeq
    : (shortMax ?? 0) + 1;

  return {
    items,
    shortTerm,
    model,
    nextSeq,
    nextShortSeq,
    dreamState: cleanJsonStrings(dreamState),
  };
}

class IdentityIndex {
  constructor() {
    this.byAlias = new Map();
    this.namesByStableId = new Map();
    this.groupsByStableId = new Map();
    this.trie = { children: new Map(), alias: null };
  }

  add(stableId, nickname, groupId = '') {
    const id = asString(stableId);
    const name = cleanNickname(nickname);
    if (!id || !name || id === 'self') return;
    const group = asString(groupId);
    if (!this.namesByStableId.has(id)) this.namesByStableId.set(id, new Map());
    const names = this.namesByStableId.get(id);
    if (!names.has(name)) names.set(name, new Set());
    names.get(name).add(group);
    if (!this.groupsByStableId.has(id)) this.groupsByStableId.set(id, new Set());
    if (group) this.groupsByStableId.get(id).add(group);

    for (const alias of aliasVariants(name)) {
      const key = normalizeAlias(alias);
      if (!this.byAlias.has(key)) this.byAlias.set(key, new Map());
      const byStableId = this.byAlias.get(key);
      if (!byStableId.has(id)) byStableId.set(id, new Set());
      byStableId.get(id).add(group);
    }
  }

  finalize() {
    for (const alias of this.byAlias.keys()) {
      let node = this.trie;
      for (const char of alias) {
        if (!node.children.has(char)) node.children.set(char, { children: new Map(), alias: null });
        node = node.children.get(char);
      }
      node.alias = alias;
    }
  }

  lookup(alias, groupId = '') {
    const entry = this.byAlias.get(normalizeAlias(alias));
    if (!entry) return { stableId: null, ambiguous: false, known: false };
    let candidates = [...entry.keys()];
    const group = asString(groupId);
    if (group) {
      const scoped = candidates.filter((id) => entry.get(id).has(group));
      if (scoped.length) candidates = scoped;
    }
    if (candidates.length === 1) return { stableId: candidates[0], ambiguous: false, known: true };
    return { stableId: null, ambiguous: true, known: true };
  }

  resolveIdentity(name, groupId = '') {
    const variants = aliasVariants(name);
    if (!variants.length) return { stableId: null, ambiguous: false, known: false };
    const primary = [];
    const secondary = [];
    const seen = new Set();
    for (const variant of variants) {
      const key = normalizeAlias(variant);
      if (seen.has(key)) continue;
      seen.add(key);
      if (!this.byAlias.has(key)) continue;
      const normalizedFull = normalizeAlias(cleanNickname(name));
      if (key === normalizedFull) primary.push(key);
      else secondary.push(key);
    }
    for (const key of primary) return this.lookup(key, groupId);

    const resolved = new Set();
    let ambiguous = false;
    for (const key of secondary) {
      const match = this.lookup(key, groupId);
      if (match.ambiguous) ambiguous = true;
      else if (match.stableId) resolved.add(match.stableId);
    }
    if (!ambiguous && resolved.size === 1) return { stableId: [...resolved][0], ambiguous: false, known: true };
    return { stableId: null, ambiguous: ambiguous || resolved.size > 1, known: true };
  }

  scan(text, groupId = '') {
    const normalized = normalizeAlias(text);
    if (!normalized) return null;
    const hits = new Map();
    for (let start = 0; start < normalized.length; start += 1) {
      let node = this.trie;
      for (let end = start; end < normalized.length; end += 1) {
        const child = node.children.get(normalized[end]);
        if (!child) break;
        node = child;
        if (!node.alias) continue;
        const alias = node.alias;
        const first = alias[0];
        const last = alias[alias.length - 1];
        if (LATIN_OR_NUMBER.test(first) && start > 0 && LATIN_OR_NUMBER.test(normalized[start - 1])) continue;
        if (LATIN_OR_NUMBER.test(last) && end + 1 < normalized.length && LATIN_OR_NUMBER.test(normalized[end + 1])) continue;
        if (!hits.has(alias)) hits.set(alias, this.lookup(alias, groupId));
      }
    }
    if (!hits.size) return null;
    const entries = [...hits.entries()].sort((a, b) => b[0].length - a[0].length);
    const stableIds = new Set(entries.filter(([, match]) => match.stableId).map(([, match]) => match.stableId));
    const ambiguous = entries.some(([, match]) => match.ambiguous);
    let name = null;
    if (stableIds.size === 1 && !ambiguous) name = entries[0][0];
    else if (!stableIds.size && entries.length === 1) name = entries[0][0];
    return {
      stableId: stableIds.size === 1 && !ambiguous ? [...stableIds][0] : null,
      stableIds: [...stableIds],
      ambiguous,
      name,
    };
  }

  uniqueGroupId(stableId) {
    const groups = this.groupsByStableId.get(asString(stableId));
    return groups && groups.size === 1 ? [...groups][0] : '';
  }

  namesForStableId(stableId, groupId = '') {
    const names = this.namesByStableId.get(asString(stableId));
    if (!names) return [];
    const group = asString(groupId);
    const out = [];
    for (const [name, groups] of names) {
      if (!group || groups.has(group) || groups.has('')) out.push(name);
    }
    return out;
  }
}

function readJsonLines(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    try {
      rows.push(JSON.parse(text));
    } catch {
      // A single damaged ledger line must not make the memory migration fail.
    }
  }
  return rows;
}

function walkJsonlFiles(root) {
  if (!existsSync(root)) return [];
  const files = [];
  const pending = [root];
  while (pending.length) {
    const current = pending.pop();
    const stat = statSync(current);
    if (stat.isDirectory()) {
      const entries = readdirSync(current, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) pending.push(join(current, entry.name));
        else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(join(current, entry.name));
      }
    } else if (current.endsWith('.jsonl')) {
      files.push(current);
    }
  }
  return files.sort();
}

function groupIdFromHistoryPath(filePath, historyRoot) {
  const relative = filePath.slice(historyRoot.length).split(/[\\/]/).filter(Boolean);
  const groupPart = relative.find((part) => part.startsWith('group_'));
  return groupPart ? groupPart.slice('group_'.length) : '';
}

function loadQqIdentityData(qqDataRoot) {
  const index = new IdentityIndex();
  const history = [];
  if (!qqDataRoot) return { index, history, ledgerRows: 0, historyRows: 0 };

  const root = resolve(qqDataRoot);
  const memberFile = join(root, '表情包', 'group-members.jsonl');
  const memberRows = readJsonLines(memberFile);
  for (const row of memberRows) {
    if (!row || typeof row !== 'object') continue;
    const stableId = firstString(row.mid, row.stableId, row.stable_id, row.userId, row.user_id, row.openid, row.s);
    const name = firstString(row.name, row.nickname, row.nickName, row.displayName, row.n, row.username);
    const groupId = firstString(row.gid, row.groupId, row.group_id, row.groupOpenid);
    index.add(stableId, name, groupId);
  }

  const historyRoot = join(root, '.qqbot', 'msg-history');
  let historyRows = 0;
  for (const filePath of walkJsonlFiles(historyRoot)) {
    const pathGroupId = groupIdFromHistoryPath(filePath, historyRoot);
    for (const row of readJsonLines(filePath)) {
      if (!row || typeof row !== 'object') continue;
      historyRows += 1;
      const senderId = firstString(row.s, row.senderId, row.sender_id, row.mid, row.stableId, row.stable_id, row.user_id, row.openid);
      const senderName = firstString(row.n, row.name, row.nickname, row.nickName, row.displayName, row.username);
      const groupId = firstString(row.groupId, row.group_id, row.gid, row.groupOpenid) || pathGroupId;
      const timestamp = parseTimestamp(row.t ?? row.timestamp ?? row.ts ?? row.createdAt ?? row.created_at);
      const self = row.me === true || senderId === 'self';
      index.add(senderId, senderName, groupId);
      history.push({
        senderId,
        senderName: cleanNickname(senderName),
        groupId,
        timestamp,
        text: cleanBidiText(row.x ?? row.text ?? row.content ?? ''),
        self,
      });
    }
  }
  index.finalize();
  history.sort((a, b) => (a.timestamp ?? Infinity) - (b.timestamp ?? Infinity));
  return { index, history, ledgerRows: memberRows.length, historyRows };
}

function existingGroupId(item) {
  return firstString(item.groupId, item.group_id, item.groupID);
}

function extractLongIdentity(text, tags) {
  const bracket = text.match(/\[\s*群u\s*:\s*([^\]\r\n]+?)\s*\]/u);
  if (bracket) {
    const name = cleanNickname(bracket[1]);
    if (name) return name;
  }
  const identityIndex = tags.indexOf('群友身份');
  if (identityIndex >= 0) {
    const name = cleanNickname(tags[identityIndex + 1]);
    if (name) return name;
  }
  const ownerIndex = tags.indexOf('主人互动');
  if (ownerIndex >= 0) {
    const name = tags.slice(ownerIndex + 1).map(cleanNickname)
      .find((tag) => tag && tag !== '梦境整理' && text.includes(tag));
    if (name) return name;
  }
  const groupFriend = text.match(/(?:^|[\s，。！？；、])群友\s*([^\r\n]+?)(?=\s*(?:的|提到|说|曾|是|在|和|与|分享|编写|不知|想|要|喜欢|热爱|希望|需要|拥有|住|会|能|已)|[，。！？；,]|$)/u);
  if (groupFriend) {
    const name = cleanNickname(groupFriend[1]);
    if (name && name.length <= 20) return name;
  }
  const account = text.match(/(?:^|[\r\n])\s*群内账号\s*[“"]([^”"\r\n]+)[”"]/u);
  return account ? cleanNickname(account[1]) : '';
}

function normalizeHistoryText(value) {
  return normalizeAlias(value);
}

function historyTextMatches(recordText, memoryText) {
  const left = normalizeHistoryText(recordText);
  const right = normalizeHistoryText(memoryText);
  if (!left || !right) return false;
  if (left === right) return true;
  if (left.length >= 4 && right.startsWith(left)) return true;
  if (right.length >= 4 && left.startsWith(right)) return true;
  return false;
}

function lowerBound(history, timestamp) {
  let low = 0;
  let high = history.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const value = history[middle].timestamp;
    if (value === null || value === undefined || value < timestamp) low = middle + 1;
    else high = middle;
  }
  return low;
}

function matchHistory(history, item, text) {
  const timestamp = parseTimestamp(item.createdAt);
  if (timestamp === null || !history.length) return { groupId: '', senderId: '', senderName: '' };
  const start = lowerBound(history, timestamp - HISTORY_WINDOW_MS);
  const end = timestamp + HISTORY_WINDOW_MS;
  const role = asString(item.role).toLowerCase();
  const wantedGroup = existingGroupId(item);
  let candidates = [];
  for (let index = start; index < history.length; index += 1) {
    const record = history[index];
    if (record.timestamp === null || record.timestamp === undefined || record.timestamp > end) break;
    if (role === 'assistant') {
      if (!record.self) continue;
    } else if (record.self) {
      continue;
    }
    candidates.push(record);
  }
  if (!candidates.length) return { groupId: '', senderId: '', senderName: '' };
  if (wantedGroup) {
    const scoped = candidates.filter((record) => record.groupId === wantedGroup);
    if (scoped.length) candidates = scoped;
  }
  if (text.trim()) {
    const textMatches = candidates.filter((record) => historyTextMatches(record.text, text));
    if (textMatches.length) candidates = textMatches;
  }

  const groups = new Set(candidates.map((record) => record.groupId).filter(Boolean));
  const senders = new Set(candidates.map((record) => record.senderId).filter((id) => id && id !== 'self'));
  const names = new Set(candidates.map((record) => record.senderName).filter(Boolean));
  return {
    groupId: groups.size === 1 ? [...groups][0] : '',
    senderId: senders.size === 1 ? [...senders][0] : '',
    senderName: names.size === 1 ? [...names][0] : '',
  };
}

function buildMigrationPlan(source, qqData) {
  const { index, history } = qqData;
  const entities = new Map();
  const aliases = new Map();
  const links = new Map();

  const addAlias = (alias, entityId, groupId, stable = false) => {
    const cleaned = cleanNickname(alias);
    if (!cleaned || !entityId) return;
    const group = asString(groupId);
    const key = JSON.stringify([cleaned, group]);
    const existing = aliases.get(key);
    if (!existing) {
      aliases.set(key, { alias: cleaned, entityId, groupId: group || null, stable, ambiguous: false });
      return;
    }
    if (existing.entityId === entityId) {
      existing.stable ||= stable;
      return;
    }
    if (stable && !existing.stable) {
      aliases.set(key, { alias: cleaned, entityId, groupId: group || null, stable: true, ambiguous: false });
    } else if (!stable && !existing.stable) {
      existing.ambiguous = true;
    }
  };

  const registerEntity = ({ name, stableId, kind = 'person' }) => {
    const id = stableId || (kind === 'assistant' ? 'self' : nameEntityId(name));
    if (!entities.has(id)) {
      entities.set(id, {
        id,
        kind,
        displayName: cleanNickname(name) || (stableId ? asString(stableId) : id),
        stableId: stableId || '',
      });
    }
    if (kind === 'assistant' || !stableId) return id;

    const names = new Set([cleanNickname(name)]);
    for (const knownName of index.namesForStableId(stableId, '')) names.add(knownName);
    for (const entityName of names) {
      if (!entityName) continue;
      for (const alias of aliasVariants(entityName)) {
        const match = index.lookup(alias, '');
        if (match.stableId !== stableId) continue;
        addAlias(alias, id, '', true);
      }
    }
    return id;
  };

  const registerNamedIdentity = (name, stableId, groupId, kind = 'person') => {
    if (!stableId && name) stableId = index.resolveIdentity(name, groupId).stableId;
    const id = registerEntity({ name, stableId, kind });
    if (stableId && groupId) {
      const names = new Set([cleanNickname(name), ...index.namesForStableId(stableId, groupId)]);
      for (const knownName of names) {
        for (const alias of aliasVariants(knownName)) {
          const globalMatch = index.lookup(alias, '');
          const scopedMatch = index.lookup(alias, groupId);
          if (scopedMatch.stableId !== stableId && globalMatch.stableId !== stableId) continue;
          addAlias(alias, id, globalMatch.stableId === stableId ? '' : groupId, true);
        }
      }
    } else if (!stableId) {
      for (const alias of aliasVariants(name)) addAlias(alias, id, groupId, false);
    }
    return id;
  };

  const link = (memoryId, entityId) => {
    if (!entityId) return;
    const key = JSON.stringify([memoryId, entityId]);
    if (!links.has(key)) links.set(key, { memoryId, entityId, relation: 'identity' });
  };

  const context = (groupId) => ({
    groupId: groupId || null,
    group_id: groupId || null,
    sessionId: null,
    session_id: null,
  });
  const identityFields = (entityId) => {
    const entity = entityId ? entities.get(entityId) : null;
    return {
      speakerId: entityId || '',
      speakerName: entity?.displayName || '',
      subjectId: entityId || '',
      subjectName: entity?.displayName || '',
      identitySource: entityId ? 'migration' : '',
    };
  };

  const long = source.items.map((item) => {
    const text = cleanBidiText(item.text);
    const tags = Array.isArray(item.tags) ? item.tags.map(cleanBidiText) : item.tags;
    const safeTags = Array.isArray(tags) ? tags : [];
    let groupId = existingGroupId(item);
    let name = extractLongIdentity(text, safeTags);
    if (name && !looksLikeIdentityName(name)) name = '';
    let stableId = name ? index.resolveIdentity(name, groupId).stableId : null;
    if (!stableId) {
      const scanned = index.scan(`${text}\n${safeTags.join('\n')}`, groupId);
      if (scanned?.stableId) {
        stableId = scanned.stableId;
        name = scanned.name || index.namesForStableId(stableId, groupId)[0] || stableId;
      } else if (scanned?.stableIds?.length) {
        stableId = scanned.stableIds[0];
        name = index.namesForStableId(stableId, groupId)[0] || stableId;
      } else if (!name && scanned?.name && looksLikeIdentityName(scanned.name)) {
        name = scanned.name;
      }
    }
    if (!groupId && stableId) groupId = index.uniqueGroupId(stableId);
    const entityId = name ? registerNamedIdentity(name, stableId, groupId) : null;
    link(item.id, entityId);
    return { item: { ...item, text, tags, ...context(groupId), ...identityFields(entityId) }, entityId, groupId };
  });

  const short = source.shortTerm.map((item) => {
    const text = cleanBidiText(item.text);
    const tags = Array.isArray(item.tags) ? item.tags.map(cleanBidiText) : item.tags;
    const role = asString(item.role).toLowerCase();
    let groupId = existingGroupId(item);
    let entityId = null;
    const historical = matchHistory(history, item, text);
    if (!groupId && historical.groupId) groupId = historical.groupId;

    if (role === 'assistant') {
      entityId = registerEntity({ name: 'self', stableId: null, kind: 'assistant' });
    } else {
      const prefix = text.match(/^\s*\[([^\]\r\n]+)\]\s*/u);
      const prefixName = prefix
        ? cleanNickname(prefix[1])
            .replace(/\s*#[0-9a-z]+$/i, '')
            .replace(/\s*\(群昵称:[^)]*\)\s*/g, '')
            .replace(/\s*\([0-9a-f]{32}\)\s*$/i, '')
        : '';
      const name = looksLikeIdentityName(prefixName) ? prefixName : '';
      const stableId = name ? index.resolveIdentity(name, groupId).stableId : null;
      if (!groupId && stableId) groupId = index.uniqueGroupId(stableId);
      if (name) entityId = registerNamedIdentity(name, stableId, groupId);
    }

    if (!entityId && role !== 'assistant' && historical.senderId) {
      const historicalName = historical.senderName || index.namesForStableId(historical.senderId, groupId)[0] || historical.senderId;
      const resolvedStableId = index.resolveIdentity(historicalName, groupId).stableId;
      entityId = registerNamedIdentity(historicalName, resolvedStableId || historical.senderId, groupId);
    } else if (!entityId && role !== 'assistant' && historical.senderName) {
      entityId = registerNamedIdentity(historical.senderName, null, groupId);
    }

    link(item.id, entityId);
    return { item: { ...item, text, tags, ...context(groupId), ...identityFields(entityId) }, entityId, groupId };
  });

  return {
    long,
    short,
    entities: [...entities.values()],
    aliases: [...aliases.values()]
      .filter((alias) => !alias.ambiguous)
      .map(({ alias, entityId, groupId }) => ({ alias, entityId, groupId })),
    links: [...links.values()],
  };
}

function quoteIdentifier(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function tableInfo(db, tableName) {
  return db.prepare(`PRAGMA table_info(${quoteIdentifier(tableName)})`).all().map((row) => row.name);
}

function rowValue(row, columns, ...names) {
  for (const name of names) {
    if (columns.has(name)) return row[name];
  }
  const lowered = new Map([...columns].map((column) => [column.toLowerCase(), column]));
  for (const name of names) {
    const actual = lowered.get(name.toLowerCase());
    if (actual) return row[actual];
  }
  return undefined;
}

function parseJsonColumn(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function embeddingInfo(value) {
  if (value === null || value === undefined) return { dimension: null, values: null };
  if (Array.isArray(value)) return { dimension: value.length, values: value };
  if (value instanceof Uint8Array) {
    if (value.byteLength % 4 !== 0) return { dimension: null, values: null };
    const view = new DataView(value.buffer, value.byteOffset, value.byteLength);
    const values = [];
    for (let offset = 0; offset < value.byteLength; offset += 4) values.push(view.getFloat32(offset, true));
    return { dimension: values.length, values };
  }
  const parsed = parseJsonColumn(value);
  if (Array.isArray(parsed)) return { dimension: parsed.length, values: parsed };
  return { dimension: null, values: null };
}

function embeddingsEqual(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  return left.every((value, index) => Math.abs(Number(value) - Number(right[index])) <= 1e-6);
}

function classifyMemoryRow(tableName, row, columns) {
  const layer = asString(rowValue(row, columns, 'layer', 'memoryLayer', 'memory_layer', 'kind', 'type')).toLowerCase();
  if (['short', 'short_term', 'shortterm', 'st'].includes(layer)) return 'short';
  if (['long', 'long_term', 'longterm', 'lt'].includes(layer)) return 'long';
  const lowerName = tableName.toLowerCase();
  if (lowerName.includes('short')) return 'short';
  if (lowerName.includes('long')) return 'long';
  if (rowValue(row, columns, 'role') !== null && rowValue(row, columns, 'role') !== undefined) return 'short';
  if (rowValue(row, columns, 'seq') !== null && rowValue(row, columns, 'seq') !== undefined) return 'short';
  return 'long';
}

function validateMemoryRows(actualRows, expectedRecords, label, errors) {
  const actualById = new Map();
  for (const row of actualRows) {
    const id = asString(row.id);
    if (actualById.has(id)) errors.push(`${label} 中 id 重复: ${id}`);
    else actualById.set(id, row);
  }
  const expectedIds = [...expectedRecords.keys()].sort();
  const actualIds = [...actualById.keys()].sort();
  if (!isDeepStrictEqual(actualIds, expectedIds)) {
    errors.push(`${label} id 集合不一致: expected=${expectedIds.length}, actual=${actualIds.length}`);
  }

  let textChecked = 0;
  let embeddingChecked = 0;
  for (const [id, expected] of expectedRecords) {
    const row = actualById.get(id);
    if (!row) continue;
    const actualText = String(row.text ?? '');
    if (sha256(actualText) !== sha256(expected.text)) errors.push(`${label} ${id} text SHA256 不一致`);
    textChecked += 1;
    const expectedCreatedAt = expected.createdAt ?? null;
    const actualCreatedAt = row.createdAt ?? null;
    if (actualCreatedAt !== expectedCreatedAt) errors.push(`${label} ${id} createdAt 不一致`);

    const expectedEmbedding = embeddingInfo(expected.embedding);
    const actualEmbedding = embeddingInfo(row.embedding);
    if (expectedEmbedding.dimension !== actualEmbedding.dimension) {
      errors.push(`${label} ${id} embedding 维度不一致: expected=${expectedEmbedding.dimension}, actual=${actualEmbedding.dimension}`);
    } else if (expectedEmbedding.values && actualEmbedding.values && !embeddingsEqual(expectedEmbedding.values, actualEmbedding.values)) {
      errors.push(`${label} ${id} embedding 数值不一致`);
    }
    embeddingChecked += 1;

    for (const [field, columnNames] of [
      ['tags', ['tags']],
      ['files', ['files']],
      ['images', ['images']],
      ['source', ['source']],
      ['updatedAt', ['updatedAt', 'updated_at']],
      ['role', ['role']],
      ['provider', ['provider']],
      ['model', ['model']],
    ]) {
      if (!row.columns.has(field) && !columnNames.some((name) => row.columns.has(name))) continue;
      if (expected[field] === undefined) continue;
      const actualValue = parseJsonColumn(rowValue(row.row, row.columns, ...columnNames));
      const expectedValue = expected[field] ?? null;
      if (!isDeepStrictEqual(actualValue, expectedValue)) errors.push(`${label} ${id} ${field} 不一致`);
    }
    if (expected.pinned !== undefined && row.columns.has('pinned')) {
      if (Boolean(row.row.pinned) !== Boolean(expected.pinned)) errors.push(`${label} ${id} pinned 不一致`);
    }
  }

  const expectedMaxSeq = maxSeq([...expectedRecords.values()]);
  const actualMaxSeq = maxSeq(actualRows.map((row) => ({ seq: row.row.seq })));
  if (expectedMaxSeq !== actualMaxSeq) {
    errors.push(`${label} seq 最大值不一致: expected=${expectedMaxSeq}, actual=${actualMaxSeq}`);
  }
  return { count: actualRows.length, textChecked, embeddingChecked, maxSeq: actualMaxSeq };
}

function validateDatabase(outputPath, plan, source) {
  const db = new DatabaseSync(outputPath, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((row) => row.name);
    const tableColumns = new Map(tables.map((table) => [table, new Set(tableInfo(db, table))]));
    const memoryTables = tables.filter((table) => {
      const lower = table.toLowerCase();
      if (lower.includes('_fts') || lower.includes('entities') || lower.includes('alias')) return false;
      const columns = tableColumns.get(table);
      return columns.has('id') && columns.has('text') && (lower.includes('memor') || lower.includes('short') || lower.includes('long'));
    });
    if (!memoryTables.length) throw new Error('SQLite 校验失败: 找不到记忆表');

    const actualLong = [];
    const actualShort = [];
    for (const table of memoryTables) {
      const columns = tableColumns.get(table);
      const rows = db.prepare(`SELECT * FROM ${quoteIdentifier(table)}`).all();
      for (const row of rows) {
        const target = classifyMemoryRow(table, row, columns) === 'short' ? actualShort : actualLong;
        target.push({
          id: rowValue(row, columns, 'id'),
          text: rowValue(row, columns, 'text'),
          embedding: rowValue(row, columns, 'embedding'),
          createdAt: rowValue(row, columns, 'createdAt', 'created_at'),
          row,
          columns,
        });
      }
    }

    const errors = [];
    const expectedLong = new Map(plan.long.map((entry) => [entry.item.id, entry.item]));
    const expectedShort = new Map(plan.short.map((entry) => [entry.item.id, entry.item]));
    const longStats = validateMemoryRows(actualLong, expectedLong, '长期记忆', errors);
    const shortStats = validateMemoryRows(actualShort, expectedShort, '短期记忆', errors);

    const entityTable = tables.find((table) => table.toLowerCase() === 'entities' || table.toLowerCase() === 'entity');
    if (!entityTable) {
      errors.push('找不到 entities 表');
    } else {
      const columns = tableColumns.get(entityTable);
      const rows = db.prepare(`SELECT * FROM ${quoteIdentifier(entityTable)}`).all();
      const byId = new Map(rows.map((row) => [asString(rowValue(row, columns, 'id')), row]));
      for (const expected of plan.entities) {
        const row = byId.get(expected.id);
        if (!row) {
          errors.push(`缺少 entity: ${expected.id}`);
          continue;
        }
        const stableId = rowValue(row, columns, 'stableId', 'stable_id') ?? null;
        if (stableId !== expected.stableId) errors.push(`entity ${expected.id} stableId 不一致`);
        const kind = rowValue(row, columns, 'kind');
        if (kind !== undefined && kind !== expected.kind) errors.push(`entity ${expected.id} kind 不一致`);
        const displayName = rowValue(row, columns, 'displayName', 'display_name');
        if (displayName !== undefined && displayName !== expected.displayName) errors.push(`entity ${expected.id} displayName 不一致`);
      }
      for (const row of rows) {
        const values = [
          rowValue(row, columns, 'id'),
          rowValue(row, columns, 'stableId', 'stable_id'),
          rowValue(row, columns, 'kind'),
        ].map((value) => asString(value).toLowerCase());
        if (values.some((value) => value.includes('legacy_unattributed'))) {
          errors.push('SQLite 中出现了 legacy_unattributed entity');
        }
      }
    }

    const relationTable = tables.find((table) => table.toLowerCase() === 'memory_entities');
    if (!relationTable) {
      errors.push('找不到 memory_entities 表');
    } else {
      const columns = tableColumns.get(relationTable);
      const rows = db.prepare(`SELECT * FROM ${quoteIdentifier(relationTable)}`).all();
      const actual = new Set(rows.map((row) => JSON.stringify([
        asString(rowValue(row, columns, 'memoryId', 'memory_id')),
        asString(rowValue(row, columns, 'entityId', 'entity_id')),
        asString(rowValue(row, columns, 'relation')),
      ])));
      for (const expected of plan.links) {
        const key = JSON.stringify([expected.memoryId, expected.entityId, expected.relation]);
        if (!actual.has(key)) errors.push(`缺少 memory_entities 关系: ${expected.memoryId} -> ${expected.entityId}`);
      }
      if (actual.size !== plan.links.length) errors.push(`memory_entities 数量不一致: expected=${plan.links.length}, actual=${actual.size}`);
    }

    const aliasTable = tables.find((table) => {
      const lower = table.toLowerCase();
      return lower.includes('alias') && !lower.includes('memory');
    });
    let aliasCount = null;
    if (aliasTable) {
      const columns = tableColumns.get(aliasTable);
      const rows = db.prepare(`SELECT * FROM ${quoteIdentifier(aliasTable)}`).all();
      aliasCount = rows.length;
      const actual = new Set(rows.map((row) => JSON.stringify([
        asString(rowValue(row, columns, 'alias')),
        asString(rowValue(row, columns, 'entityId', 'entity_id')),
        asString(rowValue(row, columns, 'groupId', 'group_id')),
      ])));
      for (const expected of plan.aliases) {
        const key = JSON.stringify([expected.alias, expected.entityId, expected.groupId || '']);
        if (!actual.has(key)) errors.push(`缺少 alias: ${expected.alias} -> ${expected.entityId}`);
      }
    }

    if (errors.length) throw new Error(`SQLite 迁移校验失败:\n- ${errors.join('\n- ')}`);
    return {
      ok: true,
      longCount: longStats.count,
      shortCount: shortStats.count,
      totalCount: longStats.count + shortStats.count,
      longIds: [...expectedLong.keys()].sort(),
      shortIds: [...expectedShort.keys()].sort(),
      maxLongSeq: longStats.maxSeq,
      maxShortSeq: shortStats.maxSeq,
      textSha256Checked: longStats.textChecked + shortStats.textChecked,
      embeddingChecked: shortStats.embeddingChecked + longStats.embeddingChecked,
      entityCount: plan.entities.length,
      relationCount: plan.links.length,
      aliasCount,
      model: source.model,
      nextSeq: source.nextSeq,
      nextShortSeq: source.nextShortSeq,
    };
  } finally {
    db.close();
  }
}

function parseMetaValue(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function validateMeta(store, source) {
  for (const [key, expected] of [
    ['version', 2],
    ['model', source.model],
    ['nextSeq', source.nextSeq],
    ['nextShortSeq', source.nextShortSeq],
    ['dreamState', source.dreamState],
  ]) {
    const actual = parseMetaValue(store.getMeta(key));
    if (!isDeepStrictEqual(actual, expected)) throw new Error(`SQLite meta 校验失败: ${key}`);
  }
}

function makeBackup(inputPath) {
  let timestamp = Date.now();
  let backupPath = `/tmp/conan-rag-loli.before-sqlite-${timestamp}.json`;
  while (existsSync(backupPath)) {
    timestamp += 1;
    backupPath = `/tmp/conan-rag-loli.before-sqlite-${timestamp}.json`;
  }
  copyFileSync(inputPath, backupPath, fsConstants.COPYFILE_EXCL);
  return backupPath;
}

function dryRunReport(inputPath, outputPath, source, plan, qqData) {
  return {
    inputPath,
    outputPath,
    dryRun: true,
    deletedJson: false,
    backupPath: null,
    model: source.model,
    longCount: plan.long.length,
    shortCount: plan.short.length,
    totalCount: plan.long.length + plan.short.length,
    entityCount: plan.entities.length,
    relationCount: plan.links.length,
    aliasCount: plan.aliases.length,
    qqData: { ledgerRows: qqData.ledgerRows, historyRows: qqData.historyRows },
    validation: {
      ok: true,
      dryRun: true,
      longCount: plan.long.length,
      shortCount: plan.short.length,
      totalCount: plan.long.length + plan.short.length,
      longIds: plan.long.map((entry) => entry.item.id).sort(),
      shortIds: plan.short.map((entry) => entry.item.id).sort(),
      maxLongSeq: maxSeq(plan.long.map((entry) => entry.item)),
      maxShortSeq: maxSeq(plan.short.map((entry) => entry.item)),
      textSha256Checked: plan.long.length + plan.short.length,
      embeddingChecked: plan.long.length + plan.short.length,
      nextSeq: source.nextSeq,
      nextShortSeq: source.nextShortSeq,
    },
  };
}

/**
 * Migrate a version-2 conan-rag-loli.json store into RagStore without dropping records.
 * The source JSON is only removed after the SQLite copy has been fully validated.
 */
export async function migrateLegacyJson({
  inputPath,
  outputPath,
  qqDataRoot,
  model,
  deleteJson = false,
  dryRun = false,
  logger = console,
} = {}) {
  if (!inputPath) throw new Error('缺少 inputPath');
  if (!outputPath) throw new Error('缺少 outputPath');
  const resolvedInput = resolve(inputPath);
  const resolvedOutput = resolve(outputPath);
  if (resolvedInput === resolvedOutput) throw new Error('inputPath 和 outputPath 不能相同');

  let raw;
  try {
    raw = JSON.parse(readFileSync(resolvedInput, 'utf8'));
  } catch (error) {
    throw new Error(`读取 RAG JSON 失败: ${error?.message || error}`);
  }
  const source = normalizeSource(raw, model);
  const qqData = loadQqIdentityData(qqDataRoot);
  const plan = buildMigrationPlan(source, qqData);

  if (dryRun) {
    const report = dryRunReport(resolvedInput, resolvedOutput, source, plan, qqData);
    logger?.info?.(`[rag-migrate] dry-run: ${report.totalCount} 条记忆，${report.entityCount} 个实体`);
    return report;
  }

  if (existsSync(resolvedOutput)) throw new Error(`输出文件已存在，拒绝覆盖: ${resolvedOutput}`);
  mkdirSync(dirname(resolvedOutput), { recursive: true });
  const backupPath = deleteJson ? makeBackup(resolvedInput) : null;

  let store;
  try {
    store = await RagStore.open(resolvedOutput, { model: source.model });
    await store.transaction(() => {
      store.setMeta('version', 2);
      store.setMeta('model', source.model);
      store.setMeta('nextSeq', source.nextSeq);
      store.setMeta('nextShortSeq', source.nextShortSeq);
      store.setMeta('dreamState', source.dreamState);
      for (const entry of plan.long) store.saveLong(entry.item);
      const shortInSeqOrder = plan.short
        .map((entry, index) => ({ entry, index }))
        .sort((left, right) => {
          const leftSeq = Number(left.entry.item.seq);
          const rightSeq = Number(right.entry.item.seq);
          if (Number.isFinite(leftSeq) && Number.isFinite(rightSeq)) return leftSeq - rightSeq || left.index - right.index;
          return left.index - right.index;
        });
      for (const { entry } of shortInSeqOrder) {
        const seq = Number(entry.item.seq);
        if (Number.isFinite(seq)) store.setMeta('nextShortSeq', seq);
        store.appendShort(entry.item);
      }
      for (const entity of plan.entities) store.ensureEntity(entity);
      for (const alias of plan.aliases) store.addAlias(alias.alias, alias.entityId, alias.groupId);
      for (const relation of plan.links) store.linkEntity(relation.memoryId, relation.entityId, relation.relation);
      store.setMeta('nextSeq', source.nextSeq);
      store.setMeta('nextShortSeq', source.nextShortSeq);
    });
    validateMeta(store, source);
  } finally {
    if (store && typeof store.close === 'function') await store.close();
  }

  const validation = validateDatabase(resolvedOutput, plan, source);
  if (deleteJson) unlinkSync(resolvedInput);
  const report = {
    inputPath: resolvedInput,
    outputPath: resolvedOutput,
    dryRun: false,
    deletedJson: Boolean(deleteJson),
    backupPath,
    model: source.model,
    longCount: plan.long.length,
    shortCount: plan.short.length,
    totalCount: plan.long.length + plan.short.length,
    entityCount: plan.entities.length,
    relationCount: plan.links.length,
    aliasCount: plan.aliases.length,
    qqData: { ledgerRows: qqData.ledgerRows, historyRows: qqData.historyRows },
    validation,
  };
  logger?.info?.(`[rag-migrate] 已迁移并校验 ${report.totalCount} 条记忆，${report.entityCount} 个实体`);
  return report;
}
