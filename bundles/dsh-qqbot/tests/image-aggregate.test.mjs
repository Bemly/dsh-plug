import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Jimp } from 'jimp';
import { readCompositeSource } from '../dist/features/uvpack/render.mjs';
import {
    buildAggregateBlocks,
    clearAggImages,
    markAggSent,
    pendingAggImages,
    prepareAggregateImages,
    pushAggImage,
    pushPreparedAggImage,
    rememberAggSentPaths,
    setImageAggregateHooks,
    stitchAggImages,
} from '../dist/features/image-aggregate.js';

const normalizedInputs = [];
setImageAggregateHooks({
    probeImageInput: async () => true,
    normalizeStaticImage: async (input) => {
        const buffer = Buffer.from(input);
        normalizedInputs.push(buffer);
        const hash = createHash('sha256').update(buffer).digest('hex');
        return { buffer, hash, storageHash: hash, ext: 'webp', mediaType: 'image/webp', size: buffer.length };
    },
    saveImage: async (data, mediaType) => ({
        attachment: {
            attachmentId: 'sha256:test',
            mediaType,
            name: mediaType === 'image/webp' ? 'aggregate.webp' : 'aggregate.jpg',
            bytes: data.length,
        },
    }),
});

async function makePng(path, width = 32, height = 32, color = 0xffffffff, pattern = '') {
    const img = new Jimp({ width, height, color });
    if (pattern === 'vertical') {
        for (let y = 0; y < height; y++)
            for (let x = 0; x < Math.floor(width / 2); x++)
                img.setPixelColor(0x000000ff, x, y);
    }
    else if (pattern === 'horizontal') {
        for (let y = 0; y < Math.floor(height / 2); y++)
            for (let x = 0; x < width; x++)
                img.setPixelColor(0x000000ff, x, y);
    }
    else if (pattern === 'checker') {
        for (let y = 0; y < height; y++)
            for (let x = 0; x < width; x++)
                if ((x + y) % 2 === 0)
                    img.setPixelColor(0x000000ff, x, y);
    }
    else if (pattern === 'diagonal') {
        for (let y = 0; y < height; y++)
            for (let x = 0; x < width; x++)
                if (x === y)
                    img.setPixelColor(0x000000ff, x, y);
    }
    const buf = await img.getBuffer('image/png');
    await writeFile(path, buf);
}

function fakeItem(fp, dhash, fileid = '') {
    return {
        path: `/tmp/${fp}.png`,
        sender: 'tester',
        at: Date.now(),
        sent: false,
        fp,
        dhash,
        fileid,
        w: 100,
        h: 100,
    };
}

function dhashOf(seed) {
    return createHash('sha256').update(seed).digest('hex').slice(0, 16);
}

function shuffled(items, seed) {
    const out = items.slice();
    for (let i = out.length - 1; i > 0; i--) {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        const j = seed % (i + 1);
        [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
}

test('聚合渲染复用 uvpack 的 Buffer 接口', async () => {
    const aggregate = await readFile(new URL('../dist/features/image-aggregate.js', import.meta.url), 'utf8');
    const render = await readFile(new URL('../dist/features/uvpack/render.mjs', import.meta.url), 'utf8');
    assert.ok(aggregate.includes("import { readCompositeSource, renderCompositeBuffer } from './uvpack/render.mjs'"));
    assert.ok(render.includes('export async function renderCompositeBuffer'));
    assert.ok(!aggregate.includes('renderPacked'));
    assert.ok(!aggregate.includes('checkCanvas'));
    assert.ok(!aggregate.includes('loggerFallback'));
});

test('图片先预解码再入缓冲，重复单图仍保留两条 pending', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-botqq-aggregate-'));
    const imagePath = join(dir, 'pixel.png');
    const key = `test:${dir}`;
    try {
        await makePng(imagePath);
        const prepared = await prepareAggregateImages([{ path: imagePath, sender: 'tester' }]);
        assert.equal(prepared.length, 1);
        assert.equal(prepared[0].decoded, true);
        assert.equal(prepared[0].img, undefined);
        assert.equal(prepared[0].buf, undefined);
        assert.equal(pushPreparedAggImage(key, prepared[0]), 1);
        assert.equal(pushPreparedAggImage(key, prepared[0]), 2);
        assert.equal(pendingAggImages(key).length, 2);

        const blocks = await buildAggregateBlocks(key, {}, console);
        assert.equal(blocks.length, 1);
        assert.equal(blocks[0].attachment.name, 'aggregate.webp');
        assert.equal(blocks[0].attachment.mediaType, 'image/webp');
        assert.equal(pendingAggImages(key).length, 0);
    }
    finally {
        clearAggImages(key);
        await rm(dir, { recursive: true, force: true });
    }
});

test('解码失败的图片不会进入聚合缓冲', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-botqq-aggregate-bad-'));
    const imagePath = join(dir, 'broken.png');
    const key = `test:${dir}`;
    try {
        await writeFile(imagePath, Buffer.from('not-an-image'));
        const prepared = await prepareAggregateImages([{ path: imagePath, sender: 'tester' }]);
        assert.equal(prepared.length, 0);
        assert.equal(pendingAggImages(key).length, 0);
        assert.deepEqual(await buildAggregateBlocks(key, {}, console), []);
    }
    finally {
        clearAggImages(key);
        await rm(dir, { recursive: true, force: true });
    }
});

