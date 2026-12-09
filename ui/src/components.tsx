/**
 * Shared page pieces of the redesigned dashboard (redesign spec 4.1, #447): a Section card, a ListRow for
 * every list, and a FilterBar. They use only the visual tokens of `styles.css`, so every screen that adopts
 * them looks the same in both themes. The status and stage pills live in `ui.tsx` next to the badges.
 */
import './components.css';
import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useId, useRef, useState } from 'preact/hooks';
import { enc } from './api.ts';
import { filterButtonLabel } from './pills.ts';
import { partyName, requestWaiting, type AgentRequest } from './request-line.ts';
import { staleWarning, syncState, type SyncFacts } from './sync-line.ts';
import { Time } from './ui.tsx';

/**
 * A card with an `h2`, an optional count and an optional "Show all" link. Sections come in a fixed order
 * on a page; they are never tabs.
 */
export function Section({ title, count, showAll, id, level = 2, class: cls = '', children }: {
  title: string;
  /** A number, or its words when it is not exact ("12+" in Search). */
  count?: number | string;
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
 * `indent` sets the row in by that many levels (a tree, such as roles under the role they report to); the
 * indent stops growing after four levels so a deep tree still fits a phone.
 */
export function ListRow({ href, title, meta, icon, trailing, indent, class: cls = '' }: {
  href: string;
  title: ComponentChildren;
  meta?: ComponentChildren;
  icon?: ComponentChildren;
  trailing?: ComponentChildren;
  indent?: number;
  class?: string;
}) {
  return (
    <li class={`ui-list-row ${cls}`.trim()} style={indent ? `--indent: ${Math.min(indent, 4)}` : undefined} data-indent={indent || undefined}>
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
 * One row of filter chips with counts (spec 3.10): "All 18", "Failing 1", "Paused 3". Chips only filter, they
 * never show a number a second time elsewhere; they wrap on a phone, so the row never scrolls sideways. The
 * chosen chip has `aria-pressed`; its count is part of the accessible name through `aria-description`.
 */
export function FilterChips({ label, items }: {
  label: string;
  items: { label: string; count?: number; selected: boolean; onSelect: () => void }[];
}) {
  return (
    <div class="ui-chips" role="group" aria-label={label}>
      {items.map((item) => (
        <button
          key={item.label}
          type="button"
          class="ui-chip"
          aria-pressed={item.selected}
          aria-description={item.count === undefined ? undefined : `${item.count} ${item.count === 1 ? 'item' : 'items'}`}
          onClick={item.onSelect}
        >
          {item.label}{item.count !== undefined && <span class="ui-chip-count" aria-hidden="true">{item.count}</span>}
        </button>
      ))}
    </div>
  );
}

/**
 * The "⋯" menu of a page header (spec 3.4, 3.6): less frequent actions behind one button. The first item
 * takes focus when it opens. It closes on Escape, on a click outside, when focus moves on past it (Tab), when
 * a link in it is followed, and when an action reports it is done through the `close` that `children` gets
 * as a function; an action that fails leaves it open, so its error stays next to the button. Escape and a
 * finished action return focus to the "⋯" button.
 */
export function OverflowMenu({ label = 'More actions', children }: {
  label?: string;
  children: ComponentChildren | ((close: () => void) => ComponentChildren);
}) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const wrap = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  /** Closes the menu; focus returns to the toggle unless it already moved somewhere else on the page. */
  const close = useCallback((returnFocus = true) => {
    setOpen(false);
    const active = document.activeElement;
    if (returnFocus && (!active || active === document.body || !!menu.current?.contains(active))) toggle.current?.focus();
  }, []);
  const closeAfterAction = useCallback(() => close(), [close]);
  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLElement>('a, button')?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    const onClick = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('click', onClick);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('click', onClick);
    };
  }, [open]);
  // Focus that leaves for another control outside the menu closes it. Focus going nowhere (a tap on a
  // button some browsers do not focus, or the window losing focus) is left to the click-outside rule.
  const onFocusOut = (e: FocusEvent) => {
    const next = e.relatedTarget as Node | null;
    if (open && next && !wrap.current?.contains(next)) close(false);
  };
  // Following a link in the menu is its action.
  const onMenuClick = (e: MouseEvent) => {
    if ((e.target as HTMLElement).closest('a[href]')) close(false);
  };
  return (
    <div ref={wrap} class="ui-menu" onFocusOut={onFocusOut}>
      <button ref={toggle} type="button" class="btn btn-default ui-menu-toggle" aria-label={label} aria-expanded={open}
        aria-controls={menuId} onClick={() => setOpen(!open)}>
        <span aria-hidden="true">⋯</span>
      </button>
      <div ref={menu} id={menuId} class="ui-menu-items" hidden={!open} onClick={onMenuClick}>
        {typeof children === 'function' ? children(closeAfterAction) : children}
      </div>
    </div>
  );
}

/**
 * A request between agents in one line (spec 4.1): "Otto → Ada · waiting on Ada", or "Answered" / "Cancelled"
 * once it ended. Agents go by display name, a role as "{Role name} (role)".
 */
export function RequestLine({ request }: { request: AgentRequest }) {
  return (
    <span class="ui-request-line">
      <span class="ui-request-who">{partyName(request.from)} → {partyName(request.to)}</span>
      {' · '}
      <span class="ui-request-waiting">{requestWaiting(request)}</span>
    </span>
  );
}

/**
 * Open requests as list rows (Team, Project, Agent): the task's title, then the request line, the project
 * (left out on a project's own page) and how long ago it was asked. Each row opens the task.
 */
export function RequestRows({ label, requests, showProject = true }: { label: string; requests: AgentRequest[]; showProject?: boolean }) {
  return (
    <ul class="ui-list ui-requests" aria-label={label}>
      {requests.map((r) => (
        <ListRow
          key={r.id}
          class="ui-request"
          href={`/tasks/${enc(r.id)}`}
          title={r.title}
          meta={<>
            <RequestLine request={r} />
            {showProject && r.project && <> · {r.project.name}</>}
            {' · asked '}<Time at={r.created_at} />
          </>}
        />
      ))}
    </ul>
  );
}

/**
 * A document's sync line (spec 3.9, 4.1, #443): "Synced by Ada · Grok, 2 days ago" in muted text, or the warning
 * "Not synced for 21 days" in the warning colour once no agent has confirmed the copy for 14 days. A document no
 * agent ever saved says so in muted text. `staleOnly` shows only the warning (the Documents list rows).
 */
export function SyncLine({ doc, staleOnly = false }: { doc: SyncFacts; staleOnly?: boolean }) {
  const s = syncState(doc);
  if (s.kind === 'stale') {
    return (
      <span class="ui-sync ui-sync-stale">
        <span class="ui-sync-mark" aria-hidden="true">!</span>
        {staleWarning(s.days)}
        {!staleOnly && <span class="ui-sync-who"> · last by {s.who}</span>}
      </span>
    );
  }
  if (staleOnly) return null;
  if (s.kind === 'never') return <span class="ui-sync">Not synced by an agent yet</span>;
  return <span class="ui-sync">Synced by {s.who}, <Time at={s.at} /></span>;
}

/** The warning dot of a Team role row whose documents are stale ("Documents not synced", spec 3.7). */
export function StaleDot({ label = 'Documents not synced' }: { label?: string }) {
  return (
    <span class="ui-stale-dot">
      <span class="ui-stale-dot-mark" aria-hidden="true" />
      {label}
    </span>
  );
}
