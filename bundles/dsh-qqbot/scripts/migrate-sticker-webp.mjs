import { createHash } from 'node:crypto';
import { constants as fsConstants, chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { inspectStaticHeader, normalizeStaticImage, stripStaticWebpMetadata } from '../dist/features/static-sticker-webp.js';

function parseArgs(argv) {
    const opts = {
        apply: false,
        stripMetadataOnly: false,
        nonWebpOnly: false,
        skipUnsupported: false,
        limit: 0,
        dataDir: '',
        cwebp: 'cwebp',
        identify: 'identify',
        imagemagick: 'convert',
        djxl: 'djxl',
        workDir: '',
    };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        const value = () => String(argv[++i] || '');
        if (arg === '--apply') opts.apply = true;
        else if (arg === '--strip-metadata-only') opts.stripMetadataOnly = true;
        else if (arg === '--non-webp-only') opts.nonWebpOnly = true;
        else if (arg === '--skip-unsupported') opts.skipUnsupported = true;
        else if (arg === '--dry-run') opts.apply = false;
        else if (arg === '--limit') opts.limit = Math.max(0, Number(value()) || 0);
        else if (arg === '--data-dir') opts.dataDir = value();
        else if (arg === '--cwebp') opts.cwebp = value();
        else if (arg === '--identify') opts.identify = value();
        else if (arg === '--imagemagick') opts.imagemagick = value();
        else if (arg === '--djxl') opts.djxl = value();
        else if (arg === '--work-dir') opts.workDir = value();
        else throw new Error(`unknown option: ${arg}`);
    }
    return opts;
}

function sha256(buf) {
    return createHash('sha256').update(buf).digest('hex');
}

function shardedRelPath(hash, ext) {
    return join('emojis', hash.slice(0, 2), hash.slice(2, 4), `${hash}.${ext}`);
}

function run(command, args) {
    const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (result.error) throw result.error;
    if (result.status !== 0) {
        const output = (result.stderr || result.stdout || '').trim();
        throw new Error(`${command} exited ${result.status}: ${output || 'no output'}`);
    }
    return result;
}

