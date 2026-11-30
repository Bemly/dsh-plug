import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply } from '../lib/rag-memory.js';
import { RagStore } from '../lib/rag-store.js';

function vectorFor(text) {
  if (/cats|dogs|约定|忘了/i.test(text)) return [1, 0, 0];
  return [0, 1, 0];
}

function localDay(now = Date.now()) {
  const d = new Date(now);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function userMessage(text, sessionId = 'session-1') {
  return {
    id: `u_${Math.random()}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'user',
      qqbot: {
        appId: 'app-1', scope: 'group', groupId: 'group-1', peerId: 'group-1',
        senderId: 'alice', senderName: 'Alice', sessionId,
      },
    },
  };
}

test('passive recall runs every four turns, includes favorability, and never rewrites history', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rag-passive-'));
  const affinityFile = join(dir, 'affinity.json');
  const attitudeFile = join(dir, 'attitude.json');
  writeFileSync(affinityFile, JSON.stringify({ map: {
    'person:alice': { msgs: 100, mentions: 10, replies: 20, firstAt: Date.now() - 10 * 86400_000, lastAt: Date.now(), reviews: 10, lastReviewDay: localDay(), name: 'Alice' },
    'person:bob': { msgs: 80, mentions: 5, replies: 10, firstAt: Date.now() - 10 * 86400_000, lastAt: Date.now(), reviews: 8, lastReviewDay: localDay(), name: 'Bob' },
  } }));
  writeFileSync(attitudeFile, JSON.stringify({ map: {
    'person:alice': { a: 0.8, name: 'Alice' },
    'person:bob': { a: -0.2, name: 'Bob' },
  } }));
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: inputs.map((input, index) => ({ index, embedding: vectorFor(String(input)) })) }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}/v3/embeddings`;
  const dbPath = join(dir, 'store.sqlite');
  const disposers = [];
  const handlers = new Map();
  let summaryFn;
  const ctx = {
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
    provide() { return () => {}; },
    systemPrompt: { variable(_name, fn) { summaryFn = fn; return () => {}; } },
    on(name, handler) { handlers.set(name, handler); return () => {}; },
    tools: { register() { return () => {}; } },
    llm: {},
  };

  try {
    apply(ctx, {
      storeFile: dbPath,
      endpoint,
      model: 'test-embedding',
      affinityFile,
      attitudeFile,
      passiveRecallEveryTurns: 4,
      passiveRecallMaxItems: 3,
      passiveRecallMaxChars: 400,
    });
    const seed = RagStore.open(dbPath, { model: 'test-embedding' });
    seed.ensureEntity({ id: 'alice', kind: 'person', displayName: 'Alice', stableId: 'alice' });
    seed.ensureEntity({ id: 'bob', kind: 'person', displayName: 'Bob', stableId: 'bob' });
    seed.addAlias('Alice', 'alice', 'group-1');
    seed.addAlias('Bob', 'bob', 'group-1');
    const now = new Date().toISOString();
    seed.saveLong({
      id: 'mem_1', text: 'Alice likes cats', tags: ['偏好'], pinned: false, source: 'manual',
      speakerId: 'alice', speakerName: 'Alice', subjectId: 'alice', subjectName: 'Alice',
      groupId: 'group-1', sessionId: 'session-1', identitySource: 'source',
      embedding: [1, 0, 0], createdAt: now, updatedAt: now,
    });
    seed.saveLong({
      id: 'mem_2', text: 'Bob likes cats', tags: ['偏好'], pinned: false, source: 'manual',
      speakerId: 'bob', speakerName: 'Bob', subjectId: 'bob', subjectName: 'Bob',
      groupId: 'group-1', sessionId: 'session-1', identitySource: 'source',
      embedding: [1, 0, 0], createdAt: now, updatedAt: now,
    });
    seed.saveLong({
      id: 'mem_3', text: 'Alice promised to help with dogs', tags: ['约定'], pinned: false, source: 'manual',
      speakerId: 'alice', speakerName: 'Alice', subjectId: 'alice', subjectName: 'Alice',
      groupId: 'group-1', sessionId: 'session-1', identitySource: 'source',
      embedding: [1, 0, 0], createdAt: now, updatedAt: now,
    });
    seed.close();

    const summary = summaryFn();
    assert.match(summary, /【熟悉群友】/);
    assert.match(summary, /Alice/);
    assert.match(summary, /熟度/);
    assert.match(summary, /好感/);
    assert.ok(summary.length <= 4000);

    const preStep = handlers.get('agent/pre-step');
    const run = async (turn, text, sessionId = 'session-1') => {
      const message = userMessage(text, sessionId);
      const decision = { kind: 'enter', messages: [message] };
      const result = await preStep({
        agent: { session: { id: sessionId } },
        messages: [message],
        turn,
        step: 1,
      }, async () => decision);
      return { decision, result };
    };

    for (const turn of [1, 2, 3]) {
      const { result } = await run(turn, 'ordinary chat');
      assert.equal(result.messages.length, 1);
    }
    const fourth = await run(4, 'cats');
    assert.equal(fourth.result.messages.length, 2);
    assert.equal(fourth.result.messages[0], fourth.decision.messages[0]);
    assert.match(fourth.result.messages[1].content[0].text, /【顺带想起】/);
    assert.match(fourth.result.messages[1].content[0].text, /Alice/);
    assert.match(fourth.result.messages[1].content[0].text, /熟度/);
    assert.match(fourth.result.messages[1].content[0].text, /好感/);
    assert.doesNotMatch(fourth.result.messages[1].content[0].text, /Bob/);

    const explicit = await run(1, '你为什么忘了上次 dogs 约定', 'session-2');
    assert.equal(explicit.result.messages.length, 2);
    assert.match(explicit.result.messages[1].content[0].text, /dogs/);

    const seed2 = RagStore.open(dbPath, { model: 'test-embedding' });
    seed2.setMeta('pendingDreamRecall', {
      createdAt: now,
      items: [{ id: 'mem_1', text: 'Alice promised to help with dogs', subjectId: 'alice', subjectName: 'Alice', speakerId: 'alice', speakerName: 'Alice', groupId: 'group-1' }],
    });
    seed2.close();
    const dream = await run(6, 'hello');
    assert.match(dream.result.messages[1].content[0].text, /【刚记起】/);
    assert.match(dream.result.messages[1].content[0].text, /Alice promised/);
    const probe = RagStore.open(dbPath, { model: 'test-embedding' });
    assert.equal(probe.getMeta('pendingDreamRecall', null), null);
    probe.close();
    const afterDream = await run(7, 'hello again');
    assert.doesNotMatch(afterDream.result.messages.map((m) => m.content?.[0]?.text || '').join('\n'), /【刚记起】/);
  } finally {
    for (const dispose of disposers.reverse()) dispose?.();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
