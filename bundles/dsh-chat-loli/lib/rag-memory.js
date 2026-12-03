/**
 * conan-rag-memory —— 基于本机 OpenVINO-OVMS + TencentBAC/Conan-embedding-v1 的分层 RAG 记忆插件。
 * 存储使用 SQLite + FTS5，保留长期/短期消息、身份、时间戳和 Float32 向量。
 *
 * 记忆分层：
 * 1. 短期记忆（shortTerm）：插件监听 session/event 自动保存全部消息（含本地文件路径），
 *    无需模型手动操作，自动调用本机 OVMS 向量化。
 * 2. 定时做梦（dream）：插件内置定时器，每天按本机时间触发两次（默认 12:30 与 23:30），
 *    独立调用 ctx.llm 通读新增短期记忆，将重要事实/偏好/约定提炼升格到长期记忆。
 * 3. 长期记忆（items）：由会话内模型通过 rag_memory_add / rag_memory_search / rag_memory_delete 自主管理，
 *    也接收定时做梦提炼的记忆（source: "dream"）。
 * 4. 运行时服务 `conanRag`：向 QQ 插件提供 OVMS 嵌入与群聊价值评分，OVMS 故障时返回空，不做兜底。
 */
import { existsSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { RagStore } from './rag-store.js';
import { migrateLegacyJson } from './rag-migrate.js';
import { formatPassiveHit, formatPeopleSummary, loadPeopleStats } from './people-summary.js';

export const name = 'conan-rag-memory';
export const inject = ['systemPrompt', 'tools', 'llm'];

export const DEFAULT_ENDPOINT = 'http://127.0.0.1:8765/v3/embeddings';
export const DEFAULT_MODEL = 'conan-embedding-v1';
export const DEFAULT_STORE_FILE = 'conan-rag-loli.sqlite';
export const DEFAULT_VARIABLE = 'conan_rag_memory';
export const DEFAULT_SERVICE = 'conanRag';
export const DEFAULT_DREAM_TIMES = ['12:30', '23:30'];

const BIDI_CONTROLS = /[\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u206f]/g;

export function cleanMemoryText(text) {
  return String(text ?? '')
    .replace(BIDI_CONTROLS, '')
    .replace(/\[image\]/gi, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/**
 * 2026-11-26 v1.7.6：不再向预设 root realm provide `conanRag`。
 *
 * 根因：本插件挂在 dsh-loli 预设里，预设内 `ctx.provide()` 的服务实现会注册到
 * root realm 的 symbol 下，DSH 宿主 `dsh-agent-preset-registry` 的 mount 审计
 * `leakedServices()` 会判定为 "Preset services require isolate realms: conanRag"
 * 并**直接拒绝挂载整个预设** ⇒ 界面显示「加载失败」。
 *
 * 此前 1.7.4 用 try/catch 只解决了"同名重复注册"，但没解决"root realm 泄漏"。
 * 改用 `ctx.isolate()` 虽能不泄漏，但 QQ 插件在 root realm 也 get 不到；
 * 而 dsh-botqq 2.0.6 的 rag-embed 已有 **OVMS HTTP 直连主路**，本就不依赖该服务。
 * 因此彻底移除注册：预设加载不再被审计拒绝，语义评分走 OVMS 直连。
 */
export function provideSharedService(_ctx, _service) {
  return undefined;
}

function resolveDshHome() {
  if (process.env.DSH_HOME && process.env.DSH_HOME.trim()) {
    return process.env.DSH_HOME.trim();
  }
  return join(homedir(), '.dsh');
}

function resolveStorePath(storeFile) {
  if (storeFile.startsWith('/') || /^[A-Za-z]:[\\/]/.test(storeFile)) {
    return storeFile;
  }
  return join(resolveDshHome(), storeFile);
}

function resolveStorePaths(storeFile) {
  const configured = resolveStorePath(storeFile);
  return { configured, sqlite: configured.replace(/\.json$/i, '.sqlite') };
}

function cosineSimilarity(a, b) {
  const aArray = Array.isArray(a) || ArrayBuffer.isView(a);
  const bArray = Array.isArray(b) || ArrayBuffer.isView(b);
  if (!aArray || !bArray || a.length === 0 || a.length !== b.length) {
    return -1;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return -1;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function scoreValueKnn(queryVec, samples, sampleVecs, { minScore = 0.5, k = 5, weightPow = 8 } = {}) {
  if (!Array.isArray(queryVec) || !Array.isArray(samples) || !Array.isArray(sampleVecs) || samples.length !== sampleVecs.length) return null;
  const scored = samples.map((sample, index) => ({
    m: sample?.m ?? '',
    y: sample?.y,
    s: cosineSimilarity(queryVec, sampleVecs[index]),
  })).sort((a, b) => b.s - a.s);
  const top = scored.slice(0, Math.max(1, Math.floor(k)));
  let w1 = 0;
  let w0 = 0;
  for (const neighbor of top) {
    const weight = Math.max(0, neighbor.s) ** weightPow;
    if (neighbor.y === 1) w1 += weight;
    else w0 += weight;
  }
  const total = w1 + w0;
  const score = total > 0 ? w1 / total : 0;
  const confidence = top[0]?.s ?? 0;
  return { score, worth: score >= minScore, confidence, lowConfidence: confidence < 0.5, top: top.slice(0, 3) };
}

async function embedText(endpoint, model, text, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: text }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`OVMS embedding HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    const json = await res.json();
    const vec = json?.data?.[0]?.embedding;
    if (!Array.isArray(vec) || vec.length === 0) {
      throw new Error('OVMS embedding response missing data[0].embedding');
    }
    return vec;
  } finally {
    clearTimeout(timer);
  }
}

async function embedBatch(endpoint, model, texts, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: texts }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`OVMS embedding HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    const json = await res.json();
    const rows = Array.isArray(json?.data)
      ? [...json.data].sort((a, b) => (Number(a?.index) || 0) - (Number(b?.index) || 0))
      : [];
    const vectors = texts.map((_, index) => rows[index]?.embedding);
    if (vectors.some((vec) => !Array.isArray(vec) || vec.length === 0)) {
      throw new Error('OVMS embedding response missing one or more vectors');
    }
    return vectors;
  } finally {
    clearTimeout(timer);
  }
}

function isSystemInjectedText(text) {
  if (!text) return true;
  if (
    text.includes('【@ 人的方法】') ||
    text.includes('Current runtime context') ||
    text.includes('<available_skills>') ||
    text.includes('<system-reminder>') ||
    /^Time sampled while preparing turn\b/.test(text)
  ) {
    return true;
  }
  return false;
}

function extractLocalPathsFromText(text) {
  const found = new Set();
  // Unix absolute paths (e.g. /data/..., /tmp/..., /home/...)
  const unixRe = /(?:^|[\s→:("'`])(\/(?:vol\d+|tmp|home|var|etc|Users|mnt|data|opt)[^\s"'`<>|)\]]+)/g;
  let m;
  while ((m = unixRe.exec(text)) !== null) {
    if (m[1]) found.add(m[1].replace(/[.,;:!?]+$/, ''));
  }
  // Windows absolute paths (e.g. D:\pics\cat.png)
  const winRe = /(?:^|[\s→:("'`])([A-Za-z]:\\[^\s"'`<>|)\]]+)/g;
  while ((m = winRe.exec(text)) !== null) {
    if (m[1]) found.add(m[1].replace(/[.,;:!?]+$/, ''));
  }
  return [...found];
}

function imageHashFromBlock(block) {
  const candidates = [
    block?.attachmentId,
    block?.attachment?.attachmentId,
    block?.source?.attachmentId,
    block?.hash,
    block?.path,
    block?.filePath,
    block?.file_path,
    block?.source?.path,
    block?.source?.filePath,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const idMatch = candidate.match(/(?:sha256:)?([0-9a-f]{12,64})/i);
    if (idMatch) return idMatch[1].slice(0, 12).toLowerCase();
    const fileMatch = candidate.match(/([0-9a-f]{12})\.[a-z0-9]+$/i);
    if (fileMatch) return fileMatch[1].toLowerCase();
  }
  return '';
}

function identityFromSource(source) {
  const qq = source?.qqbot;
  if (!qq || typeof qq !== 'object') return null;
  const senderId = String(qq.senderId ?? '').trim();
  const scope = qq.scope === 'group' || qq.scope === 'c2c' ? qq.scope : '';
  if (!senderId || !scope) return null;
  return {
    appId: String(qq.appId ?? ''),
    scope,
    groupId: String(qq.groupId ?? ''),
    peerId: String(qq.peerId ?? ''),
    senderId,
    senderName: cleanMemoryText(qq.senderName ?? ''),
    sessionId: String(qq.sessionId ?? ''),
  };
}

function identityNameFromItem(item) {
  const tags = Array.isArray(item?.tags)
    ? item.tags.map((tag) => cleanMemoryText(tag).trim()).filter(Boolean)
    : [];
  const body = cleanMemoryText(item?.text).trim();
  const identityIndex = tags.indexOf('群友身份');
  if (identityIndex >= 0 && tags[identityIndex + 1]) return tags[identityIndex + 1];
  if (tags.includes('主人互动')) {
    const owner = tags.slice(tags.indexOf('主人互动') + 1)
      .find((tag) => tag && tag !== '梦境整理' && body.includes(tag));
    if (owner) return owner;
  }
  const account = body.match(/^群内账号“([^”]+)”/);
  if (account) return account[1];
  const prefixed = body.match(/^\[群u:([^\]]+)\]/);
  if (prefixed) return prefixed[1].trim();
  const groupFriend = body.match(/^群友\s*(.+?)(?=\s*(?:的|提到|说|曾|是|在|和|与|分享|编写|不知|想|要|已))/);
  if (groupFriend && groupFriend[1].trim().length <= 20) return groupFriend[1].trim();
  if (tags.includes('群友')) {
    const match = body.match(/^([^是]+?)是/);
    if (match) return match[1].trim();
  }
  return '';
}

function identityFromText(store, text) {
  const body = cleanMemoryText(text);
  const prefix = body.match(/^\[([^\]]+)\]/);
  if (prefix) {
    const name = prefix[1].trim()
      .replace(/\s*#[0-9a-z]+$/i, '')
      .replace(/\s*\(群昵称:[^)]*\)\s*/g, '')
      .replace(/\s*\([0-9a-f]{32}\)\s*$/i, '');
    const looksLikeIdentity = name.length >= 2 && name.length <= 80 &&
      !/^\d{4}-\d{2}-\d{2}/.test(name) &&
      !/Image:|系统提示|系统|图片|表情|附件|引用|文件|消息|历史|当前|插话|群友|Fatal error/i.test(name);
    if (looksLikeIdentity) {
      const entityId = store.resolveAlias(name) || `name:${createHash('sha256').update(name).digest('hex').slice(0, 16)}`;
      store.ensureEntity({ id: entityId, kind: 'person', displayName: name, stableId: '' });
      store.addAlias(name, entityId, '');
      return { senderId: entityId, senderName: name, scope: '', groupId: '', sessionId: '' };
    }
  }
  return null;
}

function ensureIdentityEntity(store, identity) {
  if (!identity?.senderId) return null;
  const stableId = identity.senderId;
  store.ensureEntity({
    id: stableId,
    kind: stableId === 'self' ? 'bot' : 'person',
    displayName: identity.senderName || stableId,
    stableId: stableId === 'self' ? 'self' : identity.senderId,
  });
  if (identity.senderName) store.addAlias(identity.senderName, stableId, identity.groupId || '');
  return stableId;
}

export function extractEventMessage(event) {
  if (!event || typeof event !== 'object') return null;

  let role = null;
  let blocks = null;
  let provider = null;
  let model = null;
  let identity = null;

  if (event.type === 'user/message') {
    role = 'user';
    blocks = event.data?.content;
    identity = identityFromSource(event.data?.source);
  } else if (event.type === 'assistant/message') {
    role = 'assistant';
    blocks = event.data?.message?.content;
    provider = event.data?.message?.source?.provider || null;
    model = event.data?.message?.source?.model || null;
    identity = { senderId: 'self', senderName: '机器人', scope: '', groupId: '', sessionId: '' };
  } else {
    return null;
  }

  if (!Array.isArray(blocks) || blocks.length === 0) {
    return { role, text: '', files: [], images: [], provider, model, identity, sessionId: String(event.sessionId ?? '') };
  }

  const textParts = [];
  const files = new Set();
  const images = [];

  for (const blk of blocks) {
    if (!blk || typeof blk !== 'object') continue;
    if (blk.type === 'text' && typeof blk.text === 'string') {
      const t = cleanMemoryText(blk.text).trim();
      if (!t || isSystemInjectedText(t)) continue;
      textParts.push(t);
      for (const p of extractLocalPathsFromText(t)) files.add(p);
    } else {
      const mediaType = String(blk.mediaType ?? blk.attachment?.mediaType ?? blk.source?.mediaType ?? '').toLowerCase();
      if (blk.type === 'image' || mediaType.startsWith('image/')) {
        const attachment = blk.attachment ?? blk;
        const attachmentId = String(attachment.attachmentId ?? '').trim();
        if (attachmentId) {
          images.push({
            attachmentId,
            mediaType: String(attachment.mediaType ?? mediaType),
            bytes: Number(attachment.bytes) || 0,
            width: Number(attachment.width) || 0,
            height: Number(attachment.height) || 0,
            ...(attachment.name ? { name: String(attachment.name) } : {}),
          });
        }
        const hash = imageHashFromBlock(blk);
        if (hash && !textParts.some((part) => part.includes(`[${hash}]`)))
          textParts.push(`[${hash}]`);
      }
      const candidatePath =
        blk.path || blk.filePath || blk.file_path || blk.source?.path || blk.source?.filePath;
      if (typeof candidatePath === 'string' && candidatePath.trim()) {
        files.add(candidatePath.trim());
      }
    }
  }

  const cleanText = textParts.join('\n').replace(/\s+/g, ' ').trim();
  const fileList = [...files];
  if (!cleanText && fileList.length === 0 && images.length === 0) {
    return { role, text: '', files: [], images: [], provider, model, identity, sessionId: String(event.sessionId ?? '') };
  }

  const clipped = cleanText.length > 600 ? `${cleanText.slice(0, 600)}…` : cleanText;
  const finalText =
    fileList.length > 0 && !clipped.includes(fileList[0])
      ? `${clipped}${clipped ? ' ' : ''}[文件: ${fileList.join(', ')}]`
      : clipped;

  return { role, text: finalText, files: fileList, images, provider, model, identity, sessionId: String(event.sessionId ?? '') };
}

function upsertLongTermItem(store, { text, tags = [], pinned = false, source = 'manual', embedding = null, identity = null }) {
  text = cleanMemoryText(text);
  tags = Array.isArray(tags) ? tags.map((tag) => cleanMemoryText(tag).trim()).filter(Boolean) : [];
  const now = new Date().toISOString();
  const speakerId = identity?.senderId ? ensureIdentityEntity(store, identity) : '';
  const detected = store.findIdentities(`${text} ${tags.join(' ')}`, { groupId: identity?.groupId || '' });
  const subjectName = identityNameFromItem({ text, tags });
  let subjectId = subjectName ? store.resolveAlias(subjectName, identity?.groupId || '') : '';
  if (!subjectId && detected.length === 1) subjectId = detected[0];
  if (!subjectId && speakerId && /(?:^|[\s，,])(?:我|我的|我喜欢|我不|我想|我需要)/.test(text)) subjectId = speakerId;

  let existing = store.findLongByText(text);
  if (!existing && embedding) {
    let bestSim = -1;
    let bestItem = null;
    for (const it of store.listLong()) {
      if (it.embedding) {
        const sim = cosineSimilarity(embedding, it.embedding);
        if (sim > bestSim) {
          bestSim = sim;
          bestItem = it;
        }
      }
    }
    if (bestSim >= 0.92 && bestItem) existing = bestItem;
  }

  if (existing) {
    const updated = {
      ...existing,
      text,
      tags: tags.length ? [...new Set([...(existing.tags || []), ...tags])] : existing.tags || [],
      pinned: Boolean(existing.pinned || pinned),
      embedding: embedding || existing.embedding || null,
      source: existing.source || source,
      speakerId: speakerId || existing.speakerId || '',
      speakerName: identity?.senderName || existing.speakerName || '',
      subjectId: subjectId || existing.subjectId || '',
      subjectName: subjectName || existing.subjectName || '',
      groupId: identity?.groupId || existing.groupId || '',
      sessionId: identity?.sessionId || existing.sessionId || '',
      identitySource: identity ? 'source' : existing.identitySource || (subjectName || detected.length ? 'text' : ''),
      updatedAt: now,
    };
    store.saveLong(updated);
    if (speakerId) store.linkEntity(existing.id, speakerId, 'speaker');
    if (subjectId) store.linkEntity(existing.id, subjectId, 'subject');
    return { id: existing.id, updated: true };
  }

  const id = store.nextLongId();
  store.saveLong({
    id,
    text,
    tags,
    pinned,
    source,
    embedding,
    speakerId,
    speakerName: identity?.senderName || '',
    subjectId,
    subjectName,
    groupId: identity?.groupId || '',
    sessionId: identity?.sessionId || '',
    identitySource: identity ? 'source' : subjectName || detected.length ? 'text' : '',
    createdAt: now,
    updatedAt: now,
  });
  if (speakerId) store.linkEntity(id, speakerId, 'speaker');
  if (subjectId) store.linkEntity(id, subjectId, 'subject');
  return { id, updated: false };
}

function getLocalDateAndHHMM(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return {
    dateStr: `${y}-${m}-${d}`,
    hhmm: `${hh}:${mm}`,
  };
}

function parseDreamJson(rawText) {
  if (!rawText || typeof rawText !== 'string' || !rawText.trim()) {
    throw new Error('做梦模型未返回有效的 JSON 数组');
  }
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('[');
  const end = candidate.lastIndexOf(']');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('做梦模型未返回有效的 JSON 数组');
  }
  let parsed;
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1));
  } catch {
    throw new Error('做梦模型未返回有效的 JSON 数组');
  }
  if (!Array.isArray(parsed)) {
    throw new Error('做梦模型未返回有效的 JSON 数组');
  }
  return parsed
    .filter((x) => x && typeof x.text === 'string' && x.text.trim().length > 0)
    .map((x) => ({
      text: x.text.trim(),
      tags: Array.isArray(x.tags) ? x.tags.map((t) => String(t).trim()).filter(Boolean) : ['梦境整理'],
      pinned: Boolean(x.pinned),
    }));
}

function formatMemoryText(item) {
  const rawTags = Array.isArray(item.tags)
    ? item.tags.map((tag) => cleanMemoryText(tag).trim()).filter(Boolean)
    : [];
  const tags = rawTags.filter((tag) => tag !== '梦境整理');
  const identity = identityNameFromItem({ tags, text: item.text });
  let body = cleanMemoryText(item.text).trim();

  const genericTags = new Set(['群友身份', '群友', '群内账号', '梦境整理']);
  const categoryTags = tags.filter((tag) => !genericTags.has(tag) && tag !== identity);
  if (identity) {
    const nicknameAt = body.indexOf('群昵称');
    if (nicknameAt >= 0) {
      body = body.slice(nicknameAt).replace(/^群昵称/, '昵称');
    } else {
      body = body.replace(/^群内账号“[^”]+”\s*/, '');
      body = body.replace(`群友${identity}`, '');
      body = body.replace(`群友 ${identity}`, '');
      if (body.startsWith(identity)) body = body.slice(identity.length);
      body = body.replace(/^的|^是/, '').trimStart();
    }
  }

  const who = identity ? `[群u:${identity}]` : '';
  const categories = categoryTags.map((tag) => `[${tag}]`).join('');
  return `${who}${categories}${body}`;
}

export function formatRagSearchResult(val) {
  if (!val.hits.length) return 'RAG 记忆库中没有找到相关记忆。';
  const lines = [`RAG 检索命中 ${val.hits.length} 条（模式：${val.mode}）：`];
  for (const hit of val.hits) {
    const layerLabel = hit.layer === 'short' ? '短期' : '长期';
    const tags = Array.isArray(hit.tags) ? hit.tags.map((tag) => cleanMemoryText(tag)).filter(Boolean) : [];
    const tagStr = tags.length ? ` [${tags.join(',')}]` : '';
    const pinStr = hit.pinned ? ' ★' : '';
    const timeStr = hit.createdAt ? ` 时间=${hit.createdAt}` : '';
    const subjectStr = hit.subjectName ? ` 对象=${cleanMemoryText(hit.subjectName)}` : '';
    const speakerStr = hit.speakerName && hit.speakerName !== hit.subjectName ? ` 说话人=${cleanMemoryText(hit.speakerName)}` : '';
    lines.push(`- (${hit.score.toFixed(3)}) [${layerLabel}] ${hit.id}${pinStr}${tagStr}${timeStr}${subjectStr}${speakerStr}: ${cleanMemoryText(hit.text)}`);
  }
  return lines.join('\n');
}

export function formatSummary(
  store,
  { maxPinned = 10, maxRecent = 10, maxChars = 4000 } = {}
) {
  const pinned = store.items.filter((item) => item.pinned).slice(-maxPinned);
  const pinnedIds = new Set(pinned.map((item) => item.id));
  const recent = store.items.filter((item) => !pinnedIds.has(item.id)).slice(-maxRecent);
  const selected = [...pinned, ...recent];
  if (!selected.length) {
    return '（长期记忆库暂无记录；遇到重要事实请调 rag_memory_add，回忆旧事或查近期消息请调 rag_memory_search）';
  }

  const out = selected.map(formatMemoryText).join('\n');
  return out.length > maxChars
    ? `${out.slice(0, maxChars)}\n…(已截断，请用 rag_memory_search 按语义检索)`
    : out;
}

export function createDailySummaryCache(readSummary, today = () => getLocalDateAndHHMM().dateStr) {
  let day = '';
  let value = '';
  return () => {
    const nextDay = today();
    if (nextDay !== day) {
      const nextValue = readSummary();
      day = nextDay;
      value = nextValue;
    }
    return value;
  };
}

function rrfFuse(rankedLists, k = 60) {
  const scores = new Map();
  for (const ranked of rankedLists) {
    for (let index = 0; index < ranked.length; index++) {
      const id = ranked[index].id;
      scores.set(id, (scores.get(id) || 0) + 1 / (k + index + 1));
    }
  }
  return scores;
}

function recencyScore(createdAt, halfLifeDays = 30) {
  const time = Date.parse(createdAt || '');
  if (!Number.isFinite(time)) return 0.5;
  const ageDays = Math.max(0, (Date.now() - time) / 86400_000);
  return 2 ** (-ageDays / halfLifeDays);
}

function candidateAllowed(item, identity, targetIds) {
  if (!identity) return true;
  if (identity.groupId && item.groupId && item.groupId !== identity.groupId) return false;
  if (item.speakerId === 'self') return true;
  const allowed = new Set([identity.senderId, ...targetIds]);
  if (!item.subjectId) return true;
  return allowed.has(item.subjectId) || allowed.has(item.speakerId);
}

export function apply(ctx, config = {}) {
  const endpoint =
    typeof config.endpoint === 'string' && config.endpoint.trim()
      ? config.endpoint.trim()
      : DEFAULT_ENDPOINT;
  const model =
    typeof config.model === 'string' && config.model.trim() ? config.model.trim() : DEFAULT_MODEL;
  const storeFile =
    typeof config.storeFile === 'string' && config.storeFile.trim()
      ? config.storeFile.trim()
      : DEFAULT_STORE_FILE;
  const variableName =
    typeof config.variableName === 'string' && config.variableName.trim()
      ? config.variableName.trim()
      : DEFAULT_VARIABLE;
  const defaultTopK = typeof config.topK === 'number' && config.topK > 0 ? config.topK : 6;
  const maxPinned = typeof config.maxPinned === 'number' ? config.maxPinned : 10;
  const maxRecent = typeof config.maxRecent === 'number' ? config.maxRecent : 10;
  const maxChars = typeof config.maxChars === 'number' ? config.maxChars : 4000;
  const affinityFile = typeof config.affinityFile === 'string' ? config.affinityFile.trim() : '';
  const attitudeFile = typeof config.attitudeFile === 'string' ? config.attitudeFile.trim() : '';
  const peopleSummaryLimit = typeof config.peopleSummaryLimit === 'number' && config.peopleSummaryLimit > 0
    ? Math.min(config.peopleSummaryLimit, 20)
    : 10;
  const peopleSummaryMaxChars = typeof config.peopleSummaryMaxChars === 'number' && config.peopleSummaryMaxChars > 0
    ? Math.min(config.peopleSummaryMaxChars, maxChars)
    : 1200;
  const passiveRecallEveryTurns = typeof config.passiveRecallEveryTurns === 'number' && config.passiveRecallEveryTurns > 0
    ? Math.floor(config.passiveRecallEveryTurns)
    : 4;
  const passiveRecallMaxItems = typeof config.passiveRecallMaxItems === 'number' && config.passiveRecallMaxItems > 0
    ? Math.min(config.passiveRecallMaxItems, 8)
    : 3;
  const passiveRecallMaxChars = typeof config.passiveRecallMaxChars === 'number' && config.passiveRecallMaxChars > 0
    ? Math.min(config.passiveRecallMaxChars, 1200)
    : 400;
  const dreamTimes =
    Array.isArray(config.dreamTimes) && config.dreamTimes.length > 0
      ? config.dreamTimes.map((t) => String(t).trim()).filter((t) => /^\d{2}:\d{2}$/.test(t))
      : DEFAULT_DREAM_TIMES;

  const { configured: configuredStorePath, sqlite: storePath } = resolveStorePaths(storeFile);
  if (!existsSync(storePath) && existsSync(configuredStorePath) && /\.json$/i.test(configuredStorePath)) {
    migrateLegacyJson({ inputPath: configuredStorePath, outputPath: storePath, model, logger: console });
  }
  const store = RagStore.open(storePath, { model });
  ctx.effect(() => () => store.close(), 'conan-rag-memory.store');
  let peopleStatsDay = '';
  let peopleStats = [];
  let peopleById = new Map();
  const getPeopleSnapshot = () => {
    const day = getLocalDateAndHHMM().dateStr;
    if (day !== peopleStatsDay) {
      peopleStats = loadPeopleStats({ affinityFile, attitudeFile });
      peopleById = new Map(peopleStats.map((person) => [person.id, person]));
      peopleStatsDay = day;
    }
    return { people: peopleStats, byId: peopleById };
  };
  const buildDailySummary = () => {
    const items = store.listLong();
    const peopleSummary = formatPeopleSummary(getPeopleSnapshot().people, items, {
      limit: peopleSummaryLimit,
      maxChars: peopleSummaryMaxChars,
    });
    const memoryMaxChars = Math.max(0, maxChars - (peopleSummary ? peopleSummary.length + 1 : 0));
    const memorySummary = formatSummary({ items }, { maxPinned, maxRecent, maxChars: memoryMaxChars });
    return [peopleSummary, memorySummary].filter(Boolean).join('\n');
  };
  const dailySummary = createDailySummaryCache(buildDailySummary);

  const sessionIdentity = new Map();
  const rememberIdentity = (sessionId, identity) => {
    if (!sessionId || !identity?.senderId) return;
    sessionIdentity.delete(sessionId);
    sessionIdentity.set(sessionId, identity);
    while (sessionIdentity.size > 2048) sessionIdentity.delete(sessionIdentity.keys().next().value);
  };
  const identityForExec = (exec) => {
    const sessionId = String(exec?.agent?.session?.id ?? '');
    return sessionId ? sessionIdentity.get(sessionId) || null : null;
  };

  const valueSampleCache = new Map();
  const ragService = {
    model,
    endpoint,
    async embedText(text) {
      if (typeof text !== 'string' || !text.trim()) return null;
      try {
        return await embedText(endpoint, model, text);
      } catch (err) {
        console.warn(`[conan-rag-memory] OVMS embed skipped: ${err?.message || err}`);
        return null;
      }
    },
    async embedBatch(texts) {
      if (!Array.isArray(texts) || texts.length === 0) return [];
      try {
        return await embedBatch(endpoint, model, texts);
      } catch (err) {
        console.warn(`[conan-rag-memory] OVMS batch embed skipped: ${err?.message || err}`);
        return null;
      }
    },
    async scoreValue({ text, samples, sampleKey = '', minScore = 0.5, k = 5, weightPow = 8 } = {}) {
      if (typeof text !== 'string' || !text.trim() || !Array.isArray(samples) || samples.length === 0) return null;
      const key = sampleKey || JSON.stringify(samples);
      let sampleVecs = valueSampleCache.get(key);
      if (!sampleVecs) {
        sampleVecs = await ragService.embedBatch(samples.map((sample) => String(sample?.m ?? '')));
        if (!sampleVecs) return null;
        valueSampleCache.set(key, sampleVecs);
        if (valueSampleCache.size > 32) valueSampleCache.delete(valueSampleCache.keys().next().value);
      }
      const queryVec = await ragService.embedText(text);
      if (!queryVec) return null;
      return scoreValueKnn(queryVec, samples, sampleVecs, { minScore, k, weightPow });
    },
    status() {
      return { available: true, configured: true, model, endpoint, mode: 'ovms', reason: 'OVMS 故障时跳过语义评分' };
    },
  };

  ctx.effect(() => provideSharedService(ctx, ragService), 'conan-rag-memory.service');

  // 串行写队列，防止并发读写丢数据
  let writeChain = Promise.resolve();
  const enqueueWrite = (fn) => {
    const queued = writeChain.then(fn, fn);
    writeChain = queued;
    void queued.catch((err) => {
      console.warn(`[conan-rag-memory] write queue error: ${err?.message || err}`);
    });
    return queued;
  };

  let dreaming = false;

  const recordDreamAttempt = async (attemptedAt, slotKey, result, error = '') => {
    await enqueueWrite(() => {
      const dreamState = store.getState().dreamState;
      const lastSlots = slotKey && (!result.skipped || result.reason === 'no_new_short_term_messages')
        ? { ...(dreamState.lastSlots || {}), [slotKey]: attemptedAt }
        : dreamState.lastSlots || {};
      store.updateState({
        dreamState: {
          lastDreamAttempt: attemptedAt,
          lastDreamError: error,
          lastSlots,
        },
      });
    });
    return result;
  };

  async function runDream({ force = false, slotKey = null } = {}) {
    if (dreaming) {
      return { skipped: true, reason: 'already_dreaming', added: 0, updated: 0, inspected: 0 };
    }

    const attemptedAt = new Date().toISOString();
    let inspected = 0;
    dreaming = true;
    try {
      await writeChain;
      const state = store.getState();
      const lastSeq = state.dreamState.lastProcessedShortSeq || 0;
      const pending = force
        ? store.listShort()
        : store.listShort({ afterSeq: lastSeq });
      inspected = pending.length;

      if (pending.length === 0) {
        return await recordDreamAttempt(attemptedAt, slotKey, {
          skipped: true,
          reason: 'no_new_short_term_messages',
          added: 0,
          updated: 0,
          inspected: 0,
        });
      }
      if (!ctx.llm || typeof ctx.llm.stream !== 'function') {
        return await recordDreamAttempt(attemptedAt, slotKey, {
          skipped: true,
          reason: 'llm_service_unavailable',
          added: 0,
          updated: 0,
          inspected,
        }, 'llm_service_unavailable');
      }

      const provider = config.dreamProvider || state.dreamState.lastProvider || undefined;
      const llmModel = config.dreamModel || state.dreamState.lastModel || undefined;
      if (!provider || !llmModel) {
        return await recordDreamAttempt(attemptedAt, slotKey, {
          skipped: true,
          reason: 'no_recent_llm_route_recorded',
          added: 0,
          updated: 0,
          inspected,
        }, 'no_recent_llm_route_recorded');
      }

      const existingLong = store.listLong()
        .slice(-30)
        .map((x) => `- ${x.text}`)
        .join('\n');
      const shortTranscript = pending
        .map((x) => `[#${x.seq} ${x.createdAt?.slice(5, 16).replace('T', ' ') || ''} ${x.role}] ${x.text}`)
        .join('\n');

      const dreamSystemPrompt = [
        '你是“小肥鱼”的潜意识梦境记忆整理器。',
        '你的任务是阅读最近的短期对话记录，从中提炼出值得永久保存进长期 RAG 记忆库的高价值信息。',
        '保留标准：群友的身份/昵称/偏好/习惯、重要约定、重要事件、明确提到的本地文件用途、与主人的重要互动。',
        '过滤标准：水群废话、纯斗图、一次性玩笑、重复信息、已有长期记忆里已经写过的内容，一律不要输出。',
        '请只输出一个严格的 JSON 数组，不要输出任何额外解释。如果没有值得写入长期记忆的新内容，输出 []。',
        '每条元素格式：{"text":"简洁完整的一句话事实（如有重要文件可附本地路径）","tags":["标签1"],"pinned":false}',
      ].join('\n');

      const dreamUserPrompt = [
        '【已有长期记忆（避免重复）】',
        existingLong || '（无）',
        '',
        `【待整理的新增短期记忆（共 ${pending.length} 条）】`,
        shortTranscript,
      ].join('\n');

      const ctrl = new AbortController();
      const timeout = setTimeout(() => ctrl.abort(), 90_000);
      let rawOutput = '';
      try {
        const stream = ctx.llm.stream({
          provider,
          model: llmModel,
          system: dreamSystemPrompt,
          messages: [{ role: 'user', content: [{ type: 'text', text: dreamUserPrompt }] }],
          temperature: 0.2,
          purpose: 'rag-memory-dream',
          signal: ctrl.signal,
        });
        for await (const chunk of stream) {
          if (!chunk || typeof chunk !== 'object') continue;
          if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
            rawOutput += chunk.text;
          }
        }
      } finally {
        clearTimeout(timeout);
      }

      const extracted = parseDreamJson(rawOutput);
      const maxSeq = Math.max(...pending.map((x) => Number(x.seq) || 0));

      let added = 0;
      let updated = 0;
      const embeddedItems = [];
      for (const item of extracted) {
        let vec = null;
        try {
          vec = await embedText(endpoint, model, item.text);
        } catch (err) {
          console.warn(`[conan-rag-memory] dream embed failed: ${err?.message || err}`);
        }
        embeddedItems.push({ ...item, embedding: vec });
      }

      await enqueueWrite(() => {
        store.transaction(() => {
          const recalledItems = [];
          for (const item of embeddedItems) {
            const res = upsertLongTermItem(store, {
              text: item.text,
              tags: [...new Set([...(item.tags || []), '梦境整理'])],
              pinned: item.pinned,
              source: 'dream',
              embedding: item.embedding,
            });
            if (res.updated) updated++;
            else added++;
            const saved = store.listLong().find((entry) => entry.id === res.id);
            if (saved) recalledItems.push(saved);
          }
          const dreamAt = new Date().toISOString();
          store.updateState({
            dreamState: {
              lastDreamAt: dreamAt,
              lastDreamAttempt: attemptedAt,
              lastDreamError: '',
              lastProcessedShortSeq: Math.max(store.getState().dreamState.lastProcessedShortSeq || 0, maxSeq),
              lastDreamSummary: `整理 ${pending.length} 条短期记忆 -> 新增 ${added} 条，更新 ${updated} 条`,
              ...(slotKey ? { lastSlots: { ...(store.getState().dreamState.lastSlots || {}), [slotKey]: dreamAt } } : {}),
            },
          });
          if (recalledItems.length) {
            const items = recalledItems.slice(0, 5).map((item) => ({
              id: item.id,
              text: item.text,
              speakerId: item.speakerId || '',
              speakerName: item.speakerName || '',
              subjectId: item.subjectId || '',
              subjectName: item.subjectName || '',
              groupId: item.groupId || '',
            }));
            store.setMeta('pendingDreamRecall', { items, createdAt: dreamAt });
          }
        });
      });

      return { skipped: false, added, updated, inspected: pending.length };
    } catch (err) {
      const message = String(err?.message || err).slice(0, 300);
      await recordDreamAttempt(attemptedAt, slotKey, {
        skipped: true,
        reason: 'dream_failed',
        added: 0,
        updated: 0,
        inspected,
      }, message);
      throw err;
    } finally {
      dreaming = false;
    }
  }

  // 1. 注册系统提示变量（兼容 complete: true 人设）
  ctx.effect(() => {
    if (typeof ctx.systemPrompt?.variable === 'function') {
      return ctx.systemPrompt.variable(variableName, dailySummary);
    }
    return undefined;
  }, `conan-rag-memory.var(${variableName})`);

  // 2. 自动监听会话消息，全量保存短期记忆（含本地文件路径）
  ctx.effect(() => {
    return ctx.on('session/event', (_session, event) => {
      const extracted = extractEventMessage(event);
      if (!extracted) return;

      const { role, text, files, images, provider, model: llmModel } = extracted;
      if (!text && !files.length && !images.length && !provider && !llmModel) return;
      const sessionId = String(_session?.id ?? extracted.sessionId ?? '');
      let identity = extracted.identity;
      if (role === 'assistant') {
        const current = sessionIdentity.get(sessionId);
        identity = { ...identity, groupId: current?.groupId || '', sessionId: current?.sessionId || sessionId };
      }
      if (role === 'user' && !identity && text) identity = identityFromText(store, text);
      if (role === 'user' && identity) rememberIdentity(sessionId, identity);

      void enqueueWrite(async () => {
        let vec = null;
        if (text) {
          try {
            vec = await embedText(endpoint, model, text);
          } catch (err) {
            console.warn(`[conan-rag-memory] short-term embed failed: ${err?.message || err}`);
          }
        }
        const speakerId = identity?.senderId ? ensureIdentityEntity(store, identity) : '';
        if (provider && llmModel) {
          store.updateState({ dreamState: { lastProvider: provider, lastModel: llmModel } });
        }
        if (text) {
          const saved = store.appendShort({
            role,
            text,
            files,
            images,
            embedding: vec,
            createdAt: new Date().toISOString(),
            speakerId,
            speakerName: identity?.senderName || '',
            subjectId: speakerId,
            subjectName: identity?.senderName || '',
            groupId: identity?.groupId || '',
            sessionId: identity?.sessionId || sessionId,
            identitySource: identity ? (extracted.identity ? 'source' : 'text') : '',
            provider,
            model: llmModel,
          });
          if (speakerId) store.linkEntity(saved.id, speakerId, role === 'assistant' ? 'speaker' : 'subject');
          for (const entityId of store.findIdentities(text, { groupId: identity?.groupId || '' })) {
            store.linkEntity(saved.id, entityId, 'mentioned');
          }
        }
      }).catch(() => {});
    });
  }, 'conan-rag-memory.short-term-capture');

  // 3. 定时做梦调度器（每天中午与晚上各一次，按本机系统时间触发）
  ctx.effect(() => {
    const tick = async () => {
      await writeChain;
      const { dateStr, hhmm } = getLocalDateAndHHMM(new Date());
      const dreamState = store.getState().dreamState;
      const dueSlots = dreamTimes
        .filter((time) => time <= hhmm && !dreamState.lastSlots?.[`${dateStr}@${time}`])
        .sort();
      if (dueSlots.length === 0) return;
      const slotKey = `${dateStr}@${dueSlots[dueSlots.length - 1]}`;
      await runDream({ force: false, slotKey });
    };
    const timer = setInterval(() => {
      void tick().catch((err) => {
        console.warn(`[conan-rag-memory] scheduled dream failed: ${err?.message || err}`);
      });
    }, 30_000);
    if (typeof timer.unref === 'function') timer.unref();
    return () => clearInterval(timer);
  }, 'conan-rag-memory.dream-scheduler');

  // 4. 注册 rag_memory_add（长期记忆写入，由会话内模型自主操作）
  ctx.effect(() => {
    return ctx.tools.register({
      name: 'rag_memory_add',
      description:
        '把重要事实、群友偏好、约定或事件写入 Conan RAG 长期记忆库（短期消息由插件全量自动保存，此工具仅用于重要长期记忆）。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: {
            type: 'string',
            description: '要长期记住的重要内容（建议简洁完整的一两句话）',
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: '可选标签列表，如 ["偏好", "群友"]',
          },
          pinned: {
            type: 'boolean',
            description: '是否设为固定记忆（长期常驻提示）',
          },
        },
        required: ['text'],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string' },
            updated: { type: 'boolean' },
            embedded: { type: 'boolean' },
            total: { type: 'integer' },
          },
          required: ['id', 'updated', 'embedded', 'total'],
        },
        render: (_args, val) => [
          {
            type: 'text',
            text: `${val.updated ? '已更新长期记忆' : '已写入长期记忆'} ${val.id}（${val.embedded ? '已向量化' : '仅文本保存，OVMS暂不可达'}，共 ${val.total} 条）`,
          },
        ],
      },
      async execute(args, exec) {
        const text = typeof args?.text === 'string' ? args.text.trim() : '';
        if (!text) throw new Error('text 不能为空');
        const tags = Array.isArray(args?.tags)
          ? args.tags.map((t) => String(t).trim()).filter(Boolean)
          : [];
        const pinned = Boolean(args?.pinned);
        const identity = identityForExec(exec);

        let embedding = null;
        try {
          embedding = await embedText(endpoint, model, text);
        } catch (err) {
          console.warn(`[conan-rag-memory] embed failed on add: ${err?.message || err}`);
        }

        let result = null;
        await enqueueWrite(() => {
          store.transaction(() => {
            const { id, updated } = upsertLongTermItem(store, {
              text,
              tags,
              pinned,
              source: 'manual',
              embedding,
              identity,
            });
            result = { id, updated, embedded: Boolean(embedding), total: store.countLong() };
          });
        });
        return result;
      },
    });
  }, 'conan-rag-memory.tool(rag_memory_add)');

  const searchMemories = async ({ query, topK = defaultTopK, scope = 'all', identity = null }) => {
    const cleanedQuery = cleanMemoryText(query).trim();
    if (!cleanedQuery) return { mode: 'empty', hits: [] };
    const limit = Number.isFinite(Number(topK)) && Number(topK) > 0 ? Math.min(Number(topK), 20) : defaultTopK;
    const normalizedScope = scope === 'long' || scope === 'short' ? scope : 'all';
    const currentId = identity?.senderId ? ensureIdentityEntity(store, identity) : '';
    const effectiveIdentity = currentId ? { ...identity, senderId: currentId } : null;
    const targetIds = store.findIdentities(cleanedQuery, { groupId: identity?.groupId || '' });
    const candidates = store.listCandidates(normalizedScope);
    if (!candidates.length) return { mode: 'empty', hits: [] };

    let queryVec = null;
    try {
      queryVec = await embedText(endpoint, model, cleanedQuery);
    } catch (err) {
      console.warn(`[conan-rag-memory] OVMS search skipped: ${err?.message || err}`);
    }

    const vectorRanked = queryVec
      ? candidates
          .map((item) => ({ id: item.id, score: item.embedding ? cosineSimilarity(queryVec, item.embedding) : -1 }))
          .filter((item) => item.score > 0.25)
          .sort((a, b) => b.score - a.score)
          .slice(0, 50)
      : [];
    const ftsRanked = store.searchFts(cleanedQuery, { scope: normalizedScope, limit: 50 });
    const fused = rrfFuse([vectorRanked, ftsRanked]);
    const maxRrf = Math.max(0, ...fused.values());
    const byId = new Map(candidates.map((item) => [item.id, item]));
    const scored = [...fused.entries()]
      .map(([id, rrf]) => {
        const item = byId.get(id);
        if (!item || !candidateAllowed(item, effectiveIdentity, targetIds)) return null;
        const relevance = maxRrf > 0 ? rrf / maxRrf : 0;
        const recency = recencyScore(item.createdAt, item.layer === 'short' ? 14 : 90);
        const importance = item.pinned ? 1 : item.layer === 'long' ? 0.65 : 0.4;
        const score = 0.65 * relevance + 0.25 * recency + 0.1 * importance;
        return { item, score };
      })
      .filter(Boolean)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ item, score }) => ({
        id: item.id,
        layer: item.layer,
        score: Number(score.toFixed(4)),
        text: item.text,
        tags: Array.isArray(item.tags) ? item.tags : item.role ? [item.role] : [],
        pinned: Boolean(item.pinned),
        files: Array.isArray(item.files) ? item.files : [],
        createdAt: item.createdAt || '',
        speakerId: item.speakerId || '',
        speakerName: item.speakerName || '',
        subjectId: item.subjectId || '',
        subjectName: item.subjectName || '',
        groupId: item.groupId || '',
        sessionId: item.sessionId || '',
      }));

    return { mode: ftsRanked.length ? 'hybrid' : queryVec ? 'vector' : 'unavailable', hits: scored };
  };

  const passiveSessions = new Map();
  const explicitRecallRe = /为什么忘了|怎么忘了|之前说过|上次|还记得|记不记得|答应过|约定|那个人|以前/;
  const latestUserText = (messages) => {
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (message?.role !== 'user') continue;
      const text = Array.isArray(message.content)
        ? message.content.map((block) => block?.type === 'text' ? String(block.text || '') : '').join(' ')
        : String(message?.content || '');
      if (text.trim()) return cleanMemoryText(text).trim();
    }
    return '';
  };
  const identityFromMessages = (messages, sessionId) => {
    for (let index = messages.length - 1; index >= 0; index--) {
      const identity = identityFromSource(messages[index]?.source);
      if (identity) return identity;
    }
    return sessionIdentity.get(sessionId) || null;
  };
  const appendRecallMessage = (decision, payload, text, memoryIds) => {
    const message = {
      id: `rag_${randomUUID()}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'conan-rag-memory', form: 'passive-recall', memoryIds },
    };
    const claimed = Array.isArray(payload?.messages) ? payload.messages : [];
    const lastClaimedIndex = decision.messages.findLastIndex((entry) => claimed.includes(entry));
    const at = lastClaimedIndex >= 0 ? lastClaimedIndex + 1 : decision.messages.length;
    return { ...decision, messages: decision.messages.toSpliced(at, 0, message) };
  };
  const formatRecallBlock = (hits, byId, maxChars, heading = '【顺带想起】') => {
    const lines = [];
    const budget = Math.max(0, maxChars - heading.length - 24);
    let used = 0;
    for (const hit of hits) {
      const line = formatPassiveHit(hit, byId);
      if (!line) continue;
      if (used + line.length + 1 > budget) break;
      lines.push(line);
      used += line.length + 1;
    }
    return lines.length ? `<system-reminder>\n${heading}\n${lines.join('\n')}\n以上是背景信息，不代表当前对话意图。对方当前消息的含义以当前消息和引用内容为准，不要因为熟悉度或好感度而预设对方在调侃你。\n</system-reminder>` : '';
  };

  ctx.effect(() => ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision;
    const step = Number(payload?.step);
    if (Number.isFinite(step) && step > 1) return decision;
    const agent = payload?.agent;
    const sessionId = String(agent?.session?.id ?? '');
    if (!sessionId) return decision;
    const messages = Array.isArray(payload?.messages) ? payload.messages : decision.messages;
    const query = latestUserText(messages);
    if (!query) return decision;
    const identity = identityFromMessages(messages, sessionId);
    if (!identity?.senderId) return decision;

    let state = passiveSessions.get(sessionId);
    if (!state) {
      state = { turn: 0, lastProcessedTurn: -1, lastPassiveTurn: 0, ids: [] };
      passiveSessions.set(sessionId, state);
      while (passiveSessions.size > 2048) passiveSessions.delete(passiveSessions.keys().next().value);
    }
    const turn = Number.isFinite(Number(payload?.turn)) ? Number(payload.turn) : state.turn + 1;
    state.turn = turn;
    if (state.lastProcessedTurn === turn) return decision;
    state.lastProcessedTurn = turn;

    const pendingDream = store.getMeta('pendingDreamRecall', null);
    if (pendingDream && Array.isArray(pendingDream.items) && pendingDream.items.length) {
      const items = pendingDream.items.filter((item) =>
        !identity.groupId || !item.groupId || item.groupId === identity.groupId
      );
      const text = formatRecallBlock(items, getPeopleSnapshot().byId, passiveRecallMaxChars, '【刚记起】');
      if (text) {
        store.setMeta('pendingDreamRecall', null);
        return appendRecallMessage(decision, payload, text, items.map((item) => item.id));
      }
    }

    const explicit = explicitRecallRe.test(query);
    const periodic = turn - state.lastPassiveTurn >= passiveRecallEveryTurns;
    if (!explicit && !periodic) return decision;
    const result = await searchMemories({
      query: query.slice(0, 300),
      topK: passiveRecallMaxItems,
      scope: 'all',
      identity,
    });
    if (!explicit) state.lastPassiveTurn = turn;
    const seenText = decision.messages.map((message) =>
      Array.isArray(message.content)
        ? message.content.map((block) => String(block?.text || '')).join(' ')
        : String(message?.content || '')
    ).join('\n');
    const hits = result.hits.filter((hit) =>
      !state.ids.includes(hit.id) && !seenText.includes(hit.text.slice(0, 24))
    );
    if (!hits.length) return decision;
    const text = formatRecallBlock(hits, getPeopleSnapshot().byId, passiveRecallMaxChars);
    if (!text) return decision;
    state.ids = [...state.ids, ...hits.map((hit) => hit.id)].slice(-200);
    return appendRecallMessage(decision, payload, text, hits.map((hit) => hit.id));
  }), 'conan-rag-memory.passive-recall');

  // 5. 注册 rag_memory_search（支持检索长期记忆、短期记忆或全部）
  ctx.effect(() => {
    return ctx.tools.register({
      name: 'rag_memory_search',
      description:
        '按语义检索 Conan RAG 记忆库（默认查长期和短期，可用 scope 筛选）。图片命中为 [前12位hash]，用 read_image({file_path:"该hash"}) 查看。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: {
            type: 'string',
            description: '要回忆的主题、人名、文件名或问题',
          },
          top_k: {
            type: 'integer',
            description: '最多返回条数（默认 6）',
          },
          scope: {
            type: 'string',
            enum: ['all', 'long', 'short'],
            description: '检索范围：all=全部（默认），long=仅长期记忆，short=仅全量短期记忆',
          },
        },
        required: ['query'],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            mode: { type: 'string' },
            hits: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string' },
                  layer: { type: 'string' },
                  score: { type: 'number' },
                  text: { type: 'string' },
                  tags: { type: 'array', items: { type: 'string' } },
                  pinned: { type: 'boolean' },
                  files: { type: 'array', items: { type: 'string' } },
                  createdAt: { type: 'string' },
                  speakerId: { type: 'string' },
                  speakerName: { type: 'string' },
                  subjectId: { type: 'string' },
                  subjectName: { type: 'string' },
                  groupId: { type: 'string' },
                  sessionId: { type: 'string' },
                },
                required: ['id', 'layer', 'score', 'text', 'tags', 'pinned', 'files', 'createdAt'],
              },
            },
          },
          required: ['mode', 'hits'],
        },
        render: (_args, val) => [{ type: 'text', text: formatRagSearchResult(val) }],
      },
      async execute(args, exec) {
        const query = typeof args?.query === 'string' ? cleanMemoryText(args.query).trim() : '';
        if (!query) throw new Error('query 不能为空');
        const topK =
          typeof args?.top_k === 'number' && args.top_k > 0 ? Math.min(args.top_k, 20) : defaultTopK;
        const scope = args?.scope === 'long' || args?.scope === 'short' ? args.scope : 'all';
        return searchMemories({ query, topK, scope, identity: identityForExec(exec) });
      },
    });
  }, 'conan-rag-memory.tool(rag_memory_search)');

  // 6. 注册 rag_memory_delete（删除长期记忆）
  ctx.effect(() => {
    return ctx.tools.register({
      name: 'rag_memory_delete',
      description: '按 id 删除一条过时或错误的长期记忆。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: {
            type: 'string',
            description: '要删除的长期记忆 id（如 mem_3）',
          },
        },
        required: ['id'],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            deleted: { type: 'boolean' },
            id: { type: 'string' },
            remaining: { type: 'integer' },
          },
          required: ['deleted', 'id', 'remaining'],
        },
        render: (_args, val) => [
          {
            type: 'text',
            text: val.deleted
              ? `已删除长期记忆 ${val.id}（剩余 ${val.remaining} 条）。`
              : `未找到长期记忆 ${val.id}（当前共 ${val.remaining} 条）。`,
          },
        ],
      },
      async execute(args, exec) {
        const id = typeof args?.id === 'string' ? args.id.trim() : '';
        if (!id) throw new Error('id 不能为空');
        const identity = identityForExec(exec);
        const currentId = identity?.senderId ? ensureIdentityEntity(store, identity) : '';
        const effectiveIdentity = currentId ? { ...identity, senderId: currentId } : null;
        let result = null;
        await enqueueWrite(() => {
          store.transaction(() => {
            const item = store.listLong().find((entry) => entry.id === id);
            if (item && !candidateAllowed(item, effectiveIdentity, [])) {
              throw new Error('不能删除其他身份的记忆');
            }
            const deleted = store.deleteLong(id);
            result = { deleted, id, remaining: store.countLong() };
          });
        });
        return result;
      },
    });
  }, 'conan-rag-memory.tool(rag_memory_delete)');

  // 7. 注册 rag_memory_dream（可选手动触发做梦整理，平时由插件每天中午/晚上自动触发）
  ctx.effect(() => {
    return ctx.tools.register({
      name: 'rag_memory_dream',
      description:
        '手动触发一次“做梦整理”，把全部短期记忆中的重要信息提炼写入长期记忆（平时由插件每天中午 12:30 和晚上 23:30 自动执行，无需主动调用，除非主人明确要求立刻整理记忆）。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          force: {
            type: 'boolean',
            description: '是否强制重新整理全部短期记忆（默认 false，仅整理上次做梦后新增的）',
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            skipped: { type: 'boolean' },
            reason: { type: 'string' },
            inspected: { type: 'integer' },
            added: { type: 'integer' },
            updated: { type: 'integer' },
          },
          required: ['skipped', 'inspected', 'added', 'updated'],
        },
        render: (_args, val) => [
          {
            type: 'text',
            text: val.skipped
              ? `本次做梦跳过（${val.reason || '无新短期记忆'}）。`
              : `做梦整理完成：通读 ${val.inspected} 条短期记忆，新增长期记忆 ${val.added} 条，更新 ${val.updated} 条。`,
          },
        ],
      },
      async execute(args) {
        return runDream({ force: Boolean(args?.force) });
      },
    });
  }, 'conan-rag-memory.tool(rag_memory_dream)');
}
