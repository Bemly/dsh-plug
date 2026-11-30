import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply, provideSharedService } from '../lib/rag-memory.js';

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'rag-memory-service-'));

/** 只装 apply() 真正会用到的成员: effect / provide / tools / systemPrompt / on / llm */
function makeCtx({ provide, onProvide } = {}) {
    const calls = { register: 0, variable: 0, event: 0 };
    const ctx = {
        effect: (fn) => {
            fn();
            return { dispose: async () => { } };
        },
        provide: provide === undefined
            ? (name, value) => {
                onProvide?.(name, value);
                return () => { };
            }
            : provide,
        tools: { register: () => { calls.register += 1; } },
        systemPrompt: { variable: () => { calls.variable += 1; return () => { }; } },
        on: () => { calls.event += 1; return () => { }; },
        llm: {},
    };
    return { ctx, calls };
}

function captureWarn(fn) {
    const rows = [];
    const before = console.warn;
    console.warn = (msg) => rows.push(String(msg));
    try {
        fn();
    }
    finally {
        console.warn = before;
    }
    return rows;
}

test('never registers the root service when the name is free', () => {
    const seen = [];
    const out = provideSharedService(
        { provide: (name, value) => { seen.push([name, value]); return () => { }; } },
        { embedText: async () => null },
    );
    assert.equal(out, undefined);
    assert.deepEqual(seen, []);
});

test('never calls provide even when it would collide', () => {
    const rows = captureWarn(() => {
        const out = provideSharedService(
            {
                provide: () => {
                    throw new Error('service "conanRag" has been registered at <agent=dsh-loli>');
                },
            },
            { embedText: async () => null },
        );
        assert.equal(out, undefined);
    });
    assert.deepEqual(rows, []);
});

test('is a no-op when the scope has no provide', () => {
    assert.equal(provideSharedService({}, { embedText: async () => null }), undefined);
    assert.equal(provideSharedService(undefined, { embedText: async () => null }), undefined);
});

test('apply() still boots the plugin when conanRag is already taken by another session', () => {
    const { ctx, calls } = makeCtx({
        provide: () => {
            throw new Error('service "conanRag" has been registered at <agent=dsh-loli>');
        },
    });
    const rows = captureWarn(() => assert.doesNotThrow(() => apply(ctx, { storeFile: 'rag-memory-service-test.json' })));
    assert.deepEqual(rows, []);
    // 预设实例化不能因为服务注册失败而半途崩掉 —— 记忆工具与事件钩子都得照常挂上
    assert.ok(calls.register > 0, 'rag_memory_* 工具仍应注册');
    assert.ok(calls.event > 0, 'session/event 监听仍应挂上');
});

test('apply() never provides conanRag into the preset root realm', () => {
    const seen = [];
    const { ctx } = makeCtx({ onProvide: (name, value) => seen.push([name, typeof value?.scoreValue]) });
    apply(ctx, { storeFile: 'rag-memory-service-test.json' });
    assert.deepEqual(seen, []);
});
