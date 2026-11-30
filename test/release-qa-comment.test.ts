import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QA_CONTEXT, QA_LOGIN, qaCommentStatus, type QaVerdictComment } from '../scripts/release-qa.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

const sha = '3b968b234311bd7e58228ffa050c5124cd2b7cbb';
const other = 'c'.repeat(40);
const when = '2026-11-30T19:54:39Z';

function comment(overrides: Partial<QaVerdictComment> = {}): QaVerdictComment {
  return {
    action: 'created',
    login: QA_LOGIN,
    body: `## QA PASS @ ${sha}\n\nReviewed.\n`,
    createdAt: when,
    updatedAt: when,
    ...overrides,
  };
}

test('a QA verdict is an unedited comment from the QA login with the exact header', () => {
  assert.deepEqual(qaCommentStatus(comment()), { sha, state: 'success' });
  assert.deepEqual(qaCommentStatus(comment({ body: `## QA FAIL @ ${sha}\n` })), { sha, state: 'failure' });
  assert.equal(qaCommentStatus(comment({ login: 'someone-else' })), null, 'wrong author');
  assert.equal(qaCommentStatus(comment({ login: 'ViktorErmolov' })), null, 'login match is exact');
  assert.equal(qaCommentStatus(comment({ action: 'edited' })), null, 'edited action');
  assert.equal(qaCommentStatus(comment({ updatedAt: '2026-11-30T20:00:00Z' })), null, 'edited comment');
  assert.equal(qaCommentStatus(comment({ createdAt: '', updatedAt: '' })), null, 'missing timestamps');
  const otherCommit = qaCommentStatus(comment({ body: `## QA PASS @ ${other}\n` }));
  assert.deepEqual(otherCommit, { sha: other, state: 'success' }, 'a different SHA is recorded only for that SHA');
  assert.notEqual(otherCommit?.sha, sha);
  assert.equal(qaCommentStatus(comment({ body: `## QA PASS @ ${sha.slice(0, 39)}\n` })), null, 'short SHA');
  assert.equal(qaCommentStatus(comment({ body: `## QA PASS @ ${sha}a\n` })), null, 'SHA longer than 40 hex characters');
  assert.equal(qaCommentStatus(comment({ body: `## QA PASS @ ${sha.toUpperCase()}\n` })), null, 'uppercase SHA');
  assert.equal(qaCommentStatus(comment({ body: `## QA PASSED @ ${sha}\n` })), null, 'other header');
  assert.equal(qaCommentStatus(comment({ body: `QA PASS @ ${sha}\n` })), null, 'missing heading marks');
  assert.equal(qaCommentStatus(comment({ body: `Note\n## QA PASS @ ${sha}\n` })), null, 'header is not the start');
  assert.deepEqual(qaCommentStatus(comment({ body: `## QA PASS @ ${sha} trailing` })), { sha, state: 'success' });
  const failAfterPass = qaCommentStatus(comment({ body: `## QA FAIL @ ${sha}\n\nSupersedes the PASS.\n` }));
  assert.deepEqual(failAfterPass, { sha, state: 'failure' }, 'FAIL after PASS');
});

test('record writes the release status for a PASS and a later FAIL, and ignores every other comment', () => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-release-qa-comment-'));
  const writes = join(dir, 'writes');
  try {
    writeFileSync(join(dir, 'gh'), `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$GH_WRITES"
case "$*" in
  *"--method POST"*) cat >> "$GH_WRITES"; printf '%s\\n' '{}' ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
    const run = (overrides: Partial<QaVerdictComment>) => {
      const verdict = comment(overrides);
      return spawnSync(process.execPath, ['scripts/release-qa.ts', 'record'], {
        encoding: 'utf8',
        env: {
          PATH: `${dir}:${process.env.PATH}`,
          GITHUB_REPOSITORY: 'example/workspace-mcp',
          GH_WRITES: writes,
          QA_COMMENT_ACTION: verdict.action,
          QA_COMMENT_LOGIN: verdict.login,
          QA_COMMENT_BODY: verdict.body,
          QA_COMMENT_CREATED: verdict.createdAt,
          QA_COMMENT_UPDATED: verdict.updatedAt,
        },
      });
    };
    const accepted = run({});
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.match(accepted.stdout, new RegExp(`Recorded ${QA_CONTEXT} success for ${sha}`));
    const failed = run({ body: `## QA FAIL @ ${sha}\n` });
    assert.equal(failed.status, 0, failed.stderr);
    assert.match(failed.stdout, new RegExp(`Recorded ${QA_CONTEXT} failure for ${sha}`));
    const named = run({ body: `## QA PASS @ ${other}\n` });
    assert.equal(named.status, 0, named.stderr);
    assert.match(named.stdout, new RegExp(`Recorded ${QA_CONTEXT} success for ${other}`));
    const posted = readFileSync(writes, 'utf8');
    assert.match(posted, new RegExp(`repos/example/workspace-mcp/statuses/${sha}`));
    assert.match(posted, new RegExp(`repos/example/workspace-mcp/statuses/${other}`));
    assert.match(posted, /"state":"success"/);
    assert.match(posted, /"state":"failure"/);
    assert.match(posted, new RegExp(`"context":"${QA_CONTEXT}"`));
    const before = posted.length;
    for (const ignored of [
      { login: 'cursor[bot]' },
      { action: 'edited' },
      { updatedAt: '2026-11-30T20:01:00Z' },
      { body: `## QA PASS @ ${'d'.repeat(39)}` },
      { body: `## LGTM @ ${sha}` },
    ]) {
      const result = run(ignored);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /no release status written/);
    }
    assert.equal(readFileSync(writes, 'utf8').length, before, 'rejected comments do not write a status');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the comment workflow records a status from the default branch and docs do not ask QA to post one', () => {
  const workflow = readFileSync(join(root, '.github', 'workflows', 'release-qa-comment.yml'), 'utf8');
  assert.match(workflow, /issue_comment:/);
  assert.match(workflow, /types: \[created\]/);
  assert.doesNotMatch(workflow, /edited/);
  assert.match(workflow, /statuses: write/);
  assert.match(workflow, /github\.event\.comment\.user\.login == 'viktorermolov'/);
  assert.match(workflow, /startsWith\(github\.event\.comment\.body, '## QA PASS @ '\)/);
  assert.match(workflow, /startsWith\(github\.event\.comment\.body, '## QA FAIL @ '\)/);
  assert.match(workflow, /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/);
  assert.match(workflow, /QA_COMMENT_BODY: \$\{\{ github\.event\.comment\.body \}\}/);
  assert.match(workflow, /^ {8}run: node scripts\/release-qa\.ts record$/m);
  assert.doesNotMatch(workflow, /run:.*github\.event/);
  for (const path of ['CONTRIBUTING.md', 'docs/releases.md', 'docs/decisions/0013-release-qa-status.md']) {
    const text = readFileSync(join(root, path), 'utf8');
    assert.doesNotMatch(text, /gh api --method POST/);
    assert.doesNotMatch(text, /statuses\/\$SHA/);
  }
  const releases = readFileSync(join(root, 'docs', 'releases.md'), 'utf8');
  assert.match(releases, /## QA PASS @/);
  assert.match(releases, /## QA FAIL @/);
  const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  assert.match(changelog, /same tree\. \(#323\)/);
  assert.equal(existsSync(join(root, 'changelog.d', '323.fixed.md')), false);
});
