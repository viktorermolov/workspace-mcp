import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assembleRelease,
  checkChanges,
  hasOptOutMarker,
  isNewNonEmptyVersionSection,
  parseFragmentName,
  parseNameStatus,
  renderSection,
} from '../scripts/changelog.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = fileURLToPath(new URL('../scripts/changelog.ts', import.meta.url));
const FIXTURE = readFileSync(new URL('./fixtures/unreleased-before-fragments.md', import.meta.url), 'utf8');

const BASE = `# Changelog

## [Unreleased]

## [0.1.0] - 2026-01-01

### Added

- Old.
`;

function gitEnv() {
  const env = { ...process.env };
  delete env.GITHUB_EVENT_PATH;
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_AUTHOR_NAME = 'Changelog Test';
  env.GIT_AUTHOR_EMAIL = 'changelog-test@example.com';
  env.GIT_COMMITTER_NAME = 'Changelog Test';
  env.GIT_COMMITTER_EMAIL = 'changelog-test@example.com';
  return env;
}

function git(cwd: string, args: string[]) {
  const result = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', timeout: 30_000, env: gitEnv(),
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function run(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd, encoding: 'utf8', timeout: 30_000, env: { ...gitEnv(), ...env },
  });
}

function tempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'changelog-'));
  git(dir, ['init', '-b', 'master']);
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'CHANGELOG.md'), BASE);
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: 'changelog-fixture', version: '0.1.0' }, null, 2)}\n`);
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const value = 1;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  return dir;
}

function fixtureBullets(section: string) {
  const bullets: { type: string; id: string; line: string }[] = [];
  let type = '';
  for (const line of section.split(/\r?\n/)) {
    if (line.startsWith('### ')) {
      type = line.slice(4).trim().toLowerCase();
      continue;
    }
    if (!line.startsWith('- ')) continue;
    const id = /\(#(\d+)/.exec(line)?.[1];
    assert.ok(id, line);
    bullets.push({ type, id, line });
  }
  return bullets;
}

describe('changelog fragments', () => {
  it('names a fragment with an issue or pull request number and a changelog type', () => {
    assert.deepEqual(parseFragmentName('312.fixed.md'), { id: 312, type: 'fixed' });
    assert.equal(parseFragmentName('48.added.md')?.type, 'added');
    assert.equal(parseFragmentName('01.added.md'), null, 'the number is canonical, without a leading zero');
    assert.equal(parseFragmentName('0.added.md'), null);
    assert.equal(parseFragmentName('1.upgrade.md'), null);
    assert.equal(parseFragmentName('1.Added.md'), null);
    assert.equal(parseFragmentName('README.md'), null);
  });

  it('reads git name-status records, including copies and renames', () => {
    assert.deepEqual(parseNameStatus(['A', 'src/a.ts', 'A', 'changelog.d/1.added.md']), {
      touched: ['src/a.ts', 'changelog.d/1.added.md'],
      added: ['src/a.ts', 'changelog.d/1.added.md'],
    });
    assert.deepEqual(parseNameStatus(['M', 'src/a.ts', 'M', 'changelog.d/1.added.md']).added, []);
    assert.deepEqual(parseNameStatus(['D', 'src/a.ts']), {
      touched: ['src/a.ts'], added: [],
    });
    assert.deepEqual(parseNameStatus(['R100', 'src/a.ts', 'src/b.ts']), {
      touched: ['src/a.ts', 'src/b.ts'], added: [],
    });
    assert.deepEqual(parseNameStatus(['C100', 'changelog.d/1.added.md', 'changelog.d/2.added.md']).added, [
      'changelog.d/2.added.md',
    ]);
  });

  it('requires a new fragment only when the pull request itself changes src/', () => {
    const good = 'changelog.d/12.fixed.md';
    const read = (path: string) => path === good ? '- Fixed the counter. (#12)\n' : '';
    assert.equal(checkChanges({ touched: ['docs/readme.md'], added: [], fragmentBody: read, optOut: false }).ok, true);
    assert.equal(checkChanges({ touched: ['ui/src/app.tsx'], added: [], fragmentBody: read, optOut: false }).ok, true);
    const missing = checkChanges({ touched: ['src/app.ts'], added: [], fragmentBody: read, optOut: false });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.match(missing.message, /Changelog: skip/);
    assert.equal(checkChanges({
      touched: ['src/app.ts', good], added: [good], fragmentBody: read, optOut: false,
    }).ok, true);
    assert.equal(checkChanges({
      touched: ['src/app.ts', good], added: [], fragmentBody: read, optOut: false,
    }).ok, false, 'editing an existing fragment is not adding one');
    assert.equal(checkChanges({
      touched: ['src/app.ts', good], added: [good], fragmentBody: () => '### Fixed\n', optOut: false,
    }).ok, false);
    assert.equal(checkChanges({
      touched: ['src/old.ts', 'src/new.ts'], added: [], fragmentBody: read, optOut: false,
    }).ok, false);
    assert.equal(checkChanges({ touched: ['src/app.ts'], added: [], fragmentBody: read, optOut: true }).ok, true);
  });

  it('accepts a release cut that newly adds a non-empty package-version section', () => {
    const baseChangelog = `# Changelog

