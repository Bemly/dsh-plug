import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
    assertStaticWebpTools,
    inspectStaticHeader,
    normalizeStaticImage,
    prepareStaticImageSend,
    stripStaticWebpMetadata,
} from '../dist/features/static-sticker-webp.js';

function chunk(type, data) {
    const head = Buffer.alloc(8);
    head.write(type, 0, 'ascii');
    head.writeUInt32LE(data.length, 4);
    return Buffer.concat([head, data, ...(data.length & 1 ? [Buffer.from([0])] : [])]);
}

function pngChunk(type, data) {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'ascii');
    return Buffer.concat([head, data, Buffer.from([1, 2, 3, 4])]);
}

function png({ alpha = false, metadata = false, orientation = 1, animated = false } = {}) {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(10, 0);
    ihdr.writeUInt32BE(10, 4);
    ihdr[8] = 8;
    ihdr[9] = alpha ? 6 : 2;
    const chunks = [pngChunk('IHDR', ihdr)];
    if (animated) {
        const actl = Buffer.alloc(8);
        actl.writeUInt32BE(2, 0);
        chunks.push(pngChunk('acTL', actl));
    }
    if (metadata) {
        const tiff = Buffer.alloc(22);
        tiff.write('II', 0, 'ascii');
        tiff.writeUInt16LE(42, 2);
        tiff.writeUInt32LE(8, 4);
        tiff.writeUInt16LE(1, 8);
        tiff.writeUInt16LE(0x112, 10);
        tiff.writeUInt16LE(3, 12);
        tiff.writeUInt32LE(1, 14);
        tiff.writeUInt16LE(orientation, 18);
        chunks.push(pngChunk('eXIf', tiff), pngChunk('iCCP', Buffer.from('icc')), pngChunk('tEXt', Buffer.from('XML:com.adobe.xmp\0xmp')));
    }
    chunks.push(pngChunk('IDAT', Buffer.from([0])), pngChunk('IEND', Buffer.alloc(0)));
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ...chunks]);
}

function riff(chunks) {
    const body = Buffer.concat(chunks);
    const head = Buffer.alloc(12);
    head.write('RIFF', 0, 'ascii');
    head.writeUInt32LE(body.length + 4, 4);
    head.write('WEBP', 8, 'ascii');
    return Buffer.concat([head, body]);
}

function webp({ metadata = false, alpha = false, size = 1000 } = {}) {
    const vp8x = Buffer.alloc(10);
    vp8x[0] = alpha ? 0x10 : 0;
    vp8x.writeUIntLE(9, 4, 3);
    vp8x.writeUIntLE(9, 7, 3);
    const vp8 = Buffer.alloc(10);
    vp8.set([0x9d, 1, 0x2a], 3);
    vp8.writeUInt16LE(10, 6);
    vp8.writeUInt16LE(10, 8);
    const chunks = [chunk('VP8X', vp8x), chunk('VP8 ', vp8)];
    if (metadata)
        chunks.push(chunk('ICCP', Buffer.from('icc')), chunk('EXIF', Buffer.from('exif')), chunk('XMP ', Buffer.from('xmp')));
    const result = riff(chunks);
    if (result.length < size) {
        const remaining = size - result.length;
        if (remaining < 8)
            return Buffer.concat([result, Buffer.alloc(remaining)]);
        const padding = Buffer.alloc(remaining - 8);
        return riff([...chunks, chunk('JUNK', padding)]);
    }
    return result;
}

function jpeg({ metadata = false } = {}) {
    const segments = [Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00])];
    if (metadata) {
        const exif = Buffer.concat([Buffer.from('Exif\0\0'), Buffer.alloc(16)]);
        const xmp = Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta/>');
        const icc = Buffer.concat([Buffer.from('ICC_PROFILE\0'), Buffer.alloc(8)]);
        for (const [marker, data] of [[0xe1, exif], [0xe1, xmp], [0xe2, icc]]) {
            const head = Buffer.alloc(4);
            head[0] = 0xff;
            head[1] = marker;
            head.writeUInt16BE(data.length + 2, 2);
            segments.push(head, data);
        }
    }
    return Buffer.concat([
        Buffer.from([0xff, 0xd8]), ...segments,
        Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00]),
        Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]),
        Buffer.from([0xff, 0xd9]),
    ]);
}

