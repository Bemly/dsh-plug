/**
 * 被引用消息里的**图片预取**（2026-10-01 主人要求：「为什么没尽可能地转换成本地路径」）。
 *
 * 场景：有人引用一张图问"这是啥" —— 那张图我们**可能从没收藏过**（别人发的、闸门外、采集关过），
 *   image-path-cache 与图库台账都查不到 → 引用块里只能回退 QQ 的长链接
 *   （`multimedia.nt.qq.com.cn/download?…&rkey=…`，又长又会过期，AI 读不了图）。
 *
 * 做法：入站时（引用解析之后、**拼上下文之前**）异步把被引用的图片**下载到本地**
 *   `{dataRoot}/.qqbot/referenced/<sha1>.<ext>`，并 `rememberImagePath(url → 本地路径)` ——
 *   之后同步的 buildQuotePart / media-history 就能给出本地路径，AI 直接读图。
 *
 * 边界：只处理 http(s) 的**图片**附件；最多 {@link MAX_IMAGES} 张、每张 {@link TIMEOUT_MS} 超时；
 *   已缓存过的直接跳过；任何失败都静默（引用块照旧回退 URL，不影响主链）。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lookupImagePath, rememberImagePath } from '../features/image-path-cache.js';
import { fetchSafeBytes } from '../features/sticker-store.js';
import { normalizeStaticImage } from '../features/static-sticker-webp.js';
/** 一次最多预取几张（防有人引用一堆图拖慢入站） */
const MAX_IMAGES = 3;
/** 单张下载超时 */
const TIMEOUT_MS = 8000;
/**
 * 预取目录里保留多少天（★ 2026-11-14 修：原来**只写不删**，长跑后 `.qqbot/referenced/` 会无限涨）。
 * 内容寻址（sha1）所以同一张图不会重复写入；这里只负责回收"再也不会被引用到"的旧文件。
 * 每 24 小时最多清理一次，避免每次入站都读目录。
 */
