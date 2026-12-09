/**
 * Shared page pieces of the redesigned dashboard (redesign spec 4.1, #447): a Section card, a ListRow for
 * every list, and a FilterBar. They use only the visual tokens of `styles.css`, so every screen that adopts
 * them looks the same in both themes. The status and stage pills live in `ui.tsx` next to the badges.
 */
import './components.css';
import type { ComponentChildren } from 'preact';
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import { filterButtonLabel } from './pills.ts';

/**
 * A card with an `h2`, an optional count and an optional "Show all" link. Sections come in a fixed order
 * on a page; they are never tabs.
 */
export function Section({ title, count, showAll, id, level = 2, class: cls = '', children }: {
  title: string;
  count?: number;
  /** The heading level: 2 by default, 3 for a section inside a group with its own `h2` (Inbox "Needs you"). */
  level?: 2 | 3;
  /** Where "Show all" leads; `label` replaces the words "Show all". */
  showAll?: { href: string; label?: string };
  id?: string;
  class?: string;
  children: ComponentChildren;
}) {
  const auto = useId();
  const headingId = `${id ?? auto}-title`;
  const Heading = level === 3 ? 'h3' : 'h2';
  return (
    <section class={`ui-section ${cls}`.trim()} id={id} aria-labelledby={headingId}>
      <header class="ui-section-head">
        <Heading id={headingId}>{title}</Heading>
        {count !== undefined && <span class="ui-section-count">{count}</span>}
        {showAll && <a class="ui-section-all" href={showAll.href}>{showAll.label ?? 'Show all'}</a>}
      </header>
      {children}
    </section>
  );
}

/**
 * One row of a list: the whole row is one link at least 56 px tall, with an optional icon, a title, a meta
 * line, something on the right (a pill or a count) and a chevron. Put rows in `<ul class="ui-list">`.
 */
export function ListRow({ href, title, meta, icon, trailing, class: cls = '' }: {
  href: string;
  title: ComponentChildren;
  meta?: ComponentChildren;
  icon?: ComponentChildren;
  trailing?: ComponentChildren;
  class?: string;
}) {
  return (
    <li class={`ui-list-row ${cls}`.trim()}>
      <a href={href}>
        {icon && <span class="ui-list-row-icon" aria-hidden="true">{icon}</span>}
        <span class="ui-list-row-copy">
          <strong>{title}</strong>
          {meta && <span class="ui-list-row-meta">{meta}</span>}
        </span>
        {trailing && <span class="ui-list-row-trailing">{trailing}</span>}
        <span class="ui-list-row-chevron" aria-hidden="true">›</span>
      </a>
    </li>
  );
}

/**
 * Filters with plain names: selects and checkboxes in one row on a computer. On a phone the row folds into
 * a "Filters (n)" button that opens the same controls as a sheet above the tab bar, so each control exists
 * once. Filters change only what is shown, never the layout. `active` is how many differ from the defaults
 * (`activeFilterCount` in `pills.ts`).
 */
export function FilterBar({ label, active = 0, children }: { label: string; active?: number; children: ComponentChildren }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const close = () => {
    setOpen(false);
    toggle.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLElement>('select, input, button, textarea')?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);
  return (
    <div class={`ui-filter-bar${open ? ' open' : ''}`}>
      <button
        ref={toggle}
        type="button"
        class="btn ui-filter-toggle"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => (open ? close() : setOpen(true))}
      >
        {filterButtonLabel(active)}
      </button>
      <div ref={panel} id={panelId} class="ui-filter-controls" role="group" aria-label={label}>
        {children}
        <button type="button" class="btn btn-primary ui-filter-done" onClick={close}>
          Done
        </button>
      </div>
    </div>
  );
}

/**
 * The "⋯" menu of a page header (spec 3.4, 3.6): less frequent actions behind one button. Escape or a click
 * outside closes it; the first item takes focus when it opens.
 */
export function OverflowMenu({ label = 'More actions', children }: { label?: string; children: ComponentChildren }) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLElement>('a, button')?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      toggle.current?.focus();
    };
    const onClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!menu.current?.contains(target) && !toggle.current?.contains(target)) setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('click', onClick);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('click', onClick);
    };
  }, [open]);
  return (
    <div class="ui-menu">
      <button ref={toggle} type="button" class="btn btn-default ui-menu-toggle" aria-label={label} aria-expanded={open}
        aria-controls={menuId} onClick={() => setOpen(!open)}>
        <span aria-hidden="true">⋯</span>
      </button>
      <div ref={menu} id={menuId} class="ui-menu-items" hidden={!open}>
        {children}
      </div>
    </div>
  );
}
