/**
 * Static sticker normalization shared by capture, prefetch, aggregation and sending.
 * Animated inputs are deliberately excluded and keep the existing M4V pipeline.
 */
import { createHash } from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { inspectAnimatedImage } from './animated-sticker.js';

const TOOL_ENV = Object.freeze({
    cwebp: 'DSH_BOTQQ_CWEBP',
    imagemagick: 'DSH_BOTQQ_IMAGEMAGICK',
    djxl: 'DSH_BOTQQ_DJXL',
});
const DEFAULT_TOOLS = Object.freeze({ cwebp: 'cwebp', imagemagick: 'convert', djxl: 'djxl' });
const validatedTools = new Map();
let plainActive = 0;
const plainWaiters = [];
let alphaTail = Promise.resolve();

function sha256(buf) {
    return createHash('sha256').update(buf).digest('hex');
}

function toolCandidates(kind) {
    const configured = process.env[TOOL_ENV[kind]]?.trim();
    if (configured)
        return [configured];
    if (kind === 'imagemagick')
        return ['magick', 'convert'];
    return [DEFAULT_TOOLS[kind]];
}

/** Resolve from explicit environment/PATH and fail with an actionable message. */
function validateCommand(kind, command) {
    const probe = spawnSync(command, [kind === 'cwebp' ? '-version' : '--version'], { encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024 });
    const output = `${probe.stdout || ''}\n${probe.stderr || ''}`;
    const valid = !probe.error && probe.status === 0 && (
        kind === 'cwebp' ? /^\d+\.\d+/.test(output.trim())
            : kind === 'djxl' ? /djxl|JPEG XL decoder/i.test(output)
                : /ImageMagick/i.test(output)
    );
    return valid ? '' : probe.error?.message || output.trim() || `exit ${probe.status}`;
}

function requiredToolKinds(options) {
    const header = options.imageHeader;
    if (options.metadataOnly)
        return {
            cwebp: header?.format === 'webp' && header.orientation !== 1,
            imagemagick: header?.format === 'webp' && header.orientation !== 1,
            djxl: header?.format === 'jxl',
        };
    return {
        cwebp: true,
        imagemagick: !!header && (header.alpha || header.orientation !== 1 || !['png', 'jpg', 'webp'].includes(header.format)),
        djxl: header?.format === 'jxl',
    };
}

function missingTool(kind) {
    const hint = kind === 'imagemagick' ? ' (ImageMagick 6.9.11+ convert or magick)' : '';
    return new Error(`Missing static WebP tool: set ${TOOL_ENV[kind]}${hint}; PATH lookup failed`);
}

function discoverTool(kind) {
    for (const command of toolCandidates(kind)) {
        const cacheKey = `${kind}:${command}`;
        if (validatedTools.get(cacheKey))
            return command;
        if (!validateCommand(kind, command)) {
            validatedTools.set(cacheKey, true);
            return command;
        }
    }
    throw missingTool(kind);
}

export function assertStaticWebpTools(options = {}) {
    const required = requiredToolKinds(options);
    if (options.normalize && !options.tools)
        return { ...DEFAULT_TOOLS };
    const result = {};
    for (const kind of Object.keys(TOOL_ENV)) {
        if (!required[kind])
            continue;
        const configured = options.tools?.[kind];
        if (configured) {
            if ((options.validateTools || !options.run) && validateCommand(kind, configured))
                throw missingTool(kind);
            result[kind] = configured;
        }
        else {
            result[kind] = discoverTool(kind);
        }
    }
    return result;
}

function defaultRun(command, args) {
    return new Promise((resolveRun, reject) => {
        execFile(command, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 120_000 }, (err, stdout, stderr) => {
            if (err) {
                err.message = `${command} failed: ${err.message}${stderr?.trim() ? `: ${stderr.trim()}` : ''}`;
                reject(err);
            }
            else {
                resolveRun({ stdout, stderr });
            }
        });
    });
}

function readU16(buf, offset, little = true) {
    return little ? buf.readUInt16LE(offset) : buf.readUInt16BE(offset);
}
function readU32(buf, offset, little = true) {
    return little ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset);
}

