CREATE TABLE project_gitlab_repositories (
  team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  instance_key text NOT NULL,
  gitlab_project_id text NOT NULL,
  project_id text NOT NULL,
  gitlab_project_path text NOT NULL DEFAULT '',
  gitlab_project_url text NOT NULL DEFAULT '',
  last_synced_at timestamptz,
  last_sync_error text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT project_gitlab_repositories_pk PRIMARY KEY (team_id, instance_key, gitlab_project_id),
  CONSTRAINT project_gitlab_repositories_project_fk FOREIGN KEY (team_id, project_id) REFERENCES projects(team_id, id) ON DELETE RESTRICT
);
CREATE INDEX project_gitlab_repositories_project_idx ON project_gitlab_repositories(team_id, project_id);
--> statement-breakpoint
CREATE TABLE gitlab_user_mappings (
  team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  instance_key text NOT NULL,
  gitlab_user_id integer NOT NULL,
  gitlab_username text NOT NULL DEFAULT '',
  gitlab_name text NOT NULL DEFAULT '',
  gitlab_email text NOT NULL DEFAULT '',
  orf_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  match_method text NOT NULL CHECK (match_method IN ('manual', 'email', 'name', 'unmatched')),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT gitlab_user_mappings_pk PRIMARY KEY (team_id, instance_key, gitlab_user_id)
);
CREATE UNIQUE INDEX gitlab_user_mappings_unique_orf_user_idx ON gitlab_user_mappings(team_id, instance_key, orf_user_id) WHERE orf_user_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE feedback_gitlab_issues (
  feedback_id text PRIMARY KEY REFERENCES feedback(id) ON DELETE CASCADE,
  team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  instance_key text NOT NULL,
  gitlab_project_id text NOT NULL,
  gitlab_project_path text NOT NULL DEFAULT '',
  issue_iid integer NOT NULL CHECK (issue_iid > 0),
  gitlab_issue_id bigint,
  web_url text NOT NULL DEFAULT '',
  external_author_id integer,
  external_author_name text NOT NULL DEFAULT '',
  external_state text NOT NULL CHECK (external_state IN ('opened', 'closed')),
  external_assignee_ids integer[] NOT NULL DEFAULT '{}'::integer[],
  primary_gitlab_assignee_id integer,
  external_labels text[] NOT NULL DEFAULT '{}'::text[],
  external_milestone_title text NOT NULL DEFAULT '',
  external_updated_at timestamptz,
  base_title text NOT NULL DEFAULT '',
  base_description text NOT NULL DEFAULT '',
  base_state text NOT NULL CHECK (base_state IN ('opened', 'closed')),
  base_assignee_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  local_revision integer NOT NULL DEFAULT 0 CHECK (local_revision >= 0),
  synced_revision integer NOT NULL DEFAULT 0 CHECK (synced_revision >= 0),
  dirty_fields text[] NOT NULL DEFAULT '{}'::text[],
  sync_status text NOT NULL DEFAULT 'synced' CHECK (sync_status IN ('synced', 'pending', 'failed', 'conflict')),
  conflict_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_error text,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz,
  lease_expires_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT feedback_gitlab_issues_external_unique UNIQUE (team_id, instance_key, gitlab_project_id, issue_iid)
);
CREATE INDEX feedback_gitlab_issues_pending_idx ON feedback_gitlab_issues(sync_status, next_attempt_at) WHERE sync_status IN ('pending', 'failed');
CREATE INDEX feedback_gitlab_issues_repo_idx ON feedback_gitlab_issues(team_id, instance_key, gitlab_project_id);
--> statement-breakpoint
CREATE TABLE feedback_gitlab_notes (
  id text PRIMARY KEY,
  team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  feedback_id text NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
  gitlab_note_id bigint,
  author_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  gitlab_author_id integer,
  author_name text NOT NULL DEFAULT '',
  body text NOT NULL,
  source text NOT NULL CHECK (source IN ('gitlab', 'orf')),
  delivery_state text NOT NULL DEFAULT 'synced' CHECK (delivery_state IN ('pending', 'synced', 'failed', 'uncertain')),
  last_error text,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz,
  lease_expires_at timestamptz,
  external_created_at timestamptz,
  external_updated_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT feedback_gitlab_notes_external_unique UNIQUE (feedback_id, gitlab_note_id)
);
CREATE INDEX feedback_gitlab_notes_feedback_idx ON feedback_gitlab_notes(feedback_id, created_at, id);
CREATE INDEX feedback_gitlab_notes_pending_idx ON feedback_gitlab_notes(delivery_state, next_attempt_at) WHERE delivery_state IN ('pending', 'failed');
--> statement-breakpoint
-- Expand-phase compatibility: allow new runtime to stop managing authorized_rule_ids while keeping v0.1.49 rollback safe.
ALTER TABLE feedback_external_links ALTER COLUMN authorized_rule_ids SET DEFAULT '{}'::text[];
