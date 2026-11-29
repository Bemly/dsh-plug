import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { Jimp } from 'jimp';
import { inspectStaticHeader } from '../dist/features/static-sticker-webp.js';

const script = new URL('../scripts/migrate-sticker-webp.mjs', import.meta.url).pathname;
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const shard = (hash, ext) => join('emojis', hash.slice(0, 2), hash.slice(2, 4), `${hash}.${ext}`);

function chunk(type, data) {
    const head = Buffer.alloc(8);
    head.write(type, 0, 'ascii');
    head.writeUInt32LE(data.length, 4);
    return Buffer.concat([head, data, ...(data.length & 1 ? [Buffer.from([0])] : [])]);
}

function webp({ width = 10, height = 10, metadata = [], size = 1000, alpha = false } = {}) {
    const vp8x = Buffer.alloc(10);
    vp8x[0] = alpha ? 0x10 : 0;
    vp8x.writeUIntLE(width - 1, 4, 3);
    vp8x.writeUIntLE(height - 1, 7, 3);
    const vp8 = Buffer.alloc(10);
    vp8.set([0x9d, 1, 0x2a], 3);
    vp8.writeUInt16LE(width, 6);
    vp8.writeUInt16LE(height, 8);
    const chunks = [chunk('VP8X', vp8x), chunk('VP8 ', vp8)];
    for (const type of metadata) {
        const data = type === 'EXIF' ? Buffer.from('Exif\0\0MM\0*') : Buffer.from(type.trim());
        chunks.push(chunk(type, data));
    }
    let out = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), ...chunks]);
    if (out.length < size) {
        const padding = size - out.length;
        out = Buffer.concat([out, ...(padding >= 8 ? [chunk('JUNK', Buffer.alloc(padding - 8))] : [Buffer.alloc(padding)])]);
    }
    out.writeUInt32LE(out.length - 8, 4);
    return out;
}

function pngChunk(type, data) {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'ascii');
    return Buffer.concat([head, data, Buffer.alloc(4)]);
}

function png(width = 10, height = 10, alpha = false) {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = alpha ? 6 : 2;
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr), pngChunk('IDAT', Buffer.from([0])), pngChunk('IEND', Buffer.alloc(0))]);
}

function geometry(buf) {
    if (buf.subarray(1, 4).toString('ascii') === 'PNG')
        return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), alpha: buf[25] === 6 };
    if (buf.toString('ascii', 0, 4) === 'RIFF') {
        let at = 12;
        while (at + 8 <= buf.length) {
            const type = buf.toString('ascii', at, at + 4);
            const length = buf.readUInt32LE(at + 4);
            if (type === 'VP8 ') return { width: buf.readUInt16LE(at + 14), height: buf.readUInt16LE(at + 16), alpha: false };
            at += 8 + length + (length & 1);
        }
    }
    throw new Error('bad mock image');
}

