import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, constants as fsConstants } from 'node:fs';
import { mkdir, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Jimp } from 'jimp';

const GIF_ARENA_LIMIT = 128 * 1024 * 1024;
const DECODE_BATCH_SIZE = 4;
const MAX_SPRITE_BYTES = 32 * 1024 * 1024;
const SPRITE_MAX_EDGE = 256;
const MAX_ACTIVE_DECODERS = 2;
let activeDecoders = 0;
let webpReady;
const decoderWaiters = [];

function asBytes(buf) {
    return Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
}

function finishInspection(frames, delays, extra = {}) {
    const duration = delays.reduce((sum, delay) => sum + delay, 0);
    return {
        animated: frames > 1,
        frames,
        delays,
        ...extra,
        ...(duration > 0 ? { fps: frames * 1000 / duration, duration } : {}),
    };
}

function inspectGif(buf) {
    if (buf.length < 13 || !/^GIF8[79]a$/.test(buf.toString('ascii', 0, 6)))
        throw new Error('Invalid GIF header');
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    const packed = buf[10];
    let offset = 13;
    if (packed & 0x80)
        offset += 2 ** ((packed & 7) + 1) * 3;
    const delays = [];
    let pendingDelay = 0;
    let transparent = false;
    let ended = false;
    const skipBlocks = () => {
        for (;;) {
            if (offset >= buf.length)
                throw new Error('Truncated GIF data blocks');
            const size = buf[offset++];
            if (size === 0)
                return;
            offset += size;
            if (offset > buf.length)
                throw new Error('Truncated GIF data block');
        }
    };
    while (offset < buf.length) {
        const marker = buf[offset++];
        if (marker === 0x3b) {
            ended = true;
            break;
        }
        if (marker === 0x21) {
            if (offset >= buf.length)
                throw new Error('Truncated GIF extension');
            const label = buf[offset++];
            if (label === 0xf9) {
                if (offset + 6 > buf.length || buf[offset] !== 4 || buf[offset + 5] !== 0)
                    throw new Error('Invalid GIF graphics control extension');
                const flags = buf[offset + 1];
                pendingDelay = buf.readUInt16LE(offset + 2) * 10;
                transparent ||= !!(flags & 1);
                offset += 6;
            }
            else {
                skipBlocks();
            }
            continue;
        }
        if (marker !== 0x2c)
            throw new Error(`Invalid GIF block marker 0x${marker.toString(16)}`);
        if (offset + 9 > buf.length)
            throw new Error('Truncated GIF image descriptor');
        const localPacked = buf[offset + 8];
        offset += 9;
        if (localPacked & 0x80)
            offset += 2 ** ((localPacked & 7) + 1) * 3;
        if (offset >= buf.length)
            throw new Error('Truncated GIF image data');
        offset++;
        skipBlocks();
        delays.push(pendingDelay);
        pendingDelay = 0;
    }
    if (!ended)
        throw new Error('Missing GIF trailer');
    return finishInspection(delays.length, delays, { width, height, transparent });
}

function uint24(buf, offset) {
    return buf[offset] | (buf[offset + 1] << 8) | (buf[offset + 2] << 16);
}