/** Read TIFF orientation without decoding pixels. Invalid/absent orientation is identity. */
function exifOrientation(buf) {
    if (buf.length < 8)
        return 1;
    const little = buf[0] === 0x49 && buf[1] === 0x49;
    const big = buf[0] === 0x4d && buf[1] === 0x4d;
    if (!little && !big)
        return 1;
    if (readU16(buf, 2, little) !== 42)
        return 1;
    const ifd = readU32(buf, 4, little);
    if (ifd < 8 || ifd + 2 > buf.length)
        return 1;
    const count = readU16(buf, ifd, little);
    for (let i = 0; i < count; i += 1) {
        const at = ifd + 2 + i * 12;
        if (at + 12 > buf.length)
            break;
        if (readU16(buf, at, little) === 0x112) {
            const value = readU16(buf, at + 8, little);
            return value >= 1 && value <= 8 ? value : 1;
        }
    }
    return 1;
}

function emptyInfo(format, animated = false) {
    return { format, alpha: false, metadata: [], orientation: 1, animated };
}

function inspectPng(buf) {
    const info = emptyInfo('png');
    let animationFrames = 0;
    let at = 8;
    while (at + 12 <= buf.length) {
        const length = buf.readUInt32BE(at);
        const type = buf.toString('ascii', at + 4, at + 8);
        const dataAt = at + 8;
        if (dataAt + length + 4 > buf.length)
            throw new Error('Truncated PNG chunk');
        const data = buf.subarray(dataAt, dataAt + length);
        if (type === 'IHDR' && length >= 13) {
            info.alpha = data[9] === 4 || data[9] === 6;
            info.width = data.readUInt32BE(0);
            info.height = data.readUInt32BE(4);
        }
        else if (type === 'tRNS') {
            info.alpha = true;
        }
        else if (type === 'acTL' && length >= 8) {
            animationFrames = data.readUInt32BE(0);
        }
        else if (type === 'iCCP') {
            info.metadata.push('icc');
        }
        else if (type === 'eXIf') {
            info.metadata.push('exif');
            info.orientation = exifOrientation(data);
        }
        else if (['tEXt', 'zTXt', 'iTXt'].includes(type) && /XML:com\.adobe\.xmp|adobe:ns:meta|xmpmeta/i.test(data.toString('latin1'))) {
            info.metadata.push('xmp');
        }
        at = dataAt + length + 4;
        if (type === 'IEND')
            break;
    }
    info.animated = animationFrames > 1;
    return info;
}

function inspectWebp(buf) {
    const info = emptyInfo('webp');
    const animation = inspectAnimatedImage(buf);
    info.animated = animation.animated;
    info.width = animation.width;
    info.height = animation.height;
    if (!animation.animated)
        info.alpha = !!animation.transparent;
    let at = 12;
    while (at + 8 <= buf.length) {
        const type = buf.toString('ascii', at, at + 4);
        const length = buf.readUInt32LE(at + 4);
        const dataAt = at + 8;
        if (dataAt + length + (length & 1) > buf.length)
            throw new Error('Truncated WebP chunk');
        const data = buf.subarray(dataAt, dataAt + length);
        if (type === 'ICCP')
            info.metadata.push('icc');
        else if (type === 'EXIF') {
            info.metadata.push('exif');
            const tiff = data.subarray(0, 6).equals(Buffer.from('Exif\0\0')) ? data.subarray(6) : data;
            info.orientation = exifOrientation(tiff);
        }
        else if (type === 'XMP ') {
            info.metadata.push('xmp');
        }
        else if (type === 'VP8X' && data.length >= 10 && !info.animated) {
            info.alpha = (data[0] & 0x10) !== 0;
        }
        else if (type === 'VP8L' && data.length >= 5 && !info.animated) {
            info.alpha = (data[4] & 0x10) !== 0;
        }
        at = dataAt + length + (length & 1);
    }
    return info;
}