const KEEP_DAYS = 7;
const PRUNE_INTERVAL_MS = 24 * 3600 * 1000;
// ★★ 2026-11-14（CodeRabbit）：**按目录分别记**清理时间 ——
//   原来是模块级单值，同进程两个实例共用：A 清理后 24h 内 B 直接 return，
//   B 的过期图片会长期留在盘上（今天一整天的老毛病：模块级状态没按实例分桶）。
const lastPruneAtByDir = new Map();
function isImageAtt(a) {
    const ct = String(a?.contentType ?? '').toLowerCase();
    const url = String(a?.url ?? '');
    if (ct.startsWith('image/'))
        return true;
    // contentType 不可信（QQ 群聊图片实测会报 'file'）→ 再用文件名 / URL 扩展名兜底
    const name = String(a?.filename ?? url).split(/[?#]/)[0] ?? '';
    return /\.(jpe?g|png|gif|webp|bmp)$/i.test(name);
}
function extOf(a) {
    const ct = String(a?.contentType ?? '').toLowerCase();
    if (ct.includes('png'))
        return '.png';
    if (ct.includes('gif'))
        return '.gif';
    if (ct.includes('webp'))
        return '.webp';
    if (ct.includes('bmp'))
        return '.bmp';
    const name = String(a?.filename ?? a?.url ?? '').split(/[?#]/)[0] ?? '';
    const m = name.match(/\.(jpe?g|png|gif|webp|bmp)$/i);
    return m && m[1] ? '.' + m[1].toLowerCase() : '.jpg';
}
function writeAtomic(file, buf) {
    const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    try {
        writeFileSync(tmp, buf);
        renameSync(tmp, file);
    }
    finally {
        try { unlinkSync(tmp); } catch { /* already renamed or not created */ }
    }
}
async function normalizePrefetchedImage(buf, options = {}) {
    const ext = detectImageExt(buf, '');
    const normalized = await (options.normalizeStaticImage ?? normalizeStaticImage)(buf, { formatHint: ext.replace(/^\./, '') });
    // Animated prefetch has no gallery/M4V record; retain its existing container behavior.
    if (normalized.skipped) {
        if (!ext)
            throw new Error('unsupported animated image');
        return { buffer: buf, hash: createHash('sha256').update(buf).digest('hex'), ext };
    }
    return { buffer: normalized.buffer, hash: normalized.hash, ext: '.webp' };
}
/**
 * 把被引用的图片预取到本地（幂等；已缓存/非图片/非 http 的直接跳过）。
 * @returns 成功预取的张数
 */
export async function prefetchQuoteImages(quote, dataRoot, logger, options = {}) {
    const atts = Array.isArray(quote?.attachments) ? quote.attachments : [];
    if (!atts.length || !dataRoot)
        return 0;
    let done = 0;
    // ★★ 2026-11-14（CodeRabbit）：**先清理，再检查/写入** ——
    //   原来清理在写入之后：同内容文件刚好超过 KEEP_DAYS 且 URL 缓存已过期时，
    //   会「判已存在 → 跳过写入 → 立刻被清理删掉 → 仍然 remember 这个已删路径」。
    //   放到循环前（内部有 24h 限流，只会真扫一次）。
    try {
        pruneOldReferenced(join(dataRoot, '.qqbot', 'referenced'));
    }
    catch { /* 清理失败不影响预取 */ }
    for (const a of atts) {
        if (done >= MAX_IMAGES)
            break;
        const url = String(a?.url ?? '').trim();
        if (!/^https?:\/\//i.test(url))
            continue; // 已经是本机路径 / 非 http → 无需预取
        if (!isImageAtt(a))
            continue;
        if (lookupImagePath(url, undefined, dataRoot))
            continue; // 缓存已有 → 同步侧本来就能命中
        try {
            const { buf, contentType } = await (options.fetchBytes ?? fetchSafeBytes)(url, 12 * 1024 * 1024, TIMEOUT_MS);
            if (buf.length === 0) {
                logger?.debug?.('[引用图片预取] 空响应, 跳过');
                continue;
            }
            if (!detectImageExt(buf, contentType))
                continue;
            const normalized = await normalizePrefetchedImage(buf, options);
            const dir = join(dataRoot, '.qqbot', 'referenced');
            mkdirSync(dir, { recursive: true });
            const file = join(dir, normalized.hash + normalized.ext);
            // Content addressed by final bytes; static files are always metadata-free WebP.
            if (!existsSync(file))
                writeAtomic(file, normalized.buffer);
            rememberImagePath(url, file, dataRoot);
            if (options.cacheScope && options.cacheScope !== dataRoot)
                rememberImagePath(url, file, options.cacheScope);
            done++;
            logger?.debug?.(`[引用图片预取] 已落盘 ${file} (${normalized.buffer.length}B)`);
        }
        catch (e) {
            logger?.debug?.(`[引用图片预取] 失败(忽略): ${e instanceof Error ? e.message : String(e)}`);
        }
    }
    return done;
}
/** 一次最多预取几张合并转发/正文内嵌图 */
const MAX_CONTENT_IMAGES = 6;
function detectImageExt(buf, contentType) {
    // 魔数优先：QQ 的 Content-Type 和 URL 后缀都可能是错的。
    if (buf.length >= 12) {
        if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)
            return '.png';
        if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)
            return '.jpg';
        if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38)
            return '.gif';
        if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP')
            return '.webp';
        if (buf[0] === 0x42 && buf[1] === 0x4d)
            return '.bmp';
    }
    const ct = String(contentType ?? '').toLowerCase();
    if (ct.includes('png'))
        return '.png';
    if (ct.includes('gif'))
        return '.gif';
    if (ct.includes('webp'))
        return '.webp';
    if (ct.includes('bmp'))
        return '.bmp';
    if (ct.includes('jpeg') || ct.includes('jpg'))
        return '.jpg';
    return '';
}
/**
 * 预取消息正文（如合并转发 `[群聊的聊天记录]`）里附带的 QQ 多媒体图片 URL，
 * 自动落盘到 `{dataRoot}/.qqbot/referenced/<sha1>.<ext>`，并把正文里的 `URL:https://...`
 * 直接替换为本地路径，方便模型直接调用 `read_image` 查看，无需手动 curl。
 */
export async function prefetchContentImages(content, dataRoot, logger, options = {}) {
    if (typeof content !== 'string' || !dataRoot || !content.includes('multimedia.nt.qq.com.cn/download?'))
        return content;
    const re = /https:\/\/multimedia\.nt\.qq\.com\.cn\/download\?[^\s\]）)]+/g;
    const urls = [];
    let m;
    while ((m = re.exec(content)) !== null) {
        const u = m[0];
        if (!urls.includes(u))
            urls.push(u);
    }
    if (!urls.length)
        return content;
    try {
        pruneOldReferenced(join(dataRoot, '.qqbot', 'referenced'));
    }
    catch { /* 清理失败不影响预取 */ }
    let out = content;
    let done = 0;
    for (const url of urls) {
        if (done >= MAX_CONTENT_IMAGES)
            break;
        let file = lookupImagePath(url, undefined, dataRoot);
        if (!file || !existsSync(file)) {
            try {
                const { buf, contentType } = await (options.fetchBytes ?? fetchSafeBytes)(url, 12 * 1024 * 1024, TIMEOUT_MS);
                if (buf.length === 0)
                    continue;
                if (!detectImageExt(buf, contentType))
                    continue; // 非图片（如视频/文件）跳过
                const normalized = await normalizePrefetchedImage(buf, options);
                const dir = join(dataRoot, '.qqbot', 'referenced');
                mkdirSync(dir, { recursive: true });
                file = join(dir, normalized.hash + normalized.ext);
                if (!existsSync(file))
                    writeAtomic(file, normalized.buffer);
                rememberImagePath(url, file, dataRoot);
                logger?.debug?.(`[正文图片预取] 已落盘 ${file} (${normalized.buffer.length}B)`);
            }
            catch (e) {
                logger?.debug?.(`[正文图片预取] 失败(忽略): ${e instanceof Error ? e.message : String(e)}`);
                continue;
            }
        }
        if (file) {
            out = out.split(`URL:${url}`).join(`本地路径:${file}`).split(url).join(file);
            done++;
        }
    }
    return out;
}
/** 回收预取目录里的旧图片（超过 {@link KEEP_DAYS} 天；24 小时内最多扫一次） */
function pruneOldReferenced(dir) {
    const now = Date.now();
    const last = lastPruneAtByDir.get(dir) ?? 0;
    if (now - last < PRUNE_INTERVAL_MS)
        return;
    lastPruneAtByDir.set(dir, now);
    const cutoff = now - KEEP_DAYS * 24 * 3600 * 1000;
    try {
        for (const name of readdirSync(dir)) {
            const f = join(dir, name);
            try {
                if (statSync(f).mtimeMs < cutoff)
                    unlinkSync(f);
            }
            catch { /* 单个失败不影响其它 */ }
        }
    }
    catch { /* 目录读不了就算了，别影响预取 */ }
}
//# sourceMappingURL=quote-images.js.map