function inspectPng(buf) {
    if (buf.length < 8 || !buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
        throw new Error('Invalid PNG header');
    let offset = 8;
    let width;
    let height;
    let transparent = false;
    let frameCount = 0;
    const delays = [];
    let ended = false;
    while (offset + 12 <= buf.length) {
        const size = buf.readUInt32BE(offset);
        const type = buf.toString('ascii', offset + 4, offset + 8);
        const start = offset + 8;
        const end = start + size + 4;
        if (end > buf.length)
            throw new Error('Truncated PNG chunk');
        const data = buf.subarray(start, start + size);
        if (type === 'IHDR') {
            if (size < 13)
                throw new Error('Invalid PNG IHDR');
            width = data.readUInt32BE(0);
            height = data.readUInt32BE(4);
            transparent = data[9] === 4 || data[9] === 6;
        }
        else if (type === 'tRNS') {
            transparent = true;
        }
        else if (type === 'acTL') {
            if (size < 8)
                throw new Error('Invalid APNG animation control');
            frameCount = data.readUInt32BE(0);
        }
        else if (type === 'fcTL') {
            if (size < 26)
                throw new Error('Invalid APNG frame control');
            const delayNum = data.readUInt16BE(20);
            const delayDen = data.readUInt16BE(22) || 100;
            delays.push(Math.round(delayNum * 1000 / delayDen));
        }
        else if (type === 'IDAT' && !frameCount) {
            return finishInspection(1, [], { ...(width ? { width } : {}), ...(height ? { height } : {}), transparent });
        }
        offset = end;
        if (type === 'IEND') {
            ended = true;
            break;
        }
    }
    if (!ended)
        throw new Error('Missing PNG trailer');
    if (!frameCount)
        return finishInspection(1, [], { ...(width ? { width } : {}), ...(height ? { height } : {}), transparent });
    if (delays.length !== frameCount)
        throw new Error('Invalid APNG frame count');
    return finishInspection(frameCount, delays, { ...(width ? { width } : {}), ...(height ? { height } : {}), transparent });
}

function inspectWebp(buf) {
    if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP')
        throw new Error('Invalid WebP header');
    const riffEnd = Math.min(buf.length, buf.readUInt32LE(4) + 8);
    if (riffEnd < 12)
        throw new Error('Invalid WebP container size');
    let offset = 12;
    let width;
    let height;
    let transparent = false;
    let animationFlag = false;
    const delays = [];
    let stillFrames = 0;
    while (offset < riffEnd) {
        if (offset + 8 > riffEnd)
            throw new Error('Truncated WebP chunk header');
        const type = buf.toString('ascii', offset, offset + 4);
        const size = buf.readUInt32LE(offset + 4);
        const start = offset + 8;
        const end = start + size;
        offset = end + (size & 1);
        if (end > riffEnd || offset > riffEnd)
            throw new Error('Truncated WebP chunk');
        if (type === 'VP8X') {
            if (size !== 10)
                throw new Error('Invalid VP8X chunk');
            const flags = buf[start];
            width = uint24(buf, start + 4) + 1;
            height = uint24(buf, start + 7) + 1;
            transparent ||= !!(flags & 0x10);
            animationFlag = !!(flags & 0x02);
        }
        else if (type === 'ANMF') {
            if (size < 16)
                throw new Error('Invalid ANMF chunk');
            delays.push(uint24(buf, start + 12));
            transparent ||= !!(buf[start + 15] & 1);
        }
        else if (type === 'VP8 ') {
            if (size < 10 || !buf.subarray(start + 3, start + 6).equals(Buffer.from([0x9d, 0x01, 0x2a])))
                throw new Error('Invalid VP8 keyframe dimensions');
            const frameWidth = buf.readUInt16LE(start + 6) & 0x3fff;
            const frameHeight = buf.readUInt16LE(start + 8) & 0x3fff;
            width ??= frameWidth;
            height ??= frameHeight;
            stillFrames++;
        }
        else if (type === 'VP8L') {
            if (size < 5 || buf[start] !== 0x2f)
                throw new Error('Invalid VP8L header');
            const bits = buf.readUInt32LE(start + 1);
            width ??= (bits & 0x3fff) + 1;
            height ??= ((bits >>> 14) & 0x3fff) + 1;
            transparent ||= !!(bits & (1 << 28));
            stillFrames++;
        }
    }
    const frames = animationFlag || delays.length ? delays.length : stillFrames;
    return finishInspection(frames, delays, {
        ...(width ? { width } : {}),
        ...(height ? { height } : {}),
        transparent,
    });
}

export function inspectAnimatedImage(input) {
    const buf = asBytes(input);
    if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.toString('ascii', 0, 6)))
        return inspectGif(buf);
    if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
        return inspectPng(buf);
    if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP')
        return inspectWebp(buf);
    return { animated: false, frames: 0, delays: [] };
}

