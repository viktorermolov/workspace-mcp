import type { DatabaseSync } from 'node:sqlite';
import { repairReauthDuplicateConnections } from './repair-reauth-duplicates.ts';
import { repairEmptyActiveDuplicates } from './repair-empty-active-duplicates.ts';
import { backfillTaskShortNumbers } from './task-short-numbers.ts';
import { backfillAgentModel } from './orchestrator-backfill.ts';
import { backfillTaskAssignmentFacts } from './task-assignment-facts.ts';
import { backfillDeliveryTraces } from './delivery-trace-backfill.ts';

/**
 * Application schema migrations. Each entry runs once, in order, inside a transaction.
 * Never edit a released migration; add a new one.
 * `run`, if present, is a frozen function called after `sql` in the same transaction.
 * It may return log lines; the runner writes them only after the transaction commits.
 */
export type MigrationLog = { msg: string; fields: Record<string, unknown> };
export type Migration = {
  id: number;
  name: string;
  sql?: string;
  run?: (db: DatabaseSync) => MigrationLog[];
  /**
   * Rebuilds a table that other rows reference. Foreign keys cannot be toggled inside the
   * migration transaction, so the runner turns them off around it, checks them before commit,
   * and turns them on again. A thrown error still rolls the transaction back.
   */
  relaxForeignKeys?: boolean;
};

