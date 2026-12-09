import { useState } from 'preact/hooks';
import { api, enc } from '../api.ts';
import { Markdown } from '../markdown.ts';
import { useLocation } from '../router.ts';
import { actorName, type Actor } from '../sync-line.ts';
import { Alert, Button, Loading, Time, useData } from '../ui.tsx';
import { CommentableMarkdown, CommentsPane, type ReviewComment } from './reviews.tsx';

export type TextTarget = 'rules' | 'role' | 'project' | 'document';
type Lines = { start: number; end: number };

/** "Version 7 · updated by Ada · Grok, 2 days ago" (spec 3.9), under a rendered text. */
export function VersionLine({ version, by, at }: { version: number; by?: Actor | null; at?: string | null }) {
  if (!version) return <p class="ui-version-line">No versions yet</p>;
  const who = actorName(by);
  return (
    <p class="ui-version-line">
      Version {version}
      {at && <> · updated{who ? ` by ${who}` : ''}, <Time at={at} /></>}
    </p>
  );
}

/**
 * A rendered text that takes review comments (#443): tap a paragraph, then "Comment" in the paragraph menu
 * opens the comment form with the cursor in it. With `?v=N` in the address and `versions` given, the page
 * shows that version's text, says so, and links back to the current one. Markdown goes only through the
 * shared renderer; nothing in the text runs as HTML.
 */
export function CommentableText({ target, targetId, field, text, version, versions, currentHref, empty }: {
  target: TextTarget;
  targetId: string;
  field: string;
  text: string;
  /** The current version of this field, or undefined for a field without versions (setup notes). */
  version?: number;
  /** `/version/...` path of this text, without `?number=`; enables `?v=` viewing. */
  versions?: string;
  /** The page itself without `?v=`, for "Open the current version". */
  currentHref?: string;
  empty?: string;
}) {
  const { query } = useLocation();
  const wanted = versions ? Number(query.get('v') || '') || 0 : 0;
  const viewing = wanted > 0 && wanted !== version ? wanted : 0;
  const past = useData(
    () => (viewing && versions ? api<{ body: string; number: number }>(`${versions}?number=${viewing}`) : Promise.resolve(null)),
    [versions, viewing],
  );
  const comments = useData(
    () => api<{ comments: ReviewComment[] }>(`/reviews?target_type=${target}&target_id=${enc(targetId)}&status=all&limit=100${viewing ? `&version=${viewing}` : ''}`),
    [target, targetId, viewing],
  );
  const mine = (comments.data?.comments ?? []).filter((c) => !c.field || c.field === field);
  // The tapped paragraph, and whether the owner chose "Comment" on it.
  const [picked, setPicked] = useState<Lines | null>(null);
  const [composing, setComposing] = useState(false);
  const pick = (r: Lines | null) => {
    setPicked(r);
    setComposing(false);
  };
  const shown = viewing ? (past.data?.body ?? '') : text;
  const shownVersion = viewing || version;
  return (
    <div class="ui-text">
      {viewing > 0 && (
        <Alert kind="info">
          You are viewing version {viewing}.{currentHref && <> <a href={currentHref}>Open the current version</a></>}
        </Alert>
      )}
      <Loading error={viewing ? past.error : null} loading={viewing > 0 && past.loading && !past.data}>
        {shown.trim() ? (
          <CommentableMarkdown text={shown} comments={mine} selected={picked} onSelect={pick}>
            <Markdown text={shown} />
          </CommentableMarkdown>
        ) : (
          <p class="muted">{empty ?? 'Nothing written yet.'}</p>
        )}
      </Loading>
      {picked && !composing && (
        <div class="ui-paragraph-menu" role="toolbar" aria-label="Paragraph">
          <span class="muted small">Lines {picked.start === picked.end ? picked.start : `${picked.start}–${picked.end}`}</span>
          <Button kind="primary" onClick={() => setComposing(true)}>Comment</Button>
          <Button kind="quiet" onClick={() => pick(null)}>Cancel</Button>
        </div>
      )}
      {comments.error && <Alert>{comments.error}</Alert>}
      <CommentsPane
        targetType={target}
        targetId={targetId}
        field={field}
        version={shownVersion || undefined}
        comments={mine}
        selected={composing ? picked : null}
        onSelect={pick}
        onChanged={() => void comments.reload()}
      />
    </div>
  );
}

/** A version history link for the header ("Version history"), or nothing before the first version. */
export function HistoryLink({ href, version }: { href: string; version: number }) {
  return version > 0 ? <a class="btn btn-default" href={href}>Version history</a> : null;
}

/** The Save / Cancel bar of an editor that replaces the rendered text on the same page (spec 3.11). */
export function EditorBar({ busy, saveLabel = 'Save', disabled, onCancel }: { busy?: boolean; saveLabel?: string; disabled?: boolean; onCancel: () => void }) {
  return (
    <div class="ui-editor-bar" role="group" aria-label="Editor">
      <Button kind="primary" type="submit" busy={busy} disabled={disabled}>{saveLabel}</Button>
      <Button kind="quiet" type="button" onClick={onCancel}>Cancel</Button>
    </div>
  );
}
