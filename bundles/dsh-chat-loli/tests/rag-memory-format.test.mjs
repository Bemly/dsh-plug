import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply, cleanMemoryText, createDailySummaryCache, extractEventMessage, formatRagSearchResult, formatSummary, scoreValueKnn } from '../lib/rag-memory.js';

test('formats memories without ids, dream tags, status lines, or section headings', () => {
  const store = {
    items: [
      { id: 'mem_4', pinned: false, tags: ['群友身份', '雷石东', '梦境整理'], text: '群友雷石东的群昵称为“群向日葵”。' },
      { id: 'mem_5', pinned: false, tags: ['群友身份', '叶子233', '偏好习惯', '梦境整理'], text: '群友🍥叶子233⚓的群昵称为“Leaf2.3-flash-38T-A1.6B”，曾提到自己有新西兰家宽机。' },
      { id: 'mem_8', pinned: false, tags: ['本地文件', '系统路径', '梦境整理'], text: '生图结果保存在 /vol1/dsh-image-gen/。' },
      { id: 'mem_9', pinned: false, tags: ['主人互动', 'Bemly_', '梦境整理'], text: 'Bemly_ 曾让小鱼生图。' },
      { id: 'mem_10', pinned: false, tags: ['Bemly_', 'magpie', '工具与插件', '梦境整理'], text: '群友 Bemly_ 编写并发布了 magpie-unsafe-archive。' },
      { id: 'mem_13', pinned: false, tags: ['群友', '中转站', '梦境整理'], text: '群友🍥叶子233⚓提到自己的中转站接入了上游自部署的 DeepSeek 服务。' },
      { id: 'mem_14', pinned: false, tags: ['群友', '称呼', '梦境整理'], text: '亚托莉是群内的另一个 AI 角色，在被小鱼纠正性别后改口称呼小鱼为“小肥鱼姐姐”。' },
      { id: 'mem_15', pinned: false, tags: ['群内账号', '运维', '梦境整理'], text: '群内账号“转发鱼”负责转发设备 MEminiFnOS 的网络带宽占用告警信息。' },
    ],
  };
  assert.equal(formatSummary(store), [
    '[群u:雷石东]昵称为“群向日葵”。',
    '[群u:叶子233][偏好习惯]昵称为“Leaf2.3-flash-38T-A1.6B”，曾提到自己有新西兰家宽机。',
    '[本地文件][系统路径]生图结果保存在 /vol1/dsh-image-gen/。',
    '[群u:Bemly_][主人互动]曾让小鱼生图。',
    '[群u:Bemly_][magpie][工具与插件]编写并发布了 magpie-unsafe-archive。',
    '[群u:🍥叶子233⚓][中转站]提到自己的中转站接入了上游自部署的 DeepSeek 服务。',
    '[群u:亚托莉][称呼]群内的另一个 AI 角色，在被小鱼纠正性别后改口称呼小鱼为“小肥鱼姐姐”。',
    '[群u:转发鱼][运维]负责转发设备 MEminiFnOS 的网络带宽占用告警信息。',
  ].join('\n'));
});

test('includes the stored time in rendered RAG search hits', () => {
  assert.equal(formatRagSearchResult({
    mode: 'vector',
    hits: [{
      id: 'mem_16',
      layer: 'long',
      score: 0.9132,
      text: 'Nyaser 被指定为小鱼的妈妈。',
      tags: ['Nyaser'],
      pinned: false,
      files: [],
      createdAt: '2026-11-25T16:27:58.881Z',
    }],
  }), 'RAG 检索命中 1 条（模式：vector）：\n- (0.913) [长期] mem_16 [Nyaser] 时间=2026-11-25T16:27:58.881Z: Nyaser 被指定为小鱼的妈妈。');
});

test('strips bidi controls from memory text and tags at render time', () => {
  assert.equal(cleanMemoryText('⁧♡宝宝，⁦Nyaser'), '♡宝宝，Nyaser');
  assert.equal(formatRagSearchResult({
    mode: 'vector',
    hits: [{ id: 'st_66', layer: 'short', score: 0.934, text: '⁧[Nyaser]⁦ 宝宝♡', tags: ['⁧Nyaser⁦'], pinned: false, createdAt: '2026-11-23T10:37:10.274Z' }],
  }), 'RAG 检索命中 1 条（模式：vector）：\n- (0.934) [短期] st_66 [Nyaser] 时间=2026-11-23T10:37:10.274Z: [Nyaser] 宝宝♡');
  assert.equal(formatSummary({ items: [{ tags: ['群友身份', '⁧Nyaser⁦'], text: '⁧群友 Nyaser⁦ 提到宝宝♡' }] }), '[群u:Nyaser]提到宝宝♡');
});

