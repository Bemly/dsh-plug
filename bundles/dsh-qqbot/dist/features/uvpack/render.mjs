/**
 * render.mjs — 将打包布局渲染为带清晰序号角标的合成 JPEG 图
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Jimp, loadFont } from 'jimp';
import { SANS_16_WHITE, SANS_32_WHITE } from 'jimp/fonts';

let font16Promise = null;
let font32Promise = null;
let webpDecoderReady;

async function decodeWebp(buf) {
    if (!webpDecoderReady) {
        webpDecoderReady = (async () => {
            const entry = fileURLToPath(import.meta.resolve('@jsquash/webp/decode.js'));
            const wasm = await readFile(join(dirname(entry), 'codec/dec/webp_dec.wasm'));
            const { default: decode, init } = await import('@jsquash/webp/decode.js');
            await init(await WebAssembly.compile(wasm));
            return decode;
        })().catch((error) => {
            webpDecoderReady = undefined;
            throw error;
        });
    }
    const decode = await webpDecoderReady;
    const input = buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength ? buf.buffer : buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    const rgba = await decode(input);
    return new Jimp({ width: rgba.width, height: rgba.height, data: Buffer.from(rgba.data.buffer, rgba.data.byteOffset, rgba.data.byteLength) });
}

export async function readCompositeSource(source) {
    if (source && typeof source === 'object' && source.bitmap && typeof source.clone === 'function')
        return source;
    const buf = typeof source === 'string' ? await readFile(source)
        : Buffer.isBuffer(source) ? source : Buffer.from(source);
    if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP')
        return decodeWebp(buf);
    return Jimp.read(buf);
}

function getFonts() {
    if (!font16Promise) font16Promise = loadFont(SANS_16_WHITE);
    if (!font32Promise) font32Promise = loadFont(SANS_32_WHITE);
    return Promise.all([font16Promise, font32Promise]);
}

/**
 * 渲染合成图并返回 JPEG（默认）或无损 PNG Buffer
 * @param {Array<Jimp>} jimpImgs
 * @param {object} result pack() 返回结果
 * @param {object} opts
 */
export async function renderCompositeBuffer(
    jimpImgs,
    result,
    { quality = 90, bg = 0xffffffff, label = true, labels = null, format = 'jpeg' } = {}
) {
    const { canvas: c, placements } = result;
    const canvas = new Jimp({ width: c.W, height: c.H, color: bg });
    const [font16, font32] = label ? await getFonts() : [null, null];

    for (const p of placements) {
        const source = jimpImgs[p.idx];
        const src = await readCompositeSource(source);
        const im = source && typeof source === 'object' && source.bitmap ? src.clone() : src;
        const scale = Math.min(p.w / im.bitmap.width, p.h / im.bitmap.height);
        const w = Math.max(1, Math.min(p.w, Math.round(im.bitmap.width * scale)));
        const h = Math.max(1, Math.min(p.h, Math.round(im.bitmap.height * scale)));
        if (im.bitmap.width !== w || im.bitmap.height !== h)
            im.resize({ w, h });
        canvas.composite(im, p.x + Math.floor((p.w - w) / 2), p.y + Math.floor((p.h - h) / 2));

        if (label) {
            const text = String(labels?.[p.idx] ?? p.idx + 1);
            const useLarge = Math.min(p.w, p.h) >= 400;
            const font = useLarge ? font32 : font16;
            const padX = useLarge ? 10 : 6;
            const padY = useLarge ? 6 : 4;
            const charW = useLarge ? 20 : 10;
            const textH = useLarge ? 32 : 16;
            const badgeW = Math.max(1, Math.min(p.w, text.length * charW + padX * 2));
            const badgeH = Math.max(1, Math.min(p.h, textH + padY * 2));
            const badge = new Jimp({ width: badgeW, height: badgeH, color: 0x000000b8 });
            const labelX = Math.min(padX, Math.max(0, badgeW - 1));
            const labelY = Math.min(padY, Math.max(0, badgeH - 1));
            try {
                badge.print({ font, x: labelX, y: labelY, text });
            }
            catch { /* 极小图块无法放字，保留背景块语义 */ }
            const badgeX = p.x + Math.min(4, Math.max(0, p.w - badgeW));
            const badgeY = p.y + Math.min(4, Math.max(0, p.h - badgeH));
            canvas.composite(badge, badgeX, badgeY);
        }
    }

    return canvas.getBuffer(format === 'png' ? 'image/png' : 'image/jpeg', { quality });
}

/**
 * 渲染合成图并写入 outPath，返回文件字节数
 * @param {Array<Jimp>} jimpImgs
 * @param {object} result pack() 返回结果
 * @param {object} opts
 */
export async function renderComposite(
    jimpImgs,
    result,
    { outPath, quality = 90, bg = 0xffffffff, label = true, labels = null, format = 'jpeg' } = {}
) {
    const buf = await renderCompositeBuffer(jimpImgs, result, { quality, bg, label, labels, format });
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, buf);
    return buf.length;
}
