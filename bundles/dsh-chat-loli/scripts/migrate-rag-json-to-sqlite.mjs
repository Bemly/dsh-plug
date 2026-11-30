#!/usr/bin/env node
import { migrateLegacyJson } from '../lib/rag-migrate.js';

function usage() {
  return [
    'Usage:',
    '  node scripts/migrate-rag-json-to-sqlite.mjs --input <json> --output <sqlite> [options]',
    '',
    'Options:',
    '  --qq-data-root <dir>  Read QQ nickname/history ledgers from this data root',
    '  --delete-json         Back up and remove the source JSON after validation',
    '  --dry-run             Plan and validate without writing SQLite',
    '  --help                Show this help',
  ].join('\n');
}

function parseArgs(argv) {
  const options = { deleteJson: false, dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--delete-json') {
      options.deleteJson = true;
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    const match = arg.match(/^--(input|output|qq-data-root)(?:=(.*))?$/);
    if (!match) throw new Error(`未知参数: ${arg}`);
    const key = match[1];
    const value = match[2] ?? argv[++index];
    if (!value || value.startsWith('--')) throw new Error(`参数 --${key} 缺少值`);
    options[key] = value;
  }
  if (!options.help && (!options.input || !options.output)) {
    throw new Error('必须提供 --input 和 --output');
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }
  const result = await migrateLegacyJson({
    inputPath: options.input,
    outputPath: options.output,
    qqDataRoot: options['qq-data-root'],
    deleteJson: options.deleteJson,
    dryRun: options.dryRun,
    logger: { info() {}, warn: console.warn, error: console.error },
  });
  console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
  console.error(`[rag-migrate] ${error?.message || error}`);
  process.exitCode = 1;
});