function inspectJpeg(buf) {
    const info = emptyInfo('jpg');
    let at = 2;
    while (at + 4 <= buf.length) {
        if (buf[at] !== 0xff) {
            at += 1;
            continue;
        }
        while (at < buf.length && buf[at] === 0xff)
            at += 1;
        const marker = buf[at++];
        if (marker === 0xda || marker === 0xd9)
            break;
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7))
            continue;
        if (at + 2 > buf.length)
            break;
        const length = buf.readUInt16BE(at);
        if (length < 2 || at + length > buf.length)
            throw new Error('Truncated JPEG segment');
        const data = buf.subarray(at + 2, at + length);
        if (marker === 0xe1 && data.subarray(0, 6).equals(Buffer.from('Exif\0\0'))) {
            info.metadata.push('exif');
            info.orientation = exifOrientation(data.subarray(6));
        }
        else if (marker === 0xe1 && /http:\/\/ns\.adobe\.com\/xap\/1\.0\//i.test(data.toString('latin1'))) {
            info.metadata.push('xmp');
        }
        else if (marker === 0xe2 && data.subarray(0, 12).equals(Buffer.from('ICC_PROFILE\0'))) {
            info.metadata.push('icc');
        }
        else if (marker === 0xed && data.subarray(0, 14).equals(Buffer.from('Photoshop 3.0\0'))) {
            info.metadata.push('xmp');
        }
        at += length;
    }
    return info;
}

function inspectGif(buf) {
    const animation = inspectAnimatedImage(buf);
    const info = emptyInfo('gif', animation.animated);
    info.alpha = !!animation.transparent;
    info.width = animation.width;
    info.height = animation.height;
    for (const marker of [Buffer.from('XMP Data'), Buffer.from('ICCRGBG1')]) {
        if (buf.includes(marker))
            info.metadata.push(marker.toString().startsWith('XMP') ? 'xmp' : 'icc');
    }
    return info;
}

/** Parse only container headers/chunks; no image decoder is invoked. */
export function inspectStaticHeader(buf, formatHint = '') {
    if (buf.length < 12)
        throw new Error('unsupported or truncated static image header');
    if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
        return inspectPng(buf);
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP')
        return inspectWebp(buf);
    if (buf[0] === 0xff && buf[1] === 0xd8)
        return inspectJpeg(buf);
    if (buf.toString('ascii', 0, 3) === 'GIF')
        return inspectGif(buf);
    if (buf[0] === 0x42 && buf[1] === 0x4d) {
        const info = emptyInfo('bmp');
        if (buf.length >= 30) {
            info.width = buf.readInt32LE(18);
            info.height = Math.abs(buf.readInt32LE(22));
            info.alpha = buf.readUInt16LE(28) === 32 && buf.readUInt32LE(30) === 0;
        }
        return info;
    }
    if ((buf[0] === 0xff && buf[1] === 0x0a) || buf.toString('ascii', 4, 8) === 'JXL ')
        return { ...emptyInfo('jxl'), alpha: true };
    if (buf.subarray(0, Math.min(buf.length, 2048)).toString('latin1').toLowerCase().includes('<svg'))
        return { ...emptyInfo('svg'), alpha: true };
    const hint = String(formatHint).toLowerCase().replace(/^\./, '');
    if (['svg', 'jxl', 'avif', 'heic', 'heif', 'tif', 'tiff'].includes(hint))
        return { ...emptyInfo(hint), alpha: true };
    throw new Error('unsupported static image format');
}

async function acquirePlain() {
    if (plainActive < 2) {
        plainActive += 1;
        return;
    }
    await new Promise((resolveWait) => plainWaiters.push(resolveWait));
    plainActive += 1;
}
function releasePlain() {
    plainActive -= 1;
    const next = plainWaiters.shift();
    if (next)
        next();
}
function bounded(alpha, task) {
    if (alpha) {
        const run = alphaTail.then(task, task);
        alphaTail = run.catch(() => undefined);
        return run;
    }
    return acquirePlain().then(task).finally(releasePlain);
}

function parseAlphaHistogram(stdout) {
    let total = 0;
    let nonOpaque = 0;
    for (const line of String(stdout).split(/\r?\n/)) {
        const countMatch = /^\s*(\d+):/.exec(line);
        const alphaMatch = /gray\((\d+)\)/.exec(line);
        if (!countMatch || !alphaMatch)
            continue;
        const count = Number(countMatch[1]);
        const alpha = Number(alphaMatch[1]);
        total += count;
        if (alpha < 255)
            nonOpaque += count;
    }
    if (!total)
        throw new Error('ImageMagick returned no exact alpha histogram');
    return { total, nonOpaque, alpha: nonOpaque * 20 > total };
}

