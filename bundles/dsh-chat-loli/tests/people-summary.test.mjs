import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  attitudeRange,
  attitudeTier,
} from '../../dsh-qqbot/dist/features/attitude.js';
import {
  affinityScore,
  effectiveReviews,
  memoryStrength,
  memoryTier,
} from '../../dsh-qqbot/dist/features/local-signals.js';
import {
  formatPassiveHit,
  formatPeopleSummary,
  loadPeopleStats,
} from '../lib/people-summary.js';

const DAY_MS = 86_400_000;

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'people-summary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJson(dir, name, value) {
  const file = join(dir, name);
  writeFileSync(file, JSON.stringify(value), 'utf8');
  return file;
}

function person(id, name, overrides = {}) {
  return {
    id,
    name,
    familiarity: 50,
    familiarityTier: '眼熟',
    favorability: 0,
    favorabilityTier: '中立',
    favorabilityRatio: 0,
    reviews: 1,
    msgs: 1,
    mentions: 0,
    replies: 0,
    lastAt: 0,
    ...overrides,
  };
}

test('loadPeopleStats matches the QQ affinity and attitude source formulas', (t) => {
  const dir = tempDir(t);
  const now = new Date(2026, 10, 30, 0, 10).getTime();
  const entries = {
    'person:alpha': {
      msgs: 80,
      mentions: 12,
      replies: 7,
      firstAt: new Date(2026, 9, 1, 12).getTime(),
      lastAt: now - 2 * DAY_MS,
      lastReview: now,
      reviews: 45,
      lastReviewDay: '2026-11-30',
      strength: 1,
      name: '\u202eAlpha\u202c',
    },
    'person:beta': {
      msgs: 50,
      mentions: 0,
      replies: 0,
      firstAt: new Date(2026, 10, 29, 23, 50).getTime(),
      lastAt: now,
      name: '',
    },
    'person:gamma': {
      msgs: 5,
      mentions: 3,
      replies: 4,
      firstAt: now - 10 * DAY_MS,
      lastAt: now - 20 * DAY_MS,
      reviews: 99,
      lastReviewDay: '2026-11-20',
      name: 'Gamma',
    },
    'person:delta': {
      msgs: 4,
      mentions: 1,
      replies: 2,
      firstAt: now - 30 * DAY_MS,
      lastAt: now - 40 * DAY_MS,
      lastReview: now - 3 * DAY_MS,
      reviews: 30,
      lastReviewDay: '2026-11-27',
    },
    'group:legacy': {
      msgs: 999,
      mentions: 999,
      replies: 999,
      firstAt: now - 100 * DAY_MS,
      lastAt: now,
      name: 'Legacy',
    },
  };
  const attitudes = {
    'person:alpha': { a: 1.3, name: 'Attitude Alpha' },
    'person:beta': { a: -0.4, name: '\u2066Beta\u2069' },
    'person:gamma': { a: 0.8, name: 'Attitude Gamma' },
  };
  const affinityFile = writeJson(dir, 'affinity.json', { map: entries });
  const attitudeFile = writeJson(dir, 'attitude.json', { map: attitudes });

  const people = loadPeopleStats({ affinityFile, attitudeFile, now });
  assert.equal(people.length, 4);
  const byId = new Map(people.map((item) => [item.id, item]));
  for (const [key, entry] of Object.entries(entries)) {
    if (!key.startsWith('person:')) continue;
    const id = key.slice('person:'.length);
    const actual = byId.get(id);
    const attitude = attitudes[key] ?? { a: 0 };
    const strength = memoryStrength(entry, now);
    assert.equal(actual.familiarity, affinityScore(entry, now), `${id} familiarity`);
    assert.equal(actual.familiarityTier, memoryTier(strength), `${id} familiarity tier`);
    assert.equal(actual.reviews, effectiveReviews(entry, now), `${id} reviews`);
    assert.equal(actual.favorability, attitude.a, `${id} favorability`);
    assert.equal(actual.favorabilityRatio, attitude.a / attitudeRange(strength), `${id} ratio`);
    assert.equal(actual.favorabilityTier, attitudeTier(attitude.a, strength), `${id} favorability tier`);
    assert.equal(actual.msgs, entry.msgs, `${id} msgs`);
    assert.equal(actual.mentions, entry.mentions, `${id} mentions`);
    assert.equal(actual.replies, entry.replies, `${id} replies`);
    assert.equal(actual.lastAt, entry.lastAt, `${id} lastAt`);
  }
  assert.equal(byId.get('alpha').name, 'Alpha');
  assert.equal(byId.get('beta').name, 'Beta');
  assert.equal(byId.get('gamma').name, 'Gamma');
  assert.equal(byId.get('delta').name, '');
  assert.equal(byId.get('delta').favorability, 0);
  assert.equal(byId.get('delta').favorabilityTier, '中立');
  assert.equal(byId.get('beta').reviews, 2, '跨本地自然日但不足 24 小时也应算两天');
  assert.deepEqual(
    people.map((item) => item.familiarity),
    people.map((item) => item.familiarity).sort((a, b) => b - a),
  );
});