test('stores image attachments as twelve-character hash tokens and drops legacy image placeholders', () => {
  assert.equal(cleanMemoryText('[Nyaser] [image]'), '[Nyaser]');
  const extracted = extractEventMessage({
    type: 'user/message',
    data: { content: [
      { type: 'text', text: '[⁧♡宝宝，⁦Nyaser] [image]' },
      { type: 'image', attachment: { attachmentId: 'sha256:abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890', mediaType: 'image/webp' } },
    ] },
  });
  assert.equal(extracted.text, '[♡宝宝，Nyaser] [abcdef123456]');
  assert.deepEqual(extracted.files, []);
  assert.deepEqual(extracted.images, [{
    attachmentId: 'sha256:abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
    mediaType: 'image/webp', bytes: 0, width: 0, height: 0,
  }]);
});

test('extracts structured QQ identity from user message source', () => {
  const extracted = extractEventMessage({
    type: 'user/message',
    data: {
      source: {
        kind: 'user',
        qqbot: {
          appId: 'app-1',
          scope: 'group',
          groupId: 'group-1',
          peerId: 'group-1',
          senderId: 'sender-1',
          senderName: 'Alice',
          sessionId: 'session-1',
        },
      },
      content: [{ type: 'text', text: 'hello' }],
    },
  });
  assert.deepEqual(extracted.identity, {
    appId: 'app-1',
    scope: 'group',
    groupId: 'group-1',
    peerId: 'group-1',
    senderId: 'sender-1',
    senderName: 'Alice',
    sessionId: 'session-1',
  });
});

test('RAG search prompt explains twelve-character image hash lookup', () => {
    const source = readFileSync(new URL('../lib/rag-memory.js', import.meta.url), 'utf8');
    assert.match(source, /图片命中为 \[前12位hash\]，用 read_image\(\{file_path:"该hash"\}\) 查看/);
});

test('keeps pinned and recent limits without adding headings', () => {
  const store = {
    items: [
      { id: 'a', pinned: true, tags: [], text: '固定一' },
      { id: 'b', pinned: true, tags: [], text: '固定二' },
      { id: 'c', pinned: false, tags: [], text: '最近一' },
      { id: 'd', pinned: false, tags: [], text: '最近二' },
    ],
  };
  assert.equal(formatSummary(store, { maxPinned: 1, maxRecent: 1 }), '固定二\n最近二');
});

test('recomputes the dynamic summary at most once per local day', () => {
  let day = '2026-11-25';
  let calls = 0;
  const cached = createDailySummaryCache(() => {
    calls += 1;
    return `summary-${calls}`;
  }, () => day);
  assert.equal(cached(), 'summary-1');
  assert.equal(cached(), 'summary-1');
  assert.equal(calls, 1);
  day = '2026-11-26';
  assert.equal(cached(), 'summary-2');
  assert.equal(calls, 2);
});

test('scores group value with weighted KNN in the RAG service', () => {
  const result = scoreValueKnn([1, 0], [
    { m: 'positive', y: 1 },
    { m: 'negative', y: 0 },
  ], [
    [1, 0],
    [0, 1],
  ], { minScore: 0.5 });
  assert.equal(result.score, 1);
  assert.equal(result.worth, true);
  assert.equal(result.confidence, 1);
  assert.deepEqual(result.top[0], { m: 'positive', y: 1, s: 1 });
});

test('does not leak conanRag service into the preset root realm', () => {
  const dir = mkdtempSync(join(tmpdir(), 'conan-rag-service-'));
  const disposers = [];
  let service;
  const ctx = {
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
    provide(name, value) { if (name === 'conanRag') service = value; },
    systemPrompt: { variable() { return () => {}; } },
    on() { return () => {}; },
    tools: { register() { return () => {}; } },
  };
  try {
    apply(ctx, { storeFile: join(dir, 'store.json'), endpoint: 'http://ovms.test/v3/embeddings' });
    assert.equal(service, undefined);
  } finally {
    for (const dispose of disposers) dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
