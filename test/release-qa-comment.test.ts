import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QA_CONTEXT, QA_LOGIN, autoDispatchRelease, qaCommentStatus, qaHeadAtCommentTime, qaShaOnPull, type QaVerdictComment } from '../scripts/release-qa.ts';
import { Buffer } from 'node:buffer';

const root = fileURLToPath(new URL('..', import.meta.url));

const sha = '3b968b234311bd7e58228ffa050c5124cd2b7cbb';
const merge = 'e'.repeat(40);
const older = 'a'.repeat(40);
const master = '78b2949d60b8cc47cfc8a019dacbd91979361faa';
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
  assert.equal(qaCommentStatus(comment({ body: `## QA PASS @ ${sha.slice(0, 39)}\n` })), null, 'short SHA');
  assert.equal(qaCommentStatus(comment({ body: `## QA PASS @ ${sha}a\n` })), null, 'SHA longer than 40 hex characters');
  assert.equal(qaCommentStatus(comment({ body: `## QA PASS @ ${sha.toUpperCase()}\n` })), null, 'uppercase SHA');
  assert.equal(qaCommentStatus(comment({ body: `## QA PASSED @ ${sha}\n` })), null, 'other header');
  assert.equal(qaCommentStatus(comment({ body: `QA PASS @ ${sha}\n` })), null, 'missing heading marks');
  assert.equal(qaCommentStatus(comment({ body: `Note\n## QA PASS @ ${sha}\n` })), null, 'header is not the start');
  assert.deepEqual(qaCommentStatus(comment({ body: `## QA PASS @ ${sha} trailing` })), { sha, state: 'success' });
  const failAfterPass = qaCommentStatus(comment({ body: `## QA FAIL @ ${sha}\n\nSupersedes the PASS.\n` }));
  assert.deepEqual(failAfterPass, { sha, state: 'failure' }, 'FAIL after PASS');
  assert.deepEqual(qaCommentStatus(comment({ body: 'QA review passed' })), { sha: null, state: 'success' }, 'one-line pass');
  assert.deepEqual(qaCommentStatus(comment({ body: '  QA review passed\n' })), { sha: null, state: 'success' }, 'one-line pass after trim');
  assert.equal(qaCommentStatus(comment({ body: 'QA review failed' })), null, 'one-line fail is not a verdict');
  assert.equal(qaCommentStatus(comment({ body: '\nQA review failed\n' })), null, 'trimmed one-line fail is not a verdict');
  assert.equal(qaCommentStatus(comment({ body: 'qa review passed' })), null, 'one-line pass is case-sensitive');
  assert.equal(qaCommentStatus(comment({ body: 'QA Review Passed' })), null, 'one-line pass title case');
  assert.equal(qaCommentStatus(comment({ body: 'QA review passed.' })), null, 'one-line pass with extra punctuation');
  assert.equal(qaCommentStatus(comment({ body: 'QA review passed\nLooks good.' })), null, 'one-line pass with extra text');
  assert.equal(qaCommentStatus(comment({ body: 'Note\nQA review passed' })), null, 'one-line pass is not the whole body');
  assert.equal(qaCommentStatus(comment({ body: 'QA review passed', login: 'someone-else' })), null, 'one-line pass wrong author');
  assert.equal(qaCommentStatus(comment({ body: 'QA review passed', action: 'edited' })), null, 'one-line pass edited action');
  assert.equal(qaCommentStatus(comment({ body: 'QA review passed', updatedAt: '2026-11-30T20:00:00Z' })), null, 'one-line pass edited comment');
});

test('a verdict SHA is only the pull request head or its merge commit', () => {
  const open = { headSha: sha, mergeCommitSha: null };
  const merged = { headSha: sha, mergeCommitSha: merge };
  assert.equal(qaShaOnPull(sha, open), true, 'current head');
  assert.equal(qaShaOnPull(merge, merged), true, 'merge commit of a merged pull request');
  assert.equal(qaShaOnPull(sha, merged), true, 'head remains valid after merge');
  assert.equal(qaShaOnPull(merge, open), false, 'an open pull request has no merge commit');
  assert.equal(qaShaOnPull(older, open), false, 'older head');
  assert.equal(qaShaOnPull(master, merged), false, 'other SHA');
  assert.equal(qaShaOnPull(sha, null), false, 'plain issue');
});

