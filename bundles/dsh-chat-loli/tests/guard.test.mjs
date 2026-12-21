import assert from 'node:assert/strict';
import test from 'node:test';
import { apply } from '../lib/guard.js';

/**
 * 宿主 ctx 的替身。tools 只提供目标版本真实存在的方法：
 * DSH 0.2.x 只有 schemas()，0.3 起只有 getAll()。
 */
function makeHost(tools) {
  const handlers = new Map();
  const ctx = {
    agentPresets: {
      composedPreset: () => 'dsh-chat-loli',
      inspectCompositions: () => [{ id: 'dsh-chat-loli' }],
    },
    agents: { get: () => undefined },
    tools,
    logger: { info: () => {}, warn: () => {} },
    on: (name, fn) => {
      handlers.set(name, fn);
      return () => {};
    },
  };
  return { ctx, handlers };
}

function makeAgent(restrictCalls) {
  return {
    ctx: {
      tools: {
        restrict: (filter) => {
          restrictCalls.push(filter);
          return () => {};
        },
      },
    },
  };
}

function dsh03Tools(names) {
  return {
    getAll: () => names.map((name) => ({ name })),
  };
}

function dsh02Tools(names) {
  return {
    schemas: () => names.map((name) => ({ name })),
  };
}

test('0.3 host: denies host-level tools through ctx.tools.getAll()', () => {
  const calls = [];
  const { ctx, handlers } = makeHost(dsh03Tools(['terminal_open', 'cua_click', 'web_search']));
  apply(ctx, { preset: 'dsh-chat-loli', keep: [] });
  handlers.get('agent/created')({ agent: makeAgent(calls) });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].deny, ['terminal_open', 'cua_click', 'web_search']);
});

test('0.2 host: still denies through the legacy ctx.tools.schemas()', () => {
  const calls = [];
  const { ctx, handlers } = makeHost(dsh02Tools(['terminal_open', 'cua_click']));
  apply(ctx, { preset: 'dsh-chat-loli', keep: [] });
  handlers.get('agent/created')({ agent: makeAgent(calls) });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].deny, ['terminal_open', 'cua_click']);
});

test('keeps configured tools and never passes the reserved run_code name', () => {
  const calls = [];
  const { ctx, handlers } = makeHost(dsh03Tools(['terminal_open', 'lan_gateway', 'run_code']));
  apply(ctx, { preset: 'dsh-chat-loli', keep: ['lan_gateway'] });
  handlers.get('agent/created')({ agent: makeAgent(calls) });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].deny, ['terminal_open']);
});

test('a throwing tool listing is contained and leaves the agent untouched', () => {
  const calls = [];
  const { ctx, handlers } = makeHost({
    getAll: () => {
      throw new Error('ToolsRegistryUnavailableError');
    },
  });
  apply(ctx, { preset: 'dsh-chat-loli', keep: [] });
  assert.doesNotThrow(() => handlers.get('agent/created')({ agent: makeAgent(calls) }));
  assert.equal(calls.length, 0);
});
