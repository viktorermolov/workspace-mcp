import { spawnSync } from 'node:child_process';
import { globSync, mkdirSync, readFileSync } from 'node:fs';

const metrics = ['lines', 'branches', 'functions'] as const;
const config = JSON.parse(readFileSync(new URL('../.github/coverage.json', import.meta.url), 'utf8'));
const minimum: unknown = config.minimum;
const flags: string[] = [];
if (minimum === null) {
  console.log('Coverage is measured; the minimum is pending QA Engineer approval.');
} else {
  if (typeof minimum !== 'object' || !minimum || Object.keys(minimum).length !== metrics.length) {
    throw new Error('Coverage minimum must specify lines, branches and functions, or be null pending QA approval.');
  }
  for (const metric of metrics) {
    const value = (minimum as Record<string, unknown>)[metric];
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 100) {
      throw new Error(`Coverage minimum for ${metric} must be a positive percentage up to 100.`);
    }
    flags.push(`--test-coverage-${metric}=${value}`);
  }
  console.log(`QA coverage minimum: ${JSON.stringify(minimum)}`);
}
// The UI-only Markdown suite contains wall-clock assertions sensitive to V8 instrumentation.
// It still runs unchanged in the required, uninstrumented test pass.
const serverTests = globSync('test/**/*.test.ts', { exclude: ['test/markdown.test.ts'] });
mkdirSync('coverage', { recursive: true });
const run = spawnSync(process.execPath, [
  '--test', '--test-concurrency=1',
  '--experimental-test-coverage', '--test-coverage-include=src/**/*.ts', '--test-coverage-include-all',
  '--test-reporter=spec', '--test-reporter-destination=stdout',
  '--test-reporter=lcov', '--test-reporter-destination=coverage/lcov.info',
  ...flags, ...serverTests,
], { stdio: 'inherit' });
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;
