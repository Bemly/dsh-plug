import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
    encodeAnimatedToHevc,
    inspectAnimatedImage,
    isTransparentYuv,
    selectFiveFrameIndices,
    spriteTileSize,
} from '../dist/features/animated-sticker.js';

function gifExtension(label, data) {
    return Buffer.from([0x21, label, data.length, ...data, 0]);
}

function gifFrame(delay, transparent = false) {
    const gce = Buffer.alloc(8);
    gce[0] = 0x21;
    gce[1] = 0xf9;
    gce[2] = 4;
    gce[3] = transparent ? 1 : 0;
    gce.writeUInt16LE(delay / 10, 4);
    const descriptor = Buffer.alloc(10);
    descriptor[0] = 0x2c;
    descriptor[5] = 2;
    descriptor[7] = 2;
    return Buffer.concat([gce, descriptor, Buffer.from([2, 2, 0x44, 0x01, 0])]);
}

function makeGif({ delays = [40, 90], transparent = true, globalTable = false } = {}) {
    const header = Buffer.alloc(13);
    header.write('GIF89a', 0, 'ascii');
    header.writeUInt16LE(4, 6);
    header.writeUInt16LE(3, 8);
    header[10] = globalTable ? 0x80 | 0x07 : 0;
    return Buffer.concat([
        header,
        ...(globalTable ? [Buffer.alloc(256 * 3, 0x55)] : []),
        gifExtension(0xff, Buffer.from('NETSCAPE2.0')),
        ...delays.map((delay, index) => gifFrame(delay, transparent && index === 0)),
        Buffer.from([0x3b]),
    ]);
}

function pngChunk(type, data) {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'ascii');
    return Buffer.concat([head, data, Buffer.alloc(4)]);
}

function apngFrameControl(delay) {
    const data = Buffer.alloc(26);
    data.writeUInt32BE(4, 4);
    data.writeUInt32BE(3, 8);
    data.writeUInt16BE(delay, 20);
    data.writeUInt16BE(1000, 22);
    return pngChunk('fcTL', data);
}

function makeApng({ delays = [40, 90], poster = false } = {}) {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(4, 0);
    ihdr.writeUInt32BE(3, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const actl = Buffer.alloc(8);
    actl.writeUInt32BE(delays.length, 0);
    const chunks = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr), pngChunk('acTL', actl)];
    if (!poster)
        chunks.push(apngFrameControl(delays[0]));
    chunks.push(pngChunk('IDAT', Buffer.from([0])));
    for (let i = poster ? 0 : 1; i < delays.length; i += 1) {
        const fdat = Buffer.alloc(4);
        chunks.push(apngFrameControl(delays[i]), pngChunk('fdAT', fdat));
    }
    chunks.push(pngChunk('IEND', Buffer.alloc(0)));
    return Buffer.concat(chunks);
}

function webpChunk(type, data) {
    const header = Buffer.alloc(8);
    header.write(type, 0, 'ascii');
    header.writeUInt32LE(data.length, 4);
    return Buffer.concat([header, data, ...(data.length & 1 ? [Buffer.from([0])] : [])]);
}

function makeWebp(chunks) {
    const body = Buffer.concat(chunks);
    const header = Buffer.alloc(12);
    header.write('RIFF', 0, 'ascii');
    header.writeUInt32LE(body.length + 4, 4);
    header.write('WEBP', 8, 'ascii');
    return Buffer.concat([header, body]);
}

function vp8x(width, height, flags) {
    const data = Buffer.alloc(10);
    data[0] = flags;
    const bits = Buffer.alloc(3);
    bits[0] = (width - 1) & 255;
    bits[1] = ((width - 1) >>> 8) & 255;
    bits[2] = ((width - 1) >>> 16) & 255;
    bits.copy(data, 4);
    bits[0] = (height - 1) & 255;
    bits[1] = ((height - 1) >>> 8) & 255;
    bits[2] = ((height - 1) >>> 16) & 255;
    bits.copy(data, 7);
    return webpChunk('VP8X', data);
}