export function selectFiveFrameIndices(frameCount) {
    const count = Math.max(0, Math.floor(Number(frameCount) || 0));
    if (!count)
        return [];
    return [...new Set(Array.from({ length: 5 }, (_, i) => Math.round(i * (count - 1) / 4)))].sort((a, b) => a - b);
}

export function spriteTileSize(animation) {
    const width = Number(animation?.width);
    const height = Number(animation?.height);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0)
        return { width: SPRITE_MAX_EDGE, height: SPRITE_MAX_EDGE };
    const scale = Math.min(1, SPRITE_MAX_EDGE / width, SPRITE_MAX_EDGE / height);
    return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

export function isTransparentYuv(y, u, v) {
    return y >= 245 && Math.abs(u - 128) <= 3 && Math.abs(v - 128) <= 3;
}

function ffmpegGraph(animation, hardware = true) {
    const indices = selectFiveFrameIndices(animation.frames);
    const select = indices.map((index) => `eq(n,${index})`).join('+');
    const tile = spriteTileSize(animation);
    return '[0:v]format=rgba,pad=ceil(iw/2)*2:ceil(ih/2)*2:(ow-iw)/2:(oh-ih)/2:color=black@0,split=4[fgMask][fgOverlay][bgSrc][sample];'
        + '[fgMask]alphaextract,split=3[alphaY][alphaU][alphaV];'
        + '[alphaU]scale=iw/2:ih/2[maskU];[alphaV]scale=iw/2:ih/2[maskV];'
        + '[alphaY][maskU][maskV]mergeplanes=map0s=0:map1s=1:map2s=2:map0p=0:map1p=0:map2p=0:format=yuv420p[mask];'
        + '[bgSrc]format=yuv420p,lutyuv=y=255:u=128:v=128[bg];'
        + (hardware
            ? '[bg][fgOverlay][mask]maskedmerge=planes=7,format=nv12,hwupload[hevc];'
            : '[bg][fgOverlay][mask]maskedmerge=planes=7,format=yuv420p[hevc];')
        + `[sample]select='${select}',scale=${tile.width}:${tile.height}:force_original_aspect_ratio=decrease,`
        + `pad=${tile.width}:${tile.height}:(ow-iw)/2:(oh-ih)/2:color=white,`
        + 'tile=3x2:padding=0:margin=0:color=white[sprite]';
}

function removeTmp(path) {
    return unlink(path).catch(() => undefined);
}

export async function encodeAnimatedToHevc({ inputPath, outputPath, animation, vaapiDevice = '/dev/dri/renderD128', signal }) {
    if (!Number.isInteger(animation?.frames) || animation.frames < 1)
        throw new TypeError('animation.frames must be a positive integer');
    if (signal?.aborted)
        throw signal.reason ?? new Error('Aborted');
    const tmpPath = `${outputPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp.m4v`;
    await mkdir(dirname(outputPath), { recursive: true });
    try {
        // /dev/dri/renderD128 通常是 root:render 0660。服务账号（如 NAS 上的
        // fn-deepseek-harness）不在 render 组时打不开设备，hevc_vaapi 会直接
        // 退出。设备不可用或硬编失败时退回 libx265 软编，否则整条动图收藏 +
        // 精灵图预览链路都会失败。
        let hardwareError;
        let sprite;
        if (canUseVaapi(vaapiDevice)) {
            try {
                sprite = await runFfmpegEncode(buildHevcEncodeArgs({ inputPath, outputPath: tmpPath, animation, hardware: true, vaapiDevice }), signal);
            }
            catch (error) {
                if (signal?.aborted)
                    throw error;
                hardwareError = error;
            }
        }
        if (!sprite) {
            try {
                sprite = await runFfmpegEncode(buildHevcEncodeArgs({ inputPath, outputPath: tmpPath, animation, hardware: false }), signal);
            }
            catch (error) {
                if (hardwareError)
                    throw new Error(`VAAPI encode failed (${hardwareError.message}); software encode failed (${error.message})`);
                throw error;
            }
        }
        await rename(tmpPath, outputPath);
        return { sprite, animation };
    }
    finally {
        await removeTmp(tmpPath);
    }
}

