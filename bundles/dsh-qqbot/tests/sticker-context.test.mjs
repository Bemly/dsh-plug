import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('cached animated stickers still produce a five-frame sprite for context', () => {
    const source = readFileSync(new URL('../dist/middleware/sticker-capture.js', import.meta.url), 'utf8');
    assert.match(source, /const cached = lookupImagePath/);
    assert.match(source, /renderSpriteFromHevcBuffer\(cached, meta\.animation\)/);
    assert.match(source, /return \{ path: cached, sprite, id: meta\?\.id \}/);
});

test('library hint includes both tags and description without extra instructions', () => {
    const source = readFileSync(new URL('../dist/transport/inbound.js', import.meta.url), 'utf8');
    assert.match(source, /此图已标记\(标签：\$\{tg\}，描述：\$\{ds\}\)/);
    assert.doesNotMatch(source, /不用再收藏/);
});

test('interjections inject aggregate blocks immediately and parse merged local images', () => {
    const source = readFileSync(new URL('../dist/gateway/debounce.js', import.meta.url), 'utf8');
    assert.match(source, /prepareImagesForDispatchDetailed/);
    assert.match(source, /本地路径:\\s\*\(\[\^\\s\\\]\\n\]\+\)/);
    assert.match(source, /buildAggregateBlocks\(key, a, logger, dataRootOf\(config\)\)/);
    assert.match(source, /content: \[\{ type: 'text', text \}, \.\.\.aggBlocks\]/);
});

test('successful aggregation replaces individual sprite blocks', () => {
    const source = readFileSync(new URL('../dist/transport/inbound.js', import.meta.url), 'utf8');
    assert.match(source, /const base = prev\.slice\(0, Math\.max\(0, prev\.length - spriteBlocks\.length\)\)/);
    assert.match(source, /content: \[\.\.\.base, \.\.\.aggBlocks\]/);
    assert.doesNotMatch(source, /content: \[\.\.\.prev, \.\.\.aggBlocks\]/);
});

test('media and image-read prompts advertise auto-conversion and hash lookup', () => {
    const source = readFileSync(new URL('../dist/channel-tools.js', import.meta.url), 'utf8');
    assert.match(source, /M4V\/WebP 由插件自动转换/);
    assert.match(source, /file_path 支持本地路径、完整 SHA256 或前12位hash；M4V 自动提取5合1精灵图/);
    assert.match(source, /\{ name: 'read_image', tool: readImageTool \}/);
});

test('read_image falls back to file-header sniffing for extension-less paths', () => {
    const source = readFileSync(new URL('../dist/channel-tools.js', import.meta.url), 'utf8');
    assert.match(source, /const sniffImageMediaType = \(path\) =>/);
    assert.match(source, /buf\.toString\('latin1', 8, 12\) === 'WEBP'/);
    assert.match(source, /ext === '\.webp' \? 'image\/webp' : sniffImageMediaType\(path\)/);
});

test('read_image resolves bare sha256 handles through the host attachment store', () => {
    const source = readFileSync(new URL('../dist/channel-tools.js', import.meta.url), 'utf8');
    assert.ok(source.includes('attachments.imageHostPath?.({ attachmentId })'));
    assert.ok(source.includes('const attachmentId = `sha256:${hash.toLowerCase()}`;'));
});

test('AI exposes collect only and no manual tagging tools', () => {
    const source = readFileSync(new URL('../dist/channel-tools.js', import.meta.url), 'utf8');
    assert.match(source, /name: 'sticker_collect'/);
    assert.doesNotMatch(source, /sticker_tag|sticker_untagged/);
});

test('animated stickers use the M4V hash and never persist original GIFs', () => {
    const source = readFileSync(new URL('../dist/features/sticker-store.js', import.meta.url), 'utf8');
    assert.match(source, /canonicalHash = storageHash/);
    assert.match(source, /sourceHash = hash/);
    assert.match(source, /this\.sourceIndex\.set\(sourceHash, meta\)/);
    assert.doesNotMatch(source, /originals|originalPath|originalSize/);
});