function gif() {
    return Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
}

function bmp() {
    const width = 2;
    const height = 2;
    const pixels = Buffer.alloc(width * height * 4, 0xff);
    const file = Buffer.alloc(54 + pixels.length);
    file.write('BM', 0, 'ascii');
    file.writeUInt32LE(file.length, 2);
    file.writeUInt32LE(54, 10);
    file.writeUInt32LE(40, 14);
    file.writeInt32LE(width, 18);
    file.writeInt32LE(height, 22);
    file.writeUInt16LE(1, 26);
    file.writeUInt16LE(32, 28);
    file.writeUInt32LE(0, 30);
    file.writeUInt32LE(pixels.length, 34);
    pixels.copy(file, 54);
    return file;
}

function exifOrientation(orientation) {
    const tiff = Buffer.alloc(22);
    tiff.write('MM', 0, 'ascii');
    tiff.writeUInt16BE(42, 2);
    tiff.writeUInt32BE(8, 4);
    tiff.writeUInt16BE(1, 8);
    tiff.writeUInt16BE(0x112, 10);
    tiff.writeUInt16BE(3, 12);
    tiff.writeUInt32BE(1, 14);
    tiff.writeUInt16BE(orientation, 18);
    return Buffer.concat([Buffer.from('Exif\0\0'), tiff]);
}

function harness(env = {}) {
    const root = mkdtempSync(join(tmpdir(), 'static-webp-test-'));
    const state = { commands: [], cwebpInputs: [], imReads: 0, activeIm: 0, maxIm: 0, activePlain: 0, maxPlain: 0, ...env };
    const tools = { cwebp: '/mock/cwebp', imagemagick: '/mock/convert', djxl: '/mock/djxl' };
    async function run(command, args) {
        state.commands.push({ command, args });
        if (command === tools.imagemagick) {
            state.imReads += 1;
            state.activeIm += 1;
            state.maxIm = Math.max(state.maxIm, state.activeIm);
            await new Promise((resolve) => setTimeout(resolve, state.imDelay ?? 2));
            try {
                for (let i = 0; i < args.length; i += 1) {
                    if (args[i] === '-write' && String(args[i + 1]).startsWith('histogram:info:')) {
                        const total = state.totalPixels ?? 1000;
                        const count = state.alphaPixels ?? 0;
                        writeFileSync(args[i + 1].slice('histogram:info:'.length), `  ${count}: (0,0,0) #000000 gray(0)\n${total - count}: (255,255,255) #FFFFFF gray(255)\n`);
                    }
                    else if (args[i] === '-write')
                        writeFileSync(args[i + 1], png());
                    else if (args[i] !== '(' && args[i] !== ')' && /-(rgba|opaque)\.png$/.test(args[i]))
                        writeFileSync(args[i], png());
                }
                return { stdout: '', stderr: '' };
            }
            finally {
                state.activeIm -= 1;
            }
        }
        if (command === tools.cwebp) {
            const output = args[args.indexOf('-o') + 1];
            const input = args.at(-1);
            state.cwebpInputs.push(input);
            writeFileSync(output, state.webpOutput ?? webp({ size: state.outputSize ?? 300 }));
            return { stdout: '', stderr: '' };
        }
        if (command === tools.djxl) {
            writeFileSync(args[1], png({ alpha: true }));
            return { stdout: '', stderr: '' };
        }
        throw new Error(`unexpected command ${command}`);
    }
    return {
        root,
        state,
        options: { tools, run, tempRoot: root },
        cleanup() { rmSync(root, { recursive: true, force: true }); },
    };
}