function canUseVaapi(device) {
    if (!device)
        return false;
    try {
        accessSync(device, fsConstants.R_OK | fsConstants.W_OK);
        return true;
    }
    catch {
        return false;
    }
}

function buildHevcEncodeArgs({ inputPath, outputPath, animation, hardware, vaapiDevice }) {
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y'];
    if (hardware)
        args.push('-vaapi_device', vaapiDevice);
    args.push('-i', inputPath, '-filter_complex', ffmpegGraph(animation, hardware), '-map', '[hevc]', '-an');
    if (hardware) {
        args.push('-c:v', 'hevc_vaapi', '-rc_mode', 'CQP', '-qp', '28', '-g', '1', '-bf', '0', '-pix_fmt', 'vaapi');
    }
    else {
        args.push('-c:v', 'libx265', '-preset', 'veryfast', '-crf', '28', '-g', '1', '-bf', '0', '-pix_fmt', 'yuv420p',
            '-x265-params', 'log-level=error');
    }
    args.push('-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
        '-tag:v', 'hvc1', '-fps_mode', 'passthrough', '-frames:v', String(animation.frames),
        '-bsf:v', 'hevc_metadata=colour_primaries=1:transfer_characteristics=13:matrix_coefficients=1',
        '-movflags', '+faststart', '-f', 'mp4', outputPath,
        '-map', '[sprite]', '-an', '-c:v', 'libwebp', '-preset', '0', '-quality', '45', '-lossless', '0',
        '-frames:v', '1', '-f', 'webp', 'pipe:1');
    return args;
}

async function runFfmpegEncode(args, signal) {
    const stdout = [];
    const stderr = [];
    let stdoutSize = 0;
    let stderrSize = 0;
    let outputFailed = false;
    let spawnError;
    const code = await new Promise((resolve, reject) => {
        const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, signal });
        child.stdout.on('data', (chunk) => {
            stdoutSize += chunk.length;
            if (stdoutSize > MAX_SPRITE_BYTES) {
                outputFailed = true;
                child.kill('SIGKILL');
                reject(new Error('Animated sticker sprite exceeds 32 MiB'));
                return;
            }
            if (!outputFailed)
                stdout.push(chunk);
        });
        child.stderr.on('data', (chunk) => {
            if (stderrSize < 64 * 1024) {
                const part = chunk.subarray(0, 64 * 1024 - stderrSize);
                stderr.push(part);
                stderrSize += part.length;
            }
        });
        child.once('error', (error) => {
            spawnError = error;
            reject(error);
        });
        child.once('close', (exitCode, exitSignal) => {
            if (spawnError)
                return;
            if (exitCode === 0)
                resolve(0);
            else {
                const detail = Buffer.concat(stderr).toString('utf8').trim();
                reject(new Error(`ffmpeg exited with ${exitSignal ?? exitCode}${detail ? `: ${detail}` : ''}`));
            }
        });
    });
    if (code !== 0)
        throw new Error('ffmpeg failed');
    const sprite = Buffer.concat(stdout);
    if (sprite.length < 12 || sprite.toString('ascii', 0, 4) !== 'RIFF' || sprite.toString('ascii', 8, 12) !== 'WEBP')
        throw new Error('ffmpeg did not produce a WebP sprite');
    return sprite;
}

async function acquireDecoder() {
    if (activeDecoders < MAX_ACTIVE_DECODERS && !decoderWaiters.length) {
        activeDecoders++;
        return;
    }
    await new Promise((resolve) => decoderWaiters.push(resolve));
}

function releaseDecoder() {
    const next = decoderWaiters.shift();
    if (next)
        next();
    else
        activeDecoders--;
}

