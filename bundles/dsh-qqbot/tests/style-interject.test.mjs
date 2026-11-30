import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import onOutbound from '../dist/features/builtin-outbound.js';
import { makeOutboundCtx } from '../dist/features/ext-outbound.js';

function loadOutboundCaps() {
    const source = readFile(new URL('../dist/transport/outbound.js', import.meta.url), 'utf8');
    return source.then((text) => {
        const start = text.indexOf('function outboundExtCaps');
        const end = text.indexOf('/**\n * 出站路由器', start);
        assert.ok(start >= 0 && end > start);
        const context = {
            createUserMessage: ({ content, source }) => ({ content, source }),
        };
        vm.runInNewContext(`${text.slice(start, end)}\n;globalThis.outboundExtCaps = outboundExtCaps;`, context);
        return context.outboundExtCaps;
    });
}

test('风格检查优先把重写反馈插进当前回合', async () => {
    const calls = { interject: [], wake: 0, next: 0 };
    const base = {
        phase: 'send',
        source: 'assistant/message',
        target: { scope: 'group', peerId: 'style-interject-regression' },
        logger: { info() {}, warn() {} },
        annihilate: () => true,
        appendWake: async () => { calls.wake++; return true; },
    };
    await onOutbound({ ...base, text: '坏死了' }, async () => { calls.next++; });
    await onOutbound({
        ...base,
        text: '羞死了',
        appendInterject: async (text) => { calls.interject.push(text); return true; },
    }, async () => { calls.next++; });
    assert.equal(calls.next, 1);
    assert.equal(calls.wake, 0);
    assert.equal(calls.interject.length, 1);
    assert.match(calls.interject[0], /系统风格检查/);
});

test('出站上下文向扩展暴露 appendInterject', async () => {
    const ctx = makeOutboundCtx('正文', { appendInterject: async () => true });
    assert.equal(await ctx.appendInterject('重写'), true);
});

test('appendInterject 在活跃回合优先 steer，空闲时才 followup', async () => {
    const outboundExtCaps = await loadOutboundCaps();
    const calls = [];
    const agent = {
        status: 'running',
        steer(message) { calls.push(['steer', message]); },
        inject(message) { calls.push(['inject', message]); },
        followup(message) { calls.push(['followup', message]); },
    };
    const record = { turnActive: true, agent };
    const caps = outboundExtCaps(record, {});
    assert.equal(await caps.appendInterject('立即重写'), true);
    assert.deepEqual(calls.map(([kind]) => kind), ['steer']);
    assert.equal(calls[0][1].content[0].text, '立即重写');

    calls.length = 0;
    record.turnActive = false;
    agent.status = 'idle';
    assert.equal(await caps.appendInterject('下轮处理'), true);
    assert.deepEqual(calls.map(([kind]) => kind), ['followup']);

    calls.length = 0;
    assert.equal(await caps.appendWake('正常唤醒'), true);
    assert.deepEqual(calls.map(([kind]) => kind), ['followup']);
});