for (const [label, count, useAlpha] of [
    ['0%', 0, false],
    ['4.9%', 49, false],
    ['5.0%', 50, false],
    ['5.1%', 51, true],
]) {
    test(`alpha ${label} uses the strict >5% rule`, async () => {
        const h = harness({ alphaPixels: count });
        try {
            const result = await normalizeStaticImage(png({ alpha: true }), h.options);
            assert.equal(result.mediaType, 'image/webp');
            assert.equal(result.alpha, useAlpha, JSON.stringify({ count, commands: h.state.commands }));
            assert.equal(h.state.imReads, 1);
            const args = h.state.commands.find((entry) => entry.command === h.options.tools.cwebp).args;
            assert.deepEqual(args.slice(0, 8), ['-quiet', '-m', '6', '-q', '60', '-mt', '-metadata', 'none']);
            assert.equal(args.includes('-alpha_filter'), useAlpha);
            if (useAlpha) {
                assert.ok(args.includes('best'));
                assert.ok(args.includes('80'));
            }
            else {
                assert.ok(args.includes('-noalpha'));
            }
            assert.ok(!existsSync(h.state.cwebpInputs[0]));
        }
        finally {
            h.cleanup();
        }
    });
}

test('fully transparent and half-transparent pixels both count as non-opaque', async () => {
    for (const histogram of ['6: (0,0,0) #000000 gray(0)\n', '6: (128,128,128) #808080 gray(128)\n']) {
        const h = harness();
        h.options.run = async (command, args) => {
            if (command === h.options.tools.imagemagick) {
                const target = args.find((arg) => String(arg).startsWith('histogram:info:'));
                writeFileSync(target.slice('histogram:info:'.length), histogram);
                for (let i = 0; i < args.length; i += 1) {
                    if (args[i] === '-write' && !String(args[i + 1]).startsWith('histogram:info:'))
                        writeFileSync(args[i + 1], png());
                }
                return { stdout: '', stderr: '' };
            }
            const output = args[args.indexOf('-o') + 1];
            writeFileSync(output, webp({ size: 300 }));
            return { stdout: '', stderr: '' };
        };
        try {
            const result = await normalizeStaticImage(png({ alpha: true }), h.options);
            assert.equal(result.alpha, true);
        }
        finally {
            h.cleanup();
        }
    }
});

for (const [label, outputSize, adopted] of [
    ['saves 4.9%', 951, false],
    ['saves exactly 5%', 950, true],
    ['saves more than 5.1%', 948, true],
]) {
    test(`WebP recompression ${label} obeys the threshold and always strips metadata`, async () => {
        const h = harness({ outputSize });
        try {
            const source = webp({ metadata: true, size: 1000 });
            const result = await normalizeStaticImage(source, h.options);
            assert.equal(result.usedRecompression, adopted);
            if (adopted)
                assert.equal(result.buffer.length, outputSize);
            else
                assert.ok(result.buffer.length < source.length);
            assert.equal(result.sourceHash, createHash('sha256').update(source).digest('hex'));
            assert.equal(h.state.commands.filter((entry) => entry.command === h.options.tools.cwebp).length, 1);
            assert.deepEqual(inspectStaticHeader(result.buffer).metadata, []);
        }
        finally {
            h.cleanup();
        }
    });
}

test('non-WebP is converted even when output grows', async () => {
    const h = harness({ outputSize: 2000 });
    try {
        const result = await normalizeStaticImage(png(), h.options);
        assert.equal(result.buffer.length, 2000);
        assert.equal(result.sourceExt, 'png');
        assert.equal(result.ext, 'webp');
    }
    finally {
        h.cleanup();
    }
});

test('WebP EXIF orientation is applied before metadata is discarded', async () => {
    const h = harness({ outputSize: 700 });
    try {
        const oriented = webp({ size: 1000 });
        const exif = chunk('EXIF', exifOrientation(6).subarray(6));
        const body = Buffer.concat([exif, oriented.subarray(12)]);
        const head = Buffer.from(oriented.subarray(0, 12));
        head.writeUInt32LE(body.length + 4, 4);
        const source = Buffer.concat([head, body]);
        assert.equal(inspectStaticHeader(source).orientation, 6);
        const result = await normalizeStaticImage(source, h.options);
        assert.equal(result.buffer.length, 700);
        assert.equal(result.orientation, 6);
        assert.ok(h.state.commands[0].args.includes('-auto-orient'));
        const args = h.state.commands.find((entry) => entry.command === h.options.tools.cwebp).args;
        assert.ok(args.includes('-metadata'));
        assert.equal(args[args.indexOf('-metadata') + 1], 'none');
    }
    finally {
        h.cleanup();
    }
});

