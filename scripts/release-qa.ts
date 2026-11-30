import { execFileSync } from 'node:child_process';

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
function commentOnce(issue: number, marker: string, message: string): void {
  if (!comments(issue).some((c) => c.user.login === bot && c.body.startsWith(marker))) {
    write('POST', `${repoPath()}/issues/${issue}/comments`, { body: `${marker}\n\n${message}` });
  }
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
      const blocked = `No ${QA_CONTEXT} PASS on exact commit ${sha}; publication is blocked. Record a PASS and rerun release.`;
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
      const owner = repo.split('/')[0];
      commentOnce(Number(a), `<!-- workspace-mcp-release-review:${b} -->`,
        `@${owner}: this release PR needs QA. Review the PR, then record \`${QA_CONTEXT}\` success on the pull request head. That PASS authorizes the squash commit only when its tree is identical; otherwise record the PASS on the exact master commit. See [release QA](https://github.com/${repo}/blob/master/docs/releases.md#release-qa).`);
      break;
    }
    default: throw new Error('Usage: release-qa.ts authorize SHA | notify PR EVENT');
  }
}

if (import.meta.main) {
  try { command(process.argv.slice(2)); }
  catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
