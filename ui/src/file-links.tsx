import { fileLinkHref, type FileLink } from './file-link.ts';

export type { FileLink };

export function FileLinks({ files, label = 'Files' }: { files: FileLink[] | undefined; label?: string | null }) {
  const shown = (files ?? []).map((f) => ({ ...f, href: fileLinkHref(f.url) })).filter((f) => f.href);
  if (!shown.length) return null;
  return (
    <div class="file-links">
      {label && <p class="small muted file-links-label">{label}</p>}
      <ul>
        {shown.map((f) => (
          <li key={f.href!}>
            <a href={f.href!} target="_blank" rel="noopener noreferrer">{f.title}</a>
          </li>
        ))}
      </ul>
    </div>
  );
}
