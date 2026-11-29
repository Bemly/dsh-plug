import { createHash } from 'node:crypto';
import { constants as fsConstants, chmod, copyFile, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

function parseArgs(argv) {
    const opts = {
        apply: false,
        deleteOriginals: false,
        skipUnsupported: false,
        reuseReport: '',
        limit: 0,
        dataDir: '',
        transparentCsv: '',
        cwebp: 'cwebp',
        identify: 'identify',
        convert: 'convert',
        djxl: '',
        workDir: '',
        minGainPct: 5,
    };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--apply')
            opts.apply = true;
        else if (arg === '--delete-originals')
            opts.deleteOriginals = true;
        else if (arg === '--skip-unsupported')
            opts.skipUnsupported = true;
        else if (arg === '--reuse-report')
            opts.reuseReport = String(argv[++i] || '');
        else if (arg === '--limit')
            opts.limit = Math.max(0, Number(argv[++i]) || 0);
        else if (arg === '--min-gain-pct')
            opts.minGainPct = Math.max(0, Number(argv[++i]) || 0);
        else if (arg === '--data-dir')
            opts.dataDir = String(argv[++i] || '');
        else if (arg === '--transparent-csv')
            opts.transparentCsv = String(argv[++i] || '');
        else if (arg === '--cwebp')
            opts.cwebp = String(argv[++i] || 'cwebp');
        else if (arg === '--identify')
            opts.identify = String(argv[++i] || 'identify');
        else if (arg === '--convert')
            opts.convert = String(argv[++i] || 'convert');
        else if (arg === '--djxl')
            opts.djxl = String(argv[++i] || '');
        else if (arg === '--work-dir')
            opts.workDir = String(argv[++i] || '');
    }
    return opts;
}

function sha256(buf) {
    return createHash('sha256').update(buf).digest('hex');
}

function shardedRelPath(hash, ext) {
    return join('emojis', hash.slice(0, 2), hash.slice(2, 4), `${hash}.${ext}`);
}

function run(command, args, opts = {}) {
    const result = spawnSync(command, args, {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        ...opts,
    });
    if (result.error)
        throw result.error;
    if (result.status !== 0) {
        const stderr = (result.stderr || '').trim();
        const stdout = (result.stdout || '').trim();
        throw new Error(`${command} exited ${result.status}: ${stderr || stdout || 'no output'}`);
    }
    return result;
}