test('header inspection parses alpha and metadata without decoding', () => {
    const plain = inspectStaticHeader(png());
    assert.equal(plain.format, 'png');
    assert.equal(plain.alpha, false);
    assert.deepEqual(plain.metadata, []);
    assert.equal(plain.orientation, 1);
    assert.equal(plain.animated, false);
    const info = inspectStaticHeader(png({ alpha: true, metadata: true, orientation: 6 }));
    assert.equal(info.alpha, true);
    assert.equal(info.orientation, 6, JSON.stringify(info));
    assert.ok(info.metadata.includes('icc'));
    assert.ok(info.metadata.includes('exif'));
    assert.ok(info.metadata.includes('xmp'));
    const wp = inspectStaticHeader(webp({ alpha: true, metadata: true }));
    assert.equal(wp.format, 'webp');
    assert.equal(wp.alpha, true);
    assert.deepEqual(wp.metadata.sort(), ['exif', 'icc', 'xmp']);
});

test('header inspection covers all accepted capture formats and hint-only formats', () => {
    const cases = [
        ['png', png({ alpha: true, metadata: true }), ''],
        ['webp', webp({ alpha: true, metadata: true }), ''],
        ['jpg', jpeg({ metadata: true }), ''],
        ['gif', gif(), ''],
        ['bmp', bmp(), ''],
        ['svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'), ''],
        ['jxl', Buffer.concat([Buffer.from([0xff, 0x0a]), Buffer.alloc(20)]), ''],
        ['avif', Buffer.alloc(32, 0x41), 'avif'],
        ['heic', Buffer.alloc(32, 0x41), 'heic'],
        ['tiff', Buffer.alloc(32, 0x41), 'tiff'],
    ];
    for (const [format, source, hint] of cases) {
        const info = inspectStaticHeader(source, hint);
        assert.equal(info.format, format, format);
        assert.equal(info.animated, false, format);
    }
    assert.deepEqual(inspectStaticHeader(jpeg({ metadata: true })).metadata.sort(), ['exif', 'icc', 'xmp']);
    assert.equal(inspectStaticHeader(gif()).alpha, true);
    assert.equal(inspectStaticHeader(bmp()).alpha, true);
    assert.throws(() => inspectStaticHeader(Buffer.alloc(32, 0x41)), /unsupported static image format/);
});

test('normalization routes every accepted static format through the required tools', async () => {
    const cases = [
        ['jpg', jpeg(), '', ['cwebp']],
        ['gif', gif(), '', ['imagemagick', 'cwebp']],
        ['bmp', bmp(), '', ['imagemagick', 'cwebp']],
        ['svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'), '', ['imagemagick', 'cwebp']],
        ['jxl', Buffer.concat([Buffer.from([0xff, 0x0a]), Buffer.alloc(20)]), '', ['djxl', 'imagemagick', 'cwebp']],
        ['avif', Buffer.alloc(32, 0x41), 'avif', ['imagemagick', 'cwebp']],
        ['heic', Buffer.alloc(32, 0x41), 'heic', ['imagemagick', 'cwebp']],
        ['tiff', Buffer.alloc(32, 0x41), 'tiff', ['imagemagick', 'cwebp']],
    ];
    for (const [format, source, hint, expected] of cases) {
        const h = harness({ alphaPixels: 600 });
        try {
            const result = await normalizeStaticImage(source, { ...h.options, formatHint: hint });
            assert.equal(result.sourceExt, format, format);
            assert.equal(result.mediaType, 'image/webp', format);
            assert.equal(result.alpha, format !== 'jpg', format);
            const commands = h.state.commands.map((entry) => Object.entries(h.options.tools).find(([, command]) => command === entry.command)?.[0]);
            assert.deepEqual(commands, expected, format);
        }
        finally {
            h.cleanup();
        }
    }
});