test('loadPeopleStats returns everyone sorted and the daily summary keeps Top10', (t) => {
  const dir = tempDir(t);
  const now = new Date(2026, 10, 30, 12).getTime();
  const entries = {};
  for (let index = 1; index <= 12; index += 1) {
    const id = `p${String(index).padStart(2, '0')}`;
    entries[`person:${id}`] = {
      msgs: index,
      mentions: 0,
      replies: 0,
      firstAt: now - 60 * DAY_MS,
      lastAt: now,
      reviews: index,
      lastReviewDay: '2026-11-30',
      name: id.toUpperCase(),
    };
  }
  const affinityFile = writeJson(dir, 'affinity.json', { map: entries });
  const attitudeFile = writeJson(dir, 'attitude.json', { map: {} });

  const people = loadPeopleStats({ affinityFile, attitudeFile, now });
  assert.equal(people.length, 12);
  assert.deepEqual(people.map((item) => item.id), [
    'p12', 'p11', 'p10', 'p09', 'p08', 'p07', 'p06', 'p05', 'p04', 'p03', 'p02', 'p01',
  ]);

  const summary = formatPeopleSummary(people, [], { now });
  const lines = summary.split('\n');
  assert.equal(lines[0], '【熟悉群友】');
  assert.equal(lines.length, 11);
  assert.match(lines[1], /\[群u:P12\]/);
  assert.match(lines[10], /\[群u:P03\]/);
  assert.doesNotMatch(summary, /P02|P01/);
  assert.ok(!lines[1].includes(': '), '无事实时省略事实冒号');

  const limited = formatPeopleSummary(people, [], { limit: 2, now }).split('\n');
  assert.equal(limited.length, 3);
  assert.match(limited[1], /P12/);
  assert.match(limited[2], /P11/);
});

test('formatPeopleSummary prefers subject facts and ranks relationship facts', () => {
  const now = new Date(2026, 10, 30, 12).getTime();
  const subject = person('openid-secret', '\u202e小明\u202c', {
    familiarity: 64,
    familiarityTier: '熟人',
    favorability: 0.51,
    favorabilityTier: '亲近',
  });
  const memories = [
    {
      id: 'mem-generic',
      subjectId: subject.id,
      text: '最近闲聊',
      createdAt: new Date(now - 60 * 60 * 1000).toISOString(),
    },
    {
      id: 'mem-preference',
      subjectId: subject.id,
      tags: ['偏好'],
      text: '\u2066喜欢经典电影\u2069',
      createdAt: new Date(now - 10 * DAY_MS).toISOString(),
    },
    {
      id: 'mem-pinned',
      subjectId: subject.id,
      tags: ['约定'],
      text: '约定周末一起玩游戏',
      pinned: true,
      createdAt: new Date(now - 20 * DAY_MS).toISOString(),
    },
    {
      id: 'mem-speaker',
      subjectId: 'someone-else',
      speakerId: subject.id,
      tags: ['关系'],
      text: '说话人事实不应出现',
      pinned: true,
      createdAt: new Date(now).toISOString(),
    },
    {
      id: 'mem-other',
      subjectId: 'someone-else',
      text: '别人的事实',
      createdAt: new Date(now).toISOString(),
    },
  ];

  assert.equal(
    formatPeopleSummary([subject], memories, { now }),
    '【熟悉群友】\n- [群u:小明] 熟度64/熟人 好感+0.51/亲近: 约定周末一起玩游戏；喜欢经典电影',
  );

  const speakerOnly = person('person-2', '小红');
  const fallback = formatPeopleSummary([speakerOnly], [{
    id: 'mem-fallback',
    subjectId: 'someone-else',
    speakerId: speakerOnly.id,
    text: '这是本人习惯',
  }], { now });
  assert.match(fallback, /\[群u:小红\].*: 这是本人习惯$/);
  assert.doesNotMatch(fallback, /mem-fallback|openid-secret|mem-speaker/);
});

test('formatPeopleSummary respects maxChars without cutting a line', () => {
  const now = new Date(2026, 10, 30, 12).getTime();
  const first = person('p1', '甲', { familiarity: 80 });
  const second = person('p2', '乙', { familiarity: 70 });
  const memories = [
    { id: 'm1', subjectId: 'p1', text: '第一条事实' },
    { id: 'm2', subjectId: 'p2', text: '第二条事实' },
  ];
  const firstOnly = formatPeopleSummary([first], memories, { now });
  const firstLine = firstOnly.split('\n')[1];
  const maxChars = '【熟悉群友】'.length + 1 + firstLine.length;

  const output = formatPeopleSummary([first, second], memories, { maxChars, now });
  assert.equal(output, firstOnly);
  assert.ok(output.length <= maxChars);
  assert.doesNotMatch(output, /乙|第二条事实/);
  assert.equal(formatPeopleSummary([first], memories, { maxChars: 5, now }), '');
  assert.equal(formatPeopleSummary([], memories, { now }), '');
});

