import { NavigationIcon, WORKSPACE_NAV_ICONS, SearchIcon } from './navigation-icons.tsx';
import type { ButtonHTMLAttributes, ComponentChildren } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { ApiError, post } from './api.ts';
import { cameFrom, confirmLeave, setLeaveGuard } from './router.ts';
import { stagePill, TASK_STATUS, taskStatusPill, type PillIcon, type PillTone } from './pills.ts';
import { backLabelFor } from './workspace-nav.ts';

/** Loads data on mount and whenever `deps` change; `reload` runs it again. */
export function useData<T>(load: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  /** When the data last loaded successfully (ms); a failed reload leaves it, so the page can say how old its data is (#557). */
  const [updatedAt, setUpdatedAt] = useState<number | undefined>(undefined);
  const seq = useRef(0);
  /** Resolves true when this load succeeded, false when it failed or a newer load replaced it. */
  const reload = useCallback(async (): Promise<boolean> => {
    const n = ++seq.current;
    setLoading(true);
    try {
      const d = await load();
      if (n !== seq.current) return false;
      setData(d);
      setError(null);
      setUpdatedAt(Date.now());
      return true;
    } catch (e) {
      if (n === seq.current) setError(message(e));
      return false;
    } finally {
      if (n === seq.current) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { data, error, loading, reload, setData, updatedAt };
}

export function message(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof Error) {
    if (e.name === 'NotAllowedError') return 'The passkey prompt was cancelled or timed out.';
    return e.message;
  }
  return String(e);
}

/** The question a form with unsaved input asks before the owner leaves it (redesign spec, principle 4). */
export const LEAVE_QUESTION = 'You have unsaved changes. Leave this page and discard them?';

/**
 * While `dirty`, leaving the page asks first: a link in the dashboard, Back (the page's or the browser's),
 * and closing or reloading the tab. Returns `release`, which a form calls right before it leaves on purpose
 * (after a save), so that leave does not ask. The tab's own "Leave site?" handler is registered only while
 * there is unsaved input, so a clean page stays eligible for the browser's back-forward cache.
 */
export function useUnsavedGuard(dirty: boolean): () => void {
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const unloadOff = useRef<(() => void) | null>(null);
  const stopUnload = useCallback(() => {
    unloadOff.current?.();
    unloadOff.current = null;
  }, []);
  useEffect(() => {
    const remove = setLeaveGuard(() => {
      if (!dirtyRef.current) return true;
      // Once the owner agrees to discard, the input is no longer guarded: going back through history
      // after this answer must not ask a second time.
      const leave = confirm(LEAVE_QUESTION);
      if (leave) {
        dirtyRef.current = false;
        stopUnload();
      }
      return leave;
    });
    return remove;
  }, []);
  useEffect(() => {
    if (!dirty) return;
    const onUnload = (e: BeforeUnloadEvent) => {
      if (!dirtyRef.current) return;
      e.preventDefault();
      // Older browsers need a return value to show their own "Leave site?" dialog.
      e.returnValue = '';
    };
    addEventListener('beforeunload', onUnload);
    unloadOff.current = () => removeEventListener('beforeunload', onUnload);
    return stopUnload;
  }, [dirty]);
  return useCallback(() => {
    dirtyRef.current = false;
    stopUnload();
  }, []);
}

/** Runs an action with a busy flag and an error message; returns a stable runner. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    setError(null);
    try {
      return await fn();
    } catch (e) {
      setError(message(e));
      return undefined;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, run, setError };
}

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
export function ago(iso: string | null | undefined): string {
  if (!iso) return 'never';
  const s = (Date.parse(iso) - Date.now()) / 1000;
  const abs = Math.abs(s);
  if (abs < 45) return rtf.format(Math.round(s), 'second');
  if (abs < 2700) return rtf.format(Math.round(s / 60), 'minute');
  if (abs < 64800) return rtf.format(Math.round(s / 3600), 'hour');
  if (abs < 2592000) return rtf.format(Math.round(s / 86400), 'day');
  return new Date(iso).toLocaleDateString();
}

export function Time({ at }: { at: string | null | undefined }) {
  if (!at) return <span class="muted">never</span>;
  return (
    <time dateTime={at} title={new Date(at).toLocaleString()}>
      {ago(at)}
    </time>
  );
}

const HEADER = {
  home: { icon: WORKSPACE_NAV_ICONS.home, subtitle: 'Your workspace at a glance' },
  tasks: { icon: WORKSPACE_NAV_ICONS.tasks, subtitle: 'One list of tasks across projects' },
  projects: { icon: WORKSPACE_NAV_ICONS.projects, subtitle: 'Every project, its stage, version and progress' },
  documents: { icon: WORKSPACE_NAV_ICONS.documents, subtitle: 'Working rules, role instructions and documents' },
  routines: { icon: WORKSPACE_NAV_ICONS.routines, subtitle: 'Recurring processes and automation' },
  inbox: { icon: WORKSPACE_NAV_ICONS.inbox, subtitle: 'Everything waiting for you.' },
  team: { icon: WORKSPACE_NAV_ICONS.team, subtitle: 'Browse workspace agents and roles' },
  personal: { icon: WORKSPACE_NAV_ICONS.personal, subtitle: 'Personal matters your assistant handles' },
  activity: { icon: WORKSPACE_NAV_ICONS.activity, subtitle: 'Everything that changed, newest first, and who did it' },
  search: { icon: '', subtitle: 'Find items across your workspace' },
} as const;

/**
 * Where a back link goes when the owner opened the page directly: a path, or a path with the title of
 * the page it opens. A known list path is labelled with its title without being told.
 */
export type BackTarget = string | { href: string; label?: string };

/**
 * "‹ {page}" back to the page the owner came from, labelled with that page's title; when the page was
 * opened directly, back to `fallback`, labelled with the page it opens (redesign spec, section 3
 * conventions). The label is never empty.
 */
export function BackLink({ fallback }: { fallback: BackTarget }) {
  const target = typeof fallback === 'string' ? { href: fallback } : fallback;
  const came = cameFrom();
  const viaHistory = !!came.from;
  const href = viaHistory ? came.from! : target.href;
  const label = viaHistory ? came.fromTitle || backLabelFor(came.from!) : target.label || backLabelFor(target.href);
  return (
    <a
      class="back page-back"
      href={href}
      aria-label={`Back to ${label}`}
      onClick={(e) => {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        // A form with unsaved input asks first (principle 4); without history the link navigates, which asks too.
        if (!viaHistory) return;
        if (!confirmLeave()) {
          e.preventDefault();
          return;
        }
        // Going back through history returns to the exact page, scroll position and filters the owner left.
        e.preventDefault();
        history.go(-Math.max(1, came.depth ?? 1));
      }}
    >
      <span class="page-back-mark" aria-hidden="true">‹</span>
      <span class="page-back-label">{label}</span>
    </a>
  );
}

/**
 * The search button of the phone header (spec 2.3): right of the page title, or of the back link on a
 * detail page. The desktop top bar has its own search field, so this is hidden at 900 px and wider.
 */
export function PhoneSearch() {
  if (location.pathname === '/search') return null;
  return (
    <a class="phone-search" href="/search" aria-label="Search">
      <SearchIcon />
    </a>
  );
}

/**
 * A page: the phone header row, then the title with its actions. A detail page (one with `back`) shows
 * "‹ {parent}" in the header row instead of the title row; its title follows below.
 */
export function Page({ title, actions, children, back, header, subtitle }: {
  title: string; actions?: ComponentChildren; children: ComponentChildren; back?: BackTarget; header?: keyof typeof HEADER;
  /** Replaces the header's usual subtitle (Home shows today's date, spec 3.1). */
  subtitle?: ComponentChildren;
}) {
  useEffect(() => {
    document.title = `${title} · Workspace`;
  }, [title]);
  return (
    <section class="page">
      {back && (
        <div class="page-bar">
          <BackLink fallback={back} />
          <PhoneSearch />
        </div>
      )}
      <header class={`page-head${header ? ' page-head-featured' : ''}`}>
        {header
          ? <div class="page-title-group">
              <span class="page-icon">{header === 'search'
                ? <SearchIcon />
                : <NavigationIcon d={HEADER[header].icon} />}</span>
              <div><h1>{title}</h1><p class="page-subtitle">{subtitle ?? HEADER[header].subtitle}</p></div>
            </div>
          : <h1>{title}</h1>}
        {!back && <PhoneSearch />}
        {actions && <div class="page-actions">{actions}</div>}
      </header>
      {children}
    </section>
  );
}

export function Loading({ error, loading, children }: { error?: string | null; loading?: boolean; children?: ComponentChildren }) {
  if (error) return <Alert>{error}</Alert>;
  if (loading && !children) return <p class="muted loading">Loading…</p>;
  return <>{children}</>;
}

export function Alert({ children, kind = 'error' }: { children: ComponentChildren; kind?: 'error' | 'ok' | 'info' | 'warn' }) {
  return (
    <div class={`alert alert-${kind}`} role={kind === 'error' ? 'alert' : 'status'}>
      {children}
    </div>
  );
}

export function Empty({ children }: { children: ComponentChildren }) {
  return <p class="empty">{children}</p>;
}

export function Button({ busy, children, kind = 'default', ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { busy?: boolean; kind?: 'default' | 'primary' | 'danger' | 'quiet' }) {
  return (
    <button type="button" {...rest} class={`btn btn-${kind} ${rest.class ?? ''}`} disabled={busy || rest.disabled} aria-busy={busy ? 'true' : undefined}>
      {children}
    </button>
  );
}

/**
 * A labelled form control with an optional hint. `error` is shown right under the control (principle 4);
 * give the control `aria-describedby={errorId}` and `aria-invalid` so it is read with the field.
 */
export function Field({ label, hint, error, errorId, children }: {
  label: string; hint?: ComponentChildren; error?: string | null; errorId?: string; children: ComponentChildren;
}) {
  return (
    <div class={`field${error ? ' has-error' : ''}`}>
      <label class="field-control">
        <span class="field-label">{label}</span>
        {children}
      </label>
      {error && <span class="field-error" id={errorId}>{error}</span>}
      {hint && <span class="field-hint">{hint}</span>}
    </div>
  );
}

export function Card({ children, class: cls = '' }: { children: ComponentChildren; class?: string }) {
  return <div class={`card ${cls}`}>{children}</div>;
}

export function Badge({ children, tone = 'neutral' }: { children: ComponentChildren; tone?: PillTone }) {
  return <span class={`badge badge-${tone}`}>{children}</span>;
}

const STATUS_ICON: Record<PillIcon, string> = {
  dot: 'M8 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z',
  play: 'M5 3l8 5-8 5Z',
  pause: 'M6 3v10M10 3v10',
  alert: 'M8 3v6m0 3v1',
  check: 'm3 8 3 3 7-7',
  archived: 'M3 5h10M4 5v8h8V5M6 8h4',
};

/** A state as an icon plus its word, in its tone's colours (redesign spec 4.4). */
export function StatusPill({ children, tone = 'neutral', icon = 'dot', outline = false }: {
  children: ComponentChildren;
  tone?: PillTone;
  icon?: PillIcon;
  outline?: boolean;
}) {
  return (
    <span class={`badge status-pill badge-${tone}${outline ? ' pill-outline' : ''}`}>
      <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">
        <path d={STATUS_ICON[icon]} />
      </svg>
      {children}
    </span>
  );
}

/** A task's status: Open, In progress, In review, Blocked, Done or Cancelled. */
export function TaskStatusPill({ status }: { status: string }) {
  const pill = taskStatusPill(status);
  return <StatusPill tone={pill.tone} icon={pill.icon}>{pill.word}</StatusPill>;
}

/** A project's stage: Idea, In development, On staging, Released, or Paused as an outline pill. */
export function StagePill({ stage }: { stage: string }) {
  const pill = stagePill(stage);
  return <StatusPill tone={pill.tone} icon={pill.icon} outline={pill.outline}>{pill.word}</StatusPill>;
}

export interface DiffLine {
  op: '+' | '-' | ' ' | '…' | string;
  text: string;
}

/** Line-by-line difference, as returned by the server. */
export function Diff({ lines, truncated }: { lines: DiffLine[]; truncated?: boolean }) {
  if (!lines.length) return <p class="muted">No textual difference.</p>;
  return (
    <div class="diff" role="table" aria-label="Line-by-line difference">
      {lines.map((l, i) => (
        <div key={i} role="row" class={`diff-line ${l.op === '+' ? 'add' : l.op === '-' ? 'del' : l.op === ' ' ? 'ctx' : 'gap'}`}>
          <span class="diff-op" aria-hidden="true">
            {l.op === ' ' ? '' : l.op}
          </span>
          <span class="diff-text">{l.text || ' '}</span>
        </div>
      ))}
      {truncated && <div class="diff-line gap">…difference shortened</div>}
    </div>
  );
}

/** Renders text as plain paragraphs: content is data and is never interpreted as HTML. */
export function Prose({ text }: { text: string }) {
  if (!text?.trim()) return <p class="muted">Empty.</p>;
  return <pre class="prose">{text}</pre>;
}

export const STATUS_TONE: Record<string, PillTone> = Object.fromEntries(
  Object.entries(TASK_STATUS).map(([status, pill]) => [status, pill.tone]),
);

export const label = (s: string) => s.replace(/_/g, ' ');

/**
 * Archive or restore an item. An archived item can also be deleted permanently, which only the
 * owner can do (agents can only archive), after a confirmation.
 */
export function ArchiveControls({ type, id, archived, onDone, onDeleted, named = false }: {
  type: 'role' | 'project' | 'document' | 'task'; id: string; archived: boolean; onDone: () => void; onDeleted: () => void;
  /** Name the item in the button ("Archive task"), for a menu where the button stands alone. */
  named?: boolean;
}) {
  const act = useAction();
  const toggle = () => act.run(() => post('/archive', { type, id, restore: archived })).then((r) => r && onDone());
  const purge = () => {
    if (!confirm(`Delete this ${type} permanently? Its history is deleted too. This cannot be undone.`)) return;
    void act.run(() => post('/purge', { type, id })).then((r) => r && onDeleted());
  };
  return (
    <>
      <Button kind="quiet" busy={act.busy} onClick={toggle}>
        {archived ? 'Restore' : 'Archive'}{named ? ` ${type}` : ''}
      </Button>
      {archived && (
        <Button kind="danger" busy={act.busy} onClick={purge}>
          Delete permanently
        </Button>
      )}
      {act.error && <Alert>{act.error}</Alert>}
    </>
  );
}