function anmf(duration, alpha = false) {
    const data = Buffer.alloc(16);
    data.writeUIntLE(63, 6, 3);
    data.writeUIntLE(31, 9, 3);
    data[12] = duration & 255;
    data[13] = (duration >>> 8) & 255;
    data[14] = (duration >>> 16) & 255;
    data[15] = alpha ? 1 : 0;
    return webpChunk('ANMF', data);
}

function vp8l(width, height, alpha = false) {
    const data = Buffer.alloc(5);
    data[0] = 0x2f;
    data.writeUInt32LE((width - 1) | ((height - 1) << 14) | (alpha ? 1 << 28 : 0), 1);
    return webpChunk('VP8L', data);
}

function vp8(width, height) {
    const data = Buffer.alloc(10);
    data.set([0x9d, 0x01, 0x2a], 3);
    data.writeUInt16LE(width & 0x3fff, 6);
    data.writeUInt16LE(height & 0x3fff, 8);
    return webpChunk('VP8 ', data);
}

test('inspects GIF frames, centisecond delays, dimensions and transparency without decoding', () => {
    const info = inspectAnimatedImage(new Uint8Array(makeGif({ delays: [40, 90], globalTable: true })));
    assert.equal(info.animated, true);
    assert.equal(info.frames, 2);
    assert.deepEqual(info.delays, [40, 90]);
    assert.equal(info.width, 4);
    assert.equal(info.height, 3);
    assert.equal(info.transparent, true);
    assert.equal(info.duration, 130);
    assert.equal(info.fps, 2000 / 130);
});

test('keeps absent GIF GCE delays at zero and does not invent transparency', () => {
    const frame = gifFrame(40).subarray(8);
    const header = makeGif({ delays: [] }).subarray(0, 13);
    const info = inspectAnimatedImage(Buffer.concat([header, frame, Buffer.from([0x3b])]));
    assert.equal(info.animated, false);
    assert.equal(info.frames, 1);
    assert.deepEqual(info.delays, [0]);
    assert.equal(info.transparent, false);
    assert.equal(info.duration, undefined);
});

test('inspects APNG frames and rational delays without decoding', () => {
    for (const poster of [false, true]) {
        const info = inspectAnimatedImage(makeApng({ delays: [40, 110, 250], poster }));
        assert.equal(info.animated, true);
        assert.equal(info.frames, 3);
        assert.deepEqual(info.delays, [40, 110, 250]);
        assert.equal(info.width, 4);
        assert.equal(info.height, 3);
        assert.equal(info.transparent, true);
        assert.equal(info.duration, 400);
        assert.equal(info.fps, 7.5);
    }
});

test('keeps ordinary PNG static and rejects truncated APNG chunks', () => {
    const apng = makeApng();
    const staticPng = Buffer.concat([apng.subarray(0, 8), apng.subarray(8, 33), pngChunk('IDAT', Buffer.from([0])), pngChunk('IEND', Buffer.alloc(0))]);
    assert.equal(inspectAnimatedImage(staticPng).animated, false);
    assert.equal(inspectAnimatedImage(staticPng).frames, 1);
    assert.throws(() => inspectAnimatedImage(apng.subarray(0, -2)), /Truncated PNG chunk|Missing PNG trailer/);
});

test('rejects truncated GIF and WebP containers', () => {
    assert.throws(() => inspectAnimatedImage(makeGif().subarray(0, -3)), /Truncated|Missing/);
    assert.throws(() => inspectAnimatedImage(makeWebp([vp8x(64, 32, 2)]).subarray(0, -1)), /Truncated/);
});