## [Unreleased]

## [0.1.0] - 2026-01-01

### Added

- Old.
`;
    const headWithBullets = `# Changelog

## [Unreleased]

## [0.2.0] - 2026-12-03

### Added

- Release notes. (#99)

## [0.1.0] - 2026-01-01

### Added

- Old.
`;
    const headEmptySection = `# Changelog

## [Unreleased]

## [0.2.0] - 2026-12-03

## [0.1.0] - 2026-01-01

### Added

- Old.
`;
    const headWrongVersion = `# Changelog

## [Unreleased]

## [0.3.0] - 2026-12-03

### Added

- Wrong version. (#99)

## [0.1.0] - 2026-01-01

### Added

- Old.
`;
    const none = () => undefined;
    assert.equal(isNewNonEmptyVersionSection('0.2.0', headWithBullets, baseChangelog), true);
    assert.equal(checkChanges({
      touched: ['src/app.ts', 'CHANGELOG.md'],
      added: [],
      fragmentBody: none,
      optOut: false,
      packageVersion: '0.2.0',
      headChangelog: headWithBullets,
      baseChangelog,
    }).ok, true, 'release cut with non-empty ## [package version] passes');
    assert.equal(checkChanges({
      touched: ['src/app.ts', 'CHANGELOG.md'],
      added: [],
      fragmentBody: none,
      optOut: false,
      packageVersion: '0.2.0',
      headChangelog: headEmptySection,
      baseChangelog,
    }).ok, false, 'section header present but empty fails');
    assert.equal(checkChanges({
      touched: ['src/app.ts', 'CHANGELOG.md'],
      added: [],
      fragmentBody: none,
      optOut: false,
      packageVersion: '0.2.0',
      headChangelog: headWrongVersion,
      baseChangelog,
    }).ok, false, 'section for a version different from package.json fails');
    assert.equal(checkChanges({
      touched: ['src/app.ts', 'CHANGELOG.md'],
      added: [],
      fragmentBody: none,
      optOut: false,
      packageVersion: '0.1.0',
      headChangelog: baseChangelog,
      baseChangelog,
    }).ok, false, 'section already present at base does not count');
    assert.equal(isNewNonEmptyVersionSection('0.1.0', baseChangelog, baseChangelog), false);
  });

  it('recognises the opt-out only as its own line', () => {
    assert.equal(hasOptOutMarker('Fixes #12\n\nChangelog: skip\n'), true);
    assert.equal(hasOptOutMarker('  Changelog: skip  '), true);
    assert.equal(hasOptOutMarker('Changelog: skip this section'), false);
    assert.equal(hasOptOutMarker(''), false);
    assert.equal(hasOptOutMarker(undefined), false);
  });

  it('assembles one version section and deletes the fragments', () => {
    const dir = mkdtempSync(join(tmpdir(), 'changelog-assemble-'));
    try {
      mkdirSync(join(dir, 'changelog.d'));
      writeFileSync(join(dir, 'CHANGELOG.md'), BASE);
      writeFileSync(join(dir, 'changelog.d', '10.added.md'), '- Ten. (#10)\n');
      writeFileSync(join(dir, 'changelog.d', '2.fixed.md'), '- Two. (#2)\n');
      writeFileSync(join(dir, 'changelog.d', '3.fixed.md'), '- Three. (#3)\n');
      writeFileSync(join(dir, 'changelog.d', '.gitkeep'), '');
      const dry = run(dir, ['assemble', '0.2.0', '2026-11-30', '--dry-run']);
      assert.equal(dry.status, 0, dry.stderr);
      assert.match(dry.stdout, /## \[0\.2\.0\] - 2026-11-30/);
      assert.equal(readFileSync(join(dir, 'CHANGELOG.md'), 'utf8'), BASE);
      assert.equal(readFileSync(join(dir, 'changelog.d', '2.fixed.md'), 'utf8'), '- Two. (#2)\n');
      const wrote = run(dir, ['assemble', 'v0.2.0', '2026-11-30']);
      assert.equal(wrote.status, 0, wrote.stderr);
      const changelog = readFileSync(join(dir, 'CHANGELOG.md'), 'utf8');
      assert.equal(changelog, `# Changelog

## [Unreleased]

## [0.2.0] - 2026-11-30

### Added

- Ten. (#10)

### Fixed

- Two. (#2)
- Three. (#3)

## [0.1.0] - 2026-01-01

### Added

- Old.
`);
      assert.equal(readFileSync(join(dir, 'changelog.d', '.gitkeep'), 'utf8'), '');
      assert.equal(existsSync(join(dir, 'changelog.d', '2.fixed.md')), false);
      const again = run(dir, ['assemble', '0.2.1', '2026-12-01']);
      assert.equal(again.status, 1);
      assert.match(again.stderr, /no changelog fragments/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps one heading per type, in Added, Changed, Fixed, Security, Removed order', () => {
    const section = renderSection('1.2.3', '2026-11-30', [
      { name: '5.removed.md', body: '- Gone. (#5)' },
      { name: '4.security.md', body: '- Safe. (#4)' },
      { name: '3.fixed.md', body: '- Repaired. (#3)' },
      { name: '9.fixed.md', body: '- Also repaired. (#9)' },
      { name: '2.changed.md', body: '- Adjusted. (#2)' },
      { name: '1.added.md', body: '- Introduced. (#1)' },
    ]);
    assert.deepEqual([...section.matchAll(/^### .+$/gm)].map((match) => match[0]), [
      '### Added', '### Changed', '### Fixed', '### Security', '### Removed',
    ]);
    assert.equal(section.match(/^### Fixed$/gm)?.length, 1);
    assert.ok(section.indexOf('- Repaired. (#3)') < section.indexOf('- Also repaired. (#9)'));
    assert.throws(() => renderSection('1.2.3', '2026-11-30', [
      { name: '1.fixed.md', body: '### Fixed\n\n- Again. (#1)' },
    ]), /heading/);
    assert.throws(() => renderSection('1.2.3', '2026-02-31', [
      { name: '1.fixed.md', body: '- Again. (#1)' },
    ]), /calendar date/);
  });

  it('refuses to assemble over an unreleased bullet or an existing version', () => {
    assert.throws(() => assembleRelease({
      changelog: '## [Unreleased]\n\n- Still here. (#1)\n',
      fragments: [{ name: '2.added.md', body: '- New. (#2)' }],
      version: '0.2.0',
      date: '2026-11-30',
    }), /Unreleased/);
    assert.throws(() => assembleRelease({
      changelog: BASE,
      fragments: [{ name: '2.added.md', body: '- New. (#2)' }],
      version: '0.1.0',
      date: '2026-11-30',
    }), /already has/);
  });

  it('fails the src check without a fragment and passes with the opt-out line', () => {
    const dir = tempRepo();
    try {
      const base = git(dir, ['rev-parse', 'HEAD']).trim();
      writeFileSync(join(dir, 'src', 'app.ts'), 'export const value = 2;\n');
      git(dir, ['add', '.']);
      git(dir, ['commit', '-m', 'change src']);
      const denied = run(dir, ['check', '--base', base]);
      assert.equal(denied.status, 1);
      assert.match(denied.stderr, /changelog\.d\//);
      assert.match(denied.stderr, /Changelog: skip/);
      writeFileSync(join(dir, 'opt-out.txt'), 'Fixes #1\n\nChangelog: skip\n');
      const opted = run(dir, ['check', '--base', base, '--body-file', 'opt-out.txt']);
      assert.equal(opted.status, 0, opted.stderr);
      mkdirSync(join(dir, 'changelog.d'));
      writeFileSync(join(dir, 'changelog.d', '7.fixed.md'), '- Corrected the counter. (#7)\n');
      git(dir, ['add', '.']);
      git(dir, ['commit', '-m', 'add fragment']);
      const allowed = run(dir, ['check', '--base', base]);
      assert.equal(allowed.status, 0, allowed.stderr);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes the src check for a release cut that assembles the package version section', () => {
    const dir = tempRepo();
    try {
      const base = git(dir, ['rev-parse', 'HEAD']).trim();
      mkdirSync(join(dir, 'changelog.d'));
      writeFileSync(join(dir, 'changelog.d', '9.added.md'), '- Assembled for release. (#9)\n');
      writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: 'changelog-fixture', version: '0.2.0' }, null, 2)}\n`);
      writeFileSync(join(dir, 'src', 'app.ts'), 'export const value = 2;\n');
      const assembled = run(dir, ['assemble', '0.2.0', '2026-12-03']);
      assert.equal(assembled.status, 0, assembled.stderr);
      git(dir, ['add', '.']);
      git(dir, ['commit', '-m', 'release cut']);
      const allowed = run(dir, ['check', '--base', base]);
      assert.equal(allowed.status, 0, allowed.stderr);
      assert.match(readFileSync(join(dir, 'CHANGELOG.md'), 'utf8'), /## \[0\.2\.0\] - 2026-12-03/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores src changes that are only on the base branch', () => {
    const dir = tempRepo();
    try {
      git(dir, ['checkout', '-b', 'pr']);
      writeFileSync(join(dir, 'README.md'), 'Docs only.\n');
      git(dir, ['add', '.']);
      git(dir, ['commit', '-m', 'docs']);
      git(dir, ['checkout', 'master']);
      writeFileSync(join(dir, 'src', 'app.ts'), 'export const value = 2;\n');
      git(dir, ['add', '.']);
      git(dir, ['commit', '-m', 'upstream src']);
      git(dir, ['checkout', 'pr']);
      const base = git(dir, ['rev-parse', 'master']).trim();
      const result = run(dir, ['check', '--base', base]);
      assert.equal(result.status, 0, result.stderr);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('merges two fragment branches from the same master without a CHANGELOG conflict', () => {
    const dir = tempRepo();
    try {
      const original = readFileSync(join(dir, 'CHANGELOG.md'), 'utf8');
      git(dir, ['checkout', '-b', 'pr-a']);
      mkdirSync(join(dir, 'changelog.d'));
      writeFileSync(join(dir, 'changelog.d', '1.added.md'), '- First pull request. (#1)\n');
      git(dir, ['add', '.']);
      git(dir, ['commit', '-m', 'fragment a']);
      git(dir, ['checkout', 'master']);
      git(dir, ['checkout', '-b', 'pr-b']);
      mkdirSync(join(dir, 'changelog.d'));
      writeFileSync(join(dir, 'changelog.d', '2.fixed.md'), '- Second pull request. (#2)\n');
      git(dir, ['add', '.']);
      git(dir, ['commit', '-m', 'fragment b']);
      git(dir, ['checkout', 'master']);
      git(dir, ['merge', '--no-edit', 'pr-a']);
      git(dir, ['merge', '--no-edit', 'pr-b']);
      assert.equal(readFileSync(join(dir, 'CHANGELOG.md'), 'utf8'), original);
      assert.equal(parseFragmentName('1.added.md')?.id, 1);
      assert.equal(readFileSync(join(dir, 'changelog.d', '1.added.md'), 'utf8'), '- First pull request. (#1)\n');
      assert.equal(readFileSync(join(dir, 'changelog.d', '2.fixed.md'), 'utf8'), '- Second pull request. (#2)\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves the migrated Unreleased entries once each', () => {
    const expected = fixtureBullets(FIXTURE);
    assert.equal(expected.length, 30);
    const seen = new Set<string>();
    for (const bullet of expected) {
      const name = `${bullet.id}.${bullet.type}.md`;
      assert.equal(seen.has(name), false, name);
      seen.add(name);
    }
    const changelog = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8');
    const start = changelog.split('\n').findIndex((line) => line.trim() === '## [Unreleased]');
    const next = changelog.split('\n').findIndex((line, index) => index > start && line.startsWith('## '));
    const unreleased = changelog.split('\n').slice(start + 1, next);
    assert.equal(unreleased.some((line) => line.startsWith('- ') || line.startsWith('### ')), false);
    const files = readdirSync(join(ROOT, 'changelog.d')).filter((name) => name.endsWith('.md'));
    // After 0.11.0 the migrated fragments are gone. A later fragment must not have to recreate them.
    if (![...seen].every((name) => files.includes(name))) {
      assert.match(changelog, /^## \[0\.11\.0\] - /m);
      for (const bullet of expected) assert.equal(changelog.split(bullet.line).length - 1, 1, bullet.line);
      return;
    }
    for (const bullet of expected) {
      const name = `${bullet.id}.${bullet.type}.md`;
      const body = readFileSync(join(ROOT, 'changelog.d', name), 'utf8').trim();
      assert.equal(body, bullet.line);
      assert.equal(/^#{1,6}\s/m.test(body), false);
    }
    assert.deepEqual(files.sort(), [...seen].sort());
    const dir = mkdtempSync(join(tmpdir(), 'changelog-migrate-'));
    try {
      mkdirSync(join(dir, 'changelog.d'));
      writeFileSync(join(dir, 'CHANGELOG.md'), changelog);
      for (const name of seen) {
        writeFileSync(join(dir, 'changelog.d', name), readFileSync(join(ROOT, 'changelog.d', name)));
      }
      const result = run(dir, ['assemble', '0.11.0', '2026-12-01', '--dry-run']);
      assert.equal(result.status, 0, result.stderr);
      for (const bullet of expected) {
        assert.equal(result.stdout.split(bullet.line).length - 1, 1, bullet.line);
      }
      assert.equal(result.stdout.match(/^### Fixed$/gm)?.length, 1);
      assert.equal(readFileSync(join(dir, 'CHANGELOG.md'), 'utf8'), changelog);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('documents the fragment flow for contributors', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    assert.equal(pkg.scripts['changelog:assemble'], 'node scripts/changelog.ts assemble');
    const contributing = readFileSync(join(ROOT, 'CONTRIBUTING.md'), 'utf8');
    assert.match(contributing, /changelog\.d\//);
    assert.match(contributing, /Changelog: skip/);
    assert.match(contributing, /npm run changelog:assemble/);
    const template = readFileSync(join(ROOT, '.github', 'PULL_REQUEST_TEMPLATE.md'), 'utf8');
    assert.match(template, /changelog\.d\//);
    assert.match(template, /Changelog: skip/);
    const ci = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
    assert.match(ci, /scripts\/changelog\.ts check --base/);
  });
});