test('loadPeopleStats degrades to an empty array without usable files', (t) => {
  const dir = tempDir(t);
  const now = new Date(2026, 10, 30, 12).getTime();
  assert.deepEqual(loadPeopleStats(), []);
  assert.deepEqual(loadPeopleStats({ affinityFile: '', attitudeFile: '' }), []);

  const missingAffinity = join(dir, 'missing-affinity.json');
  const missingAttitude = join(dir, 'missing-attitude.json');
  assert.deepEqual(loadPeopleStats({
    affinityFile: missingAffinity,
    attitudeFile: missingAttitude,
    now,
  }), []);

  const affinityFile = writeJson(dir, 'affinity.json', {
    map: {
      'person:p1': {
        msgs: 1,
        mentions: 0,
        replies: 0,
        firstAt: now,
        lastAt: now,
        reviews: 1,
        lastReviewDay: '2026-11-30',
        name: '\u202e小明\u202c',
      },
    },
  });
  const [neutral] = loadPeopleStats({ affinityFile, attitudeFile: missingAttitude, now });
  assert.equal(neutral.id, 'p1');
  assert.equal(neutral.favorability, 0);
  assert.equal(neutral.favorabilityTier, '中立');

  const attitudeFile = writeJson(dir, 'attitude.json', { map: {} });
  const [stats] = loadPeopleStats({ affinityFile, attitudeFile, now });
  assert.equal(stats.name, '小明');
  assert.equal(stats.favorability, 0);
  assert.equal(stats.favorabilityRatio, 0);
  assert.equal(stats.favorabilityTier, '中立');

  const brokenAffinity = join(dir, 'broken-affinity.json');
  const brokenAttitude = join(dir, 'broken-attitude.json');
  writeFileSync(brokenAffinity, '{broken', 'utf8');
  writeFileSync(brokenAttitude, '{broken', 'utf8');
  assert.doesNotThrow(() => loadPeopleStats({
    affinityFile: brokenAffinity,
    attitudeFile: brokenAttitude,
    now,
  }));
  assert.deepEqual(loadPeopleStats({
    affinityFile: brokenAffinity,
    attitudeFile: brokenAttitude,
    now,
  }), []);
});

test('formatPassiveHit shows signed favorability and falls back from subject to speaker', () => {
  const primary = person('p1', '\u202e小明\u202c', {
    familiarity: 51,
    familiarityTier: '眼熟',
    favorability: 0.51,
    favorabilityTier: '亲近',
  });
  const secondary = person('p2', '小红', {
    familiarity: 12,
    familiarityTier: '陌生人',
    favorability: -0.5,
    favorabilityTier: '冷淡',
  });
  const neutral = person('p3', '小刚', {
    familiarity: 0,
    familiarityTier: '陌生人',
    favorability: 0,
    favorabilityTier: '中立',
  });
  const peopleById = new Map([
    ['p1', primary],
    ['p2', secondary],
    ['p3', neutral],
  ]);

  assert.equal(
    formatPassiveHit({
      subjectId: 'p1',
      speakerId: 'p2',
      subjectName: '错误名称',
      speakerName: '错误名称',
      text: '\u2066你好\u2069',
    }, peopleById),
    '- [群u:小明] 熟度51/眼熟 好感+0.51/亲近: 你好',
  );
  assert.equal(
    formatPassiveHit({
      subjectId: 'missing',
      speakerId: 'p2',
      subjectName: '不存在',
      speakerName: '小红',
      text: 'negative',
    }, peopleById),
    '- [群u:小红] 熟度12/陌生人 好感-0.50/冷淡: negative',
  );
  assert.equal(
    formatPassiveHit({ subjectId: 'p3', text: 'zero' }, peopleById),
    '- [群u:小刚] 熟度0/陌生人 好感+0.00/中立: zero',
  );
  assert.equal(
    formatPassiveHit({ subjectId: 'openid-secret', text: '普通文本' }, peopleById),
    '- 普通文本',
  );

  const unnamed = new Map([['p1', { ...primary, name: '' }]]);
  assert.equal(
    formatPassiveHit({ subjectId: 'p1', subjectName: '\u202e昵称\u202c', text: 'text' }, unnamed),
    '- [群u:昵称] 熟度51/眼熟 好感+0.51/亲近: text',
  );
});
