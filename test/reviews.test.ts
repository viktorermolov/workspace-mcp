import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { listDiag } from '../src/auth/diagnostics.ts';
import { all, get, openDatabase, run, runAppMigrations } from '../src/db/db.ts';
import { migrations } from '../src/db/schema.ts';
import { clearEventHooks, clearVersionHooks, DomainError } from '../src/domain/core.ts';
import { ensureOwnerMember, getRules, purge, saveDocument, saveProject, saveRole, setArchived, updateRules } from '../src/domain/entities.ts';
import {
  attachReviewHooks,
  computeLineMap,
  createReviewComment,
  DIFF_MAX_EDIT_LENGTH,
  getReviewComment,
  listReviewComments,
  listSetupNotesHistory,
  quoteHash,
  reanchorField,
  replyReviewComment,
  reviewCounts,
  setReviewCommentStatus,
  startReviewComments,
} from '../src/domain/reviews.ts';
import { runWithWarnings } from '../src/domain/access.ts';
import { rollback } from '../src/domain/versions.ts';
import { getEntity, search, startView } from '../src/domain/views.ts';
import { buildExport, importExport } from '../src/backup/export.ts';
import { call, connectAgent, registerOwner, startService } from './helpers/harness.ts';

function memoryDb() {
  clearEventHooks();
  clearVersionHooks();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsmcp-rev-'));
  const config = loadConfig({ PUBLIC_URL: 'http://localhost:1', SECRET_KEY: Buffer.alloc(32, 3).toString('base64'), DATA_DIR: dir, LOG_LEVEL: 'error' });
  const db = openDatabase(config.dbPath);
  runAppMigrations(db);
  attachReviewHooks();
  const member = ensureOwnerMember(db);
  const owner = { kind: 'owner' as const, memberId: member.id };
  return { db, owner, dir, close: () => db.close() };
}

describe('migration 6', () => {
  it('uses id 6 and id 5 is role_parent', () => {
    assert.equal(migrations.find((m) => m.id === 5)?.name, 'role_parent');
    assert.equal(migrations.find((m) => m.id === 6)?.name, 'review-comments');
  });
});

