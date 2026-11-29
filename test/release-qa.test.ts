import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QA_CONTEXT, hotfixAllowed, hotfixDisposition, isReleasePR, qaPass } from '../scripts/release-qa.ts';

const sha = 'a'.repeat(40);
const other = 'b'.repeat(40);
const timestamp = '2026-11-29T00:00:00Z';
const base = Date.parse(timestamp);
const status = (login: string, state: string, at = timestamp, context = QA_CONTEXT) => ({
  context, state, creator: { login }, created_at: at,
});

test('release QA ignores other reviewers and contexts, and honors a later trusted failure', () => {
  const pass = status('qa-recorder', 'success');
  assert.equal(qaPass([status('other', 'success'), status('qa-recorder', 'success', timestamp, 'CI')], ['qa-recorder']), false);
  assert.equal(qaPass([status('other', 'failure'), pass], ['qa-recorder']), true);
  assert.equal(qaPass([status('qa-recorder', 'failure'), pass], ['qa-recorder']), false);
  assert.equal(qaPass([status('qa-recorder', 'success', '2026-12-01T00:00:00Z')], ['qa-recorder'], base + 86_400_000), false);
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

test('hotfix requires a manual dispatch, a trusted actor and a bounded reason; deadline is fixed', () => {
  const inputs = { requested: true, event: 'workflow_dispatch', actor: 'release-owner', authorized: ['release-owner'], reason: 'Urgent fix' };
  assert.equal(hotfixAllowed(inputs), true);
  for (const change of [{ event: 'push' }, { actor: 'other' }, { reason: ' ' }, { reason: 'x'.repeat(501) }, { requested: false }]) {
    assert.equal(hotfixAllowed({ ...inputs, ...change }), false);
  }
  assert.equal(hotfixDisposition(false, base, base + 86_399_999), 'pending');
  assert.equal(hotfixDisposition(false, base, base + 86_400_000), 'incident');
  assert.equal(hotfixDisposition(true, base, base + 86_400_001), 'pass');
});

test('workflow CLI dry run allows PASS on exact SHA and blocks a different SHA, API failure, and missing configuration', () => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-release-qa-'));
  try {
    writeFileSync(join(dir, 'gh'), `#!/bin/sh
if [ "$GH_FAIL" = 'true' ]; then exit 1; fi
case "$*" in
  *"/commits/${sha}/statuses?per_page=100"*) printf '%s\\n' '${JSON.stringify([[status('qa-recorder', 'success')]])}' ;;
  *) printf '%s\\n' '[[]]' ;;
esac
`, { mode: 0o755 });
    const run = (commit: string, config = {}) => spawnSync(process.execPath, ['scripts/release-qa.ts', 'authorize', commit], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: 'example/workspace-mcp',
        RELEASE_QA_RECORDERS: 'qa-recorder', RELEASE_HOTFIX_APPROVERS: 'release-owner', GITHUB_EVENT_NAME: 'push',
        GITHUB_ACTOR: 'release-owner', HOTFIX: 'false', GH_FAIL: 'false', ...config },
    });
    const allowed = run(sha);
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.match(allowed.stdout, /^normal/);
    assert.match(run(other).stderr, /publication is blocked/);
    assert.notEqual(run(other).status, 0);
    assert.notEqual(run(sha, { RELEASE_QA_RECORDERS: '' }).status, 0);
    assert.notEqual(run(sha, { GH_FAIL: 'true' }).status, 0);
    assert.notEqual(run(other, { HOTFIX: 'true', HOTFIX_REASON: 'Urgent fix' }).status, 0);
    const hotfix = run(other, { HOTFIX: 'true', HOTFIX_REASON: 'Urgent fix', GITHUB_EVENT_NAME: 'workflow_dispatch' });
    assert.equal(hotfix.status, 0, hotfix.stderr);
    assert.match(hotfix.stdout, /^hotfix/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('notification and hotfix tracker commands work without a live GitHub write', () => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-release-tracker-'));
  const requests = join(dir, 'writes');
  try {
    const tracker = {
      number: 42, title: 'Hotfix release QA: v0.8.1',
      body: `<!-- workspace-mcp-hotfix-qa:v0.8.1:${sha} -->\n\nTracked.`,
      created_at: '2020-01-01T00:00:00Z', user: { login: 'github-actions[bot]' },
    };
    writeFileSync(join(dir, 'gh'), `#!/bin/sh
set -eu
case "$*" in
  *"--method POST"*)
    printf '%s\\n' "$*" >> "$GH_WRITES"
    cat >> "$GH_WRITES"
    printf '%s\\n' '${JSON.stringify(tracker)}'
    ;;
  *"--method PATCH"*)
    printf '%s\\n' "$*" >> "$GH_WRITES"
    cat >> "$GH_WRITES"
    echo '{}'
    ;;
  *"/issues/42/comments"*) echo '[[]]' ;;
  *"/issues?creator="*)
    if [ "$HAS_TRACKER" = 'true' ]; then printf '%s\\n' '${JSON.stringify([[tracker]])}'; else echo '[[]]'; fi
    ;;
  *"/pulls/21/files"*) printf '%s\\n' '${JSON.stringify([releaseFiles])}' ;;
  *"/issues/21/comments"*) echo '[[]]' ;;
  *"/commits/${sha}/statuses"*)
    if [ "$HAS_PASS" = 'true' ]; then echo '${JSON.stringify([[status('qa-recorder', 'success', '2020-01-01T01:00:00Z')]])}'; else echo '[[]]'; fi
    ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
    const run = (args: string[], config = {}) => spawnSync(process.execPath, ['scripts/release-qa.ts', ...args], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: 'example/workspace-mcp',
        RELEASE_QA_RECORDERS: 'qa-recorder', RELEASE_QA_REVIEWERS: 'qa-reviewer', GITHUB_ACTOR: 'release-owner',
        HOTFIX_REASON: 'Urgent fix', GH_WRITES: requests, HAS_TRACKER: 'false', HAS_PASS: 'false', ...config },
    });
    const pr = run(['notify', '21', 'opened']);
    assert.equal(pr.status, 0, pr.stderr);
    const tracking = run(['track-hotfix', sha, 'v0.8.1']);
    assert.equal(tracking.status, 0, tracking.stderr);
    assert.match(tracking.stdout, /issue #42/);
    assert.match(run(['check-hotfix', sha, 'v0.8.1']).stderr, /Missing the durable emergency QA tracker/);
    const incident = run(['audit-hotfixes'], { HAS_TRACKER: 'true' });
    assert.match(incident.stderr, /missed; tracked as release incidents/);
    assert.notEqual(incident.status, 0);
    const cleared = run(['audit-hotfixes'], { HAS_TRACKER: 'true', HAS_PASS: 'true' });
    assert.equal(cleared.status, 0, cleared.stderr);
    const writes = readFileSync(requests, 'utf8');
    assert.match(writes, /issues\/21\/comments/);
    assert.match(writes, /@qa-reviewer: this release PR needs QA/);
    assert.match(writes, /Emergency reason/);
    assert.match(writes, /hotfix-qa-incident/);
    assert.match(writes, /hotfix-qa-pass/);
    assert.match(writes, /"state":"closed"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
