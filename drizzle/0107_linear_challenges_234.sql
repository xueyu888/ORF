ALTER TABLE projects ADD CONSTRAINT projects_team_id_unique UNIQUE (team_id, id);
--> statement-breakpoint
CREATE TABLE project_milestones (
  id text PRIMARY KEY, team_id text NOT NULL, project_id text NOT NULL,
  name text NOT NULL, description text NOT NULL DEFAULT '', target_date text,
  sort_order integer NOT NULL DEFAULT 0, archived_at text, created_by text, updated_by text,
  created_at text NOT NULL, updated_at text NOT NULL,
  CONSTRAINT milestone_project_fk FOREIGN KEY (team_id, project_id) REFERENCES projects(team_id, id) ON DELETE RESTRICT,
  CONSTRAINT milestone_team_project_id_unique UNIQUE (team_id, project_id, id)
);
CREATE UNIQUE INDEX milestone_active_name_unique ON project_milestones(team_id, project_id, lower(name)) WHERE archived_at IS NULL;
--> statement-breakpoint
ALTER TABLE feedback ADD COLUMN sort_order bigint, ADD COLUMN milestone_id text,
  ADD CONSTRAINT feedback_milestone_project_check CHECK (milestone_id IS NULL OR project_id IS NOT NULL),
  ADD CONSTRAINT feedback_milestone_fk FOREIGN KEY (team_id, project_id, milestone_id)
    REFERENCES project_milestones(team_id, project_id, id);
CREATE INDEX feedback_manual_idx ON feedback(team_id, sort_order, issue_number DESC, id DESC);
CREATE INDEX feedback_milestone_idx ON feedback(team_id, milestone_id) WHERE milestone_id IS NOT NULL;
--> statement-breakpoint
-- Older clients can change the project without knowing about milestones.
CREATE FUNCTION feedback_clear_old_milestone() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.milestone_id := NULL;
  RETURN NEW;
END;
$$;
CREATE TRIGGER feedback_project_change BEFORE UPDATE OF project_id ON feedback
  FOR EACH ROW WHEN (NEW.project_id IS DISTINCT FROM OLD.project_id AND NEW.milestone_id IS NOT DISTINCT FROM OLD.milestone_id)
  EXECUTE FUNCTION feedback_clear_old_milestone();
--> statement-breakpoint
CREATE TABLE feedback_extended_views (LIKE feedback_saved_views INCLUDING DEFAULTS INCLUDING CONSTRAINTS,
  PRIMARY KEY (id),
  FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE,
  FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX feedback_extended_views_owner_idx ON feedback_extended_views(team_id, owner_user_id);
--> statement-breakpoint
CREATE TABLE feedback_templates (
  id text PRIMARY KEY, team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name text NOT NULL, description_template text NOT NULL DEFAULT '', default_title_prefix text NOT NULL DEFAULT '',
  default_priority feedback_priority, default_labels jsonb NOT NULL DEFAULT '[]'::jsonb,
  default_project_id text REFERENCES projects(id) ON DELETE SET NULL,
  sort_order integer NOT NULL DEFAULT 0, created_by text, created_at text NOT NULL, updated_at text NOT NULL
);
CREATE INDEX feedback_templates_team_idx ON feedback_templates(team_id, sort_order);
INSERT INTO feedback_templates(id, team_id, name, description_template, sort_order, created_at, updated_at)
SELECT gen_random_uuid()::text, teams.id, t.name, t.body, t.pos, now()::text, now()::text FROM teams
CROSS JOIN (VALUES
  ('Bug 排查', E'## 复现步骤\n\n## 预期结果\n\n## 实际结果', 0),
  ('客户问题', E'## 客户场景\n\n## 遇到的问题\n\n## 影响范围', 1),
  ('功能需求', E'## 使用场景\n\n## 期望能力\n\n## 验收条件', 2)
) AS t(name, body, pos);
--> statement-breakpoint
CREATE TABLE feedback_external_links (
  id text PRIMARY KEY, team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  feedback_id text NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider = 'gitlab'), instance_key text NOT NULL,
  repo_external_id text NOT NULL, authorized_rule_ids text[] NOT NULL, repo_path text NOT NULL DEFAULT '',
  link_kind text NOT NULL CHECK (link_kind IN ('merge_request','commit')),
  external_key text NOT NULL, display_ref text NOT NULL, title text NOT NULL DEFAULT '', url text NOT NULL DEFAULT '',
  state text NOT NULL CHECK (state IN ('opened','merged','closed','committed')),
  is_draft boolean NOT NULL DEFAULT false, branch_name text NOT NULL DEFAULT '', author_name text NOT NULL DEFAULT '',
  external_updated_at timestamptz, created_at text NOT NULL, updated_at text NOT NULL,
  CONSTRAINT feedback_external_identity UNIQUE (team_id, feedback_id, provider, instance_key, repo_external_id, link_kind, external_key)
);
CREATE INDEX feedback_external_repository_idx ON feedback_external_links(team_id, instance_key, repo_external_id);
--> statement-breakpoint
ALTER TABLE feedback_user_views ADD COLUMN snoozed_until timestamptz, ADD COLUMN snoozed_at timestamptz;
CREATE INDEX feedback_snoozed_idx ON feedback_user_views(team_id, user_id, snoozed_until) WHERE snoozed_until IS NOT NULL;
--> statement-breakpoint
CREATE TABLE gitlab_issue_sync_rules (
  id text PRIMARY KEY, team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  gitlab_instance_key text NOT NULL, scope text NOT NULL CHECK (scope IN ('project','group')),
  gitlab_group_path text NOT NULL, gitlab_project_id text, gitlab_project_path text,
  metadata_mode text NOT NULL DEFAULT 'minimal' CHECK (metadata_mode IN ('full','minimal')),
  enabled boolean NOT NULL DEFAULT true, created_by_user_id text, created_at text NOT NULL, updated_at text NOT NULL
);
CREATE INDEX gitlab_issue_rules_instance_idx ON gitlab_issue_sync_rules(gitlab_instance_key, team_id);
