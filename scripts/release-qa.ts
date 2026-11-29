import { execFileSync } from 'node:child_process';

export const QA_CONTEXT = 'workspace-mcp/release-qa';
export const HOTFIX_MARKER = 'workspace-mcp-hotfix-qa';
const bot = 'github-actions[bot]';
const shaPattern = /^[a-f0-9]{40}$/;
const tagPattern = /^v\d+\.\d+\.\d+$/;
const loginPattern = /^[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\[bot\])?$/i;
const windowMs = 24 * 60 * 60 * 1000;

interface Status {
  context: string;
  state: string;
  creator: { login: string } | null;
  created_at: string;
}
interface FileChange { filename: string; patch?: string; }
interface TrackingIssue {
  number: number;
  title: string;
  body: string;
  created_at: string;
  user: { login: string };
}
interface Comment { body: string; user: { login: string }; }

export function logins(config: string): string[] {
  const result = config.split(',').map((value) => value.trim().toLowerCase()).filter(Boolean);
  if (result.some((value) => !loginPattern.test(value))) throw new Error('Invalid GitHub login in release QA configuration.');
  return [...new Set(result)];
}

export function qaPass(statuses: Status[], trusted: string[], deadline = Infinity): boolean {
  // GitHub returns the newest status first. A later non-green status from an
  // authorized recorder invalidates an earlier pass; an untrusted one cannot.
  const latest = statuses.find((s) => s.context === QA_CONTEXT &&
    trusted.includes(s.creator?.login.toLowerCase() ?? '') && Date.parse(s.created_at) <= deadline);
  return latest?.state === 'success';
}

export function hotfixAllowed(input: {requested: boolean; event: string; actor: string; authorized: string[]; reason: string}): boolean {
  return input.requested && input.event === 'workflow_dispatch' &&
    input.authorized.includes(input.actor.toLowerCase()) &&
    input.reason.trim().length > 0 && input.reason.length <= 500;
}

