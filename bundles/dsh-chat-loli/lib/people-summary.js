import { readFileSync } from 'node:fs';

const DAY_MS = 86_400_000;
const BIDI_CONTROLS = /[\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u206f]/g;
const FACT_TAG_WEIGHTS = [
  [/关系/, 24],
  [/约定/, 28],
  [/身份/, 20],
  [/习惯/, 22],
  [/偏好/, 22],
];
const FACT_TEXT_WEIGHTS = [
  ['主人', 8],
  ['妈妈', 8],
  ['朋友', 8],
  ['喜欢', 8],
  ['约定', 8],
  ['答应', 8],
  ['称呼', 8],
];

function cleanBidiText(value) {
  return String(value ?? '').replace(BIDI_CONTROLS, '').trim();
}

function readJsonMap(file) {
  const path = typeof file === 'string' ? file.trim() : '';
  if (!path) return null;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    if (!raw || typeof raw !== 'object' || !raw.map || typeof raw.map !== 'object') return null;
    return raw.map;
  } catch {
    return null;
  }
}

function localDayIndex(ts) {
  const date = new Date(ts);
  return Math.floor((ts - date.getTimezoneOffset() * 60_000) / DAY_MS);
}

function effectiveReviews(entry, now) {
  const daysKnown = Math.max(1, localDayIndex(now) - localDayIndex(entry.firstAt ?? now) + 1);
  const raw = entry.lastReviewDay
    ? (entry.reviews ?? 1)
    : Math.min(entry.msgs ?? 1, daysKnown);
  return Math.max(1, Math.min(raw, daysKnown));
}

function memoryStrength(entry, now) {
  const reviews = effectiveReviews(entry, now);
  const lastReview = entry.lastReview ?? entry.lastAt ?? now;
  const fam = Math.min(1,
    0.28 * Math.log10(1 + reviews)
    + 0.15 * Math.log10(1 + Math.max(0, entry.mentions ?? 0))
    + 0.15 * Math.log10(1 + Math.max(0, entry.replies ?? 0))
    + 0.02);
  const floor = Math.min(0.6, 0.15 * Math.log10(1 + reviews));
  const top = Math.max(fam, floor);
  const tauDays = 3 * (1 + reviews / 10);
  const dtDays = Math.max(0, (now - lastReview) / DAY_MS);
  const strength = floor + (top - floor) * Math.exp(-dtDays / tauDays);
  return Math.max(0, Math.min(1, strength));
}

function memoryTier(strength, prevTier) {
  const enterHot = 0.7;
  const keepHot = 0.55;
  const enterWarm = 0.4;
  const keepWarm = 0.28;
  if (prevTier === '熟人') {
    return strength >= keepHot ? '熟人' : strength >= keepWarm ? '眼熟' : '陌生人';
  }
  if (prevTier === '眼熟') {
    return strength >= enterHot ? '熟人' : strength >= keepWarm ? '眼熟' : '陌生人';
  }
  return strength >= enterHot ? '熟人' : strength >= enterWarm ? '眼熟' : '陌生人';
}

function attitudeRange(familiarity) {
  return 1 + 2 * Math.max(0, Math.min(1, familiarity));
}

function attitudeTier(favorability, familiarity) {
  const range = attitudeRange(familiarity);
  const ratio = range > 0 ? favorability / range : 0;
  if (ratio >= 0.6) return '很亲近';
  if (ratio >= 0.2) return '亲近';
  if (ratio > -0.2) return '中立';
  if (ratio > -0.6) return '冷淡';
  return '疏远';
}

function finiteNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function countOption(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.floor(number)) : fallback;
}

