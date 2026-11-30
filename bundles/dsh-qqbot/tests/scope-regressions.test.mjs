import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const root = new URL('../', import.meta.url);

/** 按函数名截出源码块（靠花括号配对，够用于本仓库的 dist 输出）。 */
function functionSource(source, name) {
    const start = source.search(new RegExp(`function\\s+${name}\\s*\\(`));
    assert.ok(start >= 0, `找不到函数 ${name}`);
    const open = source.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < source.length; i += 1) {
        if (source[i] === '{')
            depth += 1;
        else if (source[i] === '}') {
            depth -= 1;
            if (depth === 0)
                return source.slice(start, i + 1);
        }
    }
    throw new Error(`函数 ${name} 花括号未闭合`);
}

/** 去掉注释再判：注释里提到 config 是合法的（本次修复的说明就写在注释里）。 */
function stripComments(code) {
    return code
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|\s)\/\/.*$/gm, '$1');
}

test('assembleAgentBody 作用域里不能出现裸 config', async () => {
    // 2.6.5 线上事故：这里写了 stickerDirOf(config)，而函数签名只有 stickerDir
    // ⇒ 每条消息都抛 ReferenceError，表现为"收不到任何消息"。
    const src = await readFile(new URL('./dist/transport/inbound.js', root), 'utf8');
    const body = stripComments(functionSource(src, 'assembleAgentBody'));
    assert.doesNotMatch(body, /(?<![.\w])config(?![\w])/, 'assembleAgentBody 里不允许引用 config');
    assert.doesNotMatch(body, /(?<![.\w])peerId(?![\w:])/, 'assembleAgentBody 里不允许引用未定义的 peerId');
    assert.match(body, /quotePeerId/, 'assembleAgentBody 应从 msg 派生 quotePeerId');
});

test('attachmentNote 作用域里不能出现裸 config', async () => {
    // 同一类事故：模块级函数里用了 stickerDirOf(config)，调用方没传 config
    const src = await readFile(new URL('./dist/gateway/debounce.js', root), 'utf8');
    const body = stripComments(functionSource(src, 'attachmentNote'));
    assert.doesNotMatch(body, /(?<![.\w])config(?![\w])/, 'attachmentNote 里不允许引用 config');
    assert.match(body, /stickerDir/, 'attachmentNote 应当使用调用方传入的 stickerDir');
});

test('会话句柄销毁不再假定 dispose() 返回 Promise', async () => {
    const src = await readFile(new URL('./dist/session/session-manager.js', root), 'utf8');
    assert.match(src, /function disposeHandle\(/, '应当存在 disposeHandle 兜底');
    assert.doesNotMatch(src, /\.dispose\(\)\.catch\(\(\) => \{ \}\);/, 'dispose() 可能返回 void，不能直接 .catch');
});

test('入站失败路径会把堆栈写进诊断文件', async () => {
    const debounceSrc = await readFile(new URL('./dist/gateway/debounce.js', root), 'utf8');
    const inboundSrc = await readFile(new URL('./dist/transport/inbound.js', root), 'utf8');
    // flush 失败：既要进 debug 开关的日志，也要进统一诊断
    assert.match(debounceSrc, /flush 失败 key=\$\{key\}/);
    assert.match(debounceSrc, /qqbot-inbound-diag/);
    // 建会话失败 / 正文为空：必须有落盘
    assert.match(inboundSrc, /建会话失败/);
    assert.match(inboundSrc, /正文为空丢弃/);
});
