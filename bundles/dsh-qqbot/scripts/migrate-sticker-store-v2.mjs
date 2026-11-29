import { createHash } from 'node:crypto';
import { constants as fsConstants, copyFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { encodeAnimatedToHevc, inspectAnimatedImage } from '../dist/features/animated-sticker.js';

function parseArgs(argv) {
    const opts = { apply: false, limit: 0, dataDir: '', deleteOriginals: false };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--apply')
            opts.apply = true;
        else if (arg === '--delete-originals')
            opts.deleteOriginals = true;
        else if (arg === '--limit')
            opts.limit = Math.max(0, Number(argv[++i]) || 0);
        else if (arg === '--data-dir')
            opts.dataDir = String(argv[++i] || '');
    }
    return opts;
}

function sha256(buf) {
    return createHash('sha256').update(buf).digest('hex');
}

function sharded(root, hash, ext) {
    return join(root, hash.slice(0, 2), hash.slice(2, 4), `${hash}.${ext}`);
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

async function unlinkIfExists(path) {
    try {
        await unlink(path);
        return true;
    }
    catch (err) {
        if (err?.code === 'ENOENT')
            return false;
        throw err;
    }
}

async function writeIndexAtomic(indexPath, data) {
    const tmp = `${indexPath}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
    await rename(tmp, indexPath);
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (!opts.dataDir)
        throw new Error('usage: node scripts/migrate-sticker-store-v2.mjs --data-dir <表情包目录> [--limit N] [--apply] [--delete-originals]');
    const indexPath = join(opts.dataDir, 'index.json');
    const raw = await readFile(indexPath, 'utf8');
    const index = JSON.parse(raw);
    const items = Array.isArray(index.items) ? index.items : [];
    const selected = opts.limit > 0 ? items.slice(0, opts.limit) : items;
    const report = {
        mode: opts.apply ? 'apply' : 'dry-run',
        total: items.length,
        selected: selected.length,
        static: 0,
        animated: 0,
        normalizedAnimated: 0,
        deletedOriginals: 0,
        skippedV2: 0,
        bytesBefore: 0,
        bytesAfter: 0,
        errors: [],
    };
    const nextItems = [];
    for (const original of selected) {
        try {
            if (original.storagePath && original.hashAlgo === 'sha256') {
                if (original.mediaKind !== 'animated') {
                    nextItems.push(original);
                    report.skippedV2 += 1;
                    continue;
                }
                const storedPath = join(opts.dataDir, original.storagePath);
                const storedBuf = await readFile(storedPath);
                const actualHash = sha256(storedBuf);
                if (actualHash !== original.storageHash)
                    throw new Error(`stored M4V hash mismatch: ${storedPath}`);
                const next = {
                    ...original,
                    hash: original.storageHash,
                    sourceHash: original.sourceHash ?? original.hash,
                    storageHash: original.storageHash,
                };
                delete next.originalPath;
                delete next.originalExt;
                delete next.originalSize;
                if (opts.apply && opts.deleteOriginals) {
                    if (original.originalPath && await unlinkIfExists(join(opts.dataDir, original.originalPath)))
                        report.deletedOriginals += 1;
                    const legacy = join(opts.dataDir, 'lib', original.layer, `${original.id}.${original.originalExt ?? 'gif'}`);
                    if (await unlinkIfExists(legacy))
                        report.deletedOriginals += 1;
                }
                nextItems.push(next);
                report.normalizedAnimated += 1;
                report.bytesBefore += original.originalSize ?? original.size;
                report.bytesAfter += storedBuf.length;
                continue;
            }
            const src = join(opts.dataDir, 'lib', original.layer, `${original.id}.${original.ext}`);
            const buf = await readFile(src);
            const hash = sha256(buf);
            const animation = inspectAnimatedImage(buf);
            report.bytesBefore += buf.length;
            if (animation.animated) {
                const tempInput = join(opts.dataDir, 'incoming', `${original.id}.${original.ext}`);
                const tempM4v = join(opts.dataDir, 'incoming', `${original.id}.m4v`);
                let stored;
                if (opts.apply) {
                    await mkdir(dirname(tempM4v), { recursive: true });
                    await writeFile(tempInput, buf);
                    await encodeAnimatedToHevc({ inputPath: tempInput, outputPath: tempM4v, animation });
                    stored = await readFile(tempM4v);
                }
                else {
                    stored = buf;
                }
                const storageHash = sha256(stored);
                const storagePath = sharded('emojis', storageHash, 'm4v');
                if (opts.apply) {
                    await ensureCopy(tempM4v, join(opts.dataDir, storagePath));
                    await unlink(tempInput);
                    await unlink(tempM4v);
                    if (opts.deleteOriginals && await unlinkIfExists(src))
                        report.deletedOriginals += 1;
                }
                nextItems.push({
                    ...original,
                    hash: storageHash,
                    hashAlgo: 'sha256',
                    sourceHash: hash,
                    storageHash,
                    storagePath,
                    ext: 'm4v',
                    size: stored.length,
                    mediaKind: 'animated',
                    animation,
                });
                report.animated += 1;
                report.bytesAfter += stored.length;
            }
            else {
                const storagePath = sharded('emojis', hash, original.ext);
                if (opts.apply)
                    await ensureCopy(src, join(opts.dataDir, storagePath));
                nextItems.push({
                    ...original,
                    hash,
                    hashAlgo: 'sha256',
                    storageHash: hash,
                    storagePath,
                    ext: original.ext,
                    size: buf.length,
                    mediaKind: 'image',
                });
                report.static += 1;
                report.bytesAfter += buf.length;
            }
        }
        catch (err) {
            report.errors.push({ id: original.id, error: err instanceof Error ? err.message : String(err) });
        }
    }
    if (opts.apply) {
        if (report.errors.length) {
            console.error(JSON.stringify(report, null, 2));
            throw new Error(`migration had ${report.errors.length} errors; index not switched`);
        }
        const backup = `${indexPath}.before-v2-${Date.now()}`;
        await copyFile(indexPath, backup);
        const merged = opts.limit > 0
            ? { version: 2, items: [...nextItems, ...items.slice(opts.limit)] }
            : { version: 2, items: nextItems };
        await writeIndexAtomic(indexPath, merged);
        report.indexBackup = backup;
    }
    console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
});