async function openHevcDecoder(filePath, { Mp4Demuxer, VideoDecoder }) {
    let error;
    const pending = [];
    let onFrame;
    let packetCount = 0;
    const decoder = new VideoDecoder({
        output: (frame) => {
            const task = (async () => {
                try {
                    await onFrame?.(frame, decoder);
                }
                finally {
                    frame.close();
                }
            })();
            pending.push(task);
            task.catch((cause) => { error ??= cause; });
        },
        error: (cause) => { error ??= cause; },
    });
    const demuxer = new Mp4Demuxer({
        videoOutput: (chunk) => {
            packetCount++;
            decoder.decode(chunk);
        },
        error: (cause) => { error ??= cause; },
    });
    try {
        await demuxer.load(filePath);
        const config = demuxer.videoDecoderConfig;
        if (!config)
            throw new Error('MP4 has no video track');
        decoder.configure({ ...config, hardwareAcceleration: 'prefer-hardware' });
    }
    catch (cause) {
        decoder.close();
        demuxer.close();
        throw cause;
    }
    return {
        decoder,
        demuxer,
        setFrameHandler(handler) { onFrame = handler; },
        async pump(count) {
            if (error)
                throw error;
            const before = packetCount;
            await demuxer.demuxAsync(count);
            if (error)
                throw error;
            await decoder.flush();
            const results = await Promise.allSettled(pending.splice(0));
            const failed = results.find((result) => result.status === 'rejected');
            if (failed)
                throw failed.reason;
            if (error)
                throw error;
            return packetCount - before;
        },
        async close() {
            try {
                if (decoder.state !== 'closed')
                    decoder.close();
            }
            finally {
                demuxer.close();
                await Promise.allSettled(pending.splice(0));
            }
        },
    };
}

function frameGeometry(frame) {
    const format = frame.format;
    if (format !== 'I420' && format !== 'NV12')
        throw new Error(`Unsupported decoded pixel format: ${format}`);
    const width = frame.displayWidth || frame.codedWidth;
    const height = frame.displayHeight || frame.codedHeight;
    const codedWidth = frame.codedWidth;
    const codedHeight = frame.codedHeight;
    if (!width || !height || !codedWidth || !codedHeight)
        throw new Error(`Invalid YUV420 frame dimensions: ${width}x${height}`);
    return { format, width, height, codedWidth, codedHeight };
}

async function copyFrame(frame, destination) {
    const geometry = frameGeometry(frame);
    const size = frame.allocationSize();
    if (destination.length < size)
        throw new Error('Frame destination is too small');
    const target = destination.length === size ? destination : destination.subarray(0, size);
    const layouts = await frame.copyTo(target);
    return { ...geometry, data: target, layouts };
}

function yuvRgb(y, u, v, rgba, offset) {
    const c = y - 16;
    const d = u - 128;
    const e = v - 128;
    rgba[offset] = Math.max(0, Math.min(255, (298 * c + 409 * e + 128) >> 8));
    rgba[offset + 1] = Math.max(0, Math.min(255, (298 * c - 100 * d - 208 * e + 128) >> 8));
    rgba[offset + 2] = Math.max(0, Math.min(255, (298 * c + 516 * d + 128) >> 8));
}