export function isReleasePR(files: FileChange[]): boolean {
  const patch = (filename: string) => files.find((file) => file.filename === filename)?.patch ?? '';
  const rootVersion = (filename: string) =>
    /^\+ {2}"version":\s*"(\d+\.\d+\.\d+)"\s*,?\s*$/m.exec(patch(filename))?.[1];
  const version = rootVersion('package.json');
  if (!version || rootVersion('package-lock.json') !== version) return false;
  const sections = patch('CHANGELOG.md').matchAll(/^\+## \[(\d+\.\d+\.\d+)\](?:[ \t]|$)/gm);
  return [...sections].some((section) => section[1] === version);
}

export function hotfixDisposition(approval: boolean, trackedAt: number, now: number): 'pass' | 'pending' | 'incident' {
  return approval ? 'pass' : now >= trackedAt + windowMs ? 'incident' : 'pending';
}

function requireSha(value: string): string {
  if (!shaPattern.test(value)) throw new Error('Expected a full commit SHA.');
  return value;
}
function requireTag(value: string): string {
  if (!tagPattern.test(value)) throw new Error('Expected a vX.Y.Z release tag.');
  return value;
}
function repoPath(): string {
  const repo = process.env.GITHUB_REPOSITORY ?? '';
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('Invalid repository.');
  return `repos/${repo}`;
}
function gh<T>(args: string[]): T {
  return JSON.parse(execFileSync('gh', ['api', ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
}
function list<T>(path: string): T[] {
  return gh<T[][]>(['--paginate', '--slurp', path]).flat();
}
function write<T>(method: string, path: string, data: object): T {
  return JSON.parse(execFileSync('gh', ['api', '--method', method, path, '--input', '-'], { input: JSON.stringify(data), encoding: 'utf8' }));
}
function statuses(sha: string): Status[] {
  return list<Status>(`${repoPath()}/commits/${requireSha(sha)}/statuses?per_page=100`);
}
function trackerMarker(tag: string, sha: string): string {
  return `<!-- ${HOTFIX_MARKER}:${requireTag(tag)}:${requireSha(sha)} -->`;
}
function trackers(state: 'open' | 'all'): TrackingIssue[] {
  return list<TrackingIssue>(`${repoPath()}/issues?creator=${encodeURIComponent(bot)}&state=${state}&per_page=100`)
    .filter((issue) => issue.user.login === bot && issue.body?.startsWith(`<!-- ${HOTFIX_MARKER}:`));
}
function comments(issue: number): Comment[] {
  return list<Comment>(`${repoPath()}/issues/${issue}/comments?per_page=100`);
}
function commentOnce(issue: number, marker: string, message: string): void {
  if (!comments(issue).some((c) => c.user.login === bot && c.body.startsWith(marker))) {
    write('POST', `${repoPath()}/issues/${issue}/comments`, { body: `${marker}\n\n${message}` });
  }
}

function command(args: string[]): void {
  const [mode, a = '', b = ''] = args;
  const env = process.env;
  const trusted = logins(env.RELEASE_QA_RECORDERS ?? '');
  const reviewers = logins(env.RELEASE_QA_REVIEWERS ?? '').map((login) => `@${login}`).join(' ');
  switch (mode) {
    case 'authorize': {
      const sha = requireSha(a);
      if (!trusted.length) throw new Error('Set RELEASE_QA_RECORDERS to the authorized release QA GitHub identities.');
      if (qaPass(statuses(sha), trusted)) {
        console.log('normal');
      } else if (hotfixAllowed({
        requested: env.HOTFIX === 'true', event: env.GITHUB_EVENT_NAME ?? '', actor: env.GITHUB_ACTOR ?? '',
        authorized: logins(env.RELEASE_HOTFIX_APPROVERS ?? ''), reason: env.HOTFIX_REASON ?? '',
      })) {
        console.log('hotfix');
      } else {
        throw new Error(`No authorized ${QA_CONTEXT} PASS on exact commit ${sha}; publication is blocked. Record a PASS and rerun release.`);
      }
      break;
    }
    case 'notify': {
      if (!/^\d+$/.test(a) || !['opened', 'reopened', 'ready_for_review'].includes(b)) throw new Error('Invalid pull request event.');
      const files = list<FileChange>(`${repoPath()}/pulls/${a}/files?per_page=100`);
      if (!isReleasePR(files)) break;
      if (!reviewers.length) throw new Error('Set RELEASE_QA_REVIEWERS to the GitHub QA recipients.');
      commentOnce(Number(a), `<!-- workspace-mcp-release-review:${b} -->`,
        `${reviewers}: this release PR needs QA. Review the PR, then record the release QA status on the **exact merged commit** before publication. See [release QA](https://github.com/${process.env.GITHUB_REPOSITORY}/blob/master/docs/releases.md#release-qa-and-hotfixes).`);
      break;
    }
    case 'track-hotfix':
    case 'check-hotfix': {
      const [sha, tag] = [requireSha(a), requireTag(b)];
      if (!reviewers.length) throw new Error('Set RELEASE_QA_REVIEWERS before an emergency publication.');
      const marker = trackerMarker(tag, sha);
      const previous = trackers('all').find((i) => i.body.startsWith(marker));
      if (mode === 'check-hotfix' && !previous) throw new Error('Missing the durable emergency QA tracker.');
      const trackedAt = previous ? Date.parse(previous.created_at) : Date.now();
      if (!Number.isFinite(trackedAt)) throw new Error('Invalid hotfix tracking timestamp.');
      if (hotfixDisposition(false, trackedAt, Date.now()) === 'incident') throw new Error('Hotfix QA window expired. Record the exact-commit PASS before retrying.');
      const deadline = new Date(trackedAt + windowMs).toISOString();
      const reason = env.HOTFIX_REASON?.trim();
      if (!reason || reason.length > 500) throw new Error('An emergency reason (1–500 characters) is required.');
      const issue = previous ?? write<TrackingIssue>('POST', `${repoPath()}/issues`, {
        title: `Hotfix release QA: ${tag}`,
        body: `${marker}\n\n${reviewers}: QA PASS required by ${deadline} UTC (within 24 hours of this publication attempt).\n\nCommit: \`${sha}\`. Approved by \`${env.GITHUB_ACTOR}\`.\n\nEmergency reason:\n\n${reason.split('\\n').map((line) => `> ${line}`).join('\\n')}`,
        labels: ['bug', 'priority: critical'],
      });
      console.log(`Hotfix QA tracked in issue #${issue.number}; due ${deadline}.`);
      break;
    }
    case 'audit-hotfixes': {
      const issues = trackers('open');
      if (!issues.length) break;
      if (!trusted.length || !reviewers.length) throw new Error('Release QA recorder and reviewer configuration is required.');
      let incidents = 0;
      for (const issue of issues) {
        const match = /^<!-- workspace-mcp-hotfix-qa:(v\d+\.\d+\.\d+):([a-f0-9]{40}) -->/.exec(issue.body);
        if (!match) throw new Error(`Invalid hotfix record in #${issue.number}.`);
        const [, tag, sha] = match;
        const at = Date.parse(issue.created_at);
        if (!Number.isFinite(at)) throw new Error(`Invalid tracking timestamp in #${issue.number}.`);
        const current = statuses(sha);
        const outcome = hotfixDisposition(qaPass(current, trusted, at + windowMs), at, Date.now());
        if (outcome === 'pass') {
          commentOnce(issue.number, '<!-- hotfix-qa-pass -->', `Authorized QA PASS recorded for \`${sha}\` within the emergency window.`);
          write('PATCH', `${repoPath()}/issues/${issue.number}`, { state: 'closed', state_reason: 'completed' });
        } else if (outcome === 'incident') {
          incidents++;
          commentOnce(issue.number, '<!-- hotfix-qa-incident -->',
            `${reviewers}: release incident. No in-window exact-commit QA PASS was recorded for ${tag} (\`${sha}\`). Follow [the incident response](https://github.com/${process.env.GITHUB_REPOSITORY}/blob/master/docs/releases.md#release-incidents); keep this issue open until the response is documented.`);
        }
      }
      if (incidents) throw new Error(`${incidents} hotfix QA window(s) missed; tracked as release incidents.`);
      break;
    }
    default: throw new Error('Usage: release-qa.ts authorize SHA | notify PR EVENT | track-hotfix SHA TAG | check-hotfix SHA TAG | audit-hotfixes');
  }
}

if (import.meta.main) {
  try { command(process.argv.slice(2)); }
  catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
