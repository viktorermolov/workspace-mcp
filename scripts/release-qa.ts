import { execFileSync } from 'node:child_process';
import { Buffer } from 'node:buffer';

export const QA_CONTEXT = 'workspace-mcp/release-qa';
const bot = 'github-actions[bot]';
const shaPattern = /^[a-f0-9]{40}$/;

interface Status { context: string; state: string; }
interface FileChange { filename: string; patch?: string; }
interface Comment { body: string; user: { login: string }; }

export function qaPass(statuses: Status[]): boolean {
  // The API returns statuses in reverse chronological order. A newer non-green
  // verdict in this context supersedes an earlier PASS.
  return statuses.find((status) => status.context === QA_CONTEXT)?.state === 'success';
}

export interface QaCommit {
  sha: string;
  tree: string;
  statuses: Status[];
}

/** Latest release-qa state on this commit, if QA has recorded one. Statuses are newest first. */
export function qaVerdict(statuses: Status[]): string | undefined {
  return statuses.find((status) => status.context === QA_CONTEXT)?.state;
}

/** GitHub login that posts QA verdicts. Other Cursor agents use this same login. */
export const QA_LOGIN = 'viktorermolov';

const verdictHeader = /^## QA (PASS|FAIL) @ ([a-f0-9]{40})(?![a-f0-9])/;