function timestampOf(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  const parsed = Date.parse(String(value ?? ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function isPinned(item) {
  return item.pinned === true || item.pinned === 1 || item.pinned === 'true';
}

function factScore(item, text, now) {
  let score = isPinned(item) ? 1000 : 0;
  const tags = Array.isArray(item.tags)
    ? item.tags
    : typeof item.tags === 'string' ? [item.tags] : [];
  const tagText = tags.map(cleanBidiText).join(' ');
  for (const [pattern, weight] of FACT_TAG_WEIGHTS) {
    if (pattern.test(tagText)) score += weight;
  }
  for (const [keyword, weight] of FACT_TEXT_WEIGHTS) {
    if (text.includes(keyword)) score += weight;
  }
  const createdAt = timestampOf(item.createdAt);
  if (createdAt > 0) {
    const ageDays = Math.max(0, (now - createdAt) / DAY_MS);
    score += 2 ** (-ageDays / 30);
  }
  return score;
}

function selectFacts(person, memories, now) {
  if (!person?.id) return [];
  const candidates = memories
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({ item, text: cleanBidiText(item.text) }))
    .filter(({ text }) => text);
  let pool = candidates.filter(({ item }) => item.subjectId === person.id);
  if (pool.length === 0) {
    pool = candidates.filter(({ item }) => item.speakerId === person.id);
  }
  return pool
    .map(({ item, text }, index) => {
      let fact = text.replace(/^\[群u:[^\]]+\]\s*/u, '').trim();
      const name = cleanBidiText(person.name);
      if (name) {
        if (fact.startsWith(`群友${name}`)) fact = fact.slice(`群友${name}`.length);
        else if (fact.startsWith(`群友 ${name}`)) fact = fact.slice(`群友 ${name}`.length);
        else if (fact.startsWith('群友 ')) {
          fact = fact.slice(3);
          const latinName = name.match(/[A-Za-z0-9_]+/)?.[0];
          if (latinName && fact.startsWith(latinName)) fact = fact.slice(latinName.length);
        }
      }
      fact = fact.replace(/^[的：:\s]+/u, '').trim();
      return { text: fact, index, item };
    })
    .filter(({ text }) => text)
    .map(({ item, text }, index) => ({
      text,
      index,
      score: factScore(item, text, now),
      createdAt: timestampOf(item.createdAt),
    }))
    .sort((a, b) => b.score - a.score || b.createdAt - a.createdAt || a.index - b.index)
    .slice(0, 2)
    .map(({ text }) => text);
}

function formatFavorability(value) {
  const favorability = finiteNumber(value, 0);
  return `${favorability >= 0 ? '+' : ''}${favorability.toFixed(2)}`;
}

function formatPersonPrefix(person, fallbackName = '') {
  const name = cleanBidiText(person?.name) || cleanBidiText(fallbackName) ||
    (person?.id ? `群友${String(person.id).slice(0, 4)}` : '群友');
  const familiarity = finiteNumber(person?.familiarity, 0);
  const familiarityTier = cleanBidiText(person?.familiarityTier) || '陌生人';
  const favorabilityTier = cleanBidiText(person?.favorabilityTier) || '中立';
  return `- [群u:${name}] 熟度${familiarity}/${familiarityTier} 好感${formatFavorability(person?.favorability)}/${favorabilityTier}`;
}

export function loadPeopleStats({ affinityFile, attitudeFile, now = Date.now() } = {}) {
  const affinityMap = readJsonMap(affinityFile);
  const attitudeMap = readJsonMap(attitudeFile) || {};
  if (!affinityMap) return [];

  const nowTs = finiteNumber(now, Date.now());
  const people = [];
  for (const [key, entry] of Object.entries(affinityMap)) {
    if (!key.startsWith('person:') || !entry || typeof entry !== 'object') continue;
    const id = key.slice('person:'.length);
    if (!id) continue;
    const attitude = attitudeMap[key] && typeof attitudeMap[key] === 'object'
      ? attitudeMap[key]
      : {};
    const strength = memoryStrength(entry, nowTs);
    const favorability = finiteNumber(attitude.a, 0);
    const range = attitudeRange(strength);
    people.push({
      id,
      name: cleanBidiText(entry.name) || cleanBidiText(attitude.name),
      familiarity: Math.round(strength * 100),
      familiarityTier: memoryTier(strength),
      favorability,
      favorabilityTier: attitudeTier(favorability, strength),
      favorabilityRatio: range > 0 ? favorability / range : 0,
      reviews: effectiveReviews(entry, nowTs),
      msgs: entry.msgs ?? 0,
      mentions: entry.mentions ?? 0,
      replies: entry.replies ?? 0,
      lastAt: entry.lastAt,
    });
  }
  return people.sort((a, b) => b.familiarity - a.familiarity);
}

export function formatPeopleSummary(
  people,
  longMemories,
  { limit = 10, maxChars = 1200, now = Date.now() } = {}
) {
  if (!Array.isArray(people) || people.length === 0) return '';
  const peopleLimit = countOption(limit, 10);
  if (peopleLimit === 0) return '';
  const budget = countOption(maxChars, 1200);
  const header = '【熟悉群友】';
  if (budget < header.length) return '';

  const nowTs = finiteNumber(now, Date.now());
  const memories = Array.isArray(longMemories) ? longMemories : [];
  const lines = [header];
  let length = header.length;
  for (const person of people.slice(0, peopleLimit)) {
    if (!person || typeof person !== 'object') continue;
    const facts = selectFacts(person, memories, nowTs);
    const prefix = formatPersonPrefix(person);
    const line = facts.length > 0 ? `${prefix}: ${facts.join('；')}` : prefix;
    const nextLength = length + 1 + line.length;
    if (nextLength > budget) break;
    lines.push(line);
    length = nextLength;
  }
  return lines.length > 1 ? lines.join('\n') : '';
}

export function formatPassiveHit(hit, peopleById) {
  const text = cleanBidiText(hit?.text);
  if (!text) return '';
  const getPerson = (id) => {
    if (id === undefined || id === null || id === '' || typeof peopleById?.get !== 'function') {
      return undefined;
    }
    return peopleById.get(id);
  };
  const subject = getPerson(hit?.subjectId);
  if (subject) {
    return `${formatPersonPrefix(subject, hit?.subjectName)}: ${text}`;
  }
  const speaker = getPerson(hit?.speakerId);
  if (speaker) {
    return `${formatPersonPrefix(speaker, hit?.speakerName)}: ${text}`;
  }
  return `- ${text}`;
}
