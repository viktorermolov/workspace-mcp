import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export type ChangedFile = { filename: string; previous_filename?: string; status: string; deletions: number; patch?: string };
const isTest = (path: string) => /^(?:test|e2e)\//.test(path);
const escapeRx = /\b(?:test|it|describe)(?:\.describe(?:\.(?:parallel|serial))?)?\s*\.\s*(?:skip|only|fixme)\s*\(|\b(?:skip\s*:\s*(?:true\b|['"`])|only\s*:\s*true\b)/;
const metrics = [['lines', 'LH', 'LF'], ['branches', 'BRH', 'BRF'], ['functions', 'FNH', 'FNF']] as const;

function totals(report: string) {
  if (!/^SF:./m.test(report) || !/^end_of_record\r?$/m.test(report)) throw new Error('Invalid LCOV report');
  const counts = new Map<string, number>();
  for (const match of report.matchAll(/^(LH|LF|BRH|BRF|FNH|FNF):(\d+)\r?$/gm)) {
    counts.set(match[1], (counts.get(match[1]) ?? 0) + Number(match[2]));
  }
  return counts;
}

export function assess(files: ChangedFile[], base?: string, head?: string) {
  const reasons: string[] = [];
  if (files.some(f => isTest(f.previous_filename ?? f.filename) &&
    (f.deletions > 0 || f.status === 'removed' || (f.status === 'renamed' && !isTest(f.filename))))) {
    reasons.push('an existing test lost lines');
  }
  if (files.some(f => isTest(f.filename) && f.patch?.split('\n').some(line =>
    line.startsWith('+') && !line.startsWith('+++') && escapeRx.test(line.slice(1))))) {
    reasons.push('a skip, only or fixme was added');
  }
  let coverageAvailable = false;
  if (base && head) {
    try {
      const from = totals(base), to = totals(head);
      coverageAvailable = true;
      for (const [name, hit, found] of metrics) {
        const a = from.get(found) ?? 0, b = to.get(found) ?? 0;
        if (a > 0 && b > 0 && (to.get(hit) ?? 0) * a < (from.get(hit) ?? 0) * b) {
          reasons.push(`${name} coverage dropped`);
        }
      }
    } catch {
      // Unreadable coverage must not erase a signal from the actual test diff.
    }
  }
  return { reasons, coverageAvailable };
}

export type Run = {
  id: number; head_sha: string; head_branch: string; head_repository: { owner: { login: string } };
  pull_requests: Array<{ number: number; base: { sha: string } }>;
};
type Pull = { number: number; head: { sha: string }; base: { sha: string }; labels: Array<{ name: string }> };
const execOptions = { encoding: 'utf8' as const, maxBuffer: 32 * 1024 * 1024, timeout: 30_000 };
function api<T>(path: string, ...flags: string[]): T {
  return JSON.parse(execFileSync('gh', ['api', path, ...flags], execOptions)) as T;
}

function artifact(repo: string, run: number): string | undefined {
  try {
    const result = api<{ artifacts: Array<{ id: number; name: string; expired: boolean; size_in_bytes: number }> }>(
      `repos/${repo}/actions/runs/${run}/artifacts?name=unit-coverage`,
    );
    const file = result.artifacts.find(a => a.name === 'unit-coverage' && !a.expired);
    if (!file || file.size_in_bytes > 4 * 1024 * 1024) return undefined;
    const zip = execFileSync('gh', ['api', `repos/${repo}/actions/artifacts/${file.id}/zip`], {
      maxBuffer: 4 * 1024 * 1024, timeout: 30_000,
    });
    // Stream a single expected member without extracting any paths into the checkout.
    return execFileSync('python3', ['-c', [
      'import io, sys, zipfile',
      'with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as z:',
      '    if z.getinfo("lcov.info").file_size > 16 * 1024 * 1024: sys.exit(1)',
      '    sys.stdout.buffer.write(z.read("lcov.info"))',
    ].join('\n')], { ...execOptions, input: zip });
  } catch {
    return undefined;
  }
}

export interface AnnotationIO {
  api: <T>(path: string, ...flags: string[]) => T;
  artifact: (repo: string, run: number) => string | undefined;
  remove: (path: string) => void;
}

export function annotate(run: Run, repo: string, io: AnnotationIO) {
  const root = `repos/${repo}`;
  const label = 'tests-changed';
  // The run's PR array may be empty for a fork. Match the live head SHA before applying a label.
  const numbers = run.pull_requests.map(p => p.number);
  if (!numbers.length) {
    const head = `${run.head_repository.owner.login}:${run.head_branch}`;
    const query = new URLSearchParams({ head, state: 'open', per_page: '100' });
    numbers.push(...io.api<Pull[]>(`${root}/pulls?${query}`).filter(p => p.head.sha === run.head_sha).map(p => p.number));
  }
  const headReport = io.artifact(repo, run.id);
  for (const number of numbers) {
    const pr = io.api<Pull & { state: string; changed_files: number }>(`${root}/pulls/${number}`);
    if (pr.state !== 'open' || pr.head.sha !== run.head_sha) continue;
    const pages = io.api<ChangedFile[][]>(`${root}/pulls/${number}/files?per_page=100`, '--paginate', '--slurp');
    const files = pages.flat();
    const baseSha = run.pull_requests.find(p => p.number === number)?.base.sha;
    let baseReport: string | undefined;
    if (headReport && baseSha) {
      try {
        const { workflow_runs } = io.api<{ workflow_runs: Array<{ id: number }> }>(
          `${root}/actions/workflows/ci.yml/runs?event=push&status=completed&head_sha=${baseSha}&per_page=10`,
        );
        for (const baseRun of workflow_runs) {
          baseReport = io.artifact(repo, baseRun.id);
          if (baseReport) break;
        }
      } catch {
        // A missing base report must not suppress a signal from the actual test diff.
      }
    }
    const result = assess(files, baseReport, headReport);
    // Re-read immediately before mutation so a run for a superseded head cannot normally change a label.
    const live = io.api<Pull & { state: string }>(`${root}/pulls/${number}`);
    if (live.state !== 'open' || live.head.sha !== run.head_sha) continue;
    const tagged = live.labels.some(l => l.name === label);
    console.log(`#${number}: ${result.reasons.join('; ') || 'no signal'} (coverage ${result.coverageAvailable ? 'compared' : 'unavailable'})`);
    if (result.reasons.length && !tagged) {
      try {
        io.api(`${root}/labels/${label}`);
      } catch {
        io.api(`${root}/labels`, '--method', 'POST', '-f', `name=${label}`, '-f', 'color=d4c5f9', '-f', 'description=Informational signal for test or coverage changes');
      }
      io.api(`${root}/issues/${number}/labels`, '--method', 'POST', '-f', `labels[]=${label}`);
    } else if (!result.reasons.length && tagged && result.coverageAvailable && files.length === pr.changed_files) {
      // When the comparison is incomplete, do not silently remove a possibly valid coverage label.
      io.remove(`${root}/issues/${number}/labels/${label}`);
    }
  }
}

if (import.meta.main) {
  const [mode, files, base, head] = process.argv.slice(2);
  if (mode === 'github') {
    const { workflow_run: run, repository } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH!, 'utf8')) as {
      workflow_run: Run; repository: { full_name: string };
    };
    annotate(run, repository.full_name, { api, artifact, remove: (path) => {
      execFileSync('gh', ['api', '--method', 'DELETE', path], execOptions);
    } });
  } else if (mode === 'dry-run' && files) {
    const result = assess(
      JSON.parse(readFileSync(files, 'utf8')) as ChangedFile[],
      base ? readFileSync(base, 'utf8') : undefined,
      head ? readFileSync(head, 'utf8') : undefined,
    );
    console.log(JSON.stringify(result));
  } else {
    throw new Error('Usage: node scripts/tests-changed.ts github | dry-run <changed-files.json> [base.lcov head.lcov]');
  }
}
