import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { StickerStore } from '../dist/features/sticker-store.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

test('stores static stickers under SHA-256 shards and keeps metadata', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sticker-v2-'));
    const store = new StickerStore(root);
    const input = {
        sourceGroup: 'group',
        senderId: 'user',
        senderName: 'tester',
        sourceUrl: 'https://example.com/a.png',
        tags: ['测试', '静态'],
        desc: '保留标签',
    };
    try {
        const first = await store.captureBuffer(png, input, 'image/png', input.sourceUrl);
        const second = await store.captureBuffer(png, input, 'image/png', input.sourceUrl);
        assert.equal(first.status, 'new');
        assert.equal(second.status, 'dup');
        assert.equal(second.id, first.id);
        const meta = store.get(first.id);
        assert.equal(meta.hash.length, 64);
        assert.equal(meta.hashAlgo, 'sha256');
        assert.equal(meta.mediaKind, 'image');
        assert.equal(meta.storagePath, `emojis/${meta.hash.slice(0, 2)}/${meta.hash.slice(2, 4)}/${meta.hash}.png`);
        assert.deepEqual(meta.tags, ['测试', '静态']);
        assert.equal(meta.desc, '保留标签');
        const path = store.pathOf(first.id);
        assert.deepEqual(readFileSync(path), png);
        assert.equal(store.findByPath(path)?.id, first.id);
        store.markUsed(first.id);
        assert.equal(store.get(first.id).layer, 'library');
        assert.equal(store.pathOf(first.id), path);
        store.flush();
        const index = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8'));
        assert.equal(index.version, 2);
        assert.equal(index.items.length, 1);
    }
    finally {
        store.flush();
        rmSync(root, { recursive: true, force: true });
    }
});