async function normalizeWithAlpha(run, tools, input, work, prefix) {
    const rgba = join(work, `${prefix}-rgba.png`);
    const opaque = join(work, `${prefix}-opaque.png`);
    const histogramPath = join(work, `${prefix}-alpha.txt`);
    const args = [input + '[0]', '-auto-orient',
        '(', '+clone', '-alpha', 'extract', '-depth', '8', '-define', 'histogram:unique-colors=false', '-format', '%c', '-write', `histogram:info:${histogramPath}`, '+delete', ')',
        '(', '+clone', '-background', 'white', '-alpha', 'remove', '-alpha', 'off', '-write', opaque, '+delete', ')',
        '-write', rgba, 'null:'];
    await run(tools.imagemagick, args);
    const histogram = parseAlphaHistogram(readFileSync(histogramPath, 'utf8'));
    return {
        alpha: histogram.alpha,
        inputPath: histogram.alpha ? rgba : opaque,
        nonOpaque: histogram.nonOpaque,
        totalPixels: histogram.total,
    };
}

async function normalizeOpaque(run, tools, input, info, work, prefix) {
    if (info.orientation === 1 && (info.format === 'png' || info.format === 'jpg'))
        return input;
    const normalized = join(work, `${prefix}-opaque.png`);
    await run(tools.imagemagick, [input + '[0]', '-auto-orient', '-background', 'white', '-alpha', 'remove', '-alpha', 'off', '-strip', normalized]);
    return normalized;
}

function cwebpArgs(inputPath, outputPath, alpha) {
    const args = ['-quiet', '-m', '6', '-q', '60', '-mt', '-metadata', 'none'];
    if (alpha)
        args.push('-alpha_filter', 'best', '-alpha_q', '80');
    else
        args.push('-noalpha');
    args.push('-o', outputPath, inputPath);
    return args;
}

async function readValidOutput(path, sourceLength) {
    const buf = readFileSync(path);
    const info = inspectStaticHeader(buf);
    if (info.format !== 'webp' || info.animated)
        throw new Error('normalizer did not produce a static WebP');
    if (info.metadata.length)
        throw new Error(`normalized WebP still contains metadata: ${info.metadata.join(',')}`);
    if (buf.length === 0)
        throw new Error('normalizer produced an empty WebP');
    return { buf, info, sourceLength };
}

function stripWebpMetadataBuffer(source, metadata) {
    const remove = new Set(metadata.map((kind) => ({ icc: 'ICCP', exif: 'EXIF', xmp: 'XMP ' })[kind]).filter(Boolean));
    if (!remove.size)
        return source;
    const chunks = [];
    let at = 12;
    while (at + 8 <= source.length) {
        const type = source.toString('ascii', at, at + 4);
        const size = source.readUInt32LE(at + 4);
        const end = at + 8 + size + (size & 1);
        if (end > source.length)
            throw new Error('Truncated WebP chunk');
        if (!remove.has(type))
            chunks.push(source.subarray(at, end));
        at = end;
    }
    const body = Buffer.concat(chunks);
    const output = Buffer.alloc(12 + body.length);
    source.copy(output, 0, 0, 12);
    body.copy(output, 12);
    output.writeUInt32LE(output.length - 8, 4);
    return output;
}