export interface QaVerdictComment {
  action: string;
  login: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * A new, unedited comment from the QA login. The preferred verdict is a body
 * that is exactly `QA review passed` after trim; `sha` is then null and the
 * recorder binds the success status to the pull request's current head. The
 * older `## QA PASS @ <sha>` / `## QA FAIL @ <sha>` form is still a verdict.
 * Anything else is not.
 */
export function qaCommentStatus(comment: QaVerdictComment): { sha: string | null; state: 'success' | 'failure' } | null {
  if (comment.action !== 'created') return null;
  if (comment.login !== QA_LOGIN) return null;
  if (!comment.createdAt || comment.createdAt !== comment.updatedAt) return null;
  const trimmed = comment.body.trim();
  if (trimmed === 'QA review passed') return { sha: null, state: 'success' };
  const match = verdictHeader.exec(comment.body);
  if (!match) return null;
  const kind = match[1];
  if (kind !== 'PASS' && kind !== 'FAIL') return null;
  return { sha: match[2], state: kind === 'PASS' ? 'success' : 'failure' };
}

export interface QaPullBinding {
  headSha: string;
  mergeCommitSha: string | null;
}

/** The named SHA is this pull request's current head, or its merge commit after it is merged. */
export function qaShaOnPull(namedSha: string, pull: QaPullBinding | null): boolean {
  if (!pull || !shaPattern.test(namedSha)) return false;
  if (namedSha === pull.headSha) return true;
  return pull.mergeCommitSha !== null && namedSha === pull.mergeCommitSha;
}

/** A workflow run used as a server-side anchor that the PR head existed before the comment. */
export interface QaWorkflowRun {
  created_at?: string;
  event?: string;
  head_sha?: string;
  head_branch?: string;
  pull_requests?: Array<{ number?: number }>;
}

export interface QaHeadAnchorPull {
  number: string;
  headRef?: string;
}

/**
 * The current head SHA, if a pull_request workflow run on that SHA is already
 * known to GitHub before the comment (server created_at). Otherwise null.
 */
export function qaHeadAtCommentTime(
  currentHead: string,
  createdAt: string,
  runs: readonly QaWorkflowRun[],
  pull: QaHeadAnchorPull,
): string | null {
  if (!shaPattern.test(currentHead)) return null;
  const commented = Date.parse(createdAt);
  if (!Number.isFinite(commented)) return null;
  const pullNumber = pull.number;
  const headRef = pull.headRef ?? '';
  for (const run of runs) {
    if (run.event !== undefined && run.event !== 'pull_request') continue;
    if (run.head_sha !== currentHead) continue;
    const at = Date.parse(run.created_at ?? '');
    if (!Number.isFinite(at) || at >= commented) continue;
    const onThisPull = (run.pull_requests ?? []).some((pr) => String(pr.number) === pullNumber)
      || (headRef !== '' && run.head_branch === headRef);
    if (onThisPull) return currentHead;
  }
  return null;
}

const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/**
 * A 0.x version may be started by the QA comment workflow. 1.0.0 and every later version,
 * including a prerelease, are the owner's manual decision. Anything that is not SemVer throws.
 */
export function autoDispatchRelease(version: string): boolean {
  const match = semver.exec(version);
  if (!match) throw new Error(`package.json version ${JSON.stringify(version)} is not a SemVer version.`);
  return Number(match[1]) < 1;
}

/**
 * Publication is allowed for an exact PASS on the release commit, or when that commit has
 * no release-qa status and the head of the merged pull request that produced it has a PASS
 * and the same git tree. Any other verdict, tree, or missing pull request fails.
 */
export function releaseAuthorized(release: QaCommit, mergedHead: QaCommit | null): boolean {
  const verdict = qaVerdict(release.statuses);
  if (verdict) return verdict === 'success';
  if (!mergedHead || mergedHead.tree !== release.tree) return false;
  return qaPass(mergedHead.statuses);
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

function requireSha(value: string): string {
  if (!shaPattern.test(value)) throw new Error('Expected a full commit SHA.');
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
function commitTree(sha: string): string {
  const commit = gh<{ commit?: { tree?: { sha?: string } } }>([`${repoPath()}/commits/${requireSha(sha)}`]);
  const tree = commit.commit?.tree?.sha ?? '';
  if (!shaPattern.test(tree)) throw new Error(`No tree for commit ${sha}.`);
  return tree;
}
interface MergedPull { merged_at: string | null; merge_commit_sha: string | null; head?: { sha?: string } }
/** The head of the single merged pull request whose merge commit is `sha`, if there is exactly one. */
function mergedPullHead(sha: string): string | null {
  const pulls = list<MergedPull>(`${repoPath()}/commits/${requireSha(sha)}/pulls?per_page=100`);
  const produced = pulls.filter((pr) => pr.merged_at && pr.merge_commit_sha === sha && shaPattern.test(pr.head?.sha ?? ''));
  if (produced.length !== 1) return null;
  return produced[0].head!.sha!;
}
function comments(issue: number): Comment[] {
  return list<Comment>(`${repoPath()}/issues/${issue}/comments?per_page=100`);
}
const handoffMarker = '<!-- workspace-mcp-release-review -->';
/** Posts `message` unless the bot already left a comment with this marker. Comments from the older per-event markers (`<!-- workspace-mcp-release-review:<event> -->`) count too. */
function commentOnce(issue: number, marker: string, message: string): void {
  const family = marker.replace(/ -->$/, '');
  if (!comments(issue).some((c) => c.user.login === bot && c.body.startsWith(family))) {
    write('POST', `${repoPath()}/issues/${issue}/comments`, { body: `${marker}\n\n${message}` });
  }
}

function pullBinding(number: string): QaPullBinding & { headRef: string } {
  const pull = gh<{ head?: { sha?: string; ref?: string }; merge_commit_sha?: string | null }>([`${repoPath()}/pulls/${number}`]);
  const headSha = pull.head?.sha ?? '';
  if (!shaPattern.test(headSha)) throw new Error(`Pull request ${number} has no head SHA.`);
  const merge = pull.merge_commit_sha ?? '';
  return { headSha, mergeCommitSha: shaPattern.test(merge) ? merge : null, headRef: pull.head?.ref ?? '' };
}

function listPullRequestRuns(headSha: string): QaWorkflowRun[] {
  const pages = gh<Array<{ workflow_runs?: QaWorkflowRun[] }>>([
    '--paginate',
    '--slurp',
    `${repoPath()}/actions/runs?event=pull_request&head_sha=${requireSha(headSha)}&per_page=100`,
  ]);
  if (!Array.isArray(pages)) throw new Error('Invalid workflow runs response.');
  return pages.flatMap((page) => {
    if (!page || !Array.isArray(page.workflow_runs)) throw new Error('Invalid workflow runs response.');
    return page.workflow_runs;
  });
}

function qaHeadAtCommentTimeFromGithub(number: string, pull: QaPullBinding & { headRef: string }, createdAt: string): string | null {
  let runs: QaWorkflowRun[];
  try {
    runs = listPullRequestRuns(pull.headSha);
  } catch {
    return null;
  }
  return qaHeadAtCommentTime(pull.headSha, createdAt, runs, { number, headRef: pull.headRef });
}

function recordComment(): void {
  const verdict = qaCommentStatus({
    action: process.env.QA_COMMENT_ACTION ?? '',
    login: process.env.QA_COMMENT_LOGIN ?? '',
    body: process.env.QA_COMMENT_BODY ?? '',
    createdAt: process.env.QA_COMMENT_CREATED ?? '',
    updatedAt: process.env.QA_COMMENT_UPDATED ?? '',
  });
  if (!verdict) {
    console.log('QA comment ignored; no release status written.');
    return;
  }
  const number = process.env.QA_COMMENT_NUMBER ?? '';
  if (!/^\d+$/.test(number)) {
    console.log('QA comment has no pull request number; no release status written.');
    return;
  }
  if (!(process.env.QA_COMMENT_PULL_URL ?? '')) {
    console.log(`QA comment is on issue ${number}, not a pull request; no release status written.`);
    return;
  }
  const pull = pullBinding(number);
  const sha = verdict.sha ?? qaHeadAtCommentTimeFromGithub(number, pull, process.env.QA_COMMENT_CREATED ?? '');
  if (!sha) {
    console.log('QA comment is not bound to a proven head SHA at comment time; no release status written.');
    return;
  }
  if (!qaShaOnPull(sha, pull)) {
    const merge = pull.mergeCommitSha ?? 'none';
    console.log(`QA comment names ${sha}, which is not the head (${pull.headSha}) or merge commit (${merge}) of pull request ${number}; no release status written.`);
    return;
  }
  const description = verdict.state === 'success' ? 'QA PASS on this release commit' : 'QA FAIL on this release commit';
  write('POST', `${repoPath()}/statuses/${sha}`, { context: QA_CONTEXT, state: verdict.state, description });
  console.log(`Recorded ${QA_CONTEXT} ${verdict.state} for ${sha}.`);
  if (verdict.state !== 'success' || masterTip() !== sha) return;
  const version = packageVersion(sha);
  if (!autoDispatchRelease(version)) {
    console.log(`Release not dispatched for ${sha}: package.json version ${version} is 1.0.0 or newer and is published only by a manual release dispatch.`);
    return;
  }
  execFileSync('gh', ['api', '--method', 'POST', `${repoPath()}/actions/workflows/release.yml/dispatches`, '--input', '-'], {
    input: JSON.stringify({ ref: 'master' }),
    encoding: 'utf8',
  });
  console.log(`Dispatched release.yml on master ${sha}.`);
}

function packageVersion(sha: string): string {
  let file: { content?: string; encoding?: string };
  try {
    file = gh<{ content?: string; encoding?: string }>([`${repoPath()}/contents/package.json?ref=${requireSha(sha)}`]);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Release not dispatched for ${sha}: package.json version could not be read (${detail}). A manual release dispatch is required.`);
  }
  if (file.encoding !== 'base64' || !file.content) {
    throw new Error(`Release not dispatched for ${sha}: package.json version could not be read. A manual release dispatch is required.`);
  }
  let version: unknown;
  try {
    const parsed = JSON.parse(Buffer.from(file.content.replace(/\s/g, ''), 'base64').toString('utf8')) as { version?: unknown };
    version = parsed.version;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Release not dispatched for ${sha}: package.json version could not be read (${detail}). A manual release dispatch is required.`);
  }
  if (typeof version !== 'string') {
    throw new Error(`Release not dispatched for ${sha}: package.json version could not be read. A manual release dispatch is required.`);
  }
  try {
    autoDispatchRelease(version);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Release not dispatched for ${sha}: ${detail} A manual release dispatch is required.`);
  }
  return version;
}

function masterTip(): string {
  const commit = gh<{ sha?: string }>([`${repoPath()}/commits/master`]);
  const sha = commit.sha ?? '';
  if (!shaPattern.test(sha)) throw new Error('master has no commit SHA.');
  return sha;
}

function command(args: string[]): void {
  const [mode, a = '', b = ''] = args;
  switch (mode) {
    case 'authorize': {
      const sha = requireSha(a);
      const releaseStatuses = statuses(sha);
      if (qaPass(releaseStatuses)) {
        console.log(`QA PASS recorded for exact commit ${sha}.`);
        break;
      }
      const blocked = `No ${QA_CONTEXT} PASS on exact commit ${sha}; publication is blocked. Post an unedited QA PASS comment for this commit and rerun release.`;
      if (qaVerdict(releaseStatuses)) throw new Error(blocked);
      const head = mergedPullHead(sha);
      if (!head || !releaseAuthorized(
        { sha, tree: commitTree(sha), statuses: releaseStatuses },
        { sha: head, tree: commitTree(head), statuses: statuses(head) },
      )) throw new Error(blocked);
      console.log(`QA PASS on pull request head ${head} applies to ${sha}: the trees match.`);
      break;
    }
    case 'notify': {
      if (!/^\d+$/.test(a) || !['opened', 'reopened', 'ready_for_review'].includes(b)) throw new Error('Invalid pull request event.');
      const files = list<FileChange>(`${repoPath()}/pulls/${a}/files?per_page=100`);
      if (!isReleasePR(files)) break;
      const repo = process.env.GITHUB_REPOSITORY!;
      // One handoff comment per release PR, whichever event arrives first. The comment
      // mentions no account: QA is a fresh agent session, and QA_LOGIN is only the login
      // its verdict is posted from.
      commentOnce(Number(a), handoffMarker,
        `This release PR needs QA from a fresh independent reviewer. Review the PR, then post a new comment on it whose body is exactly \`QA review passed\`. Do not edit that comment. The release QA workflow records the status on the pull request's current head SHA only when a pull_request workflow run for that SHA already existed at comment time; that PASS authorizes the squash commit only when its tree is identical. See [release QA](https://github.com/${repo}/blob/master/docs/releases.md#release-qa).`);
      break;
    }
    case 'record':
      recordComment();
      break;
    default: throw new Error('Usage: release-qa.ts authorize SHA | notify PR EVENT | record');
  }
}

if (import.meta.main) {
  try { command(process.argv.slice(2)); }
  catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
