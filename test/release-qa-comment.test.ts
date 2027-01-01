import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QA_CONTEXT, QA_LOGIN, QA_PASS_TEXT, QA_POST_SIGNATURE, autoDispatchRelease, qaCommentStatus, qaHeadAtCommentTime, qaShaOnPull, type QaVerdictComment } from '../scripts/release-qa.ts';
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

test('the canonical PASS verdict is exact, case-sensitive and has no additional text', () => {
  assert.equal(QA_PASS_TEXT, 'PASS');
  assert.deepEqual(qaCommentStatus(comment({ body: 'PASS' })), { sha: null, state: 'success' });
  for (const body of [
    'pass', 'Pass', 'PASS.', 'PASSED', 'NOT PASS', 'QA PASS', 'PASS or FAIL',
    'PASS\n', ' PASS', 'PASS ', 'PASS\r\n', '> PASS', '"PASS"', '`PASS`', '**PASS**',
    'PASS\nPending tests.', 'Result: PASS', 'PASS\n\n' + QA_POST_SIGNATURE,
  ]) {
    assert.equal(qaCommentStatus(comment({ body })), null, JSON.stringify(body));
  }
  for (const overrides of [
    { action: 'edited' }, { login: 'someone-else' }, { login: 'ViktorErmolov' },
    { updatedAt: '2026-11-30T20:00:00Z' }, { createdAt: '', updatedAt: '' },
  ]) {
    assert.equal(qaCommentStatus(comment({ body: 'PASS', ...overrides })), null, JSON.stringify(overrides));
  }
});