test('qaHeadAtCommentTime returns the current head only when it was already the head at comment time', () => {
  const earlier = '2026-11-30T19:50:00Z';
  const later = '2026-11-30T19:55:00Z';
  const committed = { event: 'committed' as const, sha, committer: { date: earlier }, author: { date: earlier } };
  assert.equal(qaHeadAtCommentTime(sha, when, earlier, [committed]), sha, 'head unchanged');
  assert.equal(qaHeadAtCommentTime(sha, when, earlier, []), sha, 'no later head events');
  assert.equal(
    qaHeadAtCommentTime(sha, when, earlier, [{ event: 'commented', created_at: later }]),
    sha,
    'non-head events after the comment are ignored',
  );
  assert.equal(
    qaHeadAtCommentTime(sha, when, earlier, [committed, { event: 'committed', sha: merge, committer: { date: later }, author: { date: later } }]),
    null,
    'a later committed event',
  );
  assert.equal(
    qaHeadAtCommentTime(sha, when, earlier, [committed, { event: 'head_ref_force_pushed', created_at: later }]),
    null,
    'a later force-push',
  );
  assert.equal(qaHeadAtCommentTime(sha, when, later, [committed]), null, 'head commit date after the comment');
  assert.equal(qaHeadAtCommentTime(sha, when, undefined, [committed]), null, 'missing head commit date');
  assert.equal(qaHeadAtCommentTime(sha, '', earlier, [committed]), null, 'missing comment time');
  assert.equal(
    qaHeadAtCommentTime(sha, when, earlier, [committed, { event: 'committed', sha: merge }]),
    null,
    'a head-moving event without a date cannot be proven',
  );
});