export const migrations: Migration[] = [
  {
    id: 1,
    name: 'initial',
    sql: `
CREATE TABLE member (
  id TEXT PRIMARY KEY,
  user_id TEXT UNIQUE,
  name TEXT NOT NULL,
  is_owner INTEGER NOT NULL DEFAULT 0,
  last_review_event_id INTEGER NOT NULL DEFAULT 0,
  last_visit_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE purge_guard (id INTEGER PRIMARY KEY);

CREATE TABLE version (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT NOT NULL REFERENCES member(id),
  entity_type TEXT NOT NULL CHECK (entity_type IN ('rules','role','project','document')),
  entity_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  body TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('owner','agent','system')),
  connection_id TEXT,
  connection_name TEXT,
  claimed_role TEXT,
  note TEXT,
  rollback_of INTEGER,
  created_at TEXT NOT NULL,
  UNIQUE (entity_type, entity_id, number)
);
CREATE TRIGGER version_immutable_update BEFORE UPDATE ON version
BEGIN SELECT RAISE(ABORT, 'versions are immutable'); END;
CREATE TRIGGER version_immutable_delete BEFORE DELETE ON version
WHEN NOT EXISTS (SELECT 1 FROM purge_guard)
BEGIN SELECT RAISE(ABORT, 'versions are immutable'); END;

CREATE TABLE rules (
  member_id TEXT PRIMARY KEY REFERENCES member(id),
  current_version INTEGER,
  rev INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE role (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES member(id),
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  area TEXT NOT NULL DEFAULT '',
  setup_notes TEXT NOT NULL DEFAULT '',
  current_version INTEGER,
  rev INTEGER NOT NULL DEFAULT 1,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (member_id, slug)
);

CREATE TABLE role_link (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES member(id),
  from_role_id TEXT NOT NULL REFERENCES role(id),
  to_role_id TEXT NOT NULL REFERENCES role(id),
  type TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (from_role_id, to_role_id, type)
);

CREATE TABLE project (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES member(id),
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  focus TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT '',
  repos TEXT NOT NULL DEFAULT '[]',
  current_version INTEGER,
  rev INTEGER NOT NULL DEFAULT 1,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (member_id, slug)
);

CREATE TABLE document (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES member(id),
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'note',
  scope_type TEXT NOT NULL CHECK (scope_type IN ('workspace','project','role')),
  scope_id TEXT,
  current_version INTEGER,
  rev INTEGER NOT NULL DEFAULT 1,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX document_scope ON document (member_id, scope_type, scope_id);

CREATE TABLE task (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES member(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('open','in_progress','blocked','in_review','done','cancelled')),
  role_id TEXT REFERENCES role(id),
  project_id TEXT REFERENCES project(id),
  parent_id TEXT REFERENCES task(id),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
  due_date TEXT,
  result TEXT NOT NULL DEFAULT '',
  blocking_reason TEXT NOT NULL DEFAULT '',
  claimed_by TEXT,
  claimed_role TEXT,
  created_by_kind TEXT NOT NULL,
  created_by_connection TEXT,
  created_by_role TEXT,
  rev INTEGER NOT NULL DEFAULT 1,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX task_role ON task (member_id, role_id, status);
CREATE INDEX task_project ON task (member_id, project_id, status);
CREATE INDEX task_parent ON task (parent_id);

CREATE TABLE task_dependency (
  task_id TEXT NOT NULL REFERENCES task(id),
  depends_on_id TEXT NOT NULL REFERENCES task(id),
  PRIMARY KEY (task_id, depends_on_id)
);

CREATE TABLE task_comment (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES member(id),
  task_id TEXT NOT NULL REFERENCES task(id),
  body TEXT NOT NULL,
  actor_kind TEXT NOT NULL,
  connection_id TEXT,
  connection_name TEXT,
  claimed_role TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX task_comment_task ON task_comment (task_id, created_at);

CREATE TABLE checkpoint (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES member(id),
  role_id TEXT NOT NULL REFERENCES role(id),
  project_id TEXT REFERENCES project(id),
  done TEXT NOT NULL,
  stopped_at TEXT NOT NULL,
  next TEXT NOT NULL,
  actor_kind TEXT NOT NULL,
  connection_id TEXT,
  connection_name TEXT,
  claimed_role TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX checkpoint_role ON checkpoint (member_id, role_id, created_at);

CREATE TABLE event (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT NOT NULL REFERENCES member(id),
  at TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('owner','agent','system')),
  connection_id TEXT,
  connection_name TEXT,
  claimed_role TEXT,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  action TEXT NOT NULL,
  summary TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX event_entity ON event (entity_type, entity_id, id);
CREATE TRIGGER event_immutable_update BEFORE UPDATE ON event
BEGIN SELECT RAISE(ABORT, 'the log is append-only'); END;
CREATE TRIGGER event_immutable_delete BEFORE DELETE ON event
BEGIN SELECT RAISE(ABORT, 'the log is append-only'); END;

CREATE TABLE idempotency (
  member_id TEXT NOT NULL,
  key TEXT NOT NULL,
  operation TEXT NOT NULL,
  response TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (member_id, key)
);

CREATE TABLE connection (
  client_id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES member(id),
  name TEXT NOT NULL,
  client_name TEXT,
  created_at TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  last_activity_at TEXT,
  revoked_at TEXT
);

CREATE TABLE start_cursor (
  connection_id TEXT NOT NULL,
  role_key TEXT NOT NULL,
  last_event_id INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (connection_id, role_key)
);

CREATE TABLE oauth_diag (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  client_id TEXT,
  step TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  status INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX oauth_diag_at ON oauth_diag (at);

CREATE TABLE setup_code (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  purpose TEXT NOT NULL CHECK (purpose IN ('setup','recovery')),
  code_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

CREATE VIRTUAL TABLE search_fts USING fts5 (
  entity_type UNINDEXED,
  entity_id UNINDEXED,
  member_id UNINDEXED,
  title,
  body,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE github_config (
  member_id TEXT PRIMARY KEY REFERENCES member(id),
  token_enc TEXT NOT NULL,
  login TEXT NOT NULL,
  connected_at TEXT NOT NULL,
  last_sync_at TEXT,
  last_sync_ok INTEGER,
  last_sync_message TEXT,
  last_sync_count INTEGER
);

CREATE TABLE github_repo (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT NOT NULL REFERENCES member(id),
  full_name TEXT NOT NULL,
  project_id TEXT REFERENCES project(id),
  created_at TEXT NOT NULL,
  last_synced_at TEXT,
  -- Set while a very large repository is synced over several runs: GitHub's update time to continue from.
  sync_cursor TEXT,
  UNIQUE (member_id, full_name)
);

CREATE TABLE github_issue (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES member(id),
  repo_id INTEGER NOT NULL REFERENCES github_repo(id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL,
  labels TEXT NOT NULL DEFAULT '[]',
  url TEXT NOT NULL,
  author TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT,
  role_id TEXT REFERENCES role(id),
  synced_at TEXT NOT NULL,
  UNIQUE (repo_id, number)
);

CREATE TABLE webhook (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES member(id),
  role_id TEXT NOT NULL REFERENCES role(id),
  url TEXT NOT NULL,
  auth_enc TEXT,
  signing_secret_enc TEXT NOT NULL,
  events TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE webhook_delivery (
  id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL REFERENCES webhook(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','delivered','failed')),
  events TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_status INTEGER,
  last_error TEXT,
  next_attempt_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  delivered_at TEXT
);
CREATE INDEX webhook_delivery_due ON webhook_delivery (status, next_attempt_at);
`,
  },
  {
    id: 2,
    name: 'routines',
    sql: `
CREATE TABLE routine (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES member(id),
  role_id TEXT NOT NULL REFERENCES role(id),
  name TEXT NOT NULL,
  schedule TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  status TEXT NOT NULL CHECK (status IN ('enabled','paused')),
  external_id TEXT,
  last_run_at TEXT,
  last_run_result TEXT NOT NULL DEFAULT '',
  rev INTEGER NOT NULL DEFAULT 1,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX routine_role ON routine (member_id, role_id, status);
`,
  },
  {
    id: 3,
    name: 'titled-rules-sets',
    sql: `
-- Version and event rows for rules used to be keyed by member_id. Rewriting entity_id
-- requires dropping the immutable-update triggers for the duration of this migration.
DROP TRIGGER IF EXISTS version_immutable_update;
DROP TRIGGER IF EXISTS event_immutable_update;

CREATE TABLE rules_new (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES member(id),
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  project_id TEXT REFERENCES project(id),
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  current_version INTEGER,
  rev INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (member_id, slug),
  CHECK (is_default = 0 OR project_id IS NULL)
);
CREATE UNIQUE INDEX rules_one_default ON rules_new (member_id) WHERE is_default = 1;

INSERT INTO rules_new (id, member_id, slug, title, project_id, is_default, current_version, rev, created_at, updated_at)
SELECT 'rul_' || lower(hex(randomblob(12))), member_id, 'working-rules', 'Working rules', NULL, 1, current_version, rev, updated_at, updated_at
FROM rules;

UPDATE version
SET entity_id = (SELECT id FROM rules_new WHERE rules_new.member_id = version.entity_id)
WHERE entity_type = 'rules';

UPDATE event
SET entity_id = (SELECT id FROM rules_new WHERE rules_new.member_id = event.entity_id)
WHERE entity_type = 'rules';

DROP TABLE rules;
ALTER TABLE rules_new RENAME TO rules;

CREATE TRIGGER version_immutable_update BEFORE UPDATE ON version
BEGIN SELECT RAISE(ABORT, 'versions are immutable'); END;
CREATE TRIGGER event_immutable_update BEFORE UPDATE ON event
BEGIN SELECT RAISE(ABORT, 'the log is append-only'); END;
`,
  },
  // After #59's `titled-rules-sets` (id 3) on master. Never reuse id 2 or 3.
  {
    id: 4,
    name: 'connection_roles',
    sql: `
ALTER TABLE connection ADD COLUMN roles_confirmed_at TEXT;
ALTER TABLE connection ADD COLUMN roles_suggested_at TEXT;
CREATE TABLE connection_role (
  client_id TEXT NOT NULL REFERENCES connection(client_id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES role(id) ON DELETE CASCADE,
  source TEXT NOT NULL DEFAULT 'owner' CHECK (source IN ('owner','suggested')),
  PRIMARY KEY (client_id, role_id)
);
CREATE INDEX connection_role_role ON connection_role (role_id);
ALTER TABLE role ADD COLUMN edit_any INTEGER NOT NULL DEFAULT 0;
ALTER TABLE member ADD COLUMN role_enforcement TEXT NOT NULL DEFAULT 'warn'
  CHECK (role_enforcement IN ('warn','enforce'));
ALTER TABLE project ADD COLUMN owner_role_id TEXT REFERENCES role(id);
`,
  },
  // After #61's `connection_roles` (id 4) on master.
  {
    id: 5,
    name: 'role_parent',
    sql: `
ALTER TABLE role ADD COLUMN parent_id TEXT REFERENCES role(id);
CREATE INDEX role_parent ON role (parent_id);
CREATE INDEX event_member_action ON event (member_id, action, id);
`,
  },
  {
    id: 6,
    name: 'review-comments',
    sql: `
CREATE TABLE setup_notes_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT NOT NULL REFERENCES member(id),
  role_id TEXT NOT NULL REFERENCES role(id),
  body TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('owner','agent','system')),
  connection_id TEXT,
  connection_name TEXT,
  claimed_role TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX setup_notes_history_role ON setup_notes_history (role_id, id);
CREATE TRIGGER setup_notes_history_immutable_update BEFORE UPDATE ON setup_notes_history
BEGIN SELECT RAISE(ABORT, 'setup notes history is immutable'); END;
CREATE TRIGGER setup_notes_history_immutable_delete BEFORE DELETE ON setup_notes_history
WHEN NOT EXISTS (SELECT 1 FROM purge_guard)
BEGIN SELECT RAISE(ABORT, 'setup notes history can only be deleted during a purge'); END;

CREATE TABLE review_comment (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES member(id),
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  field TEXT NOT NULL,
  body TEXT NOT NULL,
  version_id INTEGER REFERENCES version(id),
  line_start INTEGER,
  line_end INTEGER,
  quote TEXT NOT NULL DEFAULT '',
  quote_hash TEXT NOT NULL DEFAULT '',
  ctx_before TEXT NOT NULL DEFAULT '',
  ctx_after TEXT NOT NULL DEFAULT '',
  text_hash TEXT,
  setup_notes_id INTEGER REFERENCES setup_notes_history(id),
  anchor_version_id INTEGER REFERENCES version(id),
  anchor_line_start INTEGER,
  anchor_line_end INTEGER,
  anchor_state TEXT NOT NULL DEFAULT 'none' CHECK (anchor_state IN ('none','exact','moved','outdated')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','resolved')),
  rev INTEGER NOT NULL DEFAULT 1,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('owner','agent','system')),
  connection_id TEXT,
  connection_name TEXT,
  claimed_role TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX review_comment_target ON review_comment (member_id, target_type, target_id, field, status);
CREATE INDEX review_comment_status ON review_comment (member_id, status, created_at);
CREATE INDEX review_comment_version ON review_comment (version_id);
CREATE INDEX review_comment_anchor ON review_comment (anchor_version_id);

CREATE TABLE review_reply (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES member(id),
  comment_id TEXT NOT NULL REFERENCES review_comment(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('owner','agent','system')),
  connection_id TEXT,
  connection_name TEXT,
  claimed_role TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX review_reply_comment ON review_reply (comment_id, created_at, id);
`,
  },
  // After #61's `connection_roles` (id 4) on master. 5 (role_parent, #79) and
  // 6 (review-comments, #87) have landed; this entry stays as id 7 (do not renumber).
  {
    id: 7,
    name: 'github-issue-roles',
    sql: `
ALTER TABLE github_repo ADD COLUMN default_role_id TEXT REFERENCES role(id) ON DELETE SET NULL;
CREATE TABLE github_repo_assigner (
  repo_id INTEGER NOT NULL REFERENCES github_repo(id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES role(id) ON DELETE CASCADE,
  PRIMARY KEY (repo_id, role_id)
);
CREATE INDEX github_repo_assigner_role ON github_repo_assigner (role_id);
`,
  },
  // After #99's `github-issue-roles` (id 7). An agent is a named bot on one platform (connection)
  // with the roles it may take (decision 0006). Existing knowledge is carried over so the owner has
  // nothing to re-enter: one agent per active connection and active role that the connection is
  // listed for, or has already written as.
  {
    id: 8,
    name: 'agents',
    sql: `
CREATE TABLE agent (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES member(id),
  client_id TEXT REFERENCES connection(client_id) ON DELETE SET NULL,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (member_id, slug)
);
CREATE INDEX agent_client ON agent (client_id);
CREATE TABLE agent_role (
  agent_id TEXT NOT NULL REFERENCES agent(id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES role(id) ON DELETE CASCADE,
  PRIMARY KEY (agent_id, role_id)
);
CREATE INDEX agent_role_role ON agent_role (role_id);

CREATE TABLE agent_backfill AS
SELECT 'agt_' || lower(hex(randomblob(8))) AS id, c.member_id AS member_id, c.client_id AS client_id, r.id AS role_id, r.name AS name,
  CASE WHEN row_number() OVER (PARTITION BY c.member_id, r.slug ORDER BY c.created_at, c.client_id) = 1 THEN r.slug
       ELSE substr(r.slug, 1, 56) || '-' || row_number() OVER (PARTITION BY c.member_id, r.slug ORDER BY c.created_at, c.client_id) END AS slug
FROM connection c JOIN role r ON r.member_id = c.member_id AND r.archived_at IS NULL
WHERE c.revoked_at IS NULL AND c.roles_confirmed_at IS NOT NULL
  AND EXISTS (SELECT 1 FROM connection_role cr WHERE cr.client_id = c.client_id AND cr.role_id = r.id AND cr.source = 'owner');
INSERT OR IGNORE INTO agent (id, member_id, client_id, slug, name, rev, created_at, updated_at)
SELECT id, member_id, client_id, slug, name, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM agent_backfill;
INSERT INTO agent_role (agent_id, role_id)
SELECT b.id, b.role_id FROM agent_backfill b WHERE EXISTS (SELECT 1 FROM agent a WHERE a.id = b.id);
DROP TABLE agent_backfill;
`,
  },
  // Step 2 of decision 0006: a call may name its agent; the records keep it next to the role.
  {
    id: 9,
    name: 'agent-authorship',
    sql: `
ALTER TABLE event ADD COLUMN agent TEXT;
ALTER TABLE version ADD COLUMN agent TEXT;
ALTER TABLE task_comment ADD COLUMN agent TEXT;
ALTER TABLE checkpoint ADD COLUMN agent TEXT;
ALTER TABLE review_reply ADD COLUMN agent TEXT;
`,
  },
  // Step 3 of decision 0006: a task may be addressed to one agent besides its role.
  {
    id: 10,
    name: 'task-for-agent',
    sql: `
ALTER TABLE task ADD COLUMN agent_id TEXT REFERENCES agent(id) ON DELETE SET NULL;
ALTER TABLE task ADD COLUMN claimed_agent TEXT;
CREATE INDEX task_agent ON task (agent_id);
`,
  },
  // #148: a role the owner marks may address any task to an agent, without the right to edit any item.
  {
    id: 11,
    name: 'role-routes-tasks',
    sql: `
ALTER TABLE role ADD COLUMN routes_tasks INTEGER NOT NULL DEFAULT 0;
`,
  },
  // #154: migration 8 numbered agent slugs ("builder-2" for a second connection with the role builder) and
  // skipped an agent in silence when that slug was also the slug of another role's agent. Migration 8 is
  // released, so this one adds the agents it skipped. It touches only what migration 8 left: a connection
  // whose list was confirmed again later, or a workspace where the owner has already added, changed or
  // removed any agent, is left alone, because a missing agent there may be the owner's choice.
  {
    id: 12,
    name: 'agents-skipped-by-slug',
    sql: `
CREATE TABLE agent_backfill AS
SELECT 'agt_' || lower(hex(randomblob(8))) AS id, c.member_id AS member_id, c.client_id AS client_id, r.id AS role_id, r.name AS name, r.slug AS role_slug
FROM connection c JOIN role r ON r.member_id = c.member_id AND r.archived_at IS NULL
WHERE c.revoked_at IS NULL AND c.roles_confirmed_at IS NOT NULL
  AND c.roles_confirmed_at <= (SELECT applied_at FROM app_migration WHERE id = 8)
  AND EXISTS (SELECT 1 FROM connection_role cr WHERE cr.client_id = c.client_id AND cr.role_id = r.id AND cr.source = 'owner')
  AND NOT EXISTS (SELECT 1 FROM agent a JOIN agent_role ar ON ar.agent_id = a.id WHERE a.client_id = c.client_id AND ar.role_id = r.id)
  AND NOT EXISTS (SELECT 1 FROM event e WHERE e.member_id = c.member_id AND e.entity_type = 'agent');
INSERT OR IGNORE INTO agent (id, member_id, client_id, slug, name, rev, created_at, updated_at)
SELECT id, member_id, client_id, substr(role_slug, 1, 50) || '-' || substr(id, 5, 6), name, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM agent_backfill;
INSERT INTO agent_role (agent_id, role_id)
SELECT b.id, b.role_id FROM agent_backfill b WHERE EXISTS (SELECT 1 FROM agent a WHERE a.id = b.id);
DROP TABLE agent_backfill;
`,
  },
  // #164: the owner can mark a platform as running one agent; calls that name no agent then count as that agent.
  {
    id: 13,
    name: 'connection-sole-agent',
    sql: `
ALTER TABLE connection ADD COLUMN sole_agent INTEGER NOT NULL DEFAULT 0;
`,
  },
  // After 0.5.0's `connection-sole-agent` (id 13). Repairs a re-auth duplicate: the later empty
  // platform's OAuth client is bound onto the earlier configured platform, and the empty row is
  // archived. See docs/decisions/0007-reauth-same-client.md. Never bump approved_at.
  {
    id: 14,
    name: 'repair-reauth-duplicate-connections',
    sql: `
ALTER TABLE connection ADD COLUMN current_client_id TEXT;
ALTER TABLE connection ADD COLUMN merged_into_client_id TEXT REFERENCES connection(client_id);
UPDATE connection SET current_client_id = client_id WHERE current_client_id IS NULL;
CREATE UNIQUE INDEX connection_current_client_id ON connection(current_client_id) WHERE current_client_id IS NOT NULL;
CREATE TRIGGER connection_current_client_default AFTER INSERT ON connection
WHEN NEW.current_client_id IS NULL
BEGIN
  UPDATE connection SET current_client_id = NEW.client_id WHERE rowid = NEW.rowid;
END;
CREATE TABLE connection_transfer (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT NOT NULL REFERENCES member(id),
  platform_client_id TEXT NOT NULL,
  from_client_id TEXT NOT NULL,
  to_client_id TEXT NOT NULL,
  previous_approved_at TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('reauth','migration')),
  archived_client_id TEXT,
  rolled_back_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX connection_transfer_platform ON connection_transfer (platform_client_id, id);
`,
    run: (db) => repairReauthDuplicateConnections(db),
  },
  // After 0.6.0's `repair-reauth-duplicate-connections` (id 14). Archives an empty
  // same-type duplicate that migration 14 left in place because the original was
  // still in use (`original_still_active`), when the pair is unique and the
  // duplicate has no agents, no roles, and no journal besides its own approval.
  // The original platform and its tokens are not changed. See
  // docs/decisions/0009-reauth-configured-candidates.md. No binding table is added;
  // the original's accepted client is unchanged. An unused consent is not
  // configuration and is revoked so the archived client cannot obtain a token.
  // The owner can undo the archive.
  {
    id: 15,
    name: 'repair-empty-active-duplicates',
    run: (db) => repairEmptyActiveDuplicates(db),
  },
  // After 0.6.1's `repair-empty-active-duplicates` (id 15). Holds a re-auth bind
  // approved on the consent screen until the incoming client completes the
  // authorization-code exchange, so a consent that never reaches /token does not
  // drop the previous client's grants. Idempotent: CREATE TABLE IF NOT EXISTS.
  {
    id: 16,
    name: 'pending-client-bind',
    sql: `
CREATE TABLE IF NOT EXISTS connection_pending_bind (
  platform_client_id TEXT PRIMARY KEY,
  incoming_client_id TEXT NOT NULL,
  member_id TEXT NOT NULL REFERENCES member(id),
  auto INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS connection_pending_bind_incoming
  ON connection_pending_bind (incoming_client_id);
`,
  },
  // #206: an agent can be archived and restored over MCP; permanent delete stays owner-only.
  {
    id: 17,
    name: 'agent-archived-at',
    sql: `
ALTER TABLE agent ADD COLUMN archived_at TEXT;
`,
  },
  {
    id: 18,
    name: 'audit-retention-cursor',
    sql: `
ALTER TABLE member ADD COLUMN event_pruned_through INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    id: 19,
    name: 'agent-slug-history',
    sql: `
CREATE TABLE agent_slug_history (
  member_id TEXT NOT NULL REFERENCES member(id),
  slug TEXT NOT NULL,
  PRIMARY KEY (member_id, slug)
) WITHOUT ROWID;

INSERT INTO agent_slug_history (member_id, slug)
SELECT member_id, agent FROM event WHERE agent IS NOT NULL
UNION
SELECT member_id, agent FROM checkpoint WHERE agent IS NOT NULL;

-- Also covers portable v1 imports that predate the explicit history table.
CREATE TRIGGER agent_slug_history_from_event AFTER INSERT ON event WHEN NEW.agent IS NOT NULL
BEGIN
  INSERT OR IGNORE INTO agent_slug_history (member_id, slug) VALUES (NEW.member_id, NEW.agent);
END;

CREATE TRIGGER agent_slug_history_from_checkpoint AFTER INSERT ON checkpoint WHEN NEW.agent IS NOT NULL
BEGIN
  INSERT OR IGNORE INTO agent_slug_history (member_id, slug) VALUES (NEW.member_id, NEW.agent);
END;
`,
  },
  {
    id: 20,
    name: 'task-notice-facts',
    sql: `
ALTER TABLE task ADD COLUMN creator_agent TEXT;
ALTER TABLE task ADD COLUMN creator_event_seen INTEGER NOT NULL DEFAULT 0 CHECK (creator_event_seen IN (0,1));
ALTER TABLE task ADD COLUMN closure_notice_recorded INTEGER NOT NULL DEFAULT 0 CHECK (closure_notice_recorded IN (0,1));

WITH first_creation AS (
  SELECT e.entity_id AS task_id, min(e.id) AS id FROM event e
  JOIN task t ON t.id = e.entity_id AND t.member_id = e.member_id
  WHERE e.entity_type = 'task' AND e.action = 'task.created' GROUP BY e.entity_id
)
UPDATE task SET creator_event_seen = 1,
  creator_agent = (SELECT e.agent FROM first_creation c JOIN event e ON e.id = c.id WHERE c.task_id = task.id)
WHERE id IN (SELECT task_id FROM first_creation);

UPDATE task SET closure_notice_recorded = 1 WHERE id IN (
  SELECT e.entity_id FROM event e JOIN task t ON t.id = e.entity_id AND t.member_id = e.member_id
  WHERE e.entity_type = 'task' AND e.action = 'task.closed'
);

-- The first creation may have no agent; a later event may not fill in a different identity.
-- These triggers also rebuild the facts when importing an older portable workspace.
CREATE TRIGGER task_creator_fact_from_event AFTER INSERT ON event
WHEN NEW.entity_type = 'task' AND NEW.action = 'task.created'
BEGIN
  UPDATE task SET creator_agent = NEW.agent, creator_event_seen = 1
    WHERE id = NEW.entity_id AND member_id = NEW.member_id AND creator_event_seen = 0;
END;

CREATE TRIGGER task_closure_fact_from_event AFTER INSERT ON event
WHEN NEW.entity_type = 'task' AND NEW.action = 'task.closed'
BEGIN
  UPDATE task SET closure_notice_recorded = 1
    WHERE id = NEW.entity_id AND member_id = NEW.member_id AND closure_notice_recorded = 0;
END;
`,
  },
  {
    id: 21,
    name: 'connection-activity-facts',
    sql: `
CREATE TABLE connection_activity_fact (
  member_id TEXT NOT NULL REFERENCES member(id),
  kind TEXT NOT NULL CHECK (kind IN ('platform', 'agent_id', 'agent_slug')),
  ref TEXT NOT NULL,
  PRIMARY KEY (member_id, kind, ref)
) WITHOUT ROWID;

INSERT INTO connection_activity_fact (member_id, kind, ref)
SELECT member_id, 'platform', connection_id FROM event WHERE action <> 'connection.approved' AND connection_id IS NOT NULL
UNION
SELECT member_id, 'platform', entity_id FROM event WHERE action <> 'connection.approved' AND entity_type = 'connection' AND entity_id IS NOT NULL
UNION
SELECT member_id, 'agent_id', entity_id FROM event WHERE action <> 'connection.approved' AND entity_type = 'agent' AND entity_id IS NOT NULL
UNION
SELECT member_id, 'agent_slug', agent FROM event WHERE action <> 'connection.approved' AND agent IS NOT NULL AND trim(agent) <> '';

CREATE TRIGGER connection_activity_fact_from_event AFTER INSERT ON event
WHEN NEW.action <> 'connection.approved'
BEGIN
  INSERT INTO connection_activity_fact (member_id, kind, ref)
    SELECT NEW.member_id, 'platform', NEW.connection_id WHERE NEW.connection_id IS NOT NULL
    UNION
    SELECT NEW.member_id, 'platform', NEW.entity_id WHERE NEW.entity_type = 'connection' AND NEW.entity_id IS NOT NULL
    UNION
    SELECT NEW.member_id, 'agent_id', NEW.entity_id WHERE NEW.entity_type = 'agent' AND NEW.entity_id IS NOT NULL
    UNION
    SELECT NEW.member_id, 'agent_slug', NEW.agent WHERE NEW.agent IS NOT NULL AND trim(NEW.agent) <> ''
    ON CONFLICT (member_id, kind, ref) DO NOTHING;
END;
`,
  },
  // #48: optional owner-defined role bindings. Keep these separate to avoid
  // circular import dependencies between roles, projects and agents.
  {
    id: 22,
    name: 'role-bindings',
    sql: `
CREATE TABLE role_binding (
  role_id TEXT PRIMARY KEY REFERENCES role(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES project(id),
  agent_id TEXT REFERENCES agent(id),
  CHECK (project_id IS NOT NULL OR agent_id IS NOT NULL)
);
CREATE INDEX role_binding_project ON role_binding (project_id);
CREATE INDEX role_binding_agent ON role_binding (agent_id);
`,
  },
  {
    // 22 is used by the role-binding migration in #255.
    id: 23,
    name: 'connection-role-observation-facts',
    sql: `
CREATE TABLE connection_role_observation (
  client_id TEXT NOT NULL REFERENCES connection(client_id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES role(id) ON DELETE CASCADE,
  PRIMARY KEY (client_id, role_id)
) WITHOUT ROWID;
CREATE INDEX connection_role_observation_by_role ON connection_role_observation (role_id);

WITH observed AS (
  ${['event', 'version', 'task_comment', 'checkpoint'].map((table) =>
    `SELECT member_id, connection_id, claimed_role FROM ${table} WHERE connection_id IS NOT NULL AND claimed_role IS NOT NULL`
  ).join(' UNION ALL ')}
)
INSERT OR IGNORE INTO connection_role_observation (client_id, role_id)
SELECT c.client_id, r.id FROM observed o
JOIN connection c ON c.client_id = o.connection_id AND c.member_id = o.member_id
JOIN role r ON r.member_id = o.member_id AND (r.id = o.claimed_role OR r.slug = o.claimed_role);

${['event', 'version', 'task_comment', 'checkpoint'].map((table) => `
CREATE TRIGGER connection_role_observation_from_${table} AFTER INSERT ON ${table}
WHEN NEW.claimed_role IS NOT NULL AND NEW.connection_id IS NOT NULL
BEGIN
  INSERT OR IGNORE INTO connection_role_observation (client_id, role_id)
  SELECT c.client_id, r.id FROM connection c
  JOIN role r ON r.member_id = NEW.member_id AND (r.id = NEW.claimed_role OR r.slug = NEW.claimed_role)
  WHERE c.client_id = NEW.connection_id AND c.member_id = NEW.member_id;
END;
`).join('')}
`,
  },
  {
    id: 24,
    name: 'closed-task-inbox-notices',
    sql: `
CREATE TABLE closed_task_inbox_notice (
  member_id TEXT NOT NULL REFERENCES member(id),
  id INTEGER NOT NULL,
  entity_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('task.closed','task.commented')),
  at TEXT NOT NULL,
  actor_kind TEXT NOT NULL,
  connection_id TEXT,
  connection_name TEXT,
  claimed_role TEXT,
  agent TEXT,
  data TEXT NOT NULL,
  PRIMARY KEY (member_id, id)
) WITHOUT ROWID;

-- Equivalent to the existing 500-notice scan at start. No task or comment body is copied.
WITH ranked AS (
  SELECT *, row_number() OVER (PARTITION BY member_id ORDER BY id DESC) AS recent
  FROM event
  WHERE entity_type = 'task' AND entity_id IS NOT NULL AND json_valid(data)
    AND (action = 'task.closed' OR (action = 'task.commented' AND json_extract(data, '$.on_closed_task') = 1))
)
INSERT INTO closed_task_inbox_notice
  (member_id, id, entity_id, action, at, actor_kind, connection_id, connection_name, claimed_role, agent, data)
SELECT member_id, id, entity_id, action, at, actor_kind, connection_id, connection_name, claimed_role, agent,
  json_object('status', json_extract(data, '$.status'), 'comment_id', json_extract(data, '$.comment_id'),
              'creator', json_extract(data, '$.creator'), 'assignee', json_extract(data, '$.assignee'))
FROM ranked WHERE recent <= 500;

-- Portable legacy event import also rebuilds the projection with its rebased event IDs.
CREATE TRIGGER closed_task_inbox_from_event AFTER INSERT ON event
WHEN NEW.entity_type = 'task' AND NEW.entity_id IS NOT NULL AND json_valid(NEW.data)
  AND (NEW.action = 'task.closed' OR (NEW.action = 'task.commented' AND json_extract(NEW.data, '$.on_closed_task') = 1))
BEGIN
  INSERT INTO closed_task_inbox_notice
    (member_id, id, entity_id, action, at, actor_kind, connection_id, connection_name, claimed_role, agent, data)
  VALUES (NEW.member_id, NEW.id, NEW.entity_id, NEW.action, NEW.at, NEW.actor_kind, NEW.connection_id, NEW.connection_name, NEW.claimed_role, NEW.agent,
    json_object('status', json_extract(NEW.data, '$.status'), 'comment_id', json_extract(NEW.data, '$.comment_id'),
                'creator', json_extract(NEW.data, '$.creator'), 'assignee', json_extract(NEW.data, '$.assignee')));

  DELETE FROM closed_task_inbox_notice
  WHERE member_id = NEW.member_id AND id < (
    SELECT id FROM closed_task_inbox_notice WHERE member_id = NEW.member_id ORDER BY id DESC LIMIT 1 OFFSET 499
  );
END;
`,
  },
  {
    id: 25,
    name: 'task-github-issue-link',
    sql: `
ALTER TABLE task ADD COLUMN github_issue_repo TEXT;
ALTER TABLE task ADD COLUMN github_issue_number INTEGER;
ALTER TABLE task ADD COLUMN github_issue_url TEXT;
`,
  },
  {
    id: 26,
    name: 'task-versions',
    relaxForeignKeys: true,
    sql: `
CREATE TABLE version_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT NOT NULL REFERENCES member(id),
  entity_type TEXT NOT NULL CHECK (entity_type IN ('rules','role','project','document','task')),
  entity_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  body TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('owner','agent','system')),
  connection_id TEXT,
  connection_name TEXT,
  claimed_role TEXT,
  note TEXT,
  rollback_of INTEGER,
  created_at TEXT NOT NULL,
  agent TEXT,
  UNIQUE (entity_type, entity_id, number)
);
INSERT INTO version_new (
  id, member_id, entity_type, entity_id, number, body, actor_kind, connection_id, connection_name,
  claimed_role, note, rollback_of, created_at, agent
)
SELECT
  id, member_id, entity_type, entity_id, number, body, actor_kind, connection_id, connection_name,
  claimed_role, note, rollback_of, created_at, agent
FROM version;
DROP TABLE version;
ALTER TABLE version_new RENAME TO version;
CREATE TRIGGER version_immutable_update BEFORE UPDATE ON version
BEGIN SELECT RAISE(ABORT, 'versions are immutable'); END;
CREATE TRIGGER version_immutable_delete BEFORE DELETE ON version
WHEN NOT EXISTS (SELECT 1 FROM purge_guard)
BEGIN SELECT RAISE(ABORT, 'versions are immutable'); END;

CREATE TRIGGER connection_role_observation_from_version AFTER INSERT ON version
WHEN NEW.claimed_role IS NOT NULL AND NEW.connection_id IS NOT NULL
BEGIN
  INSERT OR IGNORE INTO connection_role_observation (client_id, role_id)
  SELECT c.client_id, r.id FROM connection c
  JOIN role r ON r.member_id = NEW.member_id AND (r.id = NEW.claimed_role OR r.slug = NEW.claimed_role)
  WHERE c.client_id = NEW.connection_id AND c.member_id = NEW.member_id;
END;

ALTER TABLE task ADD COLUMN current_version INTEGER;
`,
  },
  {
    id: 27,
    name: 'task-short-number-reviewer-owner',
    run(db) {
      db.exec(`
ALTER TABLE project ADD COLUMN key TEXT;
ALTER TABLE project ADD COLUMN task_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE task ADD COLUMN number INTEGER;
ALTER TABLE task ADD COLUMN reviewer_role_id TEXT REFERENCES role(id);
ALTER TABLE task ADD COLUMN for_owner INTEGER NOT NULL DEFAULT 0 CHECK (for_owner IN (0, 1));
CREATE UNIQUE INDEX IF NOT EXISTS project_member_key ON project (member_id, key) WHERE key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS task_project_number ON task (project_id, number) WHERE project_id IS NOT NULL AND number IS NOT NULL;
`);
      backfillTaskShortNumbers(db);
      return [];
    },
  },
  {
    id: 28,
    name: 'routine-run-fields',
    sql: `
ALTER TABLE routine ADD COLUMN last_run_status TEXT CHECK (last_run_status IS NULL OR last_run_status IN ('ok','failed'));
ALTER TABLE routine ADD COLUMN next_run_at TEXT;
ALTER TABLE routine ADD COLUMN project_id TEXT REFERENCES project(id);
ALTER TABLE routine ADD COLUMN agent_id TEXT REFERENCES agent(id);
ALTER TABLE routine ADD COLUMN timeout_seconds INTEGER CHECK (timeout_seconds IS NULL OR timeout_seconds > 0);
ALTER TABLE routine ADD COLUMN retries INTEGER CHECK (retries IS NULL OR retries >= 0);
CREATE INDEX routine_last_run_status ON routine (member_id, last_run_status) WHERE archived_at IS NULL AND last_run_status IS NOT NULL;
CREATE INDEX routine_next_run ON routine (member_id, next_run_at) WHERE archived_at IS NULL AND next_run_at IS NOT NULL;

CREATE TABLE routine_run (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES member(id),
  routine_id TEXT NOT NULL REFERENCES routine(id),
  ran_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ok','failed')),
  log TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX routine_run_routine ON routine_run (routine_id, ran_at DESC, id DESC);
`,
  },
  // #295: concurrent-task capacity so agent load % and busy status can be derived.
  {
    id: 29,
    name: 'agent-capacity',
    sql: `
ALTER TABLE agent ADD COLUMN capacity INTEGER NOT NULL DEFAULT 3 CHECK (capacity >= 1 AND capacity <= 1000);
`,
  },
  // #439: the orchestrator may write review comments; the comment keeps its agent, like replies do.
  {
    id: 30,
    name: 'review-comment-agent',
    sql: `
ALTER TABLE review_comment ADD COLUMN agent TEXT;
`,
  },
  // #455: named Google Drive file links (JSON list of { title, url }); the files themselves are never stored.
  {
    id: 31,
    name: 'file-links',
    sql: `
ALTER TABLE task ADD COLUMN files TEXT NOT NULL DEFAULT '[]';
ALTER TABLE document ADD COLUMN files TEXT NOT NULL DEFAULT '[]';
ALTER TABLE task_comment ADD COLUMN files TEXT NOT NULL DEFAULT '[]';
`,
  },
  // #446: when the owner last marked a task's conversation as read (Inbox "Needs you").
  {
    id: 32,
    name: 'task-owner-read',
    sql: `
ALTER TABLE task ADD COLUMN owner_read_at TEXT;
`,
  },
  // #446: the read mark is the last comment the owner saw, not a time, so a comment that arrives while
  // the page is open stays unread. The index finds a task's latest owner and agent comments.
  {
    id: 33,
    name: 'task-owner-read-comment',
    sql: `
ALTER TABLE task ADD COLUMN owner_read_comment_id TEXT;
CREATE INDEX task_comment_task_actor ON task_comment (task_id, actor_kind);
`,
  },
  // #464: a webhook targets either a role or one agent. role_id becomes nullable, so the table is
  // rebuilt; webhook_delivery references it, hence relaxForeignKeys. Existing rows keep their role.
  {
    id: 34,
    name: 'webhook-agent-target',
    relaxForeignKeys: true,
    sql: `
CREATE TABLE webhook_new (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES member(id),
  role_id TEXT REFERENCES role(id),
  agent_id TEXT REFERENCES agent(id),
  url TEXT NOT NULL,
  auth_enc TEXT,
  signing_secret_enc TEXT NOT NULL,
  events TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((role_id IS NULL) <> (agent_id IS NULL))
);
INSERT INTO webhook_new (id, member_id, role_id, agent_id, url, auth_enc, signing_secret_enc, events, enabled, created_at, updated_at)
SELECT id, member_id, role_id, NULL, url, auth_enc, signing_secret_enc, events, enabled, created_at, updated_at FROM webhook;
DROP TABLE webhook;
ALTER TABLE webhook_new RENAME TO webhook;
CREATE INDEX webhook_role ON webhook (role_id);
CREATE INDEX webhook_agent ON webhook (agent_id);
`,
  },
  // #475 (part of #441): a project's stage, its live and next version, and when and by whom the stage
  // was last set. stage_updated_by is 'owner', 'system', 'agent:<slug>' or 'connection:<client_id>'.
  {
    id: 35,
    name: 'project-stage',
    sql: `
ALTER TABLE project ADD COLUMN stage TEXT
  CHECK (stage IS NULL OR stage IN ('idea','in_development','on_staging','released','paused'));
ALTER TABLE project ADD COLUMN live_version TEXT;
ALTER TABLE project ADD COLUMN next_version TEXT;
ALTER TABLE project ADD COLUMN stage_updated_at TEXT;
ALTER TABLE project ADD COLUMN stage_updated_by TEXT;
`,
  },
  // #443: when an agent last saved (synced) a document, and which agent, so the dashboard can show a stale
  // copy. synced_by is 'agent:<slug>', 'connection:<client_id>' or 'agent'. Existing documents take the
  // time and author of their latest create or update by an agent that the log still holds; documents only
  // the owner wrote stay null (never synced by an agent).
  {
    id: 36,
    name: 'document-sync',
    sql: `
ALTER TABLE document ADD COLUMN synced_at TEXT;
ALTER TABLE document ADD COLUMN synced_by TEXT;
UPDATE document SET
  synced_at = (SELECT e.at FROM event e
    WHERE e.member_id = document.member_id AND e.entity_type = 'document' AND e.entity_id = document.id
      AND e.actor_kind = 'agent' AND e.action IN ('document.created', 'document.updated')
    ORDER BY e.id DESC LIMIT 1),
  synced_by = (SELECT CASE WHEN e.agent IS NOT NULL THEN 'agent:' || e.agent
      WHEN e.connection_id IS NOT NULL THEN 'connection:' || e.connection_id ELSE 'agent' END
    FROM event e
    WHERE e.member_id = document.member_id AND e.entity_type = 'document' AND e.entity_id = document.id
      AND e.actor_kind = 'agent' AND e.action IN ('document.created', 'document.updated')
    ORDER BY e.id DESC LIMIT 1);
`,
  },
  // #442: a project marker that separates the owner's personal matters from work in the dashboard. Every
  // existing project is a work project. The marker does not limit what agents read over MCP.
  {
    id: 37,
    name: 'project-kind',
    sql: `
ALTER TABLE project ADD COLUMN kind TEXT NOT NULL DEFAULT 'work' CHECK (kind IN ('work','personal'));
`,
  },
  // #456: a platform's role list follows the roles of its active agents. A role on a confirmed list that no
  // active agent on the platform holds yet keeps working as a legacy grant until an agent takes it or the
  // owner removes it, so an upgrade stops nothing. Agent-held roles are not listed here: they are derived.
  {
    id: 38,
    name: 'platform-roles-derived',
    sql: `
CREATE TABLE platform_role_legacy (
  client_id TEXT NOT NULL REFERENCES connection(client_id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES role(id) ON DELETE CASCADE,
  PRIMARY KEY (client_id, role_id)
);
CREATE INDEX platform_role_legacy_role ON platform_role_legacy (role_id);
INSERT INTO platform_role_legacy (client_id, role_id)
SELECT cr.client_id, cr.role_id FROM connection_role cr
JOIN connection c ON c.client_id = cr.client_id AND c.roles_confirmed_at IS NOT NULL
WHERE NOT EXISTS (
  SELECT 1 FROM agent a JOIN agent_role ar ON ar.agent_id = a.id
  WHERE a.client_id = cr.client_id AND a.archived_at IS NULL AND ar.role_id = cr.role_id
);
`,
  },
  // #457: while role checks are in warn mode an agent's short name can change. The log and the versions are
  // append-only and keep the old short name, so the agent keeps it as an alias: it still finds that history,
  // it is not given to another agent, and it still names the agent in a call.
  {
    id: 39,
    name: 'agent-slug-alias',
    sql: `
CREATE TABLE agent_slug_alias (
  member_id TEXT NOT NULL REFERENCES member(id),
  slug TEXT NOT NULL,
  agent_id TEXT NOT NULL REFERENCES agent(id) ON DELETE CASCADE,
  renamed_at TEXT NOT NULL,
  PRIMARY KEY (member_id, slug)
) WITHOUT ROWID;
CREATE INDEX agent_slug_alias_agent ON agent_slug_alias (agent_id);
`,
  },
  // #473: when a task last became blocked, so "longest blocked first" in the Inbox does not move when a blocked
  // task is merely edited. Existing blocked tasks take the time of the latest event that blocked them, else
  // their last change.
  {
    id: 40,
    name: 'task-blocked-at',
    sql: `
ALTER TABLE task ADD COLUMN blocked_at TEXT;
UPDATE task SET blocked_at = coalesce(
  (SELECT e.at FROM event e
    WHERE e.entity_type = 'task' AND e.entity_id = task.id
      AND ((e.action = 'task.created' AND task.status = 'blocked') OR json_extract(e.data, '$.changes.status.to') = 'blocked')
    ORDER BY e.id DESC LIMIT 1),
  updated_at) WHERE status = 'blocked';
`,
  },
  // A routine's prompt, versioned like a document body (#535): the version table now accepts routines (the table is
  // rebuilt as in migration 26; every row is copied) and a routine points at its current version. A rules set can be
  // archived (#535). Existing routines start with no prompt and no version.
  {
    id: 41,
    name: 'routine-prompt-versions-rules-archive',
    relaxForeignKeys: true,
    sql: `
CREATE TABLE version_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT NOT NULL REFERENCES member(id),
  entity_type TEXT NOT NULL CHECK (entity_type IN ('rules','role','project','document','task','routine')),
  entity_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  body TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('owner','agent','system')),
  connection_id TEXT,
  connection_name TEXT,
  claimed_role TEXT,
  note TEXT,
  rollback_of INTEGER,
  created_at TEXT NOT NULL,
  agent TEXT,
  UNIQUE (entity_type, entity_id, number)
);
INSERT INTO version_new (
  id, member_id, entity_type, entity_id, number, body, actor_kind, connection_id, connection_name,
  claimed_role, note, rollback_of, created_at, agent
)
SELECT
  id, member_id, entity_type, entity_id, number, body, actor_kind, connection_id, connection_name,
  claimed_role, note, rollback_of, created_at, agent
FROM version;
DROP TABLE version;
ALTER TABLE version_new RENAME TO version;
CREATE TRIGGER version_immutable_update BEFORE UPDATE ON version
BEGIN SELECT RAISE(ABORT, 'versions are immutable'); END;
CREATE TRIGGER version_immutable_delete BEFORE DELETE ON version
WHEN NOT EXISTS (SELECT 1 FROM purge_guard)
BEGIN SELECT RAISE(ABORT, 'versions are immutable'); END;

CREATE TRIGGER connection_role_observation_from_version AFTER INSERT ON version
WHEN NEW.claimed_role IS NOT NULL AND NEW.connection_id IS NOT NULL
BEGIN
  INSERT OR IGNORE INTO connection_role_observation (client_id, role_id)
  SELECT c.client_id, r.id FROM connection c
  JOIN role r ON r.member_id = NEW.member_id AND (r.id = NEW.claimed_role OR r.slug = NEW.claimed_role)
  WHERE c.client_id = NEW.connection_id AND c.member_id = NEW.member_id;
END;

ALTER TABLE routine ADD COLUMN current_version INTEGER;
ALTER TABLE rules ADD COLUMN archived_at TEXT;
`,
  },
  // #544: MCP Events subscriptions (extension io.modelcontextprotocol/events, webhook delivery). A subscription is a
  // webhook row (target: one agent, events: its one event name) plus this row, which holds what the extension adds:
  // the derived subscription id, the principal (the connection), the arguments, the granted lifetime, whether the
  // receiver proved control of its address, and the previous secret while a rotated one is still dual-signed.
  {
    id: 42,
    name: 'mcp-events-subscriptions',
    sql: `
CREATE TABLE event_subscription (
  webhook_id TEXT PRIMARY KEY REFERENCES webhook(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES member(id),
  connection_id TEXT NOT NULL,
  sub_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  arguments TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  verified_at TEXT,
  prev_secret_enc TEXT,
  prev_secret_until TEXT,
  created_at TEXT NOT NULL,
  refreshed_at TEXT NOT NULL
);
CREATE INDEX event_subscription_connection ON event_subscription (connection_id, member_id);

-- Who reads events by poll or push (#544), for the dashboard: one row per platform, agent, event and mode.
CREATE TABLE event_reader (
  member_id TEXT NOT NULL REFERENCES member(id),
  connection_id TEXT NOT NULL,
  agent_id TEXT NOT NULL REFERENCES agent(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('poll','push')),
  first_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 1,
  events_sent INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (connection_id, agent_id, name, mode)
);
`,
  },
  // #555: when the live or next version of a project was last set, and by whom (same forms as stage_updated_by),
  // so the dashboard can show the date and author of a version and flag one that has not been touched for a
  // while. Existing projects stay NULL: nothing in the stored data says when their version was set.
  {
    id: 43,
    name: 'project-version-updated',
    sql: `
ALTER TABLE project ADD COLUMN version_updated_at TEXT;
ALTER TABLE project ADD COLUMN version_updated_by TEXT;
`,
  },
  // The agent-and-work-type model: a role is a type of work, any agent may get a task of any type, and one
  // agent the owner ticks is the orchestrator. Agents get a description of what they do; the server records
  // its own facts about each task (signal delivered or not, seen) and when each agent last called; documents
  // count their reads; the owner sets when an open task counts as stalled. Additive only: nothing is dropped,
  // so a rollback to the previous version is a restore of the pre-migration backup.
  {
    id: 44,
    name: 'agent-work-type-model',
    sql: `
ALTER TABLE agent ADD COLUMN orchestrator INTEGER NOT NULL DEFAULT 0 CHECK (orchestrator IN (0, 1));
ALTER TABLE agent ADD COLUMN description TEXT NOT NULL DEFAULT '';
ALTER TABLE agent ADD COLUMN last_contact_at TEXT;
CREATE UNIQUE INDEX agent_one_orchestrator ON agent (member_id) WHERE orchestrator = 1;

ALTER TABLE document ADD COLUMN read_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE document ADD COLUMN last_read_at TEXT;

ALTER TABLE member ADD COLUMN stale_unclaimed_hours INTEGER NOT NULL DEFAULT 4 CHECK (stale_unclaimed_hours BETWEEN 1 AND 720);
ALTER TABLE member ADD COLUMN stale_untouched_days INTEGER NOT NULL DEFAULT 3 CHECK (stale_untouched_days BETWEEN 1 AND 90);

-- What the server saw happen to a task's signal, per agent ('' = a role webhook) and channel. Telemetry, not
-- the audit log: one row per (task, agent, kind, channel), counted and timestamped.
CREATE TABLE task_trace (
  task_id TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('delivered','failed','seen')),
  channel TEXT NOT NULL,
  first_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (task_id, agent_id, kind, channel)
);
CREATE INDEX task_trace_agent ON task_trace (agent_id, kind);
`,
    run: (db) => backfillAgentModel(db),
  },
  // Documents attached to a task (decision 0014): a JSON list of document ids, so the addressee sees them in the
  // task and in its instructions block without anyone naming an id in the text. Additive only, like 44.
  {
    id: 45,
    name: 'task-attached-documents',
    sql: `
ALTER TABLE task ADD COLUMN documents TEXT NOT NULL DEFAULT '[]';
`,
  },
  // Facts the board shows instead of guessing them (decision 0014): when the current assignment began, so
  // delivery, reads and "not taken in time" count from it, and when and by whom a task was closed. Existing
  // tasks take them from the log; telemetry from before the current assignment is dropped, and webhook deliveries
  // made before the upgrade become traces judged against that assignment, as live. Additive only.
  {
    id: 46,
    name: 'task-assignment-and-closing',
    sql: `
ALTER TABLE task ADD COLUMN assigned_at TEXT;
ALTER TABLE task ADD COLUMN closed_at TEXT;
ALTER TABLE task ADD COLUMN closed_by TEXT;
CREATE INDEX task_closed ON task (member_id, closed_at) WHERE closed_at IS NOT NULL;
`,
    run: (db) => {
      backfillTaskAssignmentFacts(db);
      backfillDeliveryTraces(db);
      return [];
    },
  },
  // Structured task reports retain their meaning through retries and backups; old comments remain ordinary comments.
  {
    id: 47,
    name: 'task-comment-kind',
    sql: `
ALTER TABLE task_comment ADD COLUMN kind TEXT NOT NULL DEFAULT 'comment' CHECK (kind IN ('comment','progress','question','handoff'));
ALTER TABLE task_comment ADD COLUMN recipient TEXT CHECK (recipient IN ('owner','requester','assignee'));
`,
  },

  // Browser notification subscriptions are owner-only device telemetry, not workspace content.
  {
    id: 48,
    name: 'owner-web-push',
    sql: `
CREATE TABLE owner_push_key (
  member_id TEXT PRIMARY KEY REFERENCES member(id) ON DELETE CASCADE,
  public_key TEXT NOT NULL,
  sealed_private_key TEXT NOT NULL
);
CREATE TABLE owner_push_subscription (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES member(id) ON DELETE CASCADE,
  endpoint_hash TEXT NOT NULL,
  sealed_subscription TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_status TEXT,
  UNIQUE(member_id, endpoint_hash)
);
CREATE TABLE owner_push_delivery (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES owner_push_subscription(id) ON DELETE CASCADE,
  event_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_path TEXT NOT NULL,
  task_id TEXT,
  review_id TEXT,
  created_at TEXT NOT NULL,
  next_attempt_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  UNIQUE(subscription_id, event_id, payload_path)
);
CREATE INDEX owner_push_due ON owner_push_delivery (status, next_attempt_at);
`,
  },
];