test('the legacy one-line pass may carry the historical Claude Code signature and nothing else (#574)', () => {
  const signed = `QA review passed\n\n${QA_POST_SIGNATURE}`;
  assert.equal(QA_POST_SIGNATURE, '---\n_Generated by [Claude Code](https://claude.ai/code)_');
  assert.deepEqual(qaCommentStatus(comment({ body: signed })), { sha: null, state: 'success' }, 'signed pass');
  assert.deepEqual(qaCommentStatus(comment({ body: `${signed}\n` })), { sha: null, state: 'success' }, 'signed pass with trailing newline');
  assert.deepEqual(qaCommentStatus(comment({ body: signed.replace(/\n/g, '\r\n') })), { sha: null, state: 'success' }, 'signed pass with CRLF');
  assert.equal(qaCommentStatus(comment({ body: QA_POST_SIGNATURE })), null, 'signature alone');
  assert.equal(qaCommentStatus(comment({ body: `\n\n${QA_POST_SIGNATURE}` })), null, 'signature without the pass');
  assert.equal(qaCommentStatus(comment({ body: `${QA_POST_SIGNATURE}\n\nQA review passed` })), null, 'signature before the pass');
  assert.equal(qaCommentStatus(comment({ body: `QA review passed\nLooks good.\n\n${QA_POST_SIGNATURE}` })), null, 'extra text before the signature');
  assert.equal(qaCommentStatus(comment({ body: `${signed}\nLooks good.` })), null, 'extra text after the signature');
  assert.equal(qaCommentStatus(comment({ body: `QA review passed.\n\n${QA_POST_SIGNATURE}` })), null, 'signed pass with extra punctuation');
  assert.equal(qaCommentStatus(comment({ body: `QA review failed\n\n${QA_POST_SIGNATURE}` })), null, 'signed one-line fail is not a verdict');
  assert.equal(qaCommentStatus(comment({ body: 'QA review passed\n\n---\n_Generated by [Other tool](https://example.com)_' })), null, 'another signature');
  assert.equal(qaCommentStatus(comment({ body: `QA review passed\n${QA_POST_SIGNATURE}` })), null, 'signature without the blank line');
  assert.equal(qaCommentStatus(comment({ body: signed, login: 'someone-else' })), null, 'signed pass wrong author');
  assert.equal(qaCommentStatus(comment({ body: signed, action: 'edited' })), null, 'signed pass edited action');
  assert.equal(qaCommentStatus(comment({ body: signed, updatedAt: '2026-11-30T20:00:00Z' })), null, 'signed pass edited comment');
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

test('qaHeadAtCommentTime requires a pull_request workflow run created before the comment', () => {
  const earlier = '2026-11-30T19:50:00Z';
  const later = '2026-11-30T19:55:00Z';
  const pull = { number: '324', headRef: 'fix/example' };
  const onPull = { created_at: earlier, event: 'pull_request' as const, head_sha: sha, head_branch: 'fix/example', pull_requests: [{ number: 324 }] };
  assert.equal(qaHeadAtCommentTime(sha, when, [onPull], pull), sha, 'run before the comment on this PR');
  assert.equal(
    qaHeadAtCommentTime(sha, when, [{ created_at: earlier, event: 'pull_request', head_sha: sha, head_branch: 'fix/example' }], pull),
    sha,
    'head_branch matches when pull_requests is missing',
  );
  assert.equal(
    qaHeadAtCommentTime(sha, when, [{ ...onPull, pull_requests: [] }], pull),
    sha,
    'head_branch matches when pull_requests is empty',
  );
  assert.equal(
    qaHeadAtCommentTime(sha, when, [{ ...onPull, pull_requests: [{ number: 1 }] }], pull),
    null,
    'a different explicit PR cannot be overridden by a matching branch and SHA',
  );
  assert.equal(qaHeadAtCommentTime(sha, when, [], pull), null, 'no runs');
  assert.equal(
    qaHeadAtCommentTime(sha, when, [{ ...onPull, created_at: later }], pull),
    null,
    'run created after the comment',
  );
  assert.equal(
    qaHeadAtCommentTime(sha, when, [{ ...onPull, created_at: when }], pull),
    null,
    'run created at the comment time is not strictly earlier',
  );
  assert.equal(
    qaHeadAtCommentTime(sha, when, [{ ...onPull, head_sha: merge }], pull),
    null,
    'run is for a different head',
  );
  assert.equal(
    qaHeadAtCommentTime(sha, when, [{ ...onPull, pull_requests: [{ number: 1 }], head_branch: 'other' }], pull),
    null,
    'run is for a different pull request',
  );
  assert.equal(
    qaHeadAtCommentTime(sha, when, [{ ...onPull, created_at: undefined }], pull),
    null,
    'run without created_at cannot be proven',
  );
  assert.equal(qaHeadAtCommentTime(sha, '', [onPull], pull), null, 'missing comment time');
  assert.equal(qaHeadAtCommentTime('not-a-sha', when, [onPull], pull), null, 'invalid head SHA');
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
  *"/actions/runs"*)
    if [ "\${GH_RUNS_FAIL:-}" = 1 ]; then exit 2; fi
    printf '%s\\n' "$GH_RUNS"
    ;;
  *"/pulls/"*) printf '%s\\n' "$GH_PULL" ;;
  *"/commits/master"*) printf '%s\\n' "$GH_MASTER" ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
    const openPull = JSON.stringify({ head: { sha, ref: 'fix/example' }, merge_commit_sha: null });
    const mergedPull = JSON.stringify({ head: { sha, ref: 'fix/example' }, merge_commit_sha: merge, merged: true });
    const otherTip = JSON.stringify({ sha: older });
    const earlier = '2026-11-30T19:50:00Z';
    const later = '2026-11-30T19:55:00Z';
    const stableRuns = JSON.stringify([{ workflow_runs: [{ created_at: earlier, event: 'pull_request', head_sha: sha, head_branch: 'fix/example', pull_requests: [{ number: 324 }] }] }]);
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
          GH_RUNS: stableRuns,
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
    const oneLine = run({ body: 'PASS' });
    assert.equal(oneLine.status, 0, oneLine.stderr);
    assert.match(oneLine.stdout, new RegExp(`Recorded ${QA_CONTEXT} success for ${sha}`), 'canonical PASS binds to a run created before the comment on this head');
    assert.doesNotMatch(oneLine.stdout, /Dispatched/);
    const legacyOneLine = run({ body: 'QA review passed' });
    assert.equal(legacyOneLine.status, 0, legacyOneLine.stderr);
    assert.match(legacyOneLine.stdout, new RegExp(`Recorded ${QA_CONTEXT} success for ${sha}`), 'legacy phrase remains valid');
    assert.doesNotMatch(legacyOneLine.stdout, /Dispatched/);
    const signedOneLine = run({ body: `QA review passed\n\n${QA_POST_SIGNATURE}\n` });
    assert.equal(signedOneLine.status, 0, signedOneLine.stderr);
    assert.match(signedOneLine.stdout, new RegExp(`Recorded ${QA_CONTEXT} success for ${sha}`), 'one-line pass with the Claude Code signature (#574)');
    assert.doesNotMatch(signedOneLine.stdout, /Dispatched/);
    const posted = readFileSync(writes, 'utf8');
    assert.match(posted, new RegExp(`repos/example/workspace-mcp/statuses/${sha}`));
    assert.match(posted, new RegExp(`repos/example/workspace-mcp/statuses/${merge}`));
    assert.doesNotMatch(posted, new RegExp(`statuses/${master}`));
    assert.doesNotMatch(posted, new RegExp(`statuses/${older}`));
    assert.match(posted, /"state":"success"/);
    assert.match(posted, /"state":"failure"/);
    assert.match(posted, new RegExp(`"context":"${QA_CONTEXT}"`));
    const before = posts();
    const plain = run({ body: 'PASS' }, openPull, { number: '15', pullUrl: '' });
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
      { body: 'PASS', login: 'cursor[bot]' },
      { body: 'PASS', action: 'edited' },
      { body: 'PASS', updatedAt: '2026-11-30T20:01:00Z' },
      { body: 'PASS', createdAt: '', updatedAt: '' },
      { body: 'pass' },
      { body: '> PASS' },
      { body: '`PASS`' },
      { body: 'PASS but wait for tests' },
      { body: 'PASS\n' },
      { body: `## QA PASS @ ${'d'.repeat(39)}` },
      { body: `## LGTM @ ${sha}` },
      { body: 'QA review passed.' },
      { body: 'qa review passed' },
      { body: 'QA review failed' },
      { body: '  QA review failed\n' },
      { body: `QA review passed\nLooks good.\n\n${QA_POST_SIGNATURE}\n` },
      { body: `${QA_POST_SIGNATURE}\n` },
    ]) {
      const result = run(ignored);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /no release status written/);
    }
    assert.equal(posts(), before, 'rejected comments do not write a status');
    const recordOneLine = (env: Record<string, string>) => spawnSync(process.execPath, ['scripts/release-qa.ts', 'record'], {
      encoding: 'utf8',
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        GITHUB_REPOSITORY: 'example/workspace-mcp',
        GH_WRITES: writes,
        GH_PULL: JSON.stringify({ head: { sha: merge, ref: 'fix/example' }, merge_commit_sha: null }),
        GH_MASTER: otherTip,
        QA_COMMENT_ACTION: 'created',
        QA_COMMENT_LOGIN: QA_LOGIN,
        QA_COMMENT_BODY: 'PASS',
        QA_COMMENT_CREATED: when,
        QA_COMMENT_UPDATED: when,
        QA_COMMENT_NUMBER: '324',
        QA_COMMENT_PULL_URL: 'https://api.github.com/repos/example/workspace-mcp/pulls/324',
        ...env,
      },
    });
    writeFileSync(writes, '');
    const fastForward = recordOneLine({
      GH_RUNS: JSON.stringify([{ workflow_runs: [{ created_at: later, event: 'pull_request', head_sha: merge, head_branch: 'fix/example', pull_requests: [{ number: 324 }] }] }]),
    });
    assert.equal(fastForward.status, 0, fastForward.stderr);
    assert.match(fastForward.stdout, /not bound to a proven head SHA at comment time/);
    assert.match(fastForward.stdout, /no release status written/);
    assert.equal((readFileSync(writes, 'utf8').match(/--method POST/g) ?? []).length, 0, 'a later fast-forward with no run before the comment writes no status');
    writeFileSync(writes, '');
    const wrongHead = recordOneLine({ GH_RUNS: stableRuns });
    assert.equal(wrongHead.status, 0, wrongHead.stderr);
    assert.match(wrongHead.stdout, /not bound to a proven head SHA at comment time/);
    assert.equal(posts(), 0, 'a workflow run for a previous head does not authorize PASS for the current one');
    writeFileSync(writes, '');
    const wrongPull = recordOneLine({
      GH_RUNS: JSON.stringify([{ workflow_runs: [{ created_at: earlier, event: 'pull_request', head_sha: merge, head_branch: 'other', pull_requests: [{ number: 1 }] }] }]),
    });
    assert.equal(wrongPull.status, 0, wrongPull.stderr);
    assert.match(wrongPull.stdout, /not bound to a proven head SHA at comment time/);
    assert.equal(posts(), 0, 'another PR is not an anchor for this PASS');
    writeFileSync(writes, '');
    const wrongPullSameBranch = recordOneLine({
      GH_RUNS: JSON.stringify([{ workflow_runs: [{ created_at: earlier, event: 'pull_request', head_sha: merge, head_branch: 'fix/example', pull_requests: [{ number: 1 }] }] }]),
    });
    assert.equal(wrongPullSameBranch.status, 0, wrongPullSameBranch.stderr);
    assert.match(wrongPullSameBranch.stdout, /not bound to a proven head SHA at comment time/);
    assert.equal(posts(), 0, 'matching branch and SHA do not override another explicit PR');
    writeFileSync(writes, '');
    const emptyPullList = recordOneLine({
      GH_RUNS: JSON.stringify([{ workflow_runs: [{ created_at: earlier, event: 'pull_request', head_sha: merge, head_branch: 'fix/example', pull_requests: [] }] }]),
    });
    assert.equal(emptyPullList.status, 0, emptyPullList.stderr);
    assert.match(emptyPullList.stdout, /Recorded .* success/);
    assert.equal(posts(), 1, 'empty PR list falls back to matching branch and SHA');
    writeFileSync(writes, '');
    const apiFailed = recordOneLine({ GH_RUNS_FAIL: '1', GH_RUNS: '' });
    assert.equal(apiFailed.status, 0, apiFailed.stderr);
    assert.match(apiFailed.stdout, /not bound to a proven head SHA at comment time/);
    assert.match(apiFailed.stdout, /no release status written/);
    assert.equal((readFileSync(writes, 'utf8').match(/--method POST/g) ?? []).length, 0, 'an Actions API failure writes no status');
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
  *"/actions/runs"*) printf '%s\\n' "$GH_RUNS" ;;
  *"/pulls/"*) printf '%s\\n' "$GH_PULL" ;;
  *"/commits/master"*) printf '%s\\n' "$GH_MASTER" ;;
  *"/contents/package.json"*) printf '%s\\n' "$GH_PACKAGE" ;;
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
          GH_RUNS: JSON.stringify([{ workflow_runs: [{ created_at: '2026-11-30T19:50:00Z', event: 'pull_request', head_sha: (pull as { head?: { sha?: string } }).head?.sha ?? tip, head_branch: 'fix/example', pull_requests: [{ number: 324 }] }] }]),
        },
      });
    };
    const tipPass = run(`## QA PASS @ ${sha}\n`, { head: { sha }, merge_commit_sha: null }, sha);
    assert.equal(tipPass.status, 0, tipPass.stderr);
    assert.match(tipPass.stdout, new RegExp(`Dispatched release.yml on master ${sha}`));
    const tipPosted = readFileSync(writes, 'utf8');
    assert.match(tipPosted, /actions\/workflows\/release\.yml\/dispatches/);
    assert.match(tipPosted, /"ref":"master"/);

    const tipOneLine = run('PASS', { head: { sha }, merge_commit_sha: null }, sha);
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
      const refused = run('PASS', { head: { sha }, merge_commit_sha: null }, sha, version);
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
  assert.match(workflow, /github\.event\.comment\.body == 'PASS'/);
  assert.doesNotMatch(workflow, /(?:startsWith|contains)\(github\.event\.comment\.body, 'PASS'\)/);
  assert.match(workflow, /github\.event\.comment\.body == 'QA review passed'/);
  assert.match(workflow, /join\(fromJSON\('\["QA review passed","\\n"\]'\), ''\)/);
  assert.match(workflow, /join\(fromJSON\('\["QA review passed","\\r\\n"\]'\), ''\)/);
  const signature = QA_POST_SIGNATURE.replace(/\n/g, '\\n');
  assert.ok(workflow.includes(`join(fromJSON('["QA review passed","\\n\\n${signature}"]'), '')`), 'signed pass prefilter matches QA_POST_SIGNATURE');
  assert.ok(workflow.includes(`join(fromJSON('["QA review passed","\\n\\n${signature}\\n"]'), '')`), 'signed pass with trailing newline prefilter matches QA_POST_SIGNATURE');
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
  const script = readFileSync(join(root, 'scripts', 'release-qa.ts'), 'utf8');
  assert.match(script, /actions\/runs\?event=pull_request&head_sha=/);
  assert.doesNotMatch(script, /timeline\?per_page/);
  const releases = readFileSync(join(root, 'docs', 'releases.md'), 'utf8');
  assert.match(releases, /body is exactly `PASS`/);
  assert.match(releases, /QA review passed/);
  assert.match(releases, /current head SHA/);
  assert.match(releases, /workflow run/);
  assert.match(releases, /## QA PASS @/);
  assert.match(releases, /## QA FAIL @/);
  assert.match(releases, /plain issue/);
  assert.match(releases, /merge commit/);
  const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  assert.match(changelog, /same tree\. \(#323\)/);
  assert.equal(existsSync(join(root, 'changelog.d', '323.fixed.md')), false);
});
