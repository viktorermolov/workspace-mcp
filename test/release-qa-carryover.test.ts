import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QA_CONTEXT, releaseAuthorized, type QaCommit } from '../scripts/release-qa.ts';

const master = '1'.repeat(40);
const head = '2'.repeat(40);
const tree = 'a'.repeat(40);
const otherTree = 'b'.repeat(40);
const pass = { state: 'success', context: QA_CONTEXT };
const fail = { state: 'failure', context: QA_CONTEXT };

function commit(sha: string, treeSha: string, statuses: QaCommit['statuses']): QaCommit {
  return { sha, tree: treeSha, statuses };
}

test('release authorization accepts an exact PASS and an identical-tree pull request head, and rejects the rest', () => {
  assert.equal(releaseAuthorized(commit(master, tree, [pass]), null), true, 'exact-SHA PASS');
  assert.equal(
    releaseAuthorized(commit(master, tree, []), commit(head, tree, [pass])),
    true,
    'tree-equal PR-head PASS',
  );
  assert.equal(
    releaseAuthorized(commit(master, tree, []), commit(head, otherTree, [pass])),
    false,
    'PR-head PASS with a different tree',
  );
  assert.equal(releaseAuthorized(commit(master, tree, []), null), false, 'missing status');
  assert.equal(releaseAuthorized(commit(master, tree, [fail]), commit(head, tree, [pass])), false, 'FAIL on the release commit');
  assert.equal(releaseAuthorized(commit(master, tree, []), commit(head, tree, [fail])), false, 'FAIL on the pull request head');
  assert.equal(
    releaseAuthorized(commit(master, tree, [{ state: 'pending', context: QA_CONTEXT }]), commit(head, tree, [pass])),
    false,
    'pending on the release commit is not a PASS',
  );
});

test('authorize CLI carries a PASS only from the merged pull request head with the same tree', () => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-release-qa-carry-'));
  const scenario = join(dir, 'scenario.json');
  try {
    writeFileSync(join(dir, 'gh'), `#!/usr/bin/env node
const { readFileSync } = require('node:fs');
const spec = process.argv.slice(2).join(' ');
const scene = JSON.parse(readFileSync(process.env.QA_SCENARIO, 'utf8'));
const sha = (spec.match(/commits\\/([0-9a-f]{40})/) || [])[1];
const write = (value) => process.stdout.write(JSON.stringify(value));
if (spec.includes('/statuses')) write([scene.statuses[sha] || []]);
else if (spec.includes('/pulls')) write([scene.pulls]);
else if (spec.includes('/commits/')) write({ commit: { tree: { sha: scene.trees[sha] || '' } } });
else process.exit(2);
`, { mode: 0o755 });
    const pull = {
      merged_at: '2026-11-30T00:00:00Z',
      merge_commit_sha: master,
      head: { sha: head },
    };
    const run = (commitSha: string, scene: object) => {
      writeFileSync(scenario, JSON.stringify(scene));
      return spawnSync(process.execPath, ['scripts/release-qa.ts', 'authorize', commitSha], {
        encoding: 'utf8',
        env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: 'example/workspace-mcp', QA_SCENARIO: scenario },
      });
    };
    const sameTree = { statuses: { [head]: [pass] }, trees: { [master]: tree, [head]: tree }, pulls: [pull] };
    const accepted = run(master, sameTree);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.match(accepted.stdout, new RegExp(`QA PASS on pull request head ${head} applies to ${master}`));

    const different = run(master, { ...sameTree, trees: { [master]: tree, [head]: otherTree } });
    assert.notEqual(different.status, 0);
    assert.match(different.stderr, /publication is blocked/);

    const missing = run(master, { statuses: {}, trees: { [master]: tree }, pulls: [] });
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /publication is blocked/);

    const failedHead = run(master, { ...sameTree, statuses: { [head]: [fail] } });
    assert.notEqual(failedHead.status, 0);
    assert.match(failedHead.stderr, /publication is blocked/);

    const failedRelease = run(master, { ...sameTree, statuses: { [master]: [fail], [head]: [pass] } });
    assert.notEqual(failedRelease.status, 0);
    assert.match(failedRelease.stderr, /publication is blocked/);

    const exact = run(master, { statuses: { [master]: [pass] }, trees: {}, pulls: [] });
    assert.equal(exact.status, 0, exact.stderr);
    assert.match(exact.stdout, /QA PASS recorded for exact commit/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
