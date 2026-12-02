import './segments.css';

type Segment = { label: string; selected: boolean; count?: number } & (
  { href: string; onSelect?: never } | { href?: never; onSelect: () => void }
);

export function Segments({ label, items, className = '' }: { label: string; items: Segment[]; className?: string }) {
  const attrs = { 'aria-label': label, class: `segments ${className}` };
  const controls = items.map((item) => {
      const attrs = { class: 'segment', 'aria-description': item.count === undefined ? undefined : `${item.count} ${item.count === 1 ? 'item' : 'items'}` };
      const children = <>{item.label}{item.count !== undefined && <span class="segment-count" aria-hidden="true">{item.count}</span>}</>;
      return item.href
        ? <a key={item.label} {...attrs} href={item.href} aria-current={item.selected ? 'page' : undefined}>{children}</a>
        : <button key={item.label} {...attrs} type="button" aria-pressed={item.selected} onClick={item.onSelect}>{children}</button>;
  });
  return items.every((item) => item.href !== undefined)
    ? <nav {...attrs}>{controls}</nav> : <div role="group" {...attrs}>{controls}</div>;
}