async function normalize(input, options = {}) {
    const source = Buffer.isBuffer(input) || input instanceof Uint8Array ? Buffer.from(input) : readFileSync(input);
    let header = inspectStaticHeader(source, options.formatHint);
    const base = {
        sourceHash: sha256(source),
        sourceExt: header.format,
        sourceSize: source.length,
        orientation: header.orientation,
    };
    if (header.animated)
        return { ...base, skipped: true, animated: true };
    if (options.metadataOnly && header.format === 'webp' && header.orientation === 1) {
        const cleanBuf = stripWebpMetadataBuffer(source, header.metadata);
        const cleanInfo = inspectStaticHeader(cleanBuf);
        if (cleanInfo.metadata.length)
            throw new Error(`normalized WebP still contains metadata: ${cleanInfo.metadata.join(',')}`);
        return { ...base, ...resultFields({ buf: cleanBuf, info: cleanInfo }, false), orientation: 1 };
    }
    const headerOptions = { ...options, imageHeader: header };
    const tools = assertStaticWebpTools(headerOptions);
    const run = options.run || defaultRun;
    return bounded(header.alpha, async () => {
        const root = options.tempRoot || tmpdir();
        const work = mkdtempSync(join(root, 'dsh-static-webp-'));
        try {
            let inputPath = join(work, `source.${header.format}`);
            writeFileSync(inputPath, source);
            if (header.format === 'jxl') {
                const decoded = join(work, 'source-decoded.png');
                await run(tools.djxl, [inputPath, decoded]);
                inputPath = decoded;
                header = { ...emptyInfo('png'), alpha: true };
            }
            let sourceForEncode = inputPath;
            let stripped;
            let needsAlphaInspection = header.alpha;
            let normalized;

            if (header.format === 'webp') {
                if (header.orientation !== 1) {
                    // Auto-orient before dropping EXIF; cwebp -metadata none then guarantees a clean result.
                    normalized = await normalizeWithAlpha(run, tools, inputPath, work, 'oriented');
                    sourceForEncode = normalized.inputPath;
                }
                else {
                    const strippedBuf = stripWebpMetadataBuffer(source, header.metadata);
                    stripped = join(work, 'stripped.webp');
                    writeFileSync(stripped, strippedBuf);
                    sourceForEncode = stripped;
                    needsAlphaInspection = header.alpha;
                }
            }
            else if (header.alpha || header.orientation !== 1 || !['png', 'jpg'].includes(header.format)) {
                if (header.alpha) {
                    normalized = await normalizeWithAlpha(run, tools, inputPath, work, 'normalized');
                    sourceForEncode = normalized.inputPath;
                    needsAlphaInspection = normalized.alpha;
                }
                else {
                    sourceForEncode = await normalizeOpaque(run, tools, inputPath, header, work, 'normalized');
                }
            }

            let alpha = needsAlphaInspection ? normalized?.alpha : false;
            if (header.format === 'webp' && header.orientation === 1 && needsAlphaInspection) {
                normalized = await normalizeWithAlpha(run, tools, stripped || inputPath, work, 'stripped-alpha');
                sourceForEncode = normalized.inputPath;
                alpha = normalized.alpha;
            }
            const outputPath = join(work, 'normalized.webp');
            await run(tools.cwebp, cwebpArgs(sourceForEncode, outputPath, alpha));
            let clean = await readValidOutput(outputPath, source.length);
            let usedRecompression = true;
            if (header.format === 'webp' && header.orientation === 1 && clean.buf.length * 100 > source.length * 95) {
                clean = await readValidOutput(stripped || inputPath, source.length);
                usedRecompression = false;
            }
            return { ...base, ...resultFields(clean, usedRecompression), alpha };
        }
        finally {
            rmSync(work, { recursive: true, force: true });
        }
    });
}

function resultFields(clean, usedRecompression) {
    return {
        buffer: clean.buf,
        hash: sha256(clean.buf),
        storageHash: sha256(clean.buf),
        ext: 'webp',
        mediaType: 'image/webp',
        size: clean.buf.length,
        usedRecompression,
    };
}

/** Convert one static image to the canonical metadata-free WebP representation. */
export function normalizeStaticImage(input, options) {
    return normalize(input, options);
}

/** Prepare a non-WebP local image for sending, with a lazy path fallback for older APIs. */
export async function prepareStaticImageSend(inputPath, options = {}) {
    const normalized = await normalizeStaticImage(inputPath, { ...options, formatHint: extname(inputPath).slice(1) });
    let tempDir;
    let tempPath;
    return {
        buffer: normalized.skipped ? undefined : normalized.buffer,
        get tempPath() { return tempPath; },
        localPath() {
            if (!this.buffer)
                return undefined;
            if (!tempDir) {
                tempDir = mkdtempSync(join(options.tempRoot || tmpdir(), 'dsh-botqq-send-webp-'));
                tempPath = join(tempDir, `${normalized.hash}.webp`);
                try {
                    writeFileSync(tempPath, normalized.buffer);
                }
                catch (err) {
                    rmSync(tempDir, { recursive: true, force: true });
                    tempDir = undefined;
                    tempPath = undefined;
                    throw err;
                }
            }
            return tempPath;
        },
        cleanup() {
            if (tempDir)
                rmSync(tempDir, { recursive: true, force: true });
        },
    };
}

/** Losslessly strip existing static WebP metadata; oriented images require pixel re-encoding. */
export function stripStaticWebpMetadata(input, options) {
    return normalize(input, { ...options, metadataOnly: true });
}