function imageInfo(identify, file) {
    const result = spawnSync(identify, ['-format', '%n\t%[opaque]\t%wx%h', file], {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error)
        throw result.error;
    const first = result.stdout.split(/\r?\n/).find(Boolean) || '';
    const [frames, opaque, geometry] = first.split('\t');
    const m = /^(\d+)x(\d+)$/.exec(geometry || '');
    if (!m) {
        const stderr = (result.stderr || '').trim();
        throw new Error(`cannot parse image info for ${file}: ${stderr || first || `exit ${result.status}`}`);
    }
    return {
        frames: Number(frames),
        opaque: opaque === 'true',
        width: Number(m[1]),
        height: Number(m[2]),
    };
}

function parseTransparentCsv(raw) {
    const lines = raw.trim().split(/\r?\n/);
    const paths = new Set();
    const hashes = new Set();
    for (const line of lines.slice(1)) {
        if (!line.trim())
            continue;
        const file = line.split(',')[0]?.trim();
        if (!file)
            continue;
        paths.add(resolve(file));
        const base = file.split('/').pop() || '';
        const hash = base.replace(/\.[^.]+$/, '');
        if (/^[a-f0-9]{64}$/i.test(hash))
            hashes.add(hash.toLowerCase());
    }
    return { paths, hashes };
}

async function ensureCopy(src, dest) {
    await mkdir(dirname(dest), { recursive: true });
    try {
        await copyFile(src, dest, fsConstants.COPYFILE_EXCL);
        return;
    }
    catch (err) {
        if (err?.code !== 'EEXIST')
            throw err;
    }
    const [srcBuf, dstBuf] = await Promise.all([readFile(src), readFile(dest)]);
    if (!srcBuf.equals(dstBuf))
        throw new Error(`destination exists with different content: ${dest}`);
}

async function unlinkIfExists(file) {
    try {
        await unlink(file);
        return true;
    }
    catch (err) {
        if (err?.code === 'ENOENT')
            return false;
        throw err;
    }
}

async function writeIndexAtomic(indexPath, data) {
    const mode = (await stat(indexPath)).mode;
    const tmp = `${indexPath}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmp, JSON.stringify(data, null, 2), { mode });
    await rename(tmp, indexPath);
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (!opts.dataDir || !opts.transparentCsv)
        throw new Error('usage: node scripts/migrate-sticker-webp.mjs --data-dir <表情包目录> --transparent-csv <csv> [--apply --delete-originals]');
    if (opts.apply && opts.deleteOriginals && !opts.workDir)
        throw new Error('--work-dir is required with --apply --delete-originals');

    const dataDir = resolve(opts.dataDir);
    const indexPath = join(dataDir, 'index.json');
    const index = JSON.parse(await readFile(indexPath, 'utf8'));
    const items = Array.isArray(index.items) ? index.items : [];
    const transparent = parseTransparentCsv(await readFile(opts.transparentCsv, 'utf8'));
    const candidates = items.filter(it => it.ext !== 'm4v' && it.ext !== 'webp');
    const selected = opts.limit > 0 ? candidates.slice(0, opts.limit) : candidates;
    const workDir = resolve(opts.workDir || join('/tmp', `dsh-webp-${process.pid}`));
    await mkdir(workDir, { recursive: true });

    const report = {
        mode: opts.apply ? 'apply' : 'dry-run',
        dataDir,
        total: items.length,
        candidates: candidates.length,
        selected: selected.length,
        transparentCsvRows: transparent.paths.size,
        converted: 0,
        skippedSmallGain: 0,
        skippedAnimated: 0,
        skippedUnsupported: 0,
        errors: [],
        bytesBefore: 0,
        bytesAfter: 0,
        items: [],
    };
    const plans = [];
    const reuseById = new Map();
    if (opts.reuseReport) {
        const reuse = JSON.parse(await readFile(opts.reuseReport, 'utf8'));
        for (const item of reuse.items ?? []) {
            if (item.status === 'planned')
                reuseById.set(item.id, item);
        }
    }

    for (let i = 0; i < selected.length; i += 1) {
        const original = selected[i];
        const src = join(dataDir, original.storagePath);
        try {
            if (!original.storagePath?.startsWith('emojis/'))
                throw new Error(`unexpected storagePath: ${original.storagePath}`);
            const srcBuf = await readFile(src);
            const oldHash = sha256(srcBuf);
            const expectedHash = original.storageHash ?? original.hash;
            if (original.hashAlgo === 'sha256' && expectedHash && oldHash !== expectedHash)
                throw new Error(`source hash mismatch: ${src}`);

            let inspectPath = src;
            let decoded;
            if (original.ext === 'jxl') {
                if (!opts.djxl)
                    throw new Error('JXL input requires --djxl');
                decoded = join(workDir, `${original.id}.decoded.png`);
                run(opts.djxl, [src, decoded]);
                inspectPath = decoded;
            }
            const before = imageInfo(opts.identify, inspectPath);
            if (before.frames !== 1) {
                report.skippedAnimated += 1;
                report.items.push({ id: original.id, ext: original.ext, status: 'skipped-animated', frames: before.frames });
                continue;
            }

            const alpha = transparent.paths.has(resolve(src)) || transparent.hashes.has(oldHash);
            let cwebpInput = src;
            if (original.ext !== 'png' && original.ext !== 'jpg') {
                cwebpInput = join(workDir, `${original.id}.input.png`);
                const args = original.ext === 'jxl' ? [decoded] : [`${src}[0]`];
                if (!alpha)
                    args.push('-background', 'white', '-alpha', 'remove', '-alpha', 'off');
                args.push(cwebpInput);
                await unlinkIfExists(cwebpInput);
                const converted = spawnSync(opts.convert, args, {
                    encoding: 'utf8',
                    maxBuffer: 16 * 1024 * 1024,
                });
                if (converted.error)
                    throw converted.error;
                if (converted.status !== 0) {
                    try {
                        imageInfo(opts.identify, cwebpInput);
                    }
                    catch {
                        throw new Error(`${opts.convert} exited ${converted.status}: ${(converted.stderr || '').trim() || 'no output'}`);
                    }
                }
            }

            const out = join(workDir, `${original.id}.webp`);
            let outBuf;
            const reuse = reuseById.get(original.id);
            if (reuse && reuse.oldHash === oldHash) {
                try {
                    const candidate = await readFile(out);
                    const candidateInfo = imageInfo(opts.identify, out);
                    if (sha256(candidate) === reuse.newHash
                        && candidateInfo.frames === 1
                        && candidateInfo.width === before.width
                        && candidateInfo.height === before.height
                        && candidateInfo.opaque !== alpha)
                        outBuf = candidate;
                }
                catch { /* stale staged output is re-encoded */ }
            }
            if (!outBuf) {
                const args = ['-quiet', '-mt', '-m', '6', '-q', '60'];
                if (alpha)
                    args.push('-alpha_filter', 'best', '-alpha_q', '80');
                else
                    args.push('-noalpha');
                args.push('-o', out, cwebpInput);
                run(opts.cwebp, args);
                outBuf = await readFile(out);
            }

            const after = imageInfo(opts.identify, out);
            if (after.frames !== 1 || after.width !== before.width || after.height !== before.height)
                throw new Error(`output geometry/frame mismatch: ${before.width}x${before.height}/${before.frames} -> ${after.width}x${after.height}/${after.frames}`);
            if (alpha === after.opaque)
                throw new Error(`alpha mismatch: expected ${alpha ? 'alpha' : 'opaque'}, got ${after.opaque ? 'opaque' : 'alpha'}`);

            const newHash = sha256(outBuf);
            const gainPct = (srcBuf.length - outBuf.length) / srcBuf.length * 100;
            const itemReport = {
                id: original.id,
                ext: original.ext,
                alpha,
                oldBytes: srcBuf.length,
                newBytes: outBuf.length,
                gainPct: Number(gainPct.toFixed(2)),
                oldHash,
                newHash,
            };
            if (gainPct <= opts.minGainPct) {
                report.skippedSmallGain += 1;
                report.items.push({ ...itemReport, status: 'skipped-small-gain' });
                continue;
            }

            const storagePath = shardedRelPath(newHash, 'webp');
            const next = {
                ...original,
                hash: newHash,
                hashAlgo: 'sha256',
                storageHash: newHash,
                storagePath,
                sourceHash: original.sourceHash ?? oldHash,
                sourceExt: original.ext,
                ext: 'webp',
                size: outBuf.length,
                mediaKind: 'image',
            };
            delete next.animation;
            plans.push({ original, next, src, out, oldHash, newHash, oldBytes: srcBuf.length, newBytes: outBuf.length, alpha, srcMode: (await stat(src)).mode });
            report.converted += 1;
            report.bytesBefore += srcBuf.length;
            report.bytesAfter += outBuf.length;
            report.items.push({ ...itemReport, status: 'planned', storagePath });
        }
        catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            const unsupported = /cannot parse image info|BAD_DIMENSION|Could not read input|improper image header|insufficient image data|Invalid PNG|No JPEG data/i.test(error);
            if (opts.skipUnsupported && unsupported) {
                report.skippedUnsupported += 1;
                report.items.push({ id: original.id, ext: original.ext, status: 'skipped-unsupported', error });
            }
            else {
                report.errors.push({ id: original.id, ext: original.ext, error });
            }
        }
        if ((i + 1) % 25 === 0)
            console.error(`[webp] processed ${i + 1}/${selected.length}`);
    }

    if (report.errors.length) {
        console.error(JSON.stringify(report, null, 2));
        throw new Error(`conversion had ${report.errors.length} errors; nothing was switched`);
    }

    if (!opts.apply) {
        console.log(JSON.stringify(report, null, 2));
        return;
    }

    const backup = `${indexPath}.before-webp-${Date.now()}`;
    await copyFile(indexPath, backup, fsConstants.COPYFILE_EXCL);
    const installed = [];
    let indexSwitched = false;
    try {
        for (const plan of plans) {
            const dest = join(dataDir, plan.next.storagePath);
            const existed = await stat(dest).then(() => true).catch(err => {
                if (err?.code === 'ENOENT')
                    return false;
                throw err;
            });
            await ensureCopy(plan.out, dest);
            await chmod(dest, plan.srcMode);
            if (!existed)
                installed.push(dest);
        }
        const byId = new Map(plans.map(plan => [plan.original.id, plan.next]));
        const nextItems = items.map(it => byId.get(it.id) ?? it);
        await writeIndexAtomic(indexPath, { version: 2, items: nextItems });
        indexSwitched = true;

        for (const plan of plans) {
            const dest = join(dataDir, plan.next.storagePath);
            const buf = await readFile(dest);
            if (sha256(buf) !== plan.newHash)
                throw new Error(`installed hash mismatch: ${dest}`);
            const current = nextItems.find(it => it.id === plan.original.id);
            if (!current || current.storagePath !== plan.next.storagePath || current.hash !== plan.newHash)
                throw new Error(`index pointer mismatch: ${plan.original.id}`);
            if (JSON.stringify(current.tags) !== JSON.stringify(plan.original.tags) || current.desc !== plan.original.desc)
                throw new Error(`metadata changed: ${plan.original.id}`);
        }
    }
    catch (err) {
        if (indexSwitched)
            await copyFile(backup, indexPath);
        for (const dest of installed)
            await unlinkIfExists(dest);
        throw err;
    }

    report.indexBackup = backup;
    if (opts.deleteOriginals) {
        for (const plan of plans) {
            try {
                if (await unlinkIfExists(plan.src))
                    report.deletedOriginals = (report.deletedOriginals || 0) + 1;
            }
            catch (err) {
                report.errors.push({ id: plan.original.id, error: `original delete failed: ${err instanceof Error ? err.message : String(err)}` });
            }
        }
    }
    console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
});
