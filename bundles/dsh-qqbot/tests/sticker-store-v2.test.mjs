import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Jimp } from 'jimp';
import { computeDHash, StickerStore } from '../dist/features/sticker-store.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

test('stores static stickers under SHA-256 shards and keeps metadata', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sticker-v2-'));
    const webp = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
    const webpHash = createHash('sha256').update(webp).digest('hex');
    let conversions = 0;
    const store = new StickerStore(root, undefined, {
        staticWebp: {
            normalize: async () => {
                conversions += 1;
                return {
                    buffer: webp,
                    hash: webpHash,
                    storageHash: webpHash,
                    sourceHash: createHash('sha256').update(png).digest('hex'),
                    sourceExt: 'png',
                    ext: 'webp',
                    mediaType: 'image/webp',
                    size: webp.length,
                };
            },
        },
    });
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
        assert.equal(conversions, 1);
        const meta = store.get(first.id);
        assert.equal(meta.hash, webpHash);
        assert.equal(meta.hashAlgo, 'sha256');
        assert.equal(meta.mediaKind, 'image');
        assert.equal(meta.sourceHash, createHash('sha256').update(png).digest('hex'));
        assert.equal(meta.sourceExt, 'png');
        assert.equal(meta.storagePath, `emojis/${meta.hash.slice(0, 2)}/${meta.hash.slice(2, 4)}/${meta.hash}.webp`);
        assert.equal(meta.dhash, await computeDHash(png));
        assert.deepEqual(meta.tags, ['测试', '静态']);
        assert.equal(meta.desc, '保留标签');
        const path = store.pathOf(first.id);
        assert.deepEqual(readFileSync(path), webp);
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

test('GIF magic bytes override a misleading JPG URL and content type', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sticker-v2-fake-jpg-'));
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
    const webp = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
    const webpHash = createHash('sha256').update(webp).digest('hex');
    let formatHint;
    const store = new StickerStore(root, undefined, {
        staticWebp: { normalize: async (_input, options) => {
            formatHint = options.formatHint;
            return { buffer: webp, hash: webpHash, storageHash: webpHash, sourceExt: 'gif', ext: 'webp', mediaType: 'image/webp', size: webp.length };
        } },
    });
    try {
        const result = await store.captureBuffer(gif, {}, 'image/jpeg', 'https://example.com/mislabeled.jpg');
        assert.equal(result.status, 'new');
        assert.equal(formatHint, 'gif');
        const meta = store.get(result.id);
        assert.equal(meta.sourceExt, 'gif');
        assert.equal(meta.ext, 'webp');
        assert.match(store.pathOf(result.id), /\.webp$/);
    }
    finally {
        store.flush();
        rmSync(root, { recursive: true, force: true });
    }
});

test('different static sources adopting one WebP return dup and do not reconvert the source', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sticker-v2-dedup-'));
    const webp = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
    const finalHash = createHash('sha256').update(webp).digest('hex');
    const other = await new Jimp({ width: 2, height: 2, color: 0xff0000ff }).getBuffer('image/png');
    let conversions = 0;
    const store = new StickerStore(root, undefined, {
        staticWebp: { normalize: async () => {
            conversions += 1;
            return { buffer: webp, hash: finalHash, storageHash: finalHash, ext: 'webp', mediaType: 'image/webp', size: webp.length };
        } },
    });
    try {
        const first = await store.captureBuffer(png, {}, 'image/png');
        const duplicate = await store.captureBuffer(other, {}, 'image/png');
        assert.equal(first.status, 'new');
        assert.equal(duplicate.status, 'dup');
        assert.equal(duplicate.id, first.id);
        assert.equal(conversions, 2);
        const again = await store.captureBuffer(other, {}, 'image/png');
        assert.equal(again.status, 'dup');
        assert.equal(conversions, 2);
        assert.equal(store.size(), 1);
    }
    finally {
        store.flush();
        rmSync(root, { recursive: true, force: true });
    }
});