function rawToRgba(raw, rgba, transparentPixels) {
    const { width, height, codedWidth, codedHeight, data } = raw;
    const yLayout = raw.layouts?.[0];
    const yOffset = yLayout?.offset ?? 0;
    const yStride = yLayout?.stride ?? codedWidth;
    const chromaWidth = codedWidth / 2;
    const chromaHeight = codedHeight / 2;
    const chromaStride = raw.format === 'NV12' ? codedWidth : chromaWidth;
    const uOffset = raw.layouts?.[1]?.offset ?? codedWidth * codedHeight;
    const vOffset = raw.format === 'NV12'
        ? uOffset + 1
        : uOffset + (raw.layouts?.[1]?.stride ?? chromaWidth) * chromaHeight;
    for (let py = 0; py < height; py++) {
        for (let px = 0; px < width; px++) {
            const source = py * width + px;
            const target = source * 4;
            const y = data[yOffset + py * yStride + px];
            const chromaY = py >> 1;
            const chromaX = px >> 1;
            const chromaIndex = uOffset + chromaY * chromaStride + (raw.format === 'NV12' ? chromaX * 2 : chromaX);
            const u = data[chromaIndex];
            const v = data[vOffset + chromaY * chromaStride + (raw.format === 'NV12' ? chromaX * 2 : chromaX)];
            const transparent = transparentPixels && isTransparentYuv(y, u, v);
            if (transparent) {
                rgba[target] = 0;
                rgba[target + 1] = 0;
                rgba[target + 2] = 0;
            }
            else {
                yuvRgb(y, u, v, rgba, target);
            }
            rgba[target + 3] = transparent ? 0 : 255;
        }
    }
}

function frameDelay(animation, index, frame) {
    const delay = animation.delays?.[index] ?? (frame.duration == null ? undefined : frame.duration / 1000);
    if (delay != null && Number.isFinite(delay))
        return Math.max(0, Math.round(delay));
    return Math.max(1, Math.round(1000 / (animation.fps || 10)));
}

export async function decodeHevcToGifBuffer(filePath, animation) {
    if (!Number.isInteger(animation?.frames) || animation.frames < 1)
        throw new TypeError('animation.frames must be a positive integer');
    const [{ Mp4Demuxer, VideoDecoder }, gifModule] = await Promise.all([
        import('@napi-rs/webcodecs'),
        import('gifenc'),
    ]);
    const { GIFEncoder, quantize, applyPalette } = gifModule.GIFEncoder ? gifModule : gifModule.default;
    await acquireDecoder();
    let session;
    try {
        session = await openHevcDecoder(filePath, { Mp4Demuxer, VideoDecoder });
        let gif = GIFEncoder();
        let arena;
        let rawScratch;
        let rgba;
        let indexed;
        let rawSize = 0;
        let frameIndex = 0;
        let largeFrames = false;
        let restarted = false;
        const writeFrame = async (frame) => {
            if (frameIndex >= animation.frames)
                throw new Error('Decoded more frames than expected');
            const geometry = frameGeometry(frame);
            const size = frame.allocationSize();
            if (!rawSize) {
                rawSize = size;
                if (animation.frames * size <= GIF_ARENA_LIMIT)
                    arena = Buffer.allocUnsafe(animation.frames * size);
                else
                    largeFrames = true;
            }
            if (size !== rawSize)
                throw new Error('Decoded frame size changed');
            let raw;
            if (largeFrames) {
                rawScratch ??= Buffer.allocUnsafe(size);
                raw = await copyFrame(frame, rawScratch);
            }
            else {
                raw = await copyFrame(frame, arena.subarray(frameIndex * size, (frameIndex + 1) * size));
            }
            if (!rgba || rgba.length !== geometry.width * geometry.height * 4) {
                // gifenc 按整个 ArrayBuffer 读取，不能使用 Node 的小 Buffer 内存池。
                rgba = new Uint8Array(geometry.width * geometry.height * 4);
                indexed = new Uint8Array(geometry.width * geometry.height);
            }
            rawToRgba(raw, rgba, true);
            const palette = quantize(rgba, 255);
            palette.unshift([0, 0, 0]);
            const pixels = applyPalette(rgba, palette);
            for (let pixel = 0; pixel < pixels.length; pixel++) {
                if (rgba[pixel * 4 + 3] === 0)
                    pixels[pixel] = 0;
            }
            indexed.set(pixels);
            gif.writeFrame(indexed, geometry.width, geometry.height, {
                palette,
                delay: frameDelay(animation, frameIndex, frame),
                repeat: 0,
                transparent: true,
                transparentIndex: 0,
                dispose: 2,
            });
            frameIndex++;
        };
        session.setFrameHandler(writeFrame);
        const firstCount = await session.pump(1);
        if (!firstCount)
            throw new Error('MP4 contains no decodable video frames');
        const restartLargeDecode = async () => {
            if (!largeFrames || restarted)
                return;
            await session.close();
            session = await openHevcDecoder(filePath, { Mp4Demuxer, VideoDecoder });
            gif = GIFEncoder();
            frameIndex = 0;
            restarted = true;
            session.setFrameHandler(writeFrame);
        };
        await restartLargeDecode();
        while (frameIndex < animation.frames) {
            const emitted = await session.pump(DECODE_BATCH_SIZE);
            if (!emitted)
                break;
            await restartLargeDecode();
        }
        if (frameIndex !== animation.frames)
            throw new Error(`Decoded ${frameIndex} of ${animation.frames} expected frames`);
        gif.finish();
        return Buffer.from(gif.bytesView());
    }
    finally {
        try {
            if (session)
                await session.close();
        }
        finally {
            releaseDecoder();
        }
    }
}