test('inspects animated WebP VP8X and ANMF metadata', () => {
    const chunks = [vp8x(321, 201, 0x12), webpChunk('ANIM', Buffer.from([0, 0, 0, 0, 0, 0])),
        anmf(40), anmf(110, true), anmf(250)];
    const info = inspectAnimatedImage(makeWebp(chunks));
    assert.equal(info.animated, true);
    assert.equal(info.frames, 3);
    assert.deepEqual(info.delays, [40, 110, 250]);
    assert.equal(info.width, 321);
    assert.equal(info.height, 201);
    assert.equal(info.transparent, true);
    assert.equal(info.duration, 400);
    assert.equal(info.fps, 7.5);
});

test('inspects VP8X alpha independently of ANMF alpha flags', () => {
    const info = inspectAnimatedImage(makeWebp([vp8x(64, 32, 0x12), anmf(80), anmf(80)]));
    assert.equal(info.frames, 2);
    assert.equal(info.transparent, true);
});

test('inspects static lossy and lossless WebP dimensions and alpha', () => {
    const lossy = inspectAnimatedImage(makeWebp([vp8(640, 480)]));
    assert.equal(lossy.animated, false);
    assert.equal(lossy.frames, 1);
    assert.equal(lossy.width, 640);
    assert.equal(lossy.height, 480);
    const lossless = inspectAnimatedImage(makeWebp([vp8x(300, 200, 0x10), vp8l(300, 200, true)]));
    assert.equal(lossless.frames, 1);
    assert.equal(lossless.width, 300);
    assert.equal(lossless.height, 200);
    assert.equal(lossless.transparent, true);
});

test('ignores unknown container formats instead of decoding them', () => {
    assert.deepEqual(inspectAnimatedImage(Buffer.from('not an animation')), { animated: false, frames: 0, delays: [] });
});

test('selects first, quarter, half, three-quarter and last frames', () => {
    assert.deepEqual(selectFiveFrameIndices(10), [0, 2, 5, 7, 9]);
    assert.deepEqual(selectFiveFrameIndices(101), [0, 25, 50, 75, 100]);
    assert.deepEqual(selectFiveFrameIndices(6), [0, 1, 3, 4, 5]);
    assert.deepEqual(selectFiveFrameIndices(2), [0, 1]);
    assert.deepEqual(selectFiveFrameIndices(1), [0]);
    assert.deepEqual(selectFiveFrameIndices(0), []);
});

test('sprite tiles preserve aspect ratio without white padding or upscaling', () => {
    assert.deepEqual(spriteTileSize({ width: 1280, height: 720 }), { width: 256, height: 144 });
    assert.deepEqual(spriteTileSize({ width: 1254, height: 1254 }), { width: 256, height: 256 });
    assert.deepEqual(spriteTileSize({ width: 64, height: 36 }), { width: 64, height: 36 });
});

test('uses the exact white-background transparency thresholds', () => {
    assert.equal(isTransparentYuv(245, 128, 128), true);
    assert.equal(isTransparentYuv(255, 125, 131), true);
    assert.equal(isTransparentYuv(244, 128, 128), false);
    assert.equal(isTransparentYuv(245, 124, 128), false);
    assert.equal(isTransparentYuv(245, 128, 132), false);
    assert.equal(isTransparentYuv(235, 128, 128), false);
});

