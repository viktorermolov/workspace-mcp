import { strToU8, zipSync } from 'fflate';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { annotate, assess, type AnnotationIO, type ChangedFile, type Run } from '../scripts/tests-changed.ts';

const change = (attrs: Partial<ChangedFile> = {}): ChangedFile =>
  ({ filename: 'test/fixture.test.ts', status: 'modified', deletions: 0, ...attrs });
const record = (lines: [number, number], branches: [number, number], functions: [number, number]) =>
  ['SF:src/fixture.ts', 'LH:' + lines[0], 'LF:' + lines[1], 'BRH:' + branches[0],
    'BRF:' + branches[1], 'FNH:' + functions[0], 'FNF:' + functions[1], 'end_of_record'].join('\n') + '\n';
const baseline = record([9, 10], [4, 5], [3, 4]);

test('classification flags edits, removal or move out of tests but not added assertions', () => {
  for (const file of [
    change({ deletions: 1 }), change({ filename: 'e2e/fixture.spec.ts', deletions: 1 }),
    change({ status: 'removed' }),
    change({ filename: 'scripts/fixture.ts', previous_filename: 'test/fixture.test.ts', status: 'renamed' }),
  ]) assert.deepEqual(assess([file]).reasons, ['an existing test lost lines']);
  for (const file of [
    change({ status: 'added', patch: '+assert.equal(actual, expected);' }),
    change({ patch: '+assert.equal(actual, expected);' }),
    change({ filename: 'test/renamed.test.ts', previous_filename: 'test/fixture.test.ts', status: 'renamed' }),
    change({ filename: 'src/body.ts', deletions: 2, patch: '+test.skip("example");' }),
    change({ patch: '-test.skip("removed");' }),
  ]) assert.deepEqual(assess([file]).reasons, []);
});

test('classification flags newly added bypass markers in server and browser tests', () => {
  for (const patch of ['+test.skip("fixture")', '+test.describe.only("fixture", () => {})',
    '+it.only("fixture")', '+test.fixme("fixture")', '+test("fixture", { skip: true }, run)',
    '+test("fixture", { only: true }, run)', '+test.describe.serial.skip("fixture", run)']) {
    assert.deepEqual(assess([change({ filename: 'e2e/fixture.spec.ts', patch })]).reasons, ['a skip, only or fixme was added'], patch);
  }
});

test('coverage compares ratios by metric, keeps diff evidence if unreadable, and accepts CRLF', () => {
  assert.deepEqual(assess([], baseline, record([17, 20], [7, 10], [5, 8])),
    { reasons: ['lines coverage dropped', 'branches coverage dropped', 'functions coverage dropped'], coverageAvailable: true });
  assert.deepEqual(assess([], baseline, record([18, 20], [9, 10], [6, 8]).replaceAll('\n', '\r\n')),
    { reasons: [], coverageAvailable: true });
  for (const report of ['not coverage', 'SF:src/partial.ts\nLH:1\n']) {
    assert.deepEqual(assess([change({ deletions: 1 })], baseline, report),
      { reasons: ['an existing test lost lines'], coverageAvailable: false });
  }
  assert.deepEqual(assess([], undefined, baseline), { reasons: [], coverageAvailable: false });
});