async function encodeSpriteWebp(canvas, encodeWebp, initWebp) {
    if (!webpReady) {
        webpReady = (async () => {
            const entry = fileURLToPath(import.meta.resolve('@jsquash/webp/encode.js'));
            const wasm = await readFile(join(dirname(entry), 'codec/enc/webp_enc.wasm'));
            return initWebp(await WebAssembly.compile(wasm));
        })().catch((error) => {
            webpReady = undefined;
            throw error;
        });
    }
    await webpReady;
    // Jimp 1.6 没有 WebP 编码器，libwebp WASM 保持整条精灵图链路都在内存中。
    return Buffer.from(await encodeWebp({
        width: canvas.bitmap.width,
        height: canvas.bitmap.height,
        data: canvas.bitmap.data,
    }, { quality: 45 }));
}

export async function renderSpriteFromHevcBuffer(filePath, animation) {
    if (!Number.isInteger(animation?.frames) || animation.frames < 1)
        throw new TypeError('animation.frames must be a positive integer');
    const [{ Mp4Demuxer, VideoDecoder }, { default: encodeWebp, init: initWebp }] = await Promise.all([
        import('@napi-rs/webcodecs'),
        import('@jsquash/webp/encode.js'),
    ]);
    await acquireDecoder();
    let session;
    try {
        session = await openHevcDecoder(filePath, { Mp4Demuxer, VideoDecoder });
        const wanted = selectFiveFrameIndices(animation.frames);
        const tile = spriteTileSize(animation);
        const selected = new Map();
        let frameIndex = 0;
        session.setFrameHandler(async (frame) => {
            const index = frameIndex++;
            if (index >= animation.frames)
                throw new Error('Decoded more frames than expected');
            if (!wanted.includes(index))
                return;
            const { width, height } = frameGeometry(frame);
            const rgba = Buffer.allocUnsafe(width * height * 4);
            await frame.copyTo(rgba, { format: 'RGBA' });
            const image = new Jimp({ width, height, data: rgba });
            image.resize({ w: tile.width, h: tile.height });
            selected.set(index, image);
        });
        while (frameIndex < animation.frames) {
            const emitted = await session.pump(DECODE_BATCH_SIZE);
            if (!emitted)
                break;
        }
        if (frameIndex !== animation.frames)
            throw new Error(`Decoded ${frameIndex} of ${animation.frames} expected frames`);
        const canvas = new Jimp({ width: tile.width * 3, height: tile.height * 2, color: 0xffffffff });
        for (const [index, image] of selected) {
            const slot = wanted.indexOf(index);
            canvas.composite(image, (slot % 3) * tile.width, Math.floor(slot / 3) * tile.height);
        }
        return await encodeSpriteWebp(canvas, encodeWebp, initWebp);
    }
    finally {
        try {
            if (session)
                await session.close();
        }
        finally {
            releaseDecoder();
        }
    }
}