test('uses one ffmpeg call with bounded HEVC and in-memory sprite outputs', () => {
    const source = readFileSync(new URL('../dist/features/animated-sticker.js', import.meta.url), 'utf8');
    const encode = source.slice(source.indexOf('export async function encodeAnimatedToHevc'), source.indexOf('async function acquireDecoder'));
    assert.equal((encode.match(/spawn\('ffmpeg'/g) ?? []).length, 1);
    assert.doesNotMatch(source, /ffprobe/);
    assert.match(source, /alphaextract,split=3/);
    assert.match(source, /scale=iw\/2:ih\/2/);
    assert.match(source, /mergeplanes=map0s=0:map1s=1:map2s=2:map0p=0:map1p=0:map2p=0:format=yuv420p/);
    assert.match(source, /maskedmerge=planes=7,format=nv12,hwupload/);
    assert.match(source, /lutyuv=y=255:u=128:v=128/);
    assert.match(encode, /'hevc_vaapi', '-rc_mode', 'CQP', '-qp', '28'/);
    assert.match(encode, /hevc_metadata=colour_primaries=1:transfer_characteristics=13:matrix_coefficients=1/);
    assert.match(encode, /'-frames:v', String\(animation\.frames\)/);
    assert.match(source, /tile=3x2:padding=0:margin=0:color=white/);
    assert.doesNotMatch(source, /tile=3x2:padding=4:margin=4/);
    assert.doesNotMatch(source, /width: 784, height: 524/);
    assert.match(encode, /'pipe:1'/);
    assert.match(encode, /rename\(tmpPath, outputPath\)/);
});

test('keeps GIF output in memory and sprite rendering off ffmpeg', () => {
    const source = readFileSync(new URL('../dist/features/animated-sticker.js', import.meta.url), 'utf8');
    const decode = source.slice(source.indexOf('export async function decodeHevcToGifBuffer'), source.indexOf('export async function renderSpriteFromHevcBuffer'));
    const render = source.slice(source.indexOf('export async function renderSpriteFromHevcBuffer'));
    assert.doesNotMatch(decode, /writeFile|createWriteStream|spawn|execFile|ffmpeg|\.gif['"`]/i);
    assert.doesNotMatch(render, /writeFile|createWriteStream|spawn|execFile|ffmpeg/i);
    assert.match(decode, /Buffer\.from\(gif\.bytesView\(\)\)/);
    assert.match(decode, /transparentIndex:\s*0/);
    assert.match(source, /frame\.duration\s*\/\s*1000/);
});

test('QQ sender passes the generated GIF as a buffer and never enables sticker cleanup', () => {
    const bootstrap = readFileSync(new URL('../dist/gateway/bootstrap.js', import.meta.url), 'utf8');
    assert.match(bootstrap, /gifBuffer\s*\?\s*\{\s*buffer:\s*gifBuffer\s*\}/);
    assert.doesNotMatch(bootstrap, /cleanupCandidates|cleanupTrash|cleanupBroken|purgeTrashed/);
});

test('bootstrap sends canonical WebP directly and normalized static images as buffers', () => {
    const bootstrap = readFileSync(new URL('../dist/gateway/bootstrap.js', import.meta.url), 'utf8');
    const settings = readFileSync(new URL('../settings-host.js', import.meta.url), 'utf8');
    const normalizer = readFileSync(new URL('../dist/features/static-sticker-webp.js', import.meta.url), 'utf8');
    assert.match(bootstrap, /mediaType === 'image\/webp' \? 'aggregate\.webp'/);
    assert.match(bootstrap, /extname\(source\.localPath\)\.toLowerCase\(\) !== '\.webp'/);
    assert.match(bootstrap, /staticSend\?\.buffer\s*\?\s*\{\s*buffer:\s*staticSend\.buffer\s*\}/);
    assert.match(bootstrap, /finally\s*\{\s*staticSend\?\.cleanup\(\);/);
    assert.match(normalizer, /`\$\{normalized\.hash\}\.webp`/);
    assert.doesNotMatch(bootstrap, /normalizeStaticImage\(source\.localPath\)/);
    assert.doesNotMatch(bootstrap, /name: 'aggregate\.jpg'/);
    assert.match(settings, /webp: 'image\/webp'/);
});

async function withFakeFfmpeg({ failHardware }, run) {
    const dir = mkdtempSync(join(tmpdir(), 'animated-sticker-ffmpeg-'));
    const log = join(dir, 'calls.log');
    const script = join(dir, 'ffmpeg');
    const gate = failHardware
        ? 'for a in "$@"; do if [ "$a" = "-vaapi_device" ]; then echo "No VA display found for device." >&2; exit 1; fi; done\n'
        : '';
    writeFileSync(script, [
        '#!/bin/sh',
        'echo "$@" >> "$FFMPEG_CALLS"',
        gate.trimEnd(),
        'prev=""',
        'out=""',
        'for a in "$@"; do',
        '  if [ "$prev" = "mp4" ]; then out="$a"; fi',
        '  prev="$a"',
        'done',
        '[ -n "$out" ] && printf "M4V" > "$out"',
        "printf 'RIFF\\004\\000\\000\\000WEBP'",
        '',
    ].filter(Boolean).join('\n'));
    chmodSync(script, 0o755);
    const prevPath = process.env.PATH;
    const prevCalls = process.env.FFMPEG_CALLS;
    process.env.PATH = `${dir}:${prevPath ?? ''}`;
    process.env.FFMPEG_CALLS = log;
    try {
        await run({ dir, log });
    }
    finally {
        if (prevPath === undefined)
            delete process.env.PATH;
        else
            process.env.PATH = prevPath;
        if (prevCalls === undefined)
            delete process.env.FFMPEG_CALLS;
        else
            process.env.FFMPEG_CALLS = prevCalls;
        rmSync(dir, { recursive: true, force: true });
    }
}

const probeAnimation = (frames) => ({ animated: true, frames, delays: Array(frames).fill(80), width: 64, height: 64 });
const callsOf = (log) => readFileSync(log, 'utf8').trim().split('\n');

test('falls back to software libx265 when the VAAPI device is not accessible', async () => {
    await withFakeFfmpeg({ failHardware: false }, async ({ dir, log }) => {
        const out = join(dir, 'sticker.m4v');
        const result = await encodeAnimatedToHevc({
            inputPath: join(dir, 'input.gif'),
            outputPath: out,
            animation: probeAnimation(10),
            vaapiDevice: join(dir, 'missing-renderD128'),
        });
        assert.equal(result.sprite.length, 12);
        assert.equal(existsSync(out), true);
        const calls = callsOf(log);
        assert.equal(calls.length, 1);
        assert.doesNotMatch(calls[0], /-vaapi_device|hevc_vaapi/);
        assert.match(calls[0], /libx265/);
        assert.match(calls[0], /-frames:v 10/);
    });
});

test('retries with software libx265 when VAAPI encoding fails', async () => {
    await withFakeFfmpeg({ failHardware: true }, async ({ dir, log }) => {
        const device = join(dir, 'renderD128');
        writeFileSync(device, '');
        const out = join(dir, 'sticker.m4v');
        const result = await encodeAnimatedToHevc({
            inputPath: join(dir, 'input.gif'),
            outputPath: out,
            animation: probeAnimation(6),
            vaapiDevice: device,
        });
        assert.equal(result.sprite.length, 12);
        assert.equal(existsSync(out), true);
        const calls = callsOf(log);
        assert.equal(calls.length, 2);
        assert.match(calls[0], /-vaapi_device/);
        assert.match(calls[0], /hevc_vaapi/);
        assert.doesNotMatch(calls[0], /libx265/);
        assert.match(calls[1], /libx265/);
        assert.doesNotMatch(calls[1], /-vaapi_device|hevc_vaapi/);
    });
});

test('uses VAAPI alone when the device is accessible and encoding succeeds', async () => {
    await withFakeFfmpeg({ failHardware: false }, async ({ dir, log }) => {
        const device = join(dir, 'renderD128');
        writeFileSync(device, '');
        const out = join(dir, 'sticker.m4v');
        await encodeAnimatedToHevc({
            inputPath: join(dir, 'input.gif'),
            outputPath: out,
            animation: probeAnimation(4),
            vaapiDevice: device,
        });
        const calls = callsOf(log);
        assert.equal(calls.length, 1);
        assert.match(calls[0], /-vaapi_device/);
        assert.match(calls[0], /hevc_vaapi/);
        assert.doesNotMatch(calls[0], /libx265/);
    });
});
