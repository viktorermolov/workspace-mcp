import { checkLen, invalid, LIMITS } from './core.ts';

/**
 * File links (#455). The workspace never stores or reads files: a task, a document or a task comment
 * carries a short list of named links to files kept in Google Drive. Only Google Drive and Google
 * Docs hosts are accepted, so the list stays a file hand-off and not a general URL store.
 */
export interface FileLink {
  title: string;
  url: string;
}

export type FileLinkInput = { title?: unknown; url?: unknown };

/** Hosts a file link may point to. Add a host here to accept another file service. */
export const FILE_LINK_HOSTS: readonly string[] = ['drive.google.com', 'docs.google.com'];
export const MAX_FILE_LINKS = 20;
export const MAX_FILE_URL = 2000;

/** One validated link: https, an allowed host, no credentials or port, and a non-empty title. */
function normalizeFileLink(entry: FileLinkInput, field: string): FileLink {
  if (!entry || typeof entry !== 'object') throw invalid(`${field} must be a list of { title, url }`);
  if (typeof entry.title !== 'string' || !entry.title.trim()) throw invalid(`every entry of ${field} needs a title`);
  if (typeof entry.url !== 'string' || !entry.url.trim()) throw invalid(`every entry of ${field} needs a url`);
  const title = entry.title.trim();
  // One line per link in versions, search text and exports: no line breaks or other control characters.
  if (/[\u0000-\u001f\u007f]/.test(title)) throw invalid(`${field}.title must be one line without control characters`);
  const raw = entry.url.trim();
  checkLen(`${field}.title`, title, LIMITS.title);
  checkLen(`${field}.url`, raw, MAX_FILE_URL);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw invalid(`${field}.url is not a URL: ${raw}`);
  }
  if (parsed.protocol !== 'https:') throw invalid(`${field}.url must use https: ${raw}`);
  if (!FILE_LINK_HOSTS.includes(parsed.hostname)) {
    throw invalid(`${field}.url must be a Google Drive or Google Docs link (${FILE_LINK_HOSTS.join(', ')}): ${raw}`);
  }
  if (parsed.username || parsed.password || parsed.port) throw invalid(`${field}.url must not carry a user name, password or port: ${raw}`);
  const url = parsed.href;
  checkLen(`${field}.url`, url, MAX_FILE_URL);
  return { title, url };
}

/**
 * Validates a list given to a write tool. Undefined: leave the stored list unchanged. Null or []: clear it.
 * A repeated URL keeps its first entry.
 */
export function normalizeFileLinks(input: readonly FileLinkInput[] | null | undefined, field = 'files'): FileLink[] | undefined {
  if (input === undefined) return undefined;
  if (input === null) return [];
  if (!Array.isArray(input)) throw invalid(`${field} must be a list of { title, url }`);
  if (input.length > MAX_FILE_LINKS) throw invalid(`at most ${MAX_FILE_LINKS} ${field} entries`);
  const out: FileLink[] = [];
  const seen = new Set<string>();
  for (const entry of input) {
    const link = normalizeFileLink(entry, field);
    if (seen.has(link.url)) continue;
    seen.add(link.url);
    out.push(link);
  }
  return out;
}

/**
 * Reads a stored list. An imported or damaged value never breaks a read: anything that is not a
 * valid link is left out.
 */
export function parseFileLinks(stored: string | null | undefined): FileLink[] {
  if (!stored) return [];
  let value: unknown;
  try {
    value = JSON.parse(stored);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const out: FileLink[] = [];
  for (const entry of value.slice(0, MAX_FILE_LINKS)) {
    try {
      out.push(normalizeFileLink(entry as FileLinkInput, 'files'));
    } catch {
      // Skipped: not a valid file link.
    }
  }
  return out;
}

export const storeFileLinks = (files: FileLink[]): string => JSON.stringify(files);

/** Lines for search and version text: one "title url" per link. */
export const fileLinksText = (files: FileLink[]): string => files.map((f) => `${f.title} ${f.url}`).join('\n');
