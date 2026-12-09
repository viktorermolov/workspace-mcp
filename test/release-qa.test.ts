import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QA_CONTEXT, isReleasePR, qaPass } from '../scripts/release-qa.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const sha = 'a'.repeat(40);
const other = 'b'.repeat(40);
const pass = { state: 'success', context: QA_CONTEXT };

test('QA needs the dedicated status, and the latest verdict wins regardless of creator', () => {
  const entry = { ...pass, creator: { login: 'shared-account' } };
  assert.equal(qaPass([]), false);
  assert.equal(qaPass([{ ...entry, context: 'CI' }]), false);
  assert.equal(qaPass([entry]), true);
  for (const state of ['pending', 'failure', 'error']) {
    assert.equal(qaPass([{ ...pass, state }, entry]), false);
  }
});

const versionBump = '-  "version": "0.8.0",\n+  "version": "0.8.1",';
const releaseFiles = [
  { filename: 'package.json', patch: versionBump },
  { filename: 'package-lock.json', patch: versionBump },
  { filename: 'CHANGELOG.md', patch: '+## [0.8.1] - 2026-11-29' },
];

test('release PR selection requires a matched version in both manifests and the changelog', () => {
  assert.equal(isReleasePR(releaseFiles), true);
  assert.equal(isReleasePR(releaseFiles.slice(0, 2)), false);
  assert.equal(isReleasePR(releaseFiles.slice(1)), false);
  assert.equal(isReleasePR(releaseFiles.slice(2)), false);
  assert.equal(isReleasePR(releaseFiles.map((f) => f.filename === 'package-lock.json'
    ? { ...f, patch: '+      "version": "0.8.1",' } : f)), false);
  assert.equal(isReleasePR(releaseFiles.map((f) => f.filename === 'CHANGELOG.md'
    ? { ...f, patch: '+## [0.8.2] - 2026-11-29' } : f)), false);
});

test('workflow CLI dry run passes the recorded SHA only, with no repository setup or hotfix bypass', () => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-release-qa-'));
  try {
    writeFileSync(join(dir, 'gh'), `#!/bin/sh
if [ "$GH_FAIL" = 'true' ]; then exit 1; fi
case "$*" in
  *"/commits/${sha}/statuses?per_page=100"*) printf '%s\\n' '${JSON.stringify([[pass]])}' ;;
  *) printf '%s\\n' '[[]]' ;;
esac
`, { mode: 0o755 });
    const run = (commit: string, config = {}) => spawnSync(process.execPath, ['scripts/release-qa.ts', 'authorize', commit], {
      encoding: 'utf8',
      env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: 'example/workspace-mcp', GH_FAIL: 'false', ...config },
    });
    const allowed = run(sha);
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.match(allowed.stdout, /QA PASS recorded for exact commit/);
    const blocked = run(other, { HOTFIX: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch' });
    assert.match(blocked.stderr, /publication is blocked/);
    assert.notEqual(blocked.status, 0);
    assert.notEqual(run(sha, { GH_FAIL: 'true' }).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release PR notification mentions nobody', () => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-release-review-'));
  const writes = join(dir, 'writes');
  try {
    writeFileSync(join(dir, 'gh'), `#!/bin/sh
set -eu
case "$*" in
  *"--method POST"*) cat >> "$GH_WRITES"; echo '{}' ;;
  *"/pulls/21/files"*) printf '%s\\n' '${JSON.stringify([releaseFiles])}' ;;
  *"/issues/21/comments"*) echo '[[]]' ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
    const result = spawnSync(process.execPath, ['scripts/release-qa.ts', 'notify', '21', 'ready_for_review'], {
      encoding: 'utf8',
      env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: 'example/workspace-mcp', GH_WRITES: writes },
    });
    assert.equal(result.status, 0, result.stderr);
    const posted = readFileSync(writes, 'utf8');
    assert.match(posted, /release PR needs QA/);
    assert.doesNotMatch(posted, /(^|[^\w`])@[A-Za-z]/, 'the handoff must not mention any account');
    assert.match(posted, new RegExp('whose body is exactly `QA review passed`'));
    assert.doesNotMatch(posted, /## QA PASS @/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release PR gets one notification, including after an older per-event comment', () => {
  for (const existing of ['<!-- workspace-mcp-release-review -->', '<!-- workspace-mcp-release-review:opened -->']) {
    const dir = mkdtempSync(join(tmpdir(), 'workspace-release-review-'));
    const writes = join(dir, 'writes');
    try {
      const prior = JSON.stringify([[{ user: { login: 'github-actions[bot]' }, body: `${existing}\n\nold text` }]]);
      writeFileSync(join(dir, 'gh'), `#!/bin/sh
set -eu
case "$*" in
  *"--method POST"*) cat >> "$GH_WRITES"; echo '{}' ;;
  *"/pulls/21/files"*) printf '%s\\n' '${JSON.stringify([releaseFiles])}' ;;
  *"/issues/21/comments"*) printf '%s\\n' '${prior}' ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
      const result = spawnSync(process.execPath, ['scripts/release-qa.ts', 'notify', '21', 'ready_for_review'], {
        encoding: 'utf8',
        env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: 'example/workspace-mcp', GH_WRITES: writes },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(existsSync(writes), false, `no second comment after ${existing}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('notify workflow uses pull_request and checks out the base SHA, never pull_request_target', () => {
  const workflow = readFileSync(join(root, '.github', 'workflows', 'release-qa.yml'), 'utf8');
  assert.match(workflow, /^on:\n {2}pull_request:\n {4}branches: \[master\]$/m);
  assert.match(workflow, /types: \[opened, reopened, ready_for_review\]/);
  assert.doesNotMatch(workflow, /^ {2}pull_request_target:/m);
  assert.match(workflow, /ref: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/);
  assert.match(workflow, /persist-credentials: false/);
  assert.match(workflow, /run: node scripts\/release-qa\.ts notify "\$PR" "\$ACTION"/);
});
