import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { stripQqQuoteTemplate } from '../dist/transport/quote-text.js';
import { prefetchContentImages, prefetchQuoteImages } from '../dist/transport/quote-images.js';
import { lookupImagePath } from '../dist/features/image-path-cache.js';

test('普通聊天里出现"引用消息/第1条"不会被当成 QQ 引用模板', () => {
    assert.deepEqual(stripQqQuoteTemplate('你引用消息里的第1条我没看懂'), ['你引用消息里的第1条我没看懂']);
    assert.deepEqual(stripQqQuoteTemplate('第 2 条规则写的是啥？'), ['第 2 条规则写的是啥？']);
});

test('真正的 QQ 引用模板仍然按层剥开', () => {
    const raw = '=== 消息 1 === [消息内容] 外层原话 [消息类型] 引用消息 [关联消息] --- 第1条 --- [消息内容] 更早的一句';
    assert.deepEqual(stripQqQuoteTemplate(raw), ['外层原话', '更早的一句']);
    assert.deepEqual(stripQqQuoteTemplate('[消息内容] 只有方括号标记'), ['只有方括号标记']);
});

const sourcePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const finalWebp = Buffer.from('RIFFmockWEBPfinal');
const finalHash = createHash('sha256').update(finalWebp).digest('hex');

for (const mode of ['quote', 'content']) {
    test(`${mode} prefetch normalizes static bytes to a SHA-256 named WebP`, async () => {
        const root = mkdtempSync(join(tmpdir(), 'qqbot-prefetch-webp-'));
        const cacheScope = join(root, 'sticker');
        const url = 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=EhTestFileId123';
        let conversions = 0;
        const options = {
            cacheScope,
            fetchBytes: async () => ({ buf: sourcePng, contentType: 'image/png' }),
            normalizeStaticImage: async (input) => {
                conversions += 1;
                assert.deepEqual(input, sourcePng);
                return { buffer: finalWebp, hash: finalHash, storageHash: finalHash, ext: 'webp', mediaType: 'image/webp', size: finalWebp.length };
            },
        };
        try {
            if (mode === 'quote') {
                const count = await prefetchQuoteImages({ attachments: [{ url, contentType: 'image/png' }] }, root, undefined, options);
                assert.equal(count, 1);
                assert.equal(lookupImagePath(url, undefined, cacheScope), join(root, '.qqbot', 'referenced', finalHash + '.webp'));
            }
            else {
                const out = await prefetchContentImages(`看图 URL:${url}`, root, undefined, options);
                assert.ok(out.includes(`本地路径:${join(root, '.qqbot', 'referenced', finalHash + '.webp')}`));
            }
            const file = join(root, '.qqbot', 'referenced', finalHash + '.webp');
            assert.equal(existsSync(file), true);
            assert.deepEqual(readFileSync(file), finalWebp);
            assert.equal(conversions, 1);
        }
        finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
}