test('automatic release dispatch allows 0.x and refuses 1.0.0 and later', () => {
  assert.equal(autoDispatchRelease('0.11.0'), true, '0.x');
  assert.equal(autoDispatchRelease('0.12.0'), true, 'later 0.x');
  assert.equal(autoDispatchRelease('1.0.0'), false, '1.0.0');
  assert.equal(autoDispatchRelease('2.0.0'), false, 'higher major');
  assert.equal(autoDispatchRelease('1.0.0-rc.1'), false, 'prerelease');
  for (const version of ['', '1', '1.0', 'v1.0.0', '01.0.0', 'not-a-version']) {
    assert.throws(() => autoDispatchRelease(version), /not a SemVer version/, version || 'empty');
  }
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
  *"/timeline"*) printf '%s\\n' "\${GH_TIMELINE:-[]}" ;;
  *"/pulls/"*) printf '%s\\n' "$GH_PULL" ;;
  *"/commits/master"*) printf '%s\\n' "$GH_MASTER" ;;
  *"/commits/"*) printf '%s\\n' "\${GH_COMMIT:-}" ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
    const openPull = JSON.stringify({ head: { sha }, merge_commit_sha: null });
    const mergedPull = JSON.stringify({ head: { sha }, merge_commit_sha: merge, merged: true });
    const otherTip = JSON.stringify({ sha: older });
    const earlier = '2026-11-30T19:50:00Z';
    const later = '2026-11-30T19:55:00Z';
    const stableCommit = JSON.stringify({ sha, commit: { committer: { date: earlier }, author: { date: earlier } } });
    const stableTimeline = JSON.stringify([[{ event: 'committed', sha, committer: { date: earlier }, author: { date: earlier } }]]);
    const posts = () => (readFileSync(writes, 'utf8').match(/--method POST/g) ?? []).length;
    const run = (overrides: Partial<QaVerdictComment>, pull = openPull, issue: { number?: string; pullUrl?: string } = {}) => {
      const verdict = comment(overrides);
      return spawnSync(process.execPath, ['scripts/release-qa.ts', 'record'], {
        encoding: 'utf8',
        env: {
          PATH: `${dir}:${process.env.PATH}`,
          GITHUB_REPOSITORY: 'example/workspace-mcp',
          GH_WRITES: writes,
          GH_PULL: pull,
          QA_COMMENT_ACTION: verdict.action,
          QA_COMMENT_LOGIN: verdict.login,
          QA_COMMENT_BODY: verdict.body,
          QA_COMMENT_CREATED: verdict.createdAt,
          QA_COMMENT_UPDATED: verdict.updatedAt,
          QA_COMMENT_NUMBER: issue.number ?? '324',
          QA_COMMENT_PULL_URL: issue.pullUrl ?? 'https://api.github.com/repos/example/workspace-mcp/pulls/324',
          GH_MASTER: otherTip,
          GH_COMMIT: stableCommit,
          GH_TIMELINE: stableTimeline,
        },
      });
    };
    const accepted = run({});
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.match(accepted.stdout, new RegExp(`Recorded ${QA_CONTEXT} success for ${sha}`));
    assert.doesNotMatch(accepted.stdout, /Dispatched/);
    const failed = run({ body: `## QA FAIL @ ${sha}\n` });
    assert.equal(failed.status, 0, failed.stderr);
    assert.match(failed.stdout, new RegExp(`Recorded ${QA_CONTEXT} failure for ${sha}`));
    assert.doesNotMatch(failed.stdout, /Dispatched/);
    const merged = run({ body: `## QA PASS @ ${merge}\n` }, mergedPull);
    assert.equal(merged.status, 0, merged.stderr);
    assert.match(merged.stdout, new RegExp(`Recorded ${QA_CONTEXT} success for ${merge}`), 'merge commit of a merged pull request');
    assert.doesNotMatch(merged.stdout, /Dispatched/);
    const oneLine = run({ body: 'QA review passed' });
    assert.equal(oneLine.status, 0, oneLine.stderr);
    assert.match(oneLine.stdout, new RegExp(`Recorded ${QA_CONTEXT} success for ${sha}`), 'one-line pass binds to current head');
    assert.doesNotMatch(oneLine.stdout, /Dispatched/);
    const posted = readFileSync(writes, 'utf8');
    assert.match(posted, new RegExp(`repos/example/workspace-mcp/statuses/${sha}`));
    assert.match(posted, new RegExp(`repos/example/workspace-mcp/statuses/${merge}`));
    assert.doesNotMatch(posted, new RegExp(`statuses/${master}`));
    assert.doesNotMatch(posted, new RegExp(`statuses/${older}`));
    assert.match(posted, /"state":"success"/);
    assert.match(posted, /"state":"failure"/);
    assert.match(posted, new RegExp(`"context":"${QA_CONTEXT}"`));
    const before = posts();
    const plain = run({}, openPull, { number: '15', pullUrl: '' });
    assert.equal(plain.status, 0, plain.stderr);
    assert.match(plain.stdout, /issue 15, not a pull request/);
    const otherSha = run({ body: `## QA PASS @ ${master}\n` });
    assert.equal(otherSha.status, 0, otherSha.stderr);
    assert.match(otherSha.stdout, new RegExp(`names ${master}`));
    assert.match(otherSha.stdout, /no release status written/);
    const olderHead = run({ body: `## QA PASS @ ${older}\n` }, mergedPull);
    assert.equal(olderHead.status, 0, olderHead.stderr);
    assert.match(olderHead.stdout, new RegExp(`names ${older}`));
    assert.match(olderHead.stdout, /no release status written/);
    for (const ignored of [
      { login: 'cursor[bot]' },
      { action: 'edited' },
      { updatedAt: '2026-11-30T20:01:00Z' },
      { body: `## QA PASS @ ${'d'.repeat(39)}` },
      { body: `## LGTM @ ${sha}` },
      { body: 'QA review passed.' },
      { body: 'qa review passed' },
      { body: 'QA review failed' },
      { body: '  QA review failed\n' },
    ]) {
      const result = run(ignored);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /no release status written/);
    }
    assert.equal(posts(), before, 'rejected comments do not write a status');
    writeFileSync(writes, '');
    const moved = spawnSync(process.execPath, ['scripts/release-qa.ts', 'record'], {
      encoding: 'utf8',
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        GITHUB_REPOSITORY: 'example/workspace-mcp',
        GH_WRITES: writes,
        GH_PULL: JSON.stringify({ head: { sha: merge }, merge_commit_sha: null }),
        GH_MASTER: otherTip,
        GH_COMMIT: JSON.stringify({ sha: merge, commit: { committer: { date: later }, author: { date: later } } }),
        GH_TIMELINE: JSON.stringify([[
          { event: 'committed', sha, committer: { date: earlier }, author: { date: earlier } },
          { event: 'committed', sha: merge, committer: { date: later }, author: { date: later } },
        ]]),
        QA_COMMENT_ACTION: 'created',
        QA_COMMENT_LOGIN: QA_LOGIN,
        QA_COMMENT_BODY: 'QA review passed',
        QA_COMMENT_CREATED: when,
        QA_COMMENT_UPDATED: when,
        QA_COMMENT_NUMBER: '324',
        QA_COMMENT_PULL_URL: 'https://api.github.com/repos/example/workspace-mcp/pulls/324',
      },
    });
    assert.equal(moved.status, 0, moved.stderr);
    assert.match(moved.stdout, /not bound to a proven head SHA at comment time/);
    assert.match(moved.stdout, /no release status written/);
    assert.equal((readFileSync(writes, 'utf8').match(/--method POST/g) ?? []).length, 0, 'a head that moved after the comment writes no status');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a PASS on the master tip dispatches release.yml; a FAIL or any other SHA does not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-release-qa-dispatch-'));
  const writes = join(dir, 'writes');
  try {
    writeFileSync(join(dir, 'gh'), `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$GH_WRITES"
case "$*" in
  *"--method POST"*) cat >> "$GH_WRITES"; printf '%s\\n' '{}' ;;
  *"/timeline"*) printf '%s\\n' "\${GH_TIMELINE:-[]}" ;;
  *"/pulls/"*) printf '%s\\n' "$GH_PULL" ;;
  *"/commits/master"*) printf '%s\\n' "$GH_MASTER" ;;
  *"/contents/package.json"*) printf '%s\\n' "$GH_PACKAGE" ;;
  *"/commits/"*) printf '%s\\n' "\${GH_COMMIT:-}" ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
    const packageFile = (version: string) => JSON.stringify({
      encoding: 'base64',
      content: Buffer.from(JSON.stringify({ version }), 'utf8').toString('base64'),
    });
    const run = (body: string, pull: object, tip: string, version = '0.11.0') => {
      writeFileSync(writes, '');
      return spawnSync(process.execPath, ['scripts/release-qa.ts', 'record'], {
        encoding: 'utf8',
        env: {
          PATH: `${dir}:${process.env.PATH}`,
          GITHUB_REPOSITORY: 'example/workspace-mcp',
          GH_WRITES: writes,
          GH_PULL: JSON.stringify(pull),
          GH_MASTER: JSON.stringify({ sha: tip }),
          GH_PACKAGE: packageFile(version),
          QA_COMMENT_ACTION: 'created',
          QA_COMMENT_LOGIN: QA_LOGIN,
          QA_COMMENT_BODY: body,
          QA_COMMENT_CREATED: when,
          QA_COMMENT_UPDATED: when,
          QA_COMMENT_NUMBER: '324',
          QA_COMMENT_PULL_URL: 'https://api.github.com/repos/example/workspace-mcp/pulls/324',
          GH_COMMIT: JSON.stringify({ sha: tip, commit: { committer: { date: '2026-11-30T19:50:00Z' }, author: { date: '2026-11-30T19:50:00Z' } } }),
          GH_TIMELINE: JSON.stringify([[{ event: 'committed', sha: tip, committer: { date: '2026-11-30T19:50:00Z' }, author: { date: '2026-11-30T19:50:00Z' } }]]),
        },
      });
    };
    const tipPass = run(`## QA PASS @ ${sha}\n`, { head: { sha }, merge_commit_sha: null }, sha);
    assert.equal(tipPass.status, 0, tipPass.stderr);
    assert.match(tipPass.stdout, new RegExp(`Dispatched release.yml on master ${sha}`));
    const tipPosted = readFileSync(writes, 'utf8');
    assert.match(tipPosted, /actions\/workflows\/release\.yml\/dispatches/);
    assert.match(tipPosted, /"ref":"master"/);

    const tipOneLine = run('QA review passed', { head: { sha }, merge_commit_sha: null }, sha);
    assert.equal(tipOneLine.status, 0, tipOneLine.stderr);
    assert.match(tipOneLine.stdout, new RegExp(`Dispatched release.yml on master ${sha}`), 'one-line pass on the master tip');
    assert.match(readFileSync(writes, 'utf8'), /actions\/workflows\/release\.yml\/dispatches/);

    const tipFail = run(`## QA FAIL @ ${sha}\n`, { head: { sha }, merge_commit_sha: null }, sha);
    assert.equal(tipFail.status, 0, tipFail.stderr);
    assert.match(tipFail.stdout, /Recorded .* failure/);
    assert.doesNotMatch(tipFail.stdout, /Dispatched/);
    assert.doesNotMatch(readFileSync(writes, 'utf8'), /dispatches/);

    const other = run(`## QA PASS @ ${merge}\n`, { head: { sha }, merge_commit_sha: merge, merged: true }, sha);
    assert.equal(other.status, 0, other.stderr);
    assert.match(other.stdout, new RegExp(`Recorded ${QA_CONTEXT} success for ${merge}`));
    assert.doesNotMatch(other.stdout, /Dispatched/);
    assert.doesNotMatch(readFileSync(writes, 'utf8'), /dispatches/);

    for (const version of ['1.0.0', '2.0.0', '1.0.0-rc.1']) {
      const refused = run(`## QA PASS @ ${sha}\n`, { head: { sha }, merge_commit_sha: null }, sha, version);
      assert.equal(refused.status, 0, refused.stderr);
      assert.match(refused.stdout, new RegExp(`Recorded ${QA_CONTEXT} success for ${sha}`), version);
      assert.match(refused.stdout, new RegExp(`version ${version} is 1\\.0\\.0 or newer`), version);
      assert.match(refused.stdout, /manual release dispatch/);
      assert.doesNotMatch(refused.stdout, /Dispatched release\.yml/);
      const posted = readFileSync(writes, 'utf8');
      assert.match(posted, new RegExp(`statuses/${sha}`), version);
      assert.doesNotMatch(posted, /dispatches/, version);
    }

    const malformed = run(`## QA PASS @ ${sha}\n`, { head: { sha }, merge_commit_sha: null }, sha, 'not-a-version');
    assert.notEqual(malformed.status, 0);
    assert.match(malformed.stdout, new RegExp(`Recorded ${QA_CONTEXT} success for ${sha}`));
    assert.match(malformed.stderr, /Release not dispatched/);
    assert.match(malformed.stderr, /not a SemVer version/);
    const malformedPosted = readFileSync(writes, 'utf8');
    assert.match(malformedPosted, new RegExp(`statuses/${sha}`));
    assert.doesNotMatch(malformedPosted, /dispatches/);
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
  assert.match(workflow, /github\.event\.comment\.body == 'QA review passed'/);
  assert.match(workflow, /join\(fromJSON\('\["QA review passed","\\n"\]'\), ''\)/);
  assert.match(workflow, /join\(fromJSON\('\["QA review passed","\\r\\n"\]'\), ''\)/);
  assert.doesNotMatch(workflow, /startsWith\(github\.event\.comment\.body, 'QA review passed'\)/);
  assert.doesNotMatch(workflow, /contains\(github\.event\.comment\.body, 'QA review passed'\)/);
  assert.doesNotMatch(workflow, /QA review failed/);
  assert.match(workflow, /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/);
  assert.match(workflow, /QA_COMMENT_BODY: \$\{\{ github\.event\.comment\.body \}\}/);
  assert.match(workflow, /QA_COMMENT_NUMBER: \$\{\{ github\.event\.issue\.number \}\}/);
  assert.match(workflow, /QA_COMMENT_PULL_URL: \$\{\{ github\.event\.issue\.pull_request && github\.event\.issue\.pull_request\.url/);
    assert.match(workflow, /pull-requests: read/);
    assert.match(workflow, /actions: write/);
    const releaseWorkflow = readFileSync(join(root, '.github', 'workflows', 'release.yml'), 'utf8');
    assert.match(releaseWorkflow, /workflow_dispatch:/);
    assert.match(releaseWorkflow, /refs\/heads\/master/);
    assert.match(releaseWorkflow, /authorize "\$GITHUB_SHA"/);
  assert.match(workflow, /^ {8}run: node scripts\/release-qa\.ts record$/m);
  assert.doesNotMatch(workflow, /run:.*github\.event/);
  for (const path of ['CONTRIBUTING.md', 'docs/releases.md', 'docs/decisions/0013-release-qa-status.md']) {
    const text = readFileSync(join(root, path), 'utf8');
    assert.doesNotMatch(text, /gh api --method POST/);
    assert.doesNotMatch(text, /statuses\/\$SHA/);
  }
  const releases = readFileSync(join(root, 'docs', 'releases.md'), 'utf8');
  assert.match(releases, /QA review passed/);
  assert.match(releases, /current head SHA/);
  assert.match(releases, /## QA PASS @/);
  assert.match(releases, /## QA FAIL @/);
  assert.match(releases, /plain issue/);
  assert.match(releases, /merge commit/);
  const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  assert.match(changelog, /same tree\. \(#323\)/);
  assert.equal(existsSync(join(root, 'changelog.d', '323.fixed.md')), false);
});
