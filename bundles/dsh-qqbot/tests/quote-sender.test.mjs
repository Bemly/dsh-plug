import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { StickerStore } from '../dist/features/sticker-store.js';
import { lookupStickerIdByUrl } from '../dist/features/image-url-ledger.js';
import { cleanInboundText } from '../dist/shared/mention-clean.js';

const source = await readFile(new URL('../dist/transport/inbound.js', import.meta.url), 'utf8');
const start = source.indexOf('export function buildQuoteBlock');
const end = source.indexOf('/** SDK 的附件占位文本', start);
assert.ok(start >= 0 && end > start);
const context = {
    extractFaceImageUrls: () => [],
    isPlaceholderQuoteText: () => false,
    escapeBlockMarkers: (text) => text,
    slimQuoteText: (text) => text,
    describeQuoteAttachment: (attachment) => `📷 被引用的图片: ${attachment.url}`,
    MK: { QUOTE_BEGIN: '[引]', QUOTE_END: '[/引]' },
    shortSenderId: (id) => id,
    getStickerStore: () => store,
    lookupStickerIdByUrl,
    cleanInboundText,
    resolveImageLocalPath: () => historyPath,
    findSenderByQuote: (_scope, _peerId, _text, md5s) => (
        expectedMd5 && Array.isArray(md5s) && md5s.includes(expectedMd5)
            ? { senderName: '机器人', senderId: 'self' }
            : undefined
    ),
    readFileSync,
    createHash,
};
let store;
let historyPath;
let expectedMd5;
vm.runInNewContext(`${source.slice(start, end).replace(/^export /gm, '')}\n;globalThis.buildQuoteBlock = buildQuoteBlock;`, context);
const buildQuoteBlock = context.buildQuoteBlock;

const url = 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=EhQuoteSenderStableFileId&rkey=one&spec=0';

test('纯图引用按 fileid 反查图库来源并内联发送者', async () => {
    const stickerDir = await mkdtemp(join(tmpdir(), 'qqbot-quote-sender-'));
    const id = 'a'.repeat(12);
    const hash = 'b'.repeat(64);
    try {
        await writeFile(join(stickerDir, 'index.json'), JSON.stringify({
            version: 2,
            items: [{
                id,
                hashAlgo: 'sha256',
                hash,
                storageHash: hash,
                ext: 'webp',
                layer: 'library',
                senderId: 'owner-openid',
                senderName: 'Bemly_',
                sourceUrl: url,
            }],
        }));
        await writeFile(join(stickerDir, 'image-url-ledger.jsonl'), JSON.stringify({ id, url, at: Date.now() }) + '\n');
        store = new StickerStore(stickerDir, undefined, { staticWebp: { normalize: true } });
        const block = buildQuoteBlock({ attachments: [{ contentType: 'image/png', url }] }, stickerDir);
        assert.match(block, /\[Bemly_\]📷 被引用的图片:/);

        const changedRkey = url.replace('rkey=one', 'rkey=two');
        const byFileId = buildQuoteBlock({ attachments: [{ contentType: 'image/png', url: changedRkey }] }, stickerDir);
        assert.match(byFileId, /\[Bemly_\]📷 被引用的图片:/);

        const explicit = buildQuoteBlock({
            senderName: 'Nyaser',
            attachments: [{ contentType: 'image/png', url }],
        }, stickerDir);
        assert.match(explicit, /\[Nyaser\]📷 被引用的图片:/);

        historyPath = join(stickerDir, 'sent-image.webp');
        const sentBytes = Buffer.from('bot-sent-image');
        await writeFile(historyPath, sentBytes);
        expectedMd5 = createHash('md5').update(sentBytes).digest('hex');
        const fromHistory = buildQuoteBlock({
            attachments: [{ contentType: 'image/png', url: 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=EhBotSentImageStableId' }],
        }, stickerDir, { scope: 'group', peerId: 'group-1' });
        assert.match(fromHistory, /\[机器人\]📷 被引用的图片:/);
    }
    finally {
        await rm(stickerDir, { recursive: true, force: true });
    }
});
