import { all, type DB } from '../db/db.ts';
import { notPersonalProjectSql } from './personal.ts';
import { PROJECT_STAGE_SORT, stageSetter, type ProjectStage, type StageSetter } from '../domain/entities.ts';

export interface ProjectListRow {
  id: string;
  slug: string;
  name: string;
  key: string;
  stage: ProjectStage | null;
  live_version: string | null;
  next_version: string | null;
  stage_updated_at: string | null;
  stage_updated_by: StageSetter | null;
  /** When the live or next version last changed and who changed it (#555); null when not recorded. */
  version_updated_at: string | null;
  version_updated_by: StageSetter | null;
  owner_role: string | null;
  owner_role_name: string | null;
  /** Tasks that are not done and not cancelled. */
  open: number;
  done: number;
  archived: boolean;
  updated_at: string;
}

type Raw = Omit<ProjectListRow, 'stage_updated_by' | 'version_updated_by' | 'archived'> & {
  stage_updated_by: string | null;
  version_updated_by: string | null;
  setter_name: string | null;
  setter_platform: string | null;
  version_setter_name: string | null;
  version_setter_platform: string | null;
  archived_at: string | null;
};

/**
 * Every project for the Projects list (redesign spec 3.3, #441) in one query, without per-project
 * requests: stage, versions, who set the stage, owner role and task counts. Sorted by stage
 * (On staging, In development, Released, Idea, Paused, not set), then by name. Personal projects (#442) are
 * never listed here: they have the Personal page (the dashboard's Personal scope rule).
 */
export function projectList(db: DB, memberId: string, opts: { includeArchived?: boolean } = {}): { projects: ProjectListRow[] } {
  const stageOrder = `CASE p.stage ${PROJECT_STAGE_SORT.map((s, i) => `WHEN '${s}' THEN ${i}`).join(' ')} ELSE ${PROJECT_STAGE_SORT.length} END`;
  const rows = all<Raw>(db, `
    SELECT p.id, p.slug, p.name, p.key, p.stage, p.live_version, p.next_version, p.stage_updated_at, p.stage_updated_by,
           p.version_updated_at, p.version_updated_by,
           sa.name AS setter_name,
           COALESCE(sc.name, cc.name) AS setter_platform,
           va.name AS version_setter_name,
           COALESCE(vsc.name, vcc.name) AS version_setter_platform,
           r.slug AS owner_role, r.name AS owner_role_name,
           (SELECT count(*) FROM task t WHERE t.member_id = p.member_id AND t.project_id = p.id
             AND t.archived_at IS NULL AND t.status IN ('open','in_progress','blocked','in_review')) AS open,
           (SELECT count(*) FROM task t WHERE t.member_id = p.member_id AND t.project_id = p.id
             AND t.archived_at IS NULL AND t.status = 'done') AS done,
           p.archived_at, p.updated_at
      FROM project p
      LEFT JOIN role r ON r.id = p.owner_role_id
      LEFT JOIN agent sa ON sa.member_id = p.member_id AND p.stage_updated_by LIKE 'agent:%' AND sa.slug = substr(p.stage_updated_by, 7)
      LEFT JOIN connection sc ON sc.client_id = sa.client_id
      LEFT JOIN connection cc ON p.stage_updated_by LIKE 'connection:%' AND cc.client_id = substr(p.stage_updated_by, 12)
      LEFT JOIN agent va ON va.member_id = p.member_id AND p.version_updated_by LIKE 'agent:%' AND va.slug = substr(p.version_updated_by, 7)
      LEFT JOIN connection vsc ON vsc.client_id = va.client_id
      LEFT JOIN connection vcc ON p.version_updated_by LIKE 'connection:%' AND vcc.client_id = substr(p.version_updated_by, 12)
     WHERE p.member_id = ? AND ${notPersonalProjectSql('p')} ${opts.includeArchived ? '' : 'AND p.archived_at IS NULL'}
     ORDER BY ${stageOrder}, p.name COLLATE NOCASE, p.id`, memberId);
  return {
    projects: rows.map(({ setter_name, setter_platform, stage_updated_by, version_setter_name, version_setter_platform, version_updated_by, archived_at, ...p }) => ({
      ...p,
      stage_updated_by: stageSetter(stage_updated_by, setter_name, setter_platform),
      version_updated_by: stageSetter(version_updated_by, version_setter_name, version_setter_platform),
      archived: archived_at !== null,
    })),
  };
}