describe('review comments', () => {
  it('lets the owner comment, a bot reply and mark answered, and the owner resolve', () => {
    const { db, owner, close } = memoryDb();
    try {
      const role = saveRole(db, owner, { name: 'Writer', slug: 'writer', instruction: 'Line one is style.\nLine two is tone.\nLine three is pace.' });
      const created = createReviewComment(db, owner, {
        target_type: 'role',
        target_id: role.id,
        field: 'instruction',
        body: 'Please tighten the opening.',
        line_start: 1,
        line_end: 1,
      });
      assert.equal(created.status, 'open');
      assert.equal(created.anchor_state, 'exact');
      assert.equal(created.quote, 'Line one is style.');
      assert.equal(quoteHash(created.quote), quoteHash('Line one is style.'));
      const bot = { kind: 'agent' as const, memberId: owner.memberId, connectionId: 'c1', connectionName: 'Bot', role: 'writer' };
      const replied = replyReviewComment(db, bot, { id: created.id, body: 'Done, see v2.', status: 'answered', expected_status: 'open' });
      assert.equal(replied.status, 'answered');
      assert.equal(replied.replies?.length, 1);
      const reopened = replyReviewComment(db, owner, { id: created.id, body: 'Almost — one more pass.', expected_status: 'answered' });
      assert.equal(reopened.status, 'open');
      assert.throws(() => setReviewCommentStatus(db, bot, { id: created.id, status: 'resolved' }), /only the owner/);
      const resolved = setReviewCommentStatus(db, owner, { id: created.id, status: 'resolved', rev: reopened.rev });
      assert.equal(resolved.status, 'resolved');
    } finally {
      close();
    }
  });

  it('rejects a bot creating a comment and rejects MCP resolved via reply', () => {
    const { db, owner, close } = memoryDb();
    try {
      const role = saveRole(db, owner, { name: 'Writer', slug: 'writer', instruction: 'Hello.\nWorld.' });
      const bot = { kind: 'agent' as const, memberId: owner.memberId, role: 'writer' };
      assert.throws(
        () => createReviewComment(db, bot, { target_type: 'role', target_id: role.id, field: 'instruction', body: 'nope' }),
        /only the owner/,
      );
      const c = createReviewComment(db, owner, { target_type: 'role', target_id: role.id, field: 'instruction', body: 'Please fix.', line_start: 1, line_end: 1 });
      assert.throws(() => replyReviewComment(db, bot, { id: c.id, body: 'ok', status: 'resolved' }), (e: unknown) => e instanceof DomainError && e.code === 'forbidden');
    } finally {
      close();
    }
  });

  it('conflicts when rev or expected status does not match', () => {
    const { db, owner, close } = memoryDb();
    try {
      const role = saveRole(db, owner, { name: 'Writer', slug: 'writer', instruction: 'Hello.\nWorld.' });
      const c = createReviewComment(db, owner, { target_type: 'role', target_id: role.id, field: 'instruction', body: 'x', line_start: 1, line_end: 1 });
      assert.throws(() => setReviewCommentStatus(db, owner, { id: c.id, status: 'resolved', rev: c.rev + 1 }), /has changed/);
      assert.throws(() => replyReviewComment(db, owner, { id: c.id, body: 'y', expected_status: 'answered' }), /status is open/);
    } finally {
      close();
    }
  });

  it('recomputes the quote from stored text and rejects a range outside the version', () => {
    const { db, owner, close } = memoryDb();
    try {
      const role = saveRole(db, owner, { name: 'Writer', slug: 'writer', instruction: 'Alpha\nBeta' });
      assert.throws(
        () => createReviewComment(db, owner, { target_type: 'role', target_id: role.id, field: 'instruction', body: 'x', version: 1, line_start: 1, line_end: 9 }),
        /outside the text/,
      );
    } finally {
      close();
    }
  });

  it('records setup_notes history and points comments at a history row', () => {
    const { db, owner, close } = memoryDb();
    try {
      const role = saveRole(db, owner, { name: 'Writer', slug: 'writer', setup_notes: 'First notes.' });
      let hist = listSetupNotesHistory(db, owner.memberId, role.id);
      assert.equal(hist.length, 1);
      assert.equal(hist[0]!.body, 'First notes.');
      const c = createReviewComment(db, owner, { target_type: 'role', target_id: role.id, field: 'setup_notes', body: 'Make this shorter.', line_start: 1, line_end: 1 });
      assert.equal(c.setup_notes_id, hist[0]!.id);
      const updated = saveRole(db, owner, { id: role.id, rev: role.rev, setup_notes: 'First notes, tightened.' });
      hist = listSetupNotesHistory(db, owner.memberId, role.id);
      assert.equal(hist.length, 2);
      const after = getReviewComment(db, owner.memberId, c.id);
      assert.equal(after.setup_notes_id, hist[0]!.id);
      assert.ok(after.anchor_state === 'moved' || after.anchor_state === 'exact' || after.anchor_state === 'outdated');
      void updated;
    } finally {
      close();
    }
  });

  it('re-anchors by exact quote, line map, fuzzy match, or marks outdated', () => {
    const { db, owner, close } = memoryDb();
    try {
      const role = saveRole(db, owner, {
        name: 'Writer',
        slug: 'writer',
        instruction: ['Keep this unique phrase A.', 'Unrelated.', 'Keep this unique phrase B.', 'Filler stays.', 'A slightly different wording here.'].join('\n'),
      });
      const exact = createReviewComment(db, owner, { target_type: 'role', target_id: role.id, field: 'instruction', body: 'a', line_start: 1, line_end: 1 });
      const mapped = createReviewComment(db, owner, { target_type: 'role', target_id: role.id, field: 'instruction', body: 'b', line_start: 3, line_end: 3 });
      const fuzzy = createReviewComment(db, owner, { target_type: 'role', target_id: role.id, field: 'instruction', body: 'c', line_start: 5, line_end: 5 });
      const gone = createReviewComment(db, owner, { target_type: 'role', target_id: role.id, field: 'instruction', body: 'd', line_start: 4, line_end: 4 });
      saveRole(db, owner, {
        id: role.id,
        rev: role.rev,
        instruction: [
          'Introduced preamble.',
          'Keep this unique phrase A.',
          'Keep this unique phrase B.',
          'A slightly different wording here!!',
        ].join('\n'),
      });
      assert.equal(getReviewComment(db, owner.memberId, exact.id).anchor_state, 'exact');
      assert.equal(getReviewComment(db, owner.memberId, exact.id).anchor_line_start, 2);
      const mappedAfter = getReviewComment(db, owner.memberId, mapped.id);
      assert.ok(mappedAfter.anchor_state === 'exact' || mappedAfter.anchor_state === 'moved', mappedAfter.anchor_state);
      assert.equal(mappedAfter.anchor_line_start, 3);
      const fuzzyAfter = getReviewComment(db, owner.memberId, fuzzy.id);
      assert.ok(['moved', 'exact', 'outdated'].includes(fuzzyAfter.anchor_state), fuzzyAfter.anchor_state);
      assert.equal(getReviewComment(db, owner.memberId, gone.id).anchor_state, 'outdated');
    } finally {
      close();
    }
  });

  it('keeps a comment on the nearest repeated line when the quote is still on that line', () => {
    const { db, owner, close } = memoryDb();
    try {
      // Issue #89: every 5th line is the same quote; editing line 50 used to jump the
      // comment 20 lines up to the first hit in the fuzzy window (line 30).
      const lines = Array.from({ length: 100 }, (_, i) => ((i + 1) % 5 === 0 ? '  return null;' : `  step${i + 1}();`));
      const doc = saveDocument(db, owner, { title: 'Repeated returns', body: lines.join('\n') });
      const c = createReviewComment(db, owner, { target_type: 'document', target_id: doc.id, field: 'body', body: 'fix this return', line_start: 50, line_end: 50 });
      assert.equal(c.quote, '  return null;');
      const next = [...lines];
      next[49] = '  return null; // fixed';
      saveDocument(db, owner, { id: doc.id, rev: doc.rev, body: next.join('\n') });
      const after = getReviewComment(db, owner.memberId, c.id);
      assert.equal(after.anchor_line_start, 50, `jumped to line ${after.anchor_line_start} (${after.anchor_state})`);
      assert.ok(after.anchor_state === 'exact' || after.anchor_state === 'moved', after.anchor_state);
    } finally {
      close();
    }
  });

  it('re-anchors comments on a file of identical lines as exact after a line is prepended', () => {
    const { db, owner, close } = memoryDb();
    try {
      const body = Array.from({ length: 30 }, () => '}').join('\n');
      const doc = saveDocument(db, owner, { title: 'Braces', body });
      const c = createReviewComment(db, owner, { target_type: 'document', target_id: doc.id, field: 'body', body: 'on ten', line_start: 10, line_end: 10 });
      saveDocument(db, owner, { id: doc.id, rev: doc.rev, body: 'x\n' + body });
      const after = getReviewComment(db, owner.memberId, c.id);
      assert.equal(after.anchor_state, 'exact', after.anchor_state);
      assert.equal(after.anchor_line_start, 11);
    } finally {
      close();
    }
  });

  it('breaks a fuzzy tie by picking the match nearest the old line, not the top of the window', () => {
    const { db, owner, close } = memoryDb();
    try {
      const lines = Array.from({ length: 100 }, (_, i) => ((i + 1) % 5 === 0 ? '  return null;' : `  step${i + 1}();`));
      const doc = saveDocument(db, owner, { title: 'Fuzzy ties', body: lines.join('\n') });
      const c = createReviewComment(db, owner, { target_type: 'document', target_id: doc.id, field: 'body', body: 'this return is wrong', line_start: 50, line_end: 50 });
      const next = [...lines];
      // The quoted line is gone, so exact search misses; several identical copies remain in ±20.
      next[49] = '  return false;';
      saveDocument(db, owner, { id: doc.id, rev: doc.rev, body: next.join('\n') });
      const after = getReviewComment(db, owner.memberId, c.id);
      assert.notEqual(after.anchor_line_start, 30, `took the top of the window (${after.anchor_state} at ${after.anchor_line_start})`);
      // Nearest remaining exact copies are lines 45 and 55.
      assert.ok(after.anchor_line_start === 45 || after.anchor_line_start === 55, `expected 45 or 55, got ${after.anchor_line_start} (${after.anchor_state})`);
    } finally {
      close();
    }
  });

  it('does not treat a unique leftover copy far away as exact when the context does not match', () => {
    const { db, owner, close } = memoryDb();
    try {
      const lines = Array.from({ length: 80 }, (_, i) => `step ${i + 1} is distinct.`);
      lines[9] = 'SHARED_QUOTE_LINE';
      lines[69] = 'SHARED_QUOTE_LINE';
      const doc = saveDocument(db, owner, { title: 'Two copies', body: lines.join('\n') });
      const c = createReviewComment(db, owner, { target_type: 'document', target_id: doc.id, field: 'body', body: 'the first copy', line_start: 10, line_end: 10 });
      const next = [...lines];
      next[9] = 'the first copy was removed.';
      saveDocument(db, owner, { id: doc.id, rev: doc.rev, body: next.join('\n') });
      const after = getReviewComment(db, owner.memberId, c.id);
      assert.notEqual(after.anchor_state, 'exact');
      assert.notEqual(after.anchor_line_start, 70, `jumped to the leftover copy (${after.anchor_state} at ${after.anchor_line_start})`);
    } finally {
      close();
    }
  });

  it('keeps a comment on the nearest repeated line when the body uses CRLF endings', () => {
    const { db, owner, close } = memoryDb();
    try {
      const lines = Array.from({ length: 100 }, (_, i) => ((i + 1) % 5 === 0 ? '  return null;' : `  step${i + 1}();`));
      const doc = saveDocument(db, owner, { title: 'CRLF returns', body: lines.join('\r\n') });
      const c = createReviewComment(db, owner, { target_type: 'document', target_id: doc.id, field: 'body', body: 'fix this return', line_start: 50, line_end: 50 });
      assert.equal(c.quote, '  return null;');
      const next = [...lines];
      next[49] = '  return null; // fixed';
      saveDocument(db, owner, { id: doc.id, rev: doc.rev, body: next.join('\r\n') });
      const after = getReviewComment(db, owner.memberId, c.id);
      assert.equal(after.anchor_line_start, 50, `jumped to line ${after.anchor_line_start} (${after.anchor_state})`);
      assert.ok(after.anchor_state === 'exact' || after.anchor_state === 'moved', after.anchor_state);
    } finally {
      close();
    }
  });

  for (const { name, quote, before, after, removeAfter } of [
    { name: 'blank Markdown separators', quote: 'DUP PARA', before: '', after: '', removeAfter: 1 },
    { name: 'a lone closing brace', quote: '  return x;', before: '  const x = here();', after: '}', removeAfter: 0 },
  ]) {
    it(`does not re-anchor to a distant duplicate on the strength of ${name}`, () => {
      const { db, owner, close } = memoryDb();
      try {
        const lines = Array.from({ length: 160 }, (_, i) => `paragraph ${i + 1}`);
        for (const offset of [20, 120]) {
          lines[offset - 1] = offset === 20 ? before : before.replace('here', 'there');
          lines[offset] = quote;
          lines[offset + 1] = after;
        }
        const doc = saveDocument(db, owner, { title: name, body: lines.join('\n') });
        const c = createReviewComment(db, owner, { target_type: 'document', target_id: doc.id, field: 'body', body: 'comment on the first copy', line_start: 21, line_end: 21 });
        const next = [...lines];
        next.splice(20, 1 + removeAfter);
        saveDocument(db, owner, { id: doc.id, rev: doc.rev, body: next.join('\n') });
        const result = getReviewComment(db, owner.memberId, c.id);
        assert.notEqual(result.anchor_line_start, 121 - (1 + removeAfter), result.anchor_state);
        assert.notEqual(result.anchor_state, 'exact');
      } finally {
        close();
      }
    });
  }

  it('keeps a distant paragraph exact with matching context beyond its blank separators', () => {
    const { db, owner, close } = memoryDb();
    try {
      const lines = Array.from({ length: 180 }, (_, i) => `paragraph ${i + 1}`);
      lines.splice(18, 5, 'Original heading', '', 'A genuinely moved paragraph', '', 'Original next paragraph');
      // Keep its evidence two lines away, but prevent a line map from mapping the moved block.
      const next = [...lines];
      const block = next.splice(18, 5);
      next.splice(146, 0, ...block);
      const map = computeLineMap(lines.join('\r\n'), next.join('\r\n'), { timeoutMs: 200, maxEditLength: DIFF_MAX_EDIT_LENGTH });
      assert.equal(map.map.has(21), false, 'the move must exercise distant search, not the mapped window');
      const doc = saveDocument(db, owner, { title: 'Moved Markdown block', body: lines.join('\r\n') });
      const c = createReviewComment(db, owner, { target_type: 'document', target_id: doc.id, field: 'body', body: 'keep with the block', line_start: 21, line_end: 21 });
      saveDocument(db, owner, { id: doc.id, rev: doc.rev, body: next.join('\r\n') });
      const result = getReviewComment(db, owner.memberId, c.id);
      assert.equal(result.anchor_state, 'exact');
      assert.equal(result.anchor_line_start, 149);
    } finally {
      close();
    }
  });

  it('still finds a unique paragraph longer than 500 characters when the diff hits maxEditLength', () => {
    const { db, owner, close } = memoryDb();
    try {
      const paragraph = 'LONG_PARAGRAPH_START ' + 'x'.repeat(780) + ' END';
      assert.ok(paragraph.length > 500);
      const oldLines = Array.from({ length: 4000 }, (_, i) => `old-${i}-aaaaaaaa`);
      oldLines[99] = 'UNIQUE_CTX_BEFORE'.padEnd(80, 'X');
      oldLines[100] = paragraph;
      oldLines[101] = 'UNIQUE_CTX_AFTER'.padEnd(80, 'Y');
      const newLines = Array.from({ length: 4000 }, (_, i) => `new-${i}-bbbbbbbb`);
      newLines[3499] = 'UNIQUE_CTX_BEFORE'.padEnd(80, 'X');
      newLines[3500] = paragraph;
      newLines[3501] = 'UNIQUE_CTX_AFTER'.padEnd(80, 'Y');
      const role = saveRole(db, owner, { name: 'Writer', slug: 'writer', instruction: oldLines.join('\n') });
      const c = createReviewComment(db, owner, { target_type: 'role', target_id: role.id, field: 'instruction', body: 'long para', line_start: 101, line_end: 101 });
      assert.equal(c.quote, paragraph.slice(0, 500));
      const map = computeLineMap(oldLines.join('\n'), newLines.join('\n'), { timeoutMs: 200, maxEditLength: DIFF_MAX_EDIT_LENGTH });
      assert.equal(map.limited, true);
      saveRole(db, owner, { id: role.id, rev: role.rev, instruction: newLines.join('\n') });
      const after = getReviewComment(db, owner.memberId, c.id);
      assert.equal(after.anchor_state, 'exact');
      assert.equal(after.anchor_line_start, 3501);
    } finally {
      close();
    }
  });

  it('keeps a long unique paragraph exact when it moves more than 20 lines with its neighbours', () => {
    const { db, owner, close } = memoryDb();
    try {
      // Short lines so 64 characters of context span more than the one neighbour that moved.
      const paragraph = 'LONG_PARAGRAPH_START ' + 'y'.repeat(780) + ' END';
      assert.ok(paragraph.length > 500);
      const lines = Array.from({ length: 4000 }, (_, i) => `old ${i + 1}`);
      lines[19] = 'NEIGHBOUR_BEFORE';
      lines[20] = paragraph; // line 21
      lines[21] = 'NEIGHBOUR_AFTER';
      const next = Array.from({ length: 3997 }, (_, i) => `new ${i + 1}`);
      next.push('NEIGHBOUR_BEFORE', paragraph, 'NEIGHBOUR_AFTER');
      const map = computeLineMap(lines.join('\n'), next.join('\n'), { timeoutMs: 200, maxEditLength: DIFF_MAX_EDIT_LENGTH });
      assert.equal(map.limited, true);
      const doc = saveDocument(db, owner, { title: 'Long move', body: lines.join('\n') });
      const c = createReviewComment(db, owner, { target_type: 'document', target_id: doc.id, field: 'body', body: 'the paragraph', line_start: 21, line_end: 21 });
      saveDocument(db, owner, { id: doc.id, rev: doc.rev, body: next.join('\n') });
      const after = getReviewComment(db, owner.memberId, c.id);
      assert.equal(after.anchor_state, 'exact', after.anchor_state);
      assert.equal(after.anchor_line_start, 3999);
    } finally {
      close();
    }
  });

  it('keeps a 3-line range exact when it moves to the end with one neighbour on each side', () => {
    const { db, owner, close } = memoryDb();
    try {
      // Same geometry as a 200-line file landing at 197–199, but long enough that the diff is limited
      // and the unique-hit path runs. Short lines so 64 characters span past the one neighbour.
      const lines = Array.from({ length: 4000 }, (_, i) => `old ${i + 1}`);
      const next = Array.from({ length: 3995 }, (_, i) => `new ${i + 1}`);
      next.push(...lines.slice(8, 13)); // orig 9–13 land at 3996–4000; range is 3997–3999
      const map = computeLineMap(lines.join('\n'), next.join('\n'), { timeoutMs: 200, maxEditLength: DIFF_MAX_EDIT_LENGTH });
      assert.equal(map.limited, true);
      const doc = saveDocument(db, owner, { title: 'Block edge', body: lines.join('\n') });
      const c = createReviewComment(db, owner, { target_type: 'document', target_id: doc.id, field: 'body', body: 'this block', line_start: 10, line_end: 12 });
      saveDocument(db, owner, { id: doc.id, rev: doc.rev, body: next.join('\n') });
      const after = getReviewComment(db, owner.memberId, c.id);
      assert.equal(after.anchor_state, 'exact', after.anchor_state);
      assert.equal(after.anchor_line_start, 3997);
      assert.equal(after.anchor_line_end, 3999);
    } finally {
      close();
    }
  });

  it('keeps a single line exact when it moves with one neighbour on each side', () => {
    const { db, owner, close } = memoryDb();
    try {
      const lines = Array.from({ length: 4000 }, (_, i) => `old ${i + 1}`);
      const next = Array.from({ length: 3997 }, (_, i) => `new ${i + 1}`);
      next.push(...lines.slice(9, 12)); // orig 10–12 land at 3998–4000; the commented line is 3999
      const map = computeLineMap(lines.join('\n'), next.join('\n'), { timeoutMs: 200, maxEditLength: DIFF_MAX_EDIT_LENGTH });
      assert.equal(map.limited, true);
      const doc = saveDocument(db, owner, { title: 'Single with neighbours', body: lines.join('\n') });
      const c = createReviewComment(db, owner, { target_type: 'document', target_id: doc.id, field: 'body', body: 'this line', line_start: 11, line_end: 11 });
      saveDocument(db, owner, { id: doc.id, rev: doc.rev, body: next.join('\n') });
      const after = getReviewComment(db, owner.memberId, c.id);
      assert.equal(after.anchor_state, 'exact', after.anchor_state);
      assert.equal(after.anchor_line_start, 3999);
    } finally {
      close();
    }
  });

  it('still runs exact-quote search when the diff hits maxEditLength', () => {
    const { db, owner, close } = memoryDb();
    try {
      // Two long, very different texts (edit length above 10_000) that still share one unique quote
      // and the same neighbouring context, so exact search may accept the far unique hit.
      const quote = 'UNIQUE_ANCHOR_LINE_THAT_SURVIVES';
      const oldLines = Array.from({ length: 4000 }, (_, i) => `old-${i}-aaaaaaaa`);
      // CONTEXT_CHARS is 64, so the identical neighbours must fill that window.
      oldLines[99] = 'UNIQUE_CTX_BEFORE'.padEnd(80, 'X');
      oldLines[100] = quote;
      oldLines[101] = 'UNIQUE_CTX_AFTER'.padEnd(80, 'Y');
      const newLines = Array.from({ length: 4000 }, (_, i) => `new-${i}-bbbbbbbb`);
      newLines[3499] = 'UNIQUE_CTX_BEFORE'.padEnd(80, 'X');
      newLines[3500] = quote;
      newLines[3501] = 'UNIQUE_CTX_AFTER'.padEnd(80, 'Y');
      const role = saveRole(db, owner, { name: 'Writer', slug: 'writer', instruction: oldLines.join('\n') });
      const c = createReviewComment(db, owner, { target_type: 'role', target_id: role.id, field: 'instruction', body: 'keep', line_start: 101, line_end: 101 });
      const map = computeLineMap(oldLines.join('\n'), newLines.join('\n'), { timeoutMs: 200, maxEditLength: DIFF_MAX_EDIT_LENGTH });
      assert.equal(map.limited, true);
      saveRole(db, owner, { id: role.id, rev: role.rev, instruction: newLines.join('\n') });
      const after = getReviewComment(db, owner.memberId, c.id);
      assert.equal(after.anchor_state, 'exact');
      assert.equal(after.anchor_line_start, 3501);
    } finally {
      close();
    }
  });

  it('marks remaining comments outdated when the 500 ms budget is exhausted', () => {
    const { db, owner, close } = memoryDb();
    try {
      const role = saveRole(db, owner, { name: 'Writer', slug: 'writer', instruction: 'one\ntwo\nthree' });
      const a = createReviewComment(db, owner, { target_type: 'role', target_id: role.id, field: 'instruction', body: 'a', line_start: 1, line_end: 1 });
      const b = createReviewComment(db, owner, { target_type: 'role', target_id: role.id, field: 'instruction', body: 'b', line_start: 2, line_end: 2 });
      let calls = 0;
      const clock = () => (calls++ === 0 ? 0 : 600);
      reanchorField(db, owner.memberId, 'role', role.id, 'instruction', { oldText: 'one\ntwo\nthree', newText: 'one\ntwo\nthree', now: clock, budgetMs: 500 });
      assert.equal(getReviewComment(db, owner.memberId, a.id).anchor_state, 'outdated');
      assert.equal(getReviewComment(db, owner.memberId, b.id).anchor_state, 'outdated');
    } finally {
      close();
    }
  });

  it('re-anchors about 200 open comments on a 200k document in well under 250 ms', () => {
    const { db, owner, close } = memoryDb();
    try {
      const markers: string[] = [];
      const lines: string[] = [];
      while (lines.join('\n').length < 200_000) {
        const i = lines.length;
        if (i < 200) {
          const m = `UNIQUE_MARKER_${String(i).padStart(3, '0')}_xxxxxxxx`;
          markers.push(m);
          lines.push(m);
        } else {
          lines.push(`padding line ${i} ${'y'.repeat(80)}`);
        }
      }
      const body = lines.join('\n').slice(0, 200_000);
      const doc = saveDocument(db, owner, { title: 'Big', body });
      for (let i = 0; i < 200; i++) {
        createReviewComment(db, owner, { target_type: 'document', target_id: doc.id, field: 'body', body: `c${i}`, line_start: i + 1, line_end: i + 1 });
      }
      const moved = ['preamble', ...lines].join('\n').slice(0, 200_000);
      const t0 = performance.now();
      saveDocument(db, owner, { id: doc.id, rev: doc.rev, body: moved });
      const ms = performance.now() - t0;
      assert.ok(ms <= 250, `re-anchor of 200 comments took ${ms.toFixed(1)} ms`);
      const sample = listReviewComments(db, owner.memberId, { target_type: 'document', target_id: doc.id, status: 'all', limit: 100 });
      assert.equal(sample.comments[0]!.anchor_state, 'exact');
      assert.equal(sample.comments[0]!.anchor_line_start, 2);
    } finally {
      close();
    }
  });

  it('re-anchors 200 comments on a 200k document where the quote repeats on every line in well under 250 ms', () => {
    const { db, owner, close } = memoryDb();
    try {
      const body = '}\n'.repeat(100_000).slice(0, 200_000);
      const doc = saveDocument(db, owner, { title: 'Repeated braces', body });
      const nlines = body.split('\n').length;
      for (let i = 0; i < 200; i++) {
        const line = 1 + Math.floor((i * (nlines - 1)) / 200);
        createReviewComment(db, owner, { target_type: 'document', target_id: doc.id, field: 'body', body: `c${i}`, line_start: line, line_end: line });
      }
      const moved = ('x\n' + body).slice(0, 200_000);
      const t0 = performance.now();
      saveDocument(db, owner, { id: doc.id, rev: doc.rev, body: moved });
      const ms = performance.now() - t0;
      assert.ok(ms <= 250, `repeated-quote re-anchor took ${ms.toFixed(1)} ms`);
    } finally {
      close();
    }
  });

  it('re-anchors 200 comments on a single 200k-character line in well under 250 ms', () => {
    const { db, owner, close } = memoryDb();
    try {
      const body = 'a b c d '.repeat(Math.ceil(200_000 / 8)).slice(0, 200_000);
      const doc = saveDocument(db, owner, { title: 'One long line', body });
      for (let i = 0; i < 200; i++) {
        createReviewComment(db, owner, { target_type: 'document', target_id: doc.id, field: 'body', body: `c${i}`, line_start: 1, line_end: 1 });
      }
      const moved = ('x' + body.slice(1)).slice(0, 200_000);
      const t0 = performance.now();
      saveDocument(db, owner, { id: doc.id, rev: doc.rev, body: moved });
      const ms = performance.now() - t0;
      assert.ok(ms <= 250, `single-line re-anchor took ${ms.toFixed(1)} ms`);
    } finally {
      close();
    }
  });

  it('lets any agent mark a comment answered, whatever role it claims, with no warning (decision 0014)', () => {
    const { db, owner, close } = memoryDb();
    try {
      saveRole(db, owner, { name: 'Writer', slug: 'writer', instruction: 'Hello.\nWorld.' });
      saveRole(db, owner, { name: 'Reader', slug: 'reader', instruction: 'Read only.' });
      const role = { id: get<{ id: string }>(db, "SELECT id FROM role WHERE slug = 'writer'")!.id };
      for (const mode of ['warn', 'enforce'] as const) {
        const c = createReviewComment(db, owner, { target_type: 'role', target_id: role.id, field: 'instruction', body: `Please fix (${mode}).`, line_start: 1, line_end: 1 });
        const bot = { kind: 'agent' as const, memberId: owner.memberId, connectionId: `c-reader-${mode}`, connectionName: 'Reader bot', role: 'reader' };
        run(db, 'UPDATE member SET role_enforcement = ? WHERE id = ?', mode, owner.memberId);
        const { value, warnings } = runWithWarnings(() => replyReviewComment(db, bot, { id: c.id, body: 'Answering.', status: 'answered' }));
        assert.equal(value.status, 'answered');
        assert.equal(getReviewComment(db, owner.memberId, c.id).status, 'answered');
        assert.deepEqual(warnings, []);
        const rows = (listDiag(db, { client_id: `c-reader-${mode}` }) as unknown as { step: string }[]).filter((r) => r.step === 'role_check');
        assert.deepEqual(rows, [], `${mode}: no role_check row for marking answered`);
      }
    } finally {
      close();
    }
  });

  it('writes rejected role_check rows that survive the rollback when another agent tries to resolve', () => {
    const { db, owner, close } = memoryDb();
    try {
      saveRole(db, owner, { name: 'Writer', slug: 'writer', instruction: 'Hello.\nWorld.' });
      saveRole(db, owner, { name: 'Reader', slug: 'reader', instruction: 'Read only.' });
      const role = { id: get<{ id: string }>(db, "SELECT id FROM role WHERE slug = 'writer'")!.id };
      const c = createReviewComment(db, owner, { target_type: 'role', target_id: role.id, field: 'instruction', body: 'Please fix.', line_start: 1, line_end: 1 });
      const bot = { kind: 'agent' as const, memberId: owner.memberId, connectionId: 'c-reader', connectionName: 'Reader bot', role: 'reader' };
      run(db, "UPDATE member SET role_enforcement = 'enforce' WHERE id = ?", owner.memberId);
      assert.throws(() => replyReviewComment(db, bot, { id: c.id, body: 'Closing this.', status: 'resolved' }), (e: unknown) => e instanceof DomainError && e.code === 'forbidden');
      assert.equal(getReviewComment(db, owner.memberId, c.id).status, 'open');
      assert.equal(get<{ n: number }>(db, 'SELECT count(*) AS n FROM review_reply WHERE comment_id = ?', c.id)!.n, 0);
      const rows = (listDiag(db, { client_id: 'c-reader' }) as { step: string; outcome: string; detail: Record<string, unknown> }[]).filter((r) => r.step === 'role_check' && r.outcome === 'rejected');
      // Resolving is the orchestrator's (decision 0014): the refusal writes a review_status row and the
      // orchestrator check's own not_orchestrator row.
      assert.equal(rows.length, 2);
      const statusRows = rows.filter((r) => (r.detail as { reason?: string }).reason === 'review_status');
      assert.equal(statusRows.length, 1);
      const detail = statusRows[0]!.detail as { reason?: string; claimed_role?: string; responsible_role?: string };
      assert.equal(detail.claimed_role, 'reader');
      assert.equal(detail.responsible_role, 'writer');
      const orchestratorRows = rows.filter((r) => (r.detail as { reason?: string }).reason === 'not_orchestrator');
      assert.deepEqual(orchestratorRows.map((r) => r.detail), [{ reason: 'not_orchestrator', agent: null }]);
      // The same agent may still mark it answered.
      assert.equal(replyReviewComment(db, bot, { id: c.id, body: 'Done.', status: 'answered' }).status, 'answered');
    } finally {
      close();
    }
  });

  it('re-anchors on rollback in the same transaction', () => {
    const { db, owner, close } = memoryDb();
    try {
      const role = saveRole(db, owner, { name: 'Writer', slug: 'writer', instruction: 'Alpha unique.\nBeta.' });
      const c = createReviewComment(db, owner, { target_type: 'role', target_id: role.id, field: 'instruction', body: 'n', line_start: 1, line_end: 1 });
      const v2 = saveRole(db, owner, { id: role.id, rev: role.rev, instruction: 'Gamma.\nAlpha unique.\nBeta.' });
      assert.equal(getReviewComment(db, owner.memberId, c.id).anchor_line_start, 2);
      rollback(db, owner, 'role', role.id, 1, v2.rev);
      const after = getReviewComment(db, owner.memberId, c.id);
      assert.equal(after.anchor_state, 'exact');
      assert.equal(after.anchor_line_start, 1);
    } finally {
      close();
    }
  });

  it('includes open comments on get and start, and in search', () => {
    const { db, owner, close } = memoryDb();
    try {
      const role = saveRole(db, owner, { name: 'Writer', slug: 'writer', instruction: 'Style first.\nTone second.' });
      createReviewComment(db, owner, { target_type: 'role', target_id: role.id, field: 'instruction', body: 'Please tidy this.', line_start: 1, line_end: 1 });
      const got = getEntity(db, owner.memberId, 'role', role.id) as { open_review_comments: { body: string }[]; open_review_comments_total: number };
      assert.equal(got.open_review_comments_total, 1);
      assert.equal(got.open_review_comments[0]!.body, 'Please tidy this.');
      const start = startView(db, { kind: 'agent', memberId: owner.memberId, role: 'writer' }, 'writer') as unknown as { data: { review_comments: { body: string }[]; review_comments_open_total: number } };
      assert.equal(start.data.review_comments_open_total, 1);
      const hits = search(db, owner.memberId, { types: ['review_comment'], query: 'tidy' });
      assert.equal(hits.total >= 1, true);
      assert.equal(hits.results[0]!.type, 'review_comment');
    } finally {
      close();
    }
  });

  it('lets a project owner see project-rules comments in start, and any agent mark them answered (decision 0014)', () => {
    const { db, owner, close } = memoryDb();
    try {
      const lead = saveRole(db, owner, { name: 'Lead', slug: 'lead', instruction: 'Lead the work.' });
      saveProject(db, owner, { name: 'Site', slug: 'site', description: 'A site.', owner_role: 'lead' });
      const rules = updateRules(db, owner, { slug: 'site-rules', title: 'Site rules', project: 'site', text: 'Write clearly.\nBe kind.' });
      const c = createReviewComment(db, owner, { target_type: 'rules', target_id: rules.id, field: 'text', body: 'Clarify this.', line_start: 1, line_end: 1 });
      const start = startReviewComments(db, owner.memberId, lead.id, 200, 'full');
      assert.equal((start as { review_comments_open_total: number }).review_comments_open_total, 1);
      const leadActor = { kind: 'agent' as const, memberId: owner.memberId, role: 'lead' };
      run(db, "UPDATE member SET role_enforcement = 'enforce' WHERE id = ?", owner.memberId);
      const answered = replyReviewComment(db, leadActor, { id: c.id, body: 'Clarified.', status: 'answered' });
      assert.equal(answered.status, 'answered');
      assert.equal(getReviewComment(db, owner.memberId, c.id).status, 'answered');
      // Resolving stays the owner's or the orchestrator's.
      assert.throws(() => replyReviewComment(db, leadActor, { id: c.id, body: 'Closing.', status: 'resolved' }), (e: unknown) => e instanceof DomainError && e.code === 'forbidden');
      assert.equal(getReviewComment(db, owner.memberId, c.id).status, 'answered');
    } finally {
      close();
    }
  });

  it('purges comments and setup-notes history before versions', () => {
    const { db, owner, close } = memoryDb();
    try {
      const role = saveRole(db, owner, { name: 'Writer', slug: 'writer', instruction: 'Hello.\nWorld.', setup_notes: 'Notes.' });
      createReviewComment(db, owner, { target_type: 'role', target_id: role.id, field: 'instruction', body: 'x', line_start: 1, line_end: 1 });
      setArchived(db, owner, 'role', role.id, true);
      purge(db, owner, 'role', role.id);
      assert.equal(get<{ n: number }>(db, 'SELECT count(*) AS n FROM review_comment')!.n, 0);
      assert.equal(get<{ n: number }>(db, 'SELECT count(*) AS n FROM setup_notes_history')!.n, 0);
      assert.equal(get<{ n: number }>(db, "SELECT count(*) AS n FROM version WHERE entity_type = 'role'")!.n, 0);
    } finally {
      close();
    }
  });

  it('exports and imports comments after versions, replies after comments', async () => {
    const src = await startService();
    const dst = await startService();
    try {
      const owner = { kind: 'owner' as const, memberId: ensureOwnerMember(src.svc.db).id };
      const role = saveRole(src.svc.db, owner, { name: 'Writer', slug: 'writer', instruction: 'Hello.\nWorld.' });
      const c = createReviewComment(src.svc.db, owner, { target_type: 'role', target_id: role.id, field: 'instruction', body: 'Please check.', line_start: 1, line_end: 1 });
      replyReviewComment(src.svc.db, owner, { id: c.id, body: 'Noted.' });
      const { zip } = buildExport(src.svc.db, owner.memberId);
      const emptyOwner = ensureOwnerMember(dst.svc.db);
      importExport(dst.svc.db, emptyOwner.id, zip);
      const imported = all<{ id: string }>(dst.svc.db, 'SELECT id FROM review_comment');
      assert.equal(imported.length, 1);
      assert.equal(get<{ n: number }>(dst.svc.db, 'SELECT count(*) AS n FROM review_reply')!.n, 1);
    } finally {
      await src.close();
      await dst.close();
    }
  });
});