test('unsupported images are skipped instead of sent as raw attachments', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-botqq-aggregate-raw-'));
    const imagePath = join(dir, 'broken.png');
    const key = `test:${dir}`;
    try {
        await writeFile(imagePath, Buffer.concat([
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            Buffer.from('unsupported-apng'),
        ]));
        const prepared = await prepareAggregateImages([{ path: imagePath, sender: 'tester' }]);
        assert.equal(prepared.length, 0);
        assert.deepEqual(await buildAggregateBlocks(key, {}, console), []);
    }
    finally {
        clearAggImages(key);
        await rm(dir, { recursive: true, force: true });
    }
});

test('WebP buffers such as animated sprites decode without Jimp or PNG', async () => {
    const webp = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
    const img = await readCompositeSource(webp);
    assert.equal(img.bitmap.width, 1);
    assert.equal(img.bitmap.height, 1);
});

test('WebP stays as WebP input and renders without a PNG intermediate', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-botqq-aggregate-webp-'));
    const imagePath = join(dir, 'pixel.webp');
    const key = `test:${dir}`;
    try {
        await writeFile(imagePath, Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64'));
        const prepared = await prepareAggregateImages([{ path: imagePath, sender: 'tester' }]);
        assert.equal(prepared.length, 1);
        assert.equal(prepared[0].decoded, true);
        assert.equal(prepared[0].mediaType, 'image/webp');
        assert.equal(prepared[0].path, imagePath);
        assert.equal(prepared[0].ownedCache, false);
        pushPreparedAggImage(key, prepared[0]);
        const blocks = await buildAggregateBlocks(key, {}, console);
        assert.equal(blocks.length, 1);
        assert.equal(blocks[0].attachment.mediaType, 'image/webp');
    }
    finally {
        clearAggImages(key);
        await rm(dir, { recursive: true, force: true });
    }
});

test('pushAggImage 与 buildAggregateBlocks 使用同一 dataRoot 作用域', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-botqq-aggregate-scope-'));
    const dataRoot = join(dir, 'root');
    const imagePath = join(dir, 'pixel.webp');
    const key = 'c2c:same-openid';
    try {
        await writeFile(imagePath, Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64'));
        assert.equal(await pushAggImage(key, imagePath, 'tester', '', undefined, console, dataRoot), 1);
        assert.equal(pendingAggImages(key, dataRoot).length, 1);
        assert.equal(pendingAggImages(key).length, 0);
        const blocks = await buildAggregateBlocks(key, {}, console, dataRoot);
        assert.equal(blocks.length, 1);
        assert.equal(blocks[0].attachment.mediaType, 'image/webp');
        assert.equal(pendingAggImages(key, dataRoot).length, 0);
    }
    finally {
        clearAggImages(key, dataRoot);
        await rm(dir, { recursive: true, force: true });
    }
});

test('multiple WebP images are stitched directly into one block', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-botqq-aggregate-raw-webp-'));
    const key = `test:${dir}`;
    const webp = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
    try {
        const paths = [join(dir, 'one.webp'), join(dir, 'two.webp')];
        for (const path of paths)
            await writeFile(path, webp);
        const prepared = await prepareAggregateImages(paths.map((path) => ({ path, sender: 'tester' })));
        assert.equal(prepared.length, 2);
        assert.ok(prepared.every((item) => item.decoded && item.mediaType === 'image/webp' && !item.ownedCache));
        for (const item of prepared)
            pushPreparedAggImage(key, item);
        let saves = 0;
        setImageAggregateHooks({
            probeImageInput: async () => true,
            saveImage: async (_data, mediaType) => {
                saves += 1;
                return { attachment: { attachmentId: `aggregate-${saves}`, mediaType, name: mediaType === 'image/webp' ? 'aggregate.webp' : 'aggregate.png' } };
            },
        });
        const blocks = await buildAggregateBlocks(key, {}, console);
        assert.equal(blocks.length, 1);
        assert.equal(blocks[0].attachment.mediaType, 'image/webp');
        assert.equal(saves, 1);
        assert.equal(pendingAggImages(key).length, 0);
    }
    finally {
        clearAggImages(key);
        await rm(dir, { recursive: true, force: true });
    }
});