test('the dry-run command reads fixtures and produces machine-readable results', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tests-changed-'));
  try {
    const files = path.join(dir, 'files.json'), from = path.join(dir, 'base.info'), to = path.join(dir, 'head.info');
    writeFileSync(files, JSON.stringify([change({ status: 'removed' })]));
    writeFileSync(from, baseline);
    writeFileSync(to, 'not LCOV');
    const result = spawnSync(process.execPath, ['scripts/tests-changed.ts', 'dry-run', files, from, to], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { reasons: ['an existing test lost lines'], coverageAvailable: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const run: Run = {
  id: 3, head_sha: 'new', head_branch: 'topic',
  head_repository: { owner: { login: 'fixture' } },
  pull_requests: [{ number: 1, base: { sha: 'baseline' } }],
};
const repo = 'example/workspace';
function fixture(opts: { files?: ChangedFile[]; label?: boolean; stale?: boolean; fork?: boolean; missing?: boolean; broken?: boolean; partial?: boolean; existing?: boolean } = {}) {
  const actions: [string, string[]][] = [];
  const files = opts.files ?? [];
  let pullReads = 0;
  const io: AnnotationIO = {
    api<T>(url: string, ...flags: string[]): T {
      const root = 'repos/' + repo;
      if (url.startsWith(root + '/pulls?')) return [{ number: 1, head: { sha: 'new' } }] as T;
      if (url === root + '/pulls/1') return {
        number: 1, state: 'open', changed_files: opts.partial ? files.length + 1 : files.length,
        head: { sha: opts.stale && ++pullReads === 2 ? 'superseded' : 'new' },
        base: { sha: 'baseline' }, labels: opts.label ? [{ name: 'tests-changed' }] : [],
      } as T;
      if (url.startsWith(root + '/pulls/1/files?')) return [files] as T;
      if (url.includes('/actions/workflows/ci.yml/')) return { workflow_runs: [{ id: 2 }, { id: 1 }] } as T;
      if (url === root + '/labels/tests-changed') {
        if (opts.existing) return {} as T;
        throw Error('unknown fixture label');
      }
      assert.ok(url === root + '/labels' || url === root + '/issues/1/labels', url);
      actions.push([url, flags]);
      return {} as T;
    },
    artifact(_repo, id) {
      if (id === 2 || (id === 1 && opts.missing)) return undefined;
      return id === 3 && opts.broken ? 'invalid' : baseline;
    },
    remove(url) { actions.push([url, ['DELETE']]); },
  };
  annotate(opts.fork ? { ...run, pull_requests: [] } : run, repo, io);
  return actions;
}

test('workflow creates and adds only the informational label, including matching fork PRs', () => {
  const files = [change({ deletions: 1 })];
  const actions = fixture({ files, broken: true });
  assert.deepEqual(actions.map(([url]) => url), ['repos/' + repo + '/labels', 'repos/' + repo + '/issues/1/labels']);
  assert.ok(actions[1]?.[1].includes('labels[]=tests-changed'));
  assert.equal(fixture({ files, fork: true, existing: true }).length, 1);
  assert.deepEqual(fixture({ files, stale: true }), []);
});

test('workflow clears the label only for complete, comparable signals on the current head', () => {
  assert.deepEqual(fixture({ label: true }), [['repos/' + repo + '/issues/1/labels/tests-changed', ['DELETE']]]);
  for (const options of [{ missing: true }, { broken: true }, { partial: true }, { fork: true }, { stale: true }]) {
    assert.deepEqual(fixture({ label: true, ...options }), []);
  }
  assert.deepEqual(fixture({ label: true, files: [change({ deletions: 1 })] }), []);
});

test('GitHub entry point reads a bounded artifact and emits only the expected label request', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tests-changed-github-'));
  try {
    const event = path.join(dir, 'event.json'), artifact = path.join(dir, 'coverage.zip'), requests = path.join(dir, 'requests.jsonl');
    writeFileSync(event, JSON.stringify({ workflow_run: run, repository: { full_name: repo } }));
    writeFileSync(artifact, zipSync({ 'lcov.info': strToU8(baseline) }));
    const gh = path.join(dir, 'gh');
    writeFileSync(gh, `#!/bin/sh
exec "$FIXTURE_NODE" "$FIXTURE_GH_SCRIPT" "$@"
`, { mode: 0o755 });
    const script = path.join(dir, 'gh.cjs');
    writeFileSync(script, `
const fs = require('node:fs');
const [, , command, arg, ...flags] = process.argv;
if (command !== 'api') throw Error('Unexpected command');
if (arg === '--method' && flags[0] === 'DELETE') {
  fs.appendFileSync(process.env.FIXTURE_REQUESTS, JSON.stringify({ method: flags[0], path: flags[1] }) + '\\n');
} else if (arg.endsWith('/actions/artifacts/1/zip')) {
  process.stdout.write(fs.readFileSync(process.env.FIXTURE_ARTIFACT));
} else if (arg.includes('/artifacts?name=')) {
  console.log(JSON.stringify({ artifacts: [{ id: 1, name: 'unit-coverage', expired: false, size_in_bytes: 100 }] }));
} else if (arg.endsWith('/pulls/1')) {
  console.log(JSON.stringify({ number: 1, state: 'open', head: { sha: 'new' }, changed_files: 0, labels: [{ name: 'tests-changed' }] }));
} else if (arg.includes('/pulls/1/files?')) {
  console.log('[[]]');
} else if (arg.includes('/actions/workflows/')) {
  console.log('{"workflow_runs":[{"id":1}]}');
} else {
  throw Error('Unexpected fixture API path: ' + arg);
}
`);
    const response = spawnSync(process.execPath, ['scripts/tests-changed.ts', 'github'], {
      encoding: 'utf8',
      env: { ...process.env, GH_TOKEN: '', GITHUB_TOKEN: '', PATH: dir + path.delimiter + (process.env.PATH ?? ''),
        GITHUB_EVENT_PATH: event, FIXTURE_ARTIFACT: artifact, FIXTURE_REQUESTS: requests,
        FIXTURE_NODE: process.execPath, FIXTURE_GH_SCRIPT: script },
    });
    assert.equal(response.status, 0, response.stderr);
    assert.match(response.stdout, /no signal \(coverage compared\)/);
    assert.deepEqual(JSON.parse(readFileSync(requests, 'utf8')), {
      method: 'DELETE', path: 'repos/' + repo + '/issues/1/labels/tests-changed',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