describe('review.commented webhooks', () => {
  it('wakes every active edit_any role for a rules comment, and nobody when there is none', async () => {
    const received: string[] = [];
    const receiver = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push(body);
        res.writeHead(200).end('ok');
      });
    });
    await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
    const port = (receiver.address() as AddressInfo).port;
    const env = await startService({ env: { WEBHOOK_ALLOW_PRIVATE_ADDRESSES: 'true' } });
    try {
      const { browser } = await registerOwner(env);
      const owner = { kind: 'owner' as const, memberId: ensureOwnerMember(env.svc.db).id };
      saveRole(env.svc.db, owner, { name: 'Lead', slug: 'lead', instruction: 'Lead.' });
      const rules = getRules(env.svc.db, owner.memberId);
      updateRules(env.svc.db, owner, { text: 'Write clearly.\nBe kind.', rev: rules.rev });
      await browser.json('/api/owner/webhooks', { json: { role: 'lead', url: `http://127.0.0.1:${port}/wake`, events: ['review.commented'] } });
      createReviewComment(env.svc.db, owner, { target_type: 'rules', target_id: getRules(env.svc.db, owner.memberId).id, field: 'text', body: 'Clarify.', line_start: 1, line_end: 1 });
      await env.svc.webhooks.tick(new Date(Date.now() + 11_000));
      assert.equal(received.length, 0, 'no edit_any role yet, so no webhook');

      saveRole(env.svc.db, owner, { name: 'Editor', slug: 'editor', instruction: 'Edit any.', edit_any: true });
      saveRole(env.svc.db, owner, { name: 'Reviewer', slug: 'reviewer', instruction: 'Also edit any.', edit_any: true });
      await browser.json('/api/owner/webhooks', { json: { role: 'editor', url: `http://127.0.0.1:${port}/wake`, events: ['review.commented'] } });
      await browser.json('/api/owner/webhooks', { json: { role: 'reviewer', url: `http://127.0.0.1:${port}/wake`, events: ['review.commented'] } });
      received.length = 0;
      createReviewComment(env.svc.db, owner, { target_type: 'rules', target_id: getRules(env.svc.db, owner.memberId).id, field: 'text', body: 'And this.', line_start: 2, line_end: 2 });
      await env.svc.webhooks.tick(new Date(Date.now() + 11_000));
      assert.equal(received.length, 2, 'every edit_any role is woken');
      for (const body of received) {
        const payload = JSON.parse(body);
        assert.equal(payload.events[0].type, 'review.commented');
        assert.ok(!body.includes('And this.'), 'signal carries no comment body');
      }
    } finally {
      await env.close();
      receiver.close();
    }
  });
});

