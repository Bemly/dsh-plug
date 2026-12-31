import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { PRESETS } from '../lib/whale-loli/presets.js';

const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

function presetBlock(id) {
  const start = patch.indexOf(`        id: ${id}\n`);
  assert.notEqual(start, -1, `preset ${id} must exist`);
  const end = patch.indexOf('\n- insert:', start);
  return patch.slice(start, end === -1 ? undefined : end);
}

test('dsh-loli preset does not enable the time-context component', () => {
  assert.doesNotMatch(presetBlock('dsh-loli'), /@deepseek-ai\/dsh-time-context/);
});

test('dsh-loli preset drops plugins removed in DSH 0.4', () => {
  const block = presetBlock('dsh-loli').replace(/^\s*#.*$/gm, '');
  assert.doesNotMatch(block, /@deepseek-ai\/dsh-workflow-ptc/);
  assert.doesNotMatch(block, /@deepseek-ai\/dsh-tool-workflow/);
  assert.doesNotMatch(block, /workflowEngine/);
  // 其它仍在 0.4 里的子代理工具必须保留
  assert.match(block, /@deepseek-ai\/dsh-tool-subagent-control/);
  assert.match(block, /@deepseek-ai\/dsh-tool-subagent/);
});

test('bundle registers all six presets with unique ids', () => {
  const ids = [...patch.matchAll(/^        id: (.+)$/gm)].map((m) => m[1].trim());
  const expected = [
    'dsh-chat-loli',
    'dsh-chat-mama',
    'dsh-loli',
    '鲸鱼娘Agent预设',
    '鲸鱼娘活人版Agent预设',
    '鲸鱼娘涩涩版Agent预设',
  ];
  for (const id of expected) assert.ok(ids.includes(id), `missing preset id ${id}`);
  assert.equal(new Set(ids).size, ids.length, 'preset ids must be unique');
});

test('migrated whale-loli presets keep ids, order and memory file names untouched', () => {
  assert.deepEqual(
    PRESETS.map(({ id, order, memoryFile, memoryVariable }) => ({ id, order, memoryFile, memoryVariable })),
    [
      { id: '鲸鱼娘Agent预设', order: 5, memoryFile: 'whale-loli.md', memoryVariable: 'whale_memory' },
      {
        id: '鲸鱼娘活人版Agent预设',
        order: 6,
        memoryFile: 'whale-loli-v2-live.md',
        memoryVariable: 'whale_memory_v2',
      },
      {
        id: '鲸鱼娘涩涩版Agent预设',
        order: 7,
        memoryFile: 'whale-loli-v3-naughty.md',
        memoryVariable: 'whale_memory_v3',
      },
    ],
  );
  for (const id of ['鲸鱼娘Agent预设', '鲸鱼娘活人版Agent预设', '鲸鱼娘涩涩版Agent预设']) {
    assert.match(presetBlock(id), /name: 'dsh-chat-loli\/whale-loli'/);
  }
  const memoryRows = patch.match(/name: 'dsh-chat-loli\/whale-loli'/g) ?? [];
  assert.equal(memoryRows.length, 3, 'each migrated preset mounts its own memory row');
  assert.doesNotMatch(patch, /name: 'dsh-whale-loli'/);
});

test('manifest declares only a minimum DSH version so newer releases load without a new build', () => {
  assert.equal(pkg.engines.dsh, '>=0.1.7-0');
  for (const [name, range] of Object.entries(pkg.peerDependencies)) {
    assert.match(range, /^>=/, `${name} peer range must be open-ended at the top`);
    assert.doesNotMatch(range, /<\s*\d/, `${name} peer range must not cap future versions`);
  }
  assert.equal(pkg.exports['./whale-loli'], './lib/whale-loli/index.js');
});
