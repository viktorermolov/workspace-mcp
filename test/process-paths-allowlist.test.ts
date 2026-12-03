import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const checker = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '.github',
  'process-paths-allowlist.sh',
);

function check(paths: string[]) {
  return spawnSync('bash', [checker], {
    encoding: 'utf8',
    input: paths.join('\n') + (paths.length ? '\n' : ''),
  });
}

test('docs and markdown paths are allowed', () => {
  const result = check(['README.md', 'docs/guide.md', 'docs/decisions/0001.md']);
  assert.equal(result.status, 0, result.stderr);
});

test('non-executable .github files are allowed', () => {
  const result = check(['.github/ISSUE_TEMPLATE/config.yml', '.github/dependabot.yml']);
  assert.equal(result.status, 0, result.stderr);
});

test('workflows are not allowed', () => {
  const result = check(['.github/workflows/issue-link.yml']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /\.github\/workflows\/issue-link\.yml/);
});

test('gate and checker scripts are not allowed', () => {
  const result = check(['.github/process-paths-allowlist.sh', '.github/scripts/check.sh']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /process-paths-allowlist\.sh/);
  assert.match(result.stderr, /\.github\/scripts\/check\.sh/);
});

test('product paths and mixed docs plus workflow are not allowed', () => {
  const product = check(['src/main.ts']);
  assert.equal(product.status, 1, product.stderr);
  const mixed = check(['CONTRIBUTING.md', '.github/workflows/ci.yml']);
  assert.equal(mixed.status, 1, mixed.stderr);
  assert.match(mixed.stderr, /\.github\/workflows\/ci\.yml/);
});
