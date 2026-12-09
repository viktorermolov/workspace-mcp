/** Google Drive file links on a task, a comment or a document (#455). The files stay in Drive. */
export interface FileLink {
  title: string;
  url: string;
}

const HOSTS = ['drive.google.com', 'docs.google.com'];

/** The link to open, or null when it is not an https Google Drive or Docs link. The server checks this too. */
export function fileLinkHref(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && HOSTS.includes(u.hostname) && !u.username && !u.password && !u.port ? u.href : null;
  } catch {
    return null;
  }
}