test('truncated WebP chunks are rejected instead of producing a partial file', async () => {
    const h = harness();
    try {
        const source = riff([chunk('VP8X', Buffer.alloc(10)), chunk('JUNK', Buffer.from('abc'))]);
        await assert.rejects(() => stripStaticWebpMetadata(source.subarray(0, source.length - 2), h.options), /Truncated WebP chunk/);
        assert.equal(h.state.commands.length, 0);
    }
    finally {
        h.cleanup();
    }
});

test('strip-only mode rebuilds the RIFF losslessly and leaves clean WebP bytes unchanged', async () => {
    const h = harness();
    try {
        const source = webp({ metadata: true, size: 1000 });
        const result = await stripStaticWebpMetadata(source, h.options);
        assert.ok(result.buffer.length < source.length);
        assert.deepEqual(inspectStaticHeader(result.buffer).metadata, []);
        assert.equal(h.state.commands.length, 0);
        assert.equal(result.hash, createHash('sha256').update(result.buffer).digest('hex'));
        const clean = await stripStaticWebpMetadata(result.buffer, h.options);
        assert.deepEqual(clean.buffer, result.buffer);
        assert.equal(h.state.commands.length, 0);
    }
    finally {
        h.cleanup();
    }
});

test('animated WebP is not sent through static conversion', async () => {
    const anim = chunk('ANIM', Buffer.from([0, 0, 0, 0, 0, 0]));
    const anmf = Buffer.alloc(16);
    anmf.writeUIntLE(9, 6, 3);
    anmf.writeUIntLE(9, 9, 3);
    const vp8x = Buffer.alloc(10);
    vp8x[0] = 0x12;
    vp8x.writeUIntLE(9, 4, 3);
    vp8x.writeUIntLE(9, 7, 3);
    anmf[12] = 4;
    const source = riff([chunk('VP8X', vp8x), anim, chunk('ANMF', anmf), chunk('ANMF', anmf)]);
    const info = inspectStaticHeader(source);
    assert.equal(info.animated, true);
    const h = harness();
    try {
        const result = await normalizeStaticImage(source, h.options);
        assert.equal(result.skipped, true);
        assert.equal(result.animated, true);
        assert.equal(h.state.commands.length, 0);
    }
    finally {
        h.cleanup();
    }
});

test('APNG is excluded from static WebP conversion', async () => {
    const source = png({ alpha: true, animated: true });
    assert.equal(inspectStaticHeader(source).animated, true);
    const h = harness();
    try {
        const result = await normalizeStaticImage(source, h.options);
        assert.equal(result.skipped, true);
        assert.equal(result.animated, true);
        assert.equal(h.state.commands.length, 0);
    }
    finally {
        h.cleanup();
    }
});

test('missing configured tools fail explicitly instead of falling back', () => {
    assert.throws(() => assertStaticWebpTools({ tools: { cwebp: '/missing/cwebp', imagemagick: '/missing/convert' } }), /DSH_BOTQQ_CWEBP/);
});

test('Node RIFF stripping removes only metadata types present in the source', async () => {
    const h = harness();
    try {
        const body = Buffer.concat([chunk('EXIF', exifOrientation(1).subarray(6)), chunk('XMP ', Buffer.from('xmp')), webp().subarray(12)]);
        const head = Buffer.from(webp().subarray(0, 12));
        head.writeUInt32LE(body.length + 4, 4);
        const result = await stripStaticWebpMetadata(Buffer.concat([head, body]), h.options);
        assert.deepEqual(inspectStaticHeader(result.buffer).metadata, []);
        assert.equal(h.state.commands.length, 0);
    }
    finally {
        h.cleanup();
    }
});

