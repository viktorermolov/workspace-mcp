/**
 * Changelog fragments. Feature pull requests add changelog.d/<number>.<type>.md
 * instead of editing CHANGELOG.md. A release assembles those files into one version section.
 *
 *   node scripts/changelog.ts assemble [--dry-run] <version> <YYYY-MM-DD>
 *   node scripts/changelog.ts check --base <sha> [--body-file <path>]
 *
 * `check` diffs the pull request (merge-base of <sha> and HEAD) and fails when that diff
 * changes src/ without adding a fragment. A pull request body line `Changelog: skip`
 * (or the same line in --body-file) opts out. In GitHub Actions the body is read from
 * GITHUB_EVENT_PATH.
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseVersion } from './release-version.ts';

export const FRAGMENT_TYPES = ['added', 'changed', 'fixed', 'security', 'removed'] as const;
export type FragmentType = (typeof FRAGMENT_TYPES)[number];

const HEADINGS: Record<FragmentType, string> = {
  added: 'Added',
  changed: 'Changed',
  fixed: 'Fixed',
  security: 'Security',
  removed: 'Removed',
};

const FILE_NAME = /^([1-9]\d*)\.(added|changed|fixed|security|removed)\.md$/;
export const OPT_OUT_MARKER = 'Changelog: skip';
const SRC_WITHOUT_FRAGMENT = [
  'This pull request changes src/ but does not add a changelog fragment.',
  'Add changelog.d/<issue-or-pr>.<added|changed|fixed|security|removed>.md with a bullet line,',
  `or opt out with a pull request body line "${OPT_OUT_MARKER}".`,
].join(' ');

export type FragmentFile = { name: string; body: string };
export type CheckResult = { ok: true } | { ok: false; message: string };

export function parseFragmentName(name: string): { id: number; type: FragmentType } | null {
  const match = FILE_NAME.exec(name);
  if (!match) return null;
  const id = Number(match[1]);
  if (!Number.isSafeInteger(id)) return null;
  return { id, type: match[2] as FragmentType };
}

export function parseNameStatus(parts: readonly string[]): { touched: string[]; added: string[] } {
  const touched: string[] = [];
  const added: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const status = parts[i];
    if (!status) continue;
    const code = status[0];
    if (code === 'R' || code === 'C') {
      const from = parts[++i];
      const to = parts[++i];
      if (from) touched.push(from);
      if (to) touched.push(to);
      if (code === 'C' && to) added.push(to);
      continue;
    }
    const path = parts[++i];
    if (!path) continue;
    touched.push(path);
    if (code === 'A') added.push(path);
  }
  return { touched, added };
}

export function hasOptOutMarker(body: string | null | undefined): boolean {
  if (!body) return false;
  return body.split(/\r?\n/).some((line) => line.trim() === OPT_OUT_MARKER);
}

function isFragmentPath(path: string): boolean {
  const parts = path.replaceAll('\\', '/').split('/');
  return parts.length === 2 && parts[0] === 'changelog.d' && parseFragmentName(parts[1] ?? '') !== null;
}

function touchesSrc(path: string): boolean {
  const normal = path.replaceAll('\\', '/');
  return normal === 'src' || normal.startsWith('src/');
}

export function checkChanges(input: {
  touched: readonly string[];
  added: readonly string[];
  fragmentBody: (path: string) => string | undefined;
  optOut: boolean;
}): CheckResult {
  if (!input.touched.some(touchesSrc) || input.optOut) return { ok: true };
  const valid = input.added.some((path) => isFragmentPath(path) && fragmentHasBullet(input.fragmentBody(path) ?? ''));
  return valid ? { ok: true } : { ok: false, message: SRC_WITHOUT_FRAGMENT };
}

function fragmentHasBullet(body: string): boolean {
  if (/^#{1,6}[ \t]/m.test(body)) return false;
  return body.split(/\r?\n/).some((line) => /^- \S/.test(line));
}

export function normalizeVersion(version: string): string {
  const parsed = parseVersion(version);
  if (!parsed) throw new Error(`not a release version: ${version}`);
  return parsed.join('.');
}

export function assertIsoDate(date: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`not a calendar date: ${date}`);
  const [year, month, day] = date.split('-').map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) {
    throw new Error(`not a calendar date: ${date}`);
  }
}

function fragmentText(name: string, body: string): string {
  if (/^#{1,6}[ \t]/m.test(body)) throw new Error(`changelog fragment must not contain a heading: ${name}`);
  const text = body.trim();
  if (!text.split(/\r?\n/).some((line) => /^- \S/.test(line))) {
    throw new Error(`changelog fragment needs a bullet: ${name}`);
  }
  return text;
}

export function renderSection(version: string, date: string, fragments: readonly FragmentFile[]): string {
  const normalized = normalizeVersion(version);
  assertIsoDate(date);
  if (fragments.length === 0) throw new Error('no changelog fragments to assemble');
  const grouped = new Map<FragmentType, string[]>();
  const sorted = [...fragments].sort((a, b) => {
    const left = parseFragmentName(a.name);
    const right = parseFragmentName(b.name);
    if (!left) throw new Error(`changelog fragment name must be <number>.<type>.md: ${a.name}`);
    if (!right) throw new Error(`changelog fragment name must be <number>.<type>.md: ${b.name}`);
    return left.id - right.id || FRAGMENT_TYPES.indexOf(left.type) - FRAGMENT_TYPES.indexOf(right.type);
  });
  for (const fragment of sorted) {
    const parsed = parseFragmentName(fragment.name);
    if (!parsed) throw new Error(`changelog fragment name must be <number>.<type>.md: ${fragment.name}`);
    const items = grouped.get(parsed.type) ?? [];
    items.push(fragmentText(fragment.name, fragment.body));
    grouped.set(parsed.type, items);
  }
  const lines = [`## [${normalized}] - ${date}`, ''];
  for (const type of FRAGMENT_TYPES) {
    const items = grouped.get(type);
    if (!items?.length) continue;
    lines.push(`### ${HEADINGS[type]}`, '', items.join('\n'), '');
  }
  if (lines.at(-1) === '') lines.pop();
  return lines.join('\n');
}

export function assembleRelease(input: {
  changelog: string;
  fragments: readonly FragmentFile[];
  version: string;
  date: string;
}): string {
  const version = normalizeVersion(input.version);
  const section = renderSection(version, input.date, input.fragments);
  return insertSection(input.changelog, section, version);
}

function insertSection(changelog: string, section: string, version: string): string {
  const newline = changelog.includes('\r\n') ? '\r\n' : '\n';
  const endsWithNewline = changelog.endsWith('\n');
  const lines = changelog.split(/\r?\n/);
  if (endsWithNewline) lines.pop();
  const start = lines.findIndex((line) => line.trim() === '## [Unreleased]');
  if (start < 0) throw new Error('CHANGELOG.md has no "## [Unreleased]" section');
  const next = lines.findIndex((line, index) => index > start && /^## /.test(line));
  const end = next < 0 ? lines.length : next;
  if (lines.slice(start + 1, end).some((line) => line.startsWith('- ') || line.startsWith('### '))) {
    throw new Error('## [Unreleased] still has entries; move them into changelog.d/ before assembling');
  }
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (lines.some((line) => new RegExp(`^## \\[${escaped}\\](?:[ \\t]|$)`).test(line))) {
    throw new Error(`CHANGELOG already has ## [${version}]`);
  }
  const prefix = lines[end - 1] === '' ? [] : [''];
  const suffix = end < lines.length ? [''] : [];
  const merged = [...lines.slice(0, end), ...prefix, ...section.split(/\r?\n/), ...suffix, ...lines.slice(end)];
  const text = merged.join(newline);
  return endsWithNewline ? text + newline : text;
}

function readFragmentDir(dir: string): FragmentFile[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    throw new Error('no changelog fragments to assemble');
  }
  const files = names.filter((name) => !name.startsWith('.'));
  const invalid = files.filter((name) => parseFragmentName(name) === null);
  if (invalid.length > 0) {
    throw new Error(`changelog fragment name must be <number>.<type>.md: ${invalid.join(', ')}`);
  }
  if (files.length === 0) throw new Error('no changelog fragments to assemble');
  return files.map((name) => ({ name, body: readFileSync(join(dir, name), 'utf8') }));
}

function gitChanges(base: string): { touched: string[]; added: string[] } {
  const output = execFileSync('git', ['diff', '--name-status', '-z', `${base}...HEAD`], {
    maxBuffer: 32 * 1024 * 1024,
  });
  return parseNameStatus(output.toString('utf8').split('\0').filter((part) => part !== ''));
}

function eventOptsOut(): boolean {
  const path = process.env.GITHUB_EVENT_PATH;
  if (!path) return false;
  const event = JSON.parse(readFileSync(path, 'utf8')) as { pull_request?: { body?: string | null } };
  return hasOptOutMarker(event.pull_request?.body);
}

function assembleCommand(argv: string[]): number {
  const dryRun = argv.includes('--dry-run');
  const args = argv.filter((arg) => arg !== '--dry-run');
  const [command, version, date, extra] = args;
  if (command !== 'assemble' || !version || !date || extra) {
    throw new Error('usage: changelog.ts assemble [--dry-run] <version> <YYYY-MM-DD>');
  }
  const dir = join(process.cwd(), 'changelog.d');
  const fragments = readFragmentDir(dir);
  const next = assembleRelease({
    changelog: readFileSync(join(process.cwd(), 'CHANGELOG.md'), 'utf8'),
    fragments,
    version,
    date,
  });
  const section = renderSection(version, date, fragments);
  if (dryRun) {
    process.stdout.write(section + '\n');
    return 0;
  }
  writeFileSync(join(process.cwd(), 'CHANGELOG.md'), next);
  for (const fragment of fragments) unlinkSync(join(dir, fragment.name));
  process.stderr.write(`Assembled ## [${normalizeVersion(version)}] and removed ${fragments.length} fragments.\n`);
  return 0;
}

function checkCommand(argv: string[]): number {
  if (argv[0] !== 'check') throw new Error('usage: changelog.ts check --base <sha> [--body-file <path>]');
  let base = '';
  let bodyFile = '';
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--base') base = argv[++i] ?? '';
    else if (arg === '--body-file') bodyFile = argv[++i] ?? '';
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!/^[0-9a-f]{40}$/.test(base)) throw new Error('Expected --base with a full commit SHA.');
  const { touched, added } = gitChanges(base);
  const optOut = bodyFile ? hasOptOutMarker(readFileSync(bodyFile, 'utf8')) : eventOptsOut();
  const result = checkChanges({
    touched,
    added,
    optOut,
    fragmentBody: (path) => {
      if (!isFragmentPath(path)) return undefined;
      try {
        return readFileSync(path, 'utf8');
      } catch {
        return undefined;
      }
    },
  });
  if (result.ok) return 0;
  process.stderr.write(result.message + '\n');
  return 1;
}

function main(argv: string[]): number {
  try {
    const command = argv.find((arg) => arg !== '--dry-run');
    if (command === 'assemble') return assembleCommand(argv);
    if (command === 'check') return checkCommand(argv);
    throw new Error('usage: changelog.ts assemble [--dry-run] <version> <YYYY-MM-DD> | changelog.ts check --base <sha> [--body-file <path>]');
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
