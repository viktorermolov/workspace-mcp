import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

const floor = { lines: 95, branches: 81, functions: 91 };
const script = new URL('../scripts/test-coverage.ts', import.meta.url);

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'workspace-coverage-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@example.test');
  git('config', 'user.name', 'Coverage test');
  git('config', 'commit.gpgsign', 'false');
  mkdirSync(join(cwd, 'scripts'));
  mkdirSync(join(cwd, '.github'));
  copyFileSync(script, join(cwd, 'scripts/test-coverage.ts'));
  const configure = (minimum: unknown) =>
    writeFileSync(join(cwd, '.github/coverage.json'), JSON.stringify({ minimum }));
  const commit = () => {
    git('add', '-A');
    git('commit', '-qm', 'Fixture', '--allow-empty');
    return git('rev-parse', 'HEAD');
  };
  const run = (...args: string[]) => {
    // The fixture needs a fresh test runner, not the parent test's recursive-run guard.
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ['scripts/test-coverage.ts', ...args], { cwd, encoding: 'utf8', env });
    assert.ifError(result.error);
    return { status: result.status, output: result.stdout + result.stderr };
  };
  return { cwd, configure, commit, run };
}

test('coverage floor can be introduced or raised, but not lowered', t => {
  const f = fixture(t);
  const before = f.commit();
  f.configure(floor);
  assert.equal(f.run('--check-base', before).status, 0);
  const established = f.commit();
  assert.equal(f.run('--check-base', established).status, 0);
  f.configure({ ...floor, branches: 82 });
  assert.equal(f.run('--check-base', established).status, 0);
  f.configure({ ...floor, branches: 80 });
  const lower = f.run('--check-base', established);
  assert.equal(lower.status, 1);
  assert.match(lower.output, /Cannot lower branches coverage minimum/);
});

test('coverage guard rejects invalid current or base configurations and invalid base SHAs', t => {
  const f = fixture(t);
  const before = f.commit();
  for (const value of [null, { lines: 95, branches: 81 }, { ...floor, statements: 99 },
    { ...floor, lines: 0 }, { ...floor, functions: 101 }]) {
    f.configure(value);
    const check = f.run('--check-base', before);
    assert.equal(check.status, 1, JSON.stringify(value));
    assert.match(check.output, /minimums for lines|minimum must be a positive percentage/);
  }
  f.configure(null);
  const invalidBase = f.commit();
  f.configure(floor);
  const invalidBaseCheck = f.run('--check-base', invalidBase);
  assert.equal(invalidBaseCheck.status, 1);
  assert.match(invalidBaseCheck.output, /base \.github\/coverage\.json must specify minimums/);
  assert.match(f.run('--check-base', 'not-a-sha').output, /Expected the pull request base commit SHA/);
  const missing = f.run('--check-base', 'f'.repeat(40));
  assert.equal(missing.status, 1);
  assert.match(missing.output, /cat-file/);
});

function writeCoverageFixture(cwd: string, full = false) {
  mkdirSync(join(cwd, 'src'));
  mkdirSync(join(cwd, 'test'));
  writeFileSync(join(cwd, 'src/fixture.ts'), [
    'export function choose(value: boolean) {',
    '  if (value) {',
    '    return 1;',
    '  }',
    '  return 0;',
    '}',
    '',
  ].join('\n'));
  const secondBranch = full ? 'assert.equal(choose(false), 0);' : '';
  writeFileSync(join(cwd, 'test/fixture.test.ts'),
    `import test from 'node:test'; import assert from 'node:assert/strict'; import { choose } from '../src/fixture.ts'; test('fixture runs', () => { assert.equal(choose(true), 1); ${secondBranch} });\n`);
}

test('below threshold exits non-zero after running instrumented tests', t => {
  const f = fixture(t);
  f.configure({ lines: 100, branches: 100, functions: 100 });
  writeCoverageFixture(f.cwd);
  const check = f.run();
  assert.equal(check.status, 1);
  assert.match(check.output, /fixture runs/);
  assert.match(check.output, /coverage.*threshold/i);
});


test('coverage meeting or exceeding the configured threshold exits zero', t => {
  const exact = fixture(t);
  exact.configure({ lines: 100, branches: 100, functions: 100 });
  writeCoverageFixture(exact.cwd, true);
  const at = exact.run();
  assert.equal(at.status, 0, at.output);
  assert.match(at.output, /fixture runs/);

  const partial = fixture(t);
  partial.configure({ lines: 50, branches: 25, functions: 50 });
  writeCoverageFixture(partial.cwd);
  const above = partial.run();
  assert.equal(above.status, 0, above.output);
  assert.match(above.output, /fixture runs/);
});