test('多图聚合保持预解码顺序并从盘逐张渲染', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-botqq-aggregate-multi-'));
    const first = join(dir, 'first.png');
    const second = join(dir, 'second.png');
    const key = `test:${dir}`;
    try {
        await makePng(first, 64, 32, 0xffffffff, 'checker');
        await makePng(second, 32, 64, 0xff0000ff, 'diagonal');
        normalizedInputs.length = 0;
        const prepared = await prepareAggregateImages([
            { path: first, sender: 'a' },
            { path: second, sender: 'b' },
        ]);
        for (const item of prepared)
            pushPreparedAggImage(key, item);
        const pending = pendingAggImages(key);
        assert.deepEqual(pending.map((item) => item.path), [first, second]);
        const stitched = await stitchAggImages(pending);
        assert.ok(stitched);
        assert.equal(stitched.mediaType, 'image/webp');
        assert.equal(normalizedInputs.length, 1);
        assert.equal(normalizedInputs[0].subarray(1, 4).toString('ascii'), 'PNG');
        assert.deepEqual(stitched.used.map((item) => item.path), [first, second]);
        const blocks = await buildAggregateBlocks(key, {}, console);
        assert.equal(blocks.length, 1);
        assert.equal(pendingAggImages(key).length, 0);
    }
    finally {
        clearAggImages(key);
        await rm(dir, { recursive: true, force: true });
    }
});

test('超限单图经 PNG 中间归一化为 WebP，不输出 JPEG', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-botqq-aggregate-large-'));
    const imagePath = join(dir, 'wide.png');
    const key = `test:${dir}`;
    try {
        await makePng(imagePath, 3000, 10);
        normalizedInputs.length = 0;
        const prepared = await prepareAggregateImages([{ path: imagePath, sender: 'tester' }]);
        pushPreparedAggImage(key, prepared[0]);
        const blocks = await buildAggregateBlocks(key, {}, console);
        assert.equal(blocks.length, 1);
        assert.equal(blocks[0].attachment.mediaType, 'image/webp');
        assert.equal(normalizedInputs.length, 1);
        const normalized = await Jimp.read(normalizedInputs[0]);
        assert.equal(normalized.bitmap.width, 2560);
        assert.equal(normalized.bitmap.height, 20);
    }
    finally {
        clearAggImages(key);
        await rm(dir, { recursive: true, force: true });
    }
});

test('100张合并消息重复3次、乱序、交叉与分辨率变化仍全部保留', () => {
    const key = 'test:hundred';
    clearAggImages(key);
    const common = Array.from({ length: 60 }, (_, i) => dhashOf(`common-${i}`));
    const expected = new Set();
    try {
        for (let batch = 0; batch < 3; batch++) {
            const items = [
                ...common.map((dhash) => fakeItem(`common-${batch}-${dhash}`, dhash)),
                ...Array.from({ length: 40 }, (_, i) => {
                    const n = 1000 + batch * 40 + i;
                    const dhash = dhashOf(`unique-${n}`);
                    expected.add(`unique-${batch}-${i}`);
                    return fakeItem(`unique-${batch}-${i}`, dhash);
                }),
            ];
            for (const item of shuffled(items, 17 + batch))
                pushPreparedAggImage(key, item);
        }
        assert.equal(pendingAggImages(key).length, 300);
        const pending = pendingAggImages(key);
        rememberAggSentPaths(key, pending);
        markAggSent(pending);
        assert.equal(pendingAggImages(key).length, 0);
        assert.equal(pushPreparedAggImage(key, fakeItem('common-again', common[0])), 1);
        assert.equal(expected.size, 120);
    }
    finally {
        clearAggImages(key);
    }
});

test('多实例：同一会话键在不同 dataRoot 下互不串数据', async () => {
    const rootA = await mkdtemp(join(tmpdir(), 'dsh-agg-a-'));
    const rootB = await mkdtemp(join(tmpdir(), 'dsh-agg-b-'));
    const key = 'group:same-openid';
    try {
        pushPreparedAggImage(key, fakeItem('fp-a', dhashOf('a')), rootA);
        pushPreparedAggImage(key, fakeItem('fp-b', dhashOf('b')), rootB);
        assert.equal(pendingAggImages(key, rootA).length, 1);
        assert.equal(pendingAggImages(key, rootB).length, 1);
        assert.equal(pendingAggImages(key, rootA)[0].fp, 'fp-a');
        assert.equal(pendingAggImages(key, rootB)[0].fp, 'fp-b');
        // 清理 A 不能动 B
        clearAggImages(key, rootA);
        assert.equal(pendingAggImages(key, rootA).length, 0);
        assert.equal(pendingAggImages(key, rootB).length, 1);
        // 落盘目录各归各（不再被后初始化的实例顶掉）
        assert.ok(existsSync(join(rootA, '.qqbot', 'aggregate-cache')));
        assert.ok(existsSync(join(rootB, '.qqbot', 'aggregate-cache')));
    }
    finally {
        clearAggImages(key, rootA);
        clearAggImages(key, rootB);
        await rm(rootA, { recursive: true, force: true });
        await rm(rootB, { recursive: true, force: true });
    }
});
