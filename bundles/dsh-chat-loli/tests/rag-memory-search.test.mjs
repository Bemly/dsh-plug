import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply } from '../lib/rag-memory.js';
import { RagStore } from '../lib/rag-store.js';

function vectorFor(text) {
  if (/cats/i.test(text)) return [1, 0, 0];
  if (/dogs/i.test(text)) return [0, 1, 0];
  return [0, 0, 1];
}

test('SQLite RAG search fuses FTS and vectors without crossing identities', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rag-search-'));
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      data: inputs.map((input, index) => ({ index, embedding: vectorFor(String(input)) })),
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const endpoint = `http://127.0.0.1:${address.port}/v3/embeddings`;
  const dbPath = join(dir, 'store.sqlite');
  const disposers = [];
  const tools = new Map();
  let eventHandler;
  const ctx = {
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
    provide() { return () => {}; },
    systemPrompt: { variable() { return () => {}; } },
    on(name, handler) {
      if (name === 'session/event') eventHandler = handler;
      return () => {};
    },
    tools: {
      register(tool) {
        tools.set(tool.name, tool);
        return () => {};
      },
    },
    llm: {},
  };

  try {
    apply(ctx, { storeFile: dbPath, endpoint, model: 'test-embedding' });
    const seed = RagStore.open(dbPath, { model: 'test-embedding' });
    seed.ensureEntity({ id: 'alice', kind: 'person', displayName: 'Alice', stableId: 'alice' });
    seed.ensureEntity({ id: 'bob', kind: 'person', displayName: 'Bob', stableId: 'bob' });
    seed.addAlias('Alice', 'alice', 'group-1');
    seed.addAlias('Bob', 'bob', 'group-1');
    const now = new Date().toISOString();
    seed.saveLong({
      id: 'mem_1', text: 'Alice likes cats', tags: [], pinned: false, source: 'manual',
      speakerId: 'alice', speakerName: 'Alice', subjectId: 'alice', subjectName: 'Alice',
      groupId: 'group-1', sessionId: 'session-1', identitySource: 'source',
      embedding: [1, 0, 0], createdAt: now, updatedAt: now,
    });
    seed.saveLong({
      id: 'mem_2', text: 'Bob likes cats', tags: [], pinned: false, source: 'manual',
      speakerId: 'bob', speakerName: 'Bob', subjectId: 'bob', subjectName: 'Bob',
      groupId: 'group-1', sessionId: 'session-1', identitySource: 'source',
      embedding: [1, 0, 0], createdAt: now, updatedAt: now,
    });
    seed.saveLong({
      id: 'mem_3', text: 'Group meeting about cats', tags: [], pinned: false, source: 'manual',
      speakerId: '', speakerName: '', subjectId: '', subjectName: '',
      groupId: 'group-1', sessionId: 'session-1', identitySource: '',
      embedding: [1, 0, 0], createdAt: now, updatedAt: now,
    });
    seed.close();

    eventHandler({ id: 'session-1' }, {
      type: 'user/message',
      data: {
        source: {
          kind: 'user',
          qqbot: {
            appId: 'app-1', scope: 'group', groupId: 'group-1', peerId: 'group-1',
            senderId: 'alice', senderName: 'Alice', sessionId: 'session-1',
          },
        },
        content: [{ type: 'text', text: 'hello' }],
      },
    });

    for (let attempt = 0; attempt < 100; attempt++) {
      const probe = RagStore.open(dbPath, { model: 'test-embedding' });
      const count = probe.listShort().length;
      probe.close();
      if (count > 0) break;
      await new Promise((resolve) => setImmediate(resolve));
    }

    const result = await tools.get('rag_memory_search').execute(
      { query: 'cats', top_k: 6, scope: 'long' },
      { agent: { session: { id: 'session-1' } } },
    );
    assert.equal(result.mode, 'hybrid');
    assert.deepEqual(result.hits.map((hit) => hit.id).sort(), ['mem_1', 'mem_3']);
    assert.ok(result.hits.every((hit) => hit.id !== 'mem_2'));
  } finally {
    for (const dispose of disposers.reverse()) dispose?.();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