test('tool validation is lazy: plain PNG and metadata WebP need only cwebp', () => {
    const run = async () => ({ stdout: '', stderr: '' });
    assert.deepEqual(assertStaticWebpTools({ tools: { cwebp: '/mock/cwebp' }, run }), { cwebp: '/mock/cwebp' });
    assert.deepEqual(assertStaticWebpTools({ tools: { cwebp: '/mock/cwebp' }, run, imageHeader: inspectStaticHeader(png()) }), { cwebp: '/mock/cwebp' });
    assert.deepEqual(assertStaticWebpTools({ tools: { cwebp: '/mock/cwebp' }, run, imageHeader: inspectStaticHeader(webp({ metadata: true })) }), { cwebp: '/mock/cwebp' });
    assert.throws(() => assertStaticWebpTools({ tools: { cwebp: '/mock/cwebp' }, run, imageHeader: inspectStaticHeader(png({ alpha: true })) }), /DSH_BOTQQ_IMAGEMAGICK/);
});

test('send preparation uses a buffer and only materializes a temporary path on fallback', async () => {
    const h = harness();
    try {
        const input = join(h.root, 'source.png');
        writeFileSync(input, png());
        const prepared = await prepareStaticImageSend(input, h.options);
        assert.ok(prepared.buffer);
        assert.equal(prepared.tempPath, undefined);
        assert.equal(prepared.buffer.length, 300);
        const { readdirSync } = await import('node:fs');
        assert.deepEqual(readdirSync(h.root), ['source.png']);
        prepared.cleanup();
    }
    finally {
        h.cleanup();
    }

    const fallback = harness();
    try {
        const input = join(fallback.root, 'source.png');
        writeFileSync(input, png());
        const prepared = await prepareStaticImageSend(input, fallback.options);
        assert.equal(prepared.tempPath, undefined);
        const path = prepared.localPath();
        assert.equal(path, prepared.localPath());
        assert.ok(existsSync(path));
        assert.deepEqual(readFileSync(path), prepared.buffer);
        prepared.cleanup();
        assert.equal(existsSync(path), false);
        assert.deepEqual(readdirSync(fallback.root), ['source.png']);
    }
    finally {
        fallback.cleanup();
    }
});

test('temporary files are removed after success and conversion failure', async () => {
    const success = harness();
    try {
        await normalizeStaticImage(png(), success.options);
        assert.deepEqual(success.state.commands.length > 0, true);
        const { readdirSync } = await import('node:fs');
        assert.equal(readdirSync(success.root).length, 0);
    }
    finally {
        success.cleanup();
    }
    const failure = harness();
    failure.options.run = async () => { throw new Error('mock codec failure'); };
    try {
        await assert.rejects(normalizeStaticImage(png(), failure.options), /mock codec failure/);
        const { readdirSync } = await import('node:fs');
        assert.equal(readdirSync(failure.root).length, 0);
    }
    finally {
        failure.cleanup();
    }
});

test('ImageMagick work is serial and plain conversions are bounded at two', async () => {
    const h = harness({ alphaPixels: 51, imDelay: 8 });
    try {
        await Promise.all(Array.from({ length: 6 }, () => normalizeStaticImage(png({ alpha: true }), h.options)));
        assert.equal(h.state.maxIm, 1);
        assert.equal(h.state.imReads, 6);
    }
    finally {
        h.cleanup();
    }
    const plain = harness({ imDelay: 8 });
    plain.state.webpOutput = webp({ size: 300 });
    const originalRun = plain.options.run;
    plain.options.run = async (command, args) => {
        if (command === plain.options.tools.cwebp) {
            plain.state.activePlain += 1;
            plain.state.maxPlain = Math.max(plain.state.maxPlain, plain.state.activePlain);
            await new Promise((resolve) => setTimeout(resolve, 8));
            try { return await originalRun(command, args); }
            finally { plain.state.activePlain -= 1; }
        }
        return originalRun(command, args);
    };
    try {
        await Promise.all(Array.from({ length: 5 }, () => normalizeStaticImage(png(), plain.options)));
        assert.equal(plain.state.maxPlain, 2);
    }
    finally {
        plain.cleanup();
    }
});