function imageInfo(identify, file) {
    const result = spawnSync(identify, ['-format', '%n\t%[opaque]\t%wx%h', file], {
        encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    if (result.status !== 0)
        throw new Error(`${identify} exited ${result.status}: ${(result.stderr || '').trim() || 'no output'}`);
    const first = result.stdout.split(/\r?\n/).find(Boolean) || '';
    const [frames, opaque, geometry] = first.split('\t');
    const match = /^(\d+)x(\d+)$/.exec(geometry || '');
    if (!match) throw new Error(`cannot parse image info for ${file}: ${first || 'no output'}`);
    return { frames: Number(frames), opaque: opaque === 'true', width: Number(match[1]), height: Number(match[2]) };
}

async function ensureCopy(src, dest) {
    await mkdir(dirname(dest), { recursive: true });
    try {
        await copyFile(src, dest, fsConstants.COPYFILE_EXCL);
        return false;
    }
    catch (err) {
        if (err?.code !== 'EEXIST') throw err;
    }
    const [srcBuf, dstBuf] = await Promise.all([readFile(src), readFile(dest)]);
    if (!srcBuf.equals(dstBuf)) throw new Error(`destination exists with different content: ${dest}`);
    return true;
}

async function unlinkIfExists(file) {
    try {
        await unlink(file);
        return true;
    }
    catch (err) {
        if (err?.code === 'ENOENT') return false;
        throw err;
    }
}

async function writeIndexAtomic(indexPath, data) {
    const mode = (await stat(indexPath)).mode;
    const tmp = `${indexPath}.tmp-${process.pid}-${Date.now()}`;
    try {
        await writeFile(tmp, JSON.stringify(data, null, 2), { mode });
        await rename(tmp, indexPath);
    }
    finally {
        await unlinkIfExists(tmp);
    }
}

function sourceFields(original, oldHash, header) {
    const sourceHash = original.sourceHash ?? oldHash;
    return {
        sourceHash,
        sourceExt: original.sourceExt ?? original.ext ?? header.format,
        sourceHashAliases: [...new Set([...(original.sourceHashAliases ?? []), sourceHash, oldHash])],
    };
}

const PRESERVED_FIELDS = ['tags', 'desc', 'useCount', 'layer', 'sourceUrl', 'dhash', 'sourceGroup', 'msgText', 'needsDescribe'];

function assertPreserved(original, current, id) {
    for (const key of PRESERVED_FIELDS) {
        if (JSON.stringify(current[key]) !== JSON.stringify(original[key]))
            throw new Error(`metadata changed: ${id}.${key}`);
    }
}

export async function migrateStickerWebp(argv = process.argv.slice(2)) {
    const opts = parseArgs(argv);
    if (!opts.dataDir)
        throw new Error('usage: node scripts/migrate-sticker-webp.mjs --data-dir <表情包目录> [--apply] [--strip-metadata-only | --non-webp-only] [--skip-unsupported] [--limit N] [--work-dir DIR] [--cwebp PATH] [--identify PATH] [--imagemagick PATH] [--djxl PATH] [--dry-run]');

    const dataDir = resolve(opts.dataDir);
    const indexPath = join(dataDir, 'index.json');
    const index = JSON.parse(await readFile(indexPath, 'utf8'));
    const items = Array.isArray(index.items) ? index.items : [];
    const candidates = items.filter((item) => item.mediaKind !== 'animated' && item.ext !== 'm4v'
        && (opts.stripMetadataOnly ? item.ext === 'webp' : !opts.nonWebpOnly || item.ext !== 'webp'));
    const selected = opts.limit > 0 ? candidates.slice(0, opts.limit) : candidates;
    const workDir = resolve(opts.workDir || join('/tmp', `dsh-webp-${process.pid}`));
    await mkdir(workDir, { recursive: true });
    const report = {
        mode: opts.apply ? 'apply' : 'dry-run',
        stripMetadataOnly: opts.stripMetadataOnly,
        dataDir,
        total: items.length,
        candidates: candidates.length,
        selected: selected.length,
        changed: 0,
        converted: 0,
        skipped: 0,
        deletedOld: 0,
        errors: [],
        bytesBefore: 0,
        bytesAfter: 0,
        items: [],
    };
    const plans = [];
    const tools = { cwebp: opts.cwebp, imagemagick: opts.imagemagick, djxl: opts.djxl };
    const normalizeOptions = { tools, run, validateTools: false };

    for (let i = 0; i < selected.length; i += 1) {
        const original = selected[i];
        try {
            if (!original.storagePath?.startsWith('emojis/'))
                throw new Error(`unexpected storagePath: ${original.storagePath}`);
            const src = join(dataDir, original.storagePath);
            const srcBuf = await readFile(src);
            const oldHash = sha256(srcBuf);
            const expectedHash = original.storageHash ?? original.hash;
            if (original.hashAlgo === 'sha256' && expectedHash && oldHash !== expectedHash)
                throw new Error(`source hash mismatch: ${src}`);
            const header = inspectStaticHeader(srcBuf, original.ext);
            if (header.animated) {
                report.skipped += 1;
                report.items.push({ id: original.id, ext: original.ext, status: 'skipped', reason: 'animated' });
                continue;
            }
            if (opts.stripMetadataOnly && header.orientation === 1 && header.metadata.length === 0) {
                report.skipped += 1;
                report.items.push({ id: original.id, ext: original.ext, status: 'skipped', reason: 'metadata-clean' });
                continue;
            }
            const inspectDir = await mkdtemp(join(workDir, 'inspect-'));
            let before;
            try {
                if (opts.stripMetadataOnly && header.orientation === 1) {
                    before = { frames: 1, width: header.width, height: header.height };
                }
                else {
                    const inspectPath = header.format === 'jxl' ? join(inspectDir, 'source.png') : src;
                    if (header.format === 'jxl')
                        run(opts.djxl, [src, inspectPath]);
                    before = imageInfo(opts.identify, inspectPath);
                }
            }
            finally {
                await rm(inspectDir, { recursive: true, force: true });
            }
            if (before.frames !== 1) {
                report.skipped += 1;
                report.items.push({ id: original.id, ext: original.ext, status: 'skipped', reason: 'animated', frames: before.frames });
                continue;
            }

            const temp = await mkdtemp(join(workDir, 'item-'));
            let staged;
            let normalized;
            try {
                normalized = opts.stripMetadataOnly
                    ? await stripStaticWebpMetadata(srcBuf, { ...normalizeOptions, tempRoot: temp })
                    : await normalizeStaticImage(srcBuf, { ...normalizeOptions, tempRoot: temp, formatHint: original.ext });
                if (normalized.skipped) throw new Error('static normalization unexpectedly skipped');
                staged = join(temp, 'normalized.webp');
                await writeFile(staged, normalized.buffer);
                if (!(opts.stripMetadataOnly && header.orientation === 1)) {
                    const after = imageInfo(opts.identify, staged);
                    const oriented = header.orientation !== 1;
                    const expectedWidth = oriented ? before.height : before.width;
                    const expectedHeight = oriented ? before.width : before.height;
                    if (after.frames !== 1 || after.width !== expectedWidth || after.height !== expectedHeight)
                        throw new Error(`output geometry/frame mismatch: ${before.width}x${before.height}/${before.frames} -> ${after.width}x${after.height}/${after.frames}`);
                }
                const outputHeader = inspectStaticHeader(normalized.buffer);
                if (outputHeader.format !== 'webp' || outputHeader.animated || outputHeader.metadata.length)
                    throw new Error('output is not a metadata-free static WebP');
            }
            finally {
                // Keep only the final staged file until the transaction finishes.
                if (staged) {
                    const persistent = join(workDir, `${oldHash.slice(0, 16)}-${i}.webp`);
                    await copyFile(staged, persistent);
                    staged = persistent;
                }
                await rm(temp, { recursive: true, force: true });
            }

            const outBuf = await readFile(staged);
            const newHash = sha256(outBuf);
            if (!outBuf.equals(srcBuf) && items.some((item) => item.id !== original.id && item.storagePath === original.storagePath)) {
                report.skipped += 1;
                report.items.push({ id: original.id, ext: original.ext, status: 'skipped', reason: 'shared-source', oldHash, newHash });
                continue;
            }
            if (outBuf.equals(srcBuf)) {
                report.skipped += 1;
                report.items.push({ id: original.id, ext: original.ext, status: 'skipped', reason: 'unchanged', oldHash, newHash });
                continue;
            }

            const next = {
                ...original,
                ...sourceFields(original, oldHash, header),
                hash: newHash,
                hashAlgo: 'sha256',
                storageHash: newHash,
                storagePath: shardedRelPath(newHash, 'webp'),
                ext: 'webp',
                size: outBuf.length,
                mediaKind: 'image',
            };
            delete next.animation;
            const status = original.ext === 'webp' ? 'changed' : 'converted';
            const itemReport = {
                id: original.id,
                ext: original.ext,
                status,
                oldBytes: srcBuf.length,
                newBytes: outBuf.length,
                oldHash,
                newHash,
                storagePath: next.storagePath,
                sourceHash: next.sourceHash,
                sourceExt: next.sourceExt,
                usedRecompression: normalized.usedRecompression,
            };
            plans.push({ original, next, src, staged, oldHash, newHash, srcMode: (await stat(src)).mode });
            report[status] += 1;
            report.bytesBefore += srcBuf.length;
            report.bytesAfter += outBuf.length;
            report.items.push(itemReport);
        }
        catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            const unsupported = /Truncated PNG chunk|improper image header|insufficient image data|unsupported static image format|BAD_DIMENSION|cannot parse image info|No JPEG data|Invalid PNG|identify exited \d+: no output|non-conforming drawing primitive|no decode delegate/i.test(error);
            if (opts.skipUnsupported && unsupported) {
                report.skipped += 1;
                report.items.push({ id: original.id, ext: original.ext, status: 'skipped', reason: 'unsupported', error });
            }
            else {
                report.errors.push({ id: original.id, ext: original.ext, error });
            }
        }
        if ((i + 1) % 25 === 0) console.error(`[webp] processed ${i + 1}/${selected.length}`);
    }

    if (report.errors.length) {
        console.log(JSON.stringify(report, null, 2));
        process.exitCode = 1;
        return report;
    }
    if (!opts.apply || plans.length === 0) {
        console.log(JSON.stringify(report, null, 2));
        return report;
    }

    const backup = `${indexPath}.before-webp-${Date.now()}`;
    await copyFile(indexPath, backup, fsConstants.COPYFILE_EXCL);
    const installed = [];
    let switched = false;
    try {
        for (const plan of plans) {
            const dest = join(dataDir, plan.next.storagePath);
            const existed = await ensureCopy(plan.staged, dest);
            await chmod(dest, plan.srcMode);
            if (!existed) installed.push(dest);
        }
        const byId = new Map(plans.map((plan) => [plan.original.id, plan.next]));
        const nextItems = items.map((item) => byId.get(item.id) ?? item);
        await writeIndexAtomic(indexPath, { ...index, version: 2, items: nextItems });
        switched = true;

        const currentById = new Map(nextItems.map((item) => [item.id, item]));
        for (const plan of plans) {
            const dest = join(dataDir, plan.next.storagePath);
            const buf = await readFile(dest);
            if (sha256(buf) !== plan.newHash) throw new Error(`installed hash mismatch: ${dest}`);
            if (inspectStaticHeader(buf).metadata.length) throw new Error(`installed metadata remains: ${dest}`);
            const current = currentById.get(plan.original.id);
            if (!current || current.storagePath !== plan.next.storagePath || current.hash !== plan.newHash)
                throw new Error(`index pointer mismatch: ${plan.original.id}`);
            assertPreserved(plan.original, current, plan.original.id);
        }
    }
    catch (err) {
        if (switched) await writeIndexAtomic(indexPath, index);
        for (const dest of installed) await unlinkIfExists(dest);
        report.errors.push({ error: `index transaction failed: ${err instanceof Error ? err.message : String(err)}` });
        console.log(JSON.stringify(report, null, 2));
        process.exitCode = 1;
        return report;
    }

    report.indexBackup = backup;
    const referenced = new Set(JSON.parse(await readFile(indexPath, 'utf8')).items.map((item) => item.storagePath));
    for (const plan of plans) {
        if (referenced.has(plan.src) && plan.src !== plan.next.storagePath) continue;
        if (await unlinkIfExists(plan.src)) report.deletedOld += 1;
    }
    console.log(JSON.stringify(report, null, 2));
    return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    migrateStickerWebp().catch((err) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
    });
}
