import { execFileSync, spawnSync } from 'node:child_process';
import { globSync, mkdirSync, readFileSync } from 'node:fs';

const metrics = ['lines', 'branches', 'functions'] as const;
type Metric = typeof metrics[number];
type Minimum = Record<Metric, number>;
const coveragePath = '.github/coverage.json';

function readMinimum(raw: string, path: string): Minimum {
  const config = JSON.parse(raw) as { minimum?: unknown } | null;
  const minimum = config?.minimum;
  if (typeof minimum !== 'object' || !minimum || Object.keys(minimum).length !== metrics.length) {
    throw new Error(`${path} must specify minimums for lines, branches and functions.`);
  }
  for (const metric of metrics) {
    const value = (minimum as Record<string, unknown>)[metric];
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 100) {
      throw new Error(`${path}: ${metric} minimum must be a positive percentage up to 100.`);
    }
  }
  return minimum as Minimum;
}

const minimum = readMinimum(readFileSync(new URL(`../${coveragePath}`, import.meta.url), 'utf8'), coveragePath);

const [command, baseSha] = process.argv.slice(2);
if (command === '--check-base') {
  if (!baseSha || !/^[0-9a-f]{40}$/.test(baseSha)) throw new Error('Expected the pull request base commit SHA.');
  const git = (args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  // First adoption is allowed, but not a shallow/missing base or an invalid base configuration.
  git(['cat-file', '-e', `${baseSha}^{commit}`]);
  if (git(['ls-tree', baseSha, '--', coveragePath])) {
    const base = readMinimum(git(['show', `${baseSha}:${coveragePath}`]), `base ${coveragePath}`);
    for (const metric of metrics) {
      if (minimum[metric] < base[metric]) {
        throw new Error(`Cannot lower ${metric} coverage minimum from ${base[metric]}% to ${minimum[metric]}%.`);
      }
    }
  }
  console.log('Coverage minimum does not decrease against the pull request base.');
  process.exit(0);
}

const flags = metrics.map(metric => `--test-coverage-${metric}=${minimum[metric]}`);
console.log(`QA coverage minimum: ${JSON.stringify(minimum)}`);
// The UI-only Markdown suite contains wall-clock assertions sensitive to V8 instrumentation.
// It runs right after the instrumented pass, uninstrumented, so one command covers the whole unit suite.
const serverTests = globSync('test/**/*.test.ts', { exclude: ['test/markdown.test.ts'] });
mkdirSync('coverage', { recursive: true });
const run = spawnSync(process.execPath, [
  '--test', '--test-concurrency=1',
  '--experimental-test-coverage', '--test-coverage-include=src/**/*.ts', '--test-coverage-include=scripts/tests-changed.ts', '--test-coverage-include-all',
  '--test-reporter=spec', '--test-reporter-destination=stdout',
  '--test-reporter=lcov', '--test-reporter-destination=coverage/lcov.info',
  ...flags, ...serverTests,
], { stdio: 'inherit' });
if (run.error) throw run.error;
const uninstrumented = globSync('test/markdown.test.ts');
const markdown = uninstrumented.length
  ? spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...uninstrumented], { stdio: 'inherit' })
  : { status: 0, error: undefined };
if (markdown.error) throw markdown.error;
process.exitCode = (run.status ?? 1) || (markdown.status ?? 1);