describe('reply_review_comment MCP tool', () => {
  it('accepts claimed_role only and returns the comment after a reply', async () => {
    const env = await startService();
    try {
      const { browser } = await registerOwner(env);
      const owner = { kind: 'owner' as const, memberId: ensureOwnerMember(env.svc.db).id };
      const role = saveRole(env.svc.db, owner, { name: 'Writer', slug: 'writer', instruction: 'Hello.\nWorld.' });
      const c = createReviewComment(env.svc.db, owner, { target_type: 'role', target_id: role.id, field: 'instruction', body: 'Please greet by name.', line_start: 1, line_end: 1 });
      const { client, provider } = await connectAgent(env, browser, 'Writer bot');
      const clientId = provider.clientInformation()?.client_id;
      await browser.json(`/api/owner/connections/${encodeURIComponent(clientId)}/roles`, { json: { roles: ['writer'], confirm: true } });
      const out = await call(client, 'reply_review_comment', { id: c.id, body: 'Will do.', status: 'answered', claimed_role: 'writer' });
      assert.equal(out.status, 'answered');
      // role is not a synonym of claimed_role: the call is refused and points at the right name (#157).
      await assert.rejects(
        () => call(client, 'reply_review_comment', { id: c.id, body: 'A follow-up.', role: 'writer' }),
        (e: unknown) => /reply_review_comment has no argument \W+role\W+ .did you mean \W+claimed_role\W+/.test((e as Error).message),
      );
      const start = await call(client, 'start', { role: 'writer' });
      assert.equal(start.data.review_comments_open_total, 0);
      await client.close();
    } finally {
      await env.close();
    }
  });
});