const fakeTool = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
const tool = basename(process.argv[1]);
const args = process.argv.slice(2);
if (process.env.FAKE_TOOL_LOG) appendFileSync(process.env.FAKE_TOOL_LOG, JSON.stringify({ tool, args }) + '\\n');
function chunk(type, data) { const h = Buffer.alloc(8); h.write(type); h.writeUInt32LE(data.length, 4); return Buffer.concat([h, data, ...(data.length & 1 ? [Buffer.from([0])] : [])]); }
function info(buf) {
  if (buf.subarray(1,4).toString() === 'PNG') return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), alpha: buf[25] === 6 };
  let at = 12; while (at + 8 <= buf.length) { const type = buf.toString('ascii',at,at+4), n = buf.readUInt32LE(at+4); if (type === 'VP8 ') return { width: buf.readUInt16LE(at+14), height: buf.readUInt16LE(at+16), alpha: false }; at += 8+n+(n&1); }
  throw new Error('bad image');
}
function makeWebp(w,h,size) { const x=Buffer.alloc(10); x.writeUIntLE(w-1,4,3); x.writeUIntLE(h-1,7,3); const v=Buffer.alloc(10); v.set([0x9d,1,0x2a],3); v.writeUInt16LE(w,6); v.writeUInt16LE(h,8); let out=Buffer.concat([Buffer.from('RIFF'),Buffer.alloc(4),Buffer.from('WEBP'),chunk('VP8X',x),chunk('VP8 ',v)]); const pad=size-out.length; if(pad>8) out=Buffer.concat([out,chunk('JUNK',Buffer.alloc(pad-8))]); out.writeUInt32LE(out.length-8,4); return out; }
function makePng(w,h,alpha) { const ih=Buffer.alloc(13); ih.writeUInt32BE(w,0); ih.writeUInt32BE(h,4); ih[8]=8; ih[9]=alpha?6:2; const crc=Buffer.alloc(4); function pc(t,d){const h=Buffer.alloc(8);h.writeUInt32BE(d.length);h.write(t,4);return Buffer.concat([h,d,crc]);} return Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]),pc('IHDR',ih),pc('IDAT',Buffer.from([0])),pc('IEND',Buffer.alloc(0))]); }
if (tool === 'identify') { const i=info(readFileSync(args.at(-1))); console.log('1\\t'+(i.alpha?'false':'true')+'\\t'+i.width+'x'+i.height); }
else if (tool === 'cwebp') { if(process.env.FAKE_FAIL_CWEBP) process.exit(9); const input=readFileSync(args.at(-1)), i=info(input); writeFileSync(args[args.indexOf('-o')+1],makeWebp(i.width,i.height,Number(process.env.FAKE_WEBP_BYTES||300))); }
else if (tool === 'convert' || tool === 'magick') { const source=args[0].replace(/\\[0\\]$/,''), i=info(readFileSync(source)); const oriented=args.includes('-auto-orient') && process.env.FAKE_ORIENTED==='1'; const w=oriented?i.height:i.width,h=oriented?i.width:i.height; const outputs=[]; for(let j=0;j<args.length;j++) if(args[j]==='-write')outputs.push(args[j+1]); for(const out of outputs){if(out.startsWith('histogram:info:')){const total=w*h,count=args.includes('extract')&&i.alpha?Math.floor(total/10):0;writeFileSync(out.slice('histogram:info:'.length),count+': (0,0,0) #000000 gray(0)\\n'+(total-count)+': (255,255,255) #FFFFFF gray(255)\\n');}else writeFileSync(out,makePng(w,h,args.includes('extract')&&i.alpha));} }
else process.exit(2);
`;

async function fixture(t, { items, webpBytes = 300, env = {} } = {}) {
    const root = await mkdtemp(join(tmpdir(), 'sticker-webp-migrate-'));
    const dataDir = join(root, 'stickers');
    const workDir = join(root, 'work');
    const toolsDir = join(root, 'tools');
    await mkdir(join(dataDir, 'emojis'), { recursive: true });
    await mkdir(toolsDir, { recursive: true });
    for (const name of ['cwebp', 'identify', 'convert']) {
        const path = join(toolsDir, name);
        await writeFile(path, fakeTool);
        await chmod(path, 0o755);
    }
    const records = [];
    for (const [i, input] of (items ?? [{ buffer: png(), ext: 'png' }]).entries()) {
        const buffer = input.buffer;
        const hash = sha(buffer);
        const storagePath = shard(hash, input.ext);
        await mkdir(dirname(join(dataDir, storagePath)), { recursive: true });
        await writeFile(join(dataDir, storagePath), buffer);
        records.push({
            id: `item-${i}`, layer: 'candidate', tags: ['keep'], desc: 'description', useCount: 7,
            dhash: 'abcdef0123456789', sourceUrl: 'https://example.test/sticker', sourceGroup: 'group',
            msgText: 'text', needsDescribe: false, ext: input.ext, mediaKind: 'image', size: buffer.length,
            hash, hashAlgo: 'sha256', storageHash: hash, storagePath,
        });
    }
    await writeFile(join(dataDir, 'index.json'), JSON.stringify({ version: 2, items: records }, null, 2));
    const log = join(root, 'tools.jsonl');
    const args = ['--data-dir', dataDir, '--work-dir', workDir, '--cwebp', join(toolsDir, 'cwebp'),
        '--identify', join(toolsDir, 'identify'), '--imagemagick', join(toolsDir, 'convert')];
    const run = (extra = [], extraEnv = {}) => spawnSync(process.execPath, [script, ...args, ...extra], {
        encoding: 'utf8', env: { ...process.env, FAKE_TOOL_LOG: log, FAKE_WEBP_BYTES: String(webpBytes), ...env, ...extraEnv },
    });
    t.after(async () => rm(root, { recursive: true, force: true }));
    return { root, dataDir, workDir, records, log, run };
}

async function indexOf(f) {
    return JSON.parse(await readFile(join(f.dataDir, 'index.json'), 'utf8'));
}

async function calls(f) {
    try { return (await readFile(f.log, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse); }
    catch (err) { if (err.code === 'ENOENT') return []; throw err; }
}

test('ordinary mode converts non-WebP unconditionally and atomically preserves sticker metadata', async (t) => {
    const f = await fixture(t, { webpBytes: 2000 });
    const before = await readFile(join(f.dataDir, 'index.json'), 'utf8');
    const dry = f.run(['--dry-run']);
    assert.equal(dry.status, 0, dry.stderr);
    const dryReport = JSON.parse(dry.stdout);
    assert.equal(dryReport.items[0].status, 'converted');
    assert.equal(await readFile(join(f.dataDir, 'index.json'), 'utf8'), before);
    assert.equal((await calls(f)).some((call) => call.tool === 'webpmux'), false);

    const applied = f.run(['--apply']);
    assert.equal(applied.status, 0, applied.stderr);
    const report = JSON.parse(applied.stdout);
    const index = await indexOf(f);
    const item = index.items[0];
    assert.equal(report.items[0].status, 'converted');
    assert.equal(item.ext, 'webp');
    assert.equal(item.hash, sha(await readFile(join(f.dataDir, item.storagePath))));
    for (const key of ['tags', 'desc', 'useCount', 'layer', 'sourceUrl', 'dhash', 'sourceGroup', 'msgText', 'needsDescribe'])
        assert.deepEqual(item[key], f.records[0][key]);
    assert.equal(item.sourceHash, f.records[0].hash);
    assert.equal(item.sourceExt, 'png');
    assert.ok(item.sourceHashAliases.includes(f.records[0].hash));
    assert.equal(report.deletedOld, 1);
    await assert.rejects(stat(join(f.dataDir, f.records[0].storagePath)), { code: 'ENOENT' });
    assert.equal(inspectStaticHeader(await readFile(join(f.dataDir, item.storagePath))).metadata.length, 0);
});

test('ordinary WebP mode strips each metadata type before applying the 95 percent recompression threshold', async (t) => {
    const source = webp({ metadata: ['ICCP', 'EXIF', 'XMP '] });
    const f = await fixture(t, { items: [{ buffer: source, ext: 'webp' }], webpBytes: 970 });
    const result = f.run(['--apply', '--limit', '1']);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.items[0].status, 'changed');
    assert.equal(report.items[0].usedRecompression, false);
    assert.equal((await calls(f)).some((call) => call.tool === 'webpmux'), false);
    const item = (await indexOf(f)).items[0];
    const output = await readFile(join(f.dataDir, item.storagePath));
    assert.deepEqual(inspectStaticHeader(output).metadata, []);
    assert.ok(output.length < source.length);
});

test('metadata-only mode losslessly strips clean-orientation WebP without cwebp', async (t) => {
    const source = webp({ metadata: ['ICCP', 'EXIF', 'XMP '], size: 1000 });
    const f = await fixture(t, { items: [{ buffer: source, ext: 'webp' }] });
    const args = f.run(['--apply', '--strip-metadata-only']);
    assert.equal(args.status, 0, args.stderr);
    const report = JSON.parse(args.stdout);
    assert.equal(report.stripMetadataOnly, true);
    assert.equal(report.changed, 1);
    assert.equal(report.items[0].status, 'changed');
    assert.equal(report.items[0].usedRecompression, false);
    assert.equal((await calls(f)).some((call) => call.tool === 'cwebp'), false);
    const item = (await indexOf(f)).items[0];
    assert.equal(item.sourceExt, 'webp');
    assert.ok(item.sourceHashAliases.includes(sha(source)));
    assert.deepEqual(inspectStaticHeader(await readFile(join(f.dataDir, item.storagePath))).metadata, []);
});

test('metadata-only mode leaves already clean WebP skipped and untouched', async (t) => {
    const source = webp();
    const f = await fixture(t, { items: [{ buffer: source, ext: 'webp' }] });
    const result = f.run(['--apply', '--strip-metadata-only']);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.items[0].status, 'skipped');
    assert.equal(report.items[0].reason, 'metadata-clean');
    assert.equal((await indexOf(f)).items[0].storagePath, f.records[0].storagePath);
    assert.deepEqual(await readFile(join(f.dataDir, f.records[0].storagePath)), source);
    assert.deepEqual(await calls(f), []);
});

test('oriented WebP uses auto-orient and cwebp rather than webpmux', async (t) => {
    const tiff = Buffer.alloc(22);
    tiff.write('MM', 0, 'ascii');
    tiff.writeUInt16BE(42, 2);
    tiff.writeUInt32BE(8, 4);
    tiff.writeUInt16BE(1, 8);
    tiff.writeUInt16BE(0x112, 10);
    tiff.writeUInt16BE(3, 12);
    tiff.writeUInt32LE(1, 14);
    tiff.writeUInt16BE(6, 18);
    const base = webp({ width: 20, height: 10 });
    const body = Buffer.concat([chunk('EXIF', tiff), base.subarray(12)]);
    const source = Buffer.concat([base.subarray(0, 12), body]);
    source.writeUInt32LE(source.length - 8, 4);
    assert.equal(inspectStaticHeader(source).orientation, 6);
    const f = await fixture(t, { items: [{ buffer: source, ext: 'webp' }], env: { FAKE_ORIENTED: '1' } });
    const result = f.run(['--apply', '--strip-metadata-only']);
    assert.equal(result.status, 0, result.stderr);
    const used = await calls(f);
    assert.equal(used.some((call) => call.tool === 'webpmux'), false);
    assert.equal(used.some((call) => call.tool === 'convert' && call.args.includes('-auto-orient')), true);
    assert.equal(used.some((call) => call.tool === 'cwebp'), true);
    const item = (await indexOf(f)).items[0];
    const output = await readFile(join(f.dataDir, item.storagePath));
    assert.equal(geometry(output).width, 10);
    assert.equal(geometry(output).height, 20);
});

test('conversion failure emits JSON and never switches the index', async (t) => {
    const f = await fixture(t, { env: { FAKE_FAIL_CWEBP: '1' } });
    const before = await readFile(join(f.dataDir, 'index.json'), 'utf8');
    const result = f.run(['--apply']);
    assert.notEqual(result.status, 0);
    const report = JSON.parse(result.stdout);
    assert.equal(report.errors.length, 1);
    assert.equal(await readFile(join(f.dataDir, 'index.json'), 'utf8'), before);
    assert.deepEqual((await readdir(join(f.dataDir, 'emojis'))).sort(), [f.records[0].hash.slice(0, 2)]);
});

test('migration can be imported and --limit selects only the requested candidates', async (t) => {
    const f = await fixture(t, { items: [{ buffer: png(), ext: 'png' }, { buffer: png(12, 12), ext: 'png' }] });
    const result = f.run(['--apply', '--limit', '1']);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.selected, 1);
    assert.equal(report.converted, 1);
    const index = await indexOf(f);
    assert.equal(index.items[0].ext, 'webp');
    assert.equal(index.items[1].ext, 'png');
});
