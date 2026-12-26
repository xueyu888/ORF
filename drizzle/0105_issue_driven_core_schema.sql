ALTER TABLE feedback
  ADD COLUMN IF NOT EXISTS issue_number integer,
  ADD COLUMN IF NOT EXISTS due_date date,
  ADD COLUMN IF NOT EXISTS self_close_eligible boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS team_adopted boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS source_ref jsonb,
  ALTER COLUMN impact DROP DEFAULT,
  ALTER COLUMN impact DROP NOT NULL,
  DROP CONSTRAINT feedback_lifecycle_invariant_check;
--> statement-breakpoint
WITH numbered AS (
  SELECT id, row_number() OVER (PARTITION BY team_id ORDER BY created_at, id) AS number
  FROM feedback
)
UPDATE feedback f SET issue_number = numbered.number
FROM numbered WHERE f.id = numbered.id AND f.issue_number IS NULL;
--> statement-breakpoint
ALTER TABLE feedback
  ALTER COLUMN issue_number SET NOT NULL,
  ADD CONSTRAINT feedback_lifecycle_invariant_check CHECK (
    (stage IN ('triage', 'open', 'in_progress') AND resolution IS NULL AND closed_at IS NULL AND closed_by_user_id IS NULL)
    OR (stage = 'pending_verification' AND resolution IS NOT NULL AND closed_at IS NULL AND closed_by_user_id IS NULL)
    OR (stage = 'closed' AND resolution IS NOT NULL AND closed_at IS NOT NULL AND closed_by_user_id IS NOT NULL)
  );
CREATE UNIQUE INDEX IF NOT EXISTS feedback_team_number_unique ON feedback(team_id, issue_number);
--> statement-breakpoint
-- Freeze the review cutoff independently of future allocation and deletion.
CREATE TABLE IF NOT EXISTS feedback_issue_number_counters (
  team_id text PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
  next_number integer NOT NULL,
  legacy_max_number integer NOT NULL DEFAULT 0
);
INSERT INTO feedback_issue_number_counters(team_id, next_number, legacy_max_number)
SELECT team_id, max(issue_number) + 1, max(issue_number) FROM feedback GROUP BY team_id
ON CONFLICT (team_id) DO NOTHING;
--> statement-breakpoint
-- One allocator for manual creation, imports and the rollback binary (which omits issue_number).
CREATE OR REPLACE FUNCTION feedback_issue_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO feedback_issue_number_counters(team_id, next_number)
    VALUES (NEW.team_id, 2)
    ON CONFLICT (team_id) DO UPDATE SET next_number = feedback_issue_number_counters.next_number + 1
    RETURNING next_number - 1 INTO NEW.issue_number;
  ELSIF (NEW.team_id, NEW.issue_number, NEW.source_ref)
      IS DISTINCT FROM (OLD.team_id, OLD.issue_number, OLD.source_ref) THEN
    RAISE EXCEPTION 'Issue identity and source are immutable';
  ELSIF NOT OLD.self_close_eligible AND NEW.self_close_eligible THEN
    RAISE EXCEPTION 'Self-close eligibility cannot be restored';
  ELSIF NOT NEW.team_adopted AND NEW.stage IN ('open', 'in_progress')
    AND (NEW.assignee_user_id <> NEW.created_by OR OLD.stage = 'closed') THEN
    RAISE EXCEPTION 'This issue must return to triage';
  ELSIF NEW.stage = 'pending_verification' OR NEW.assignee_user_id <> NEW.created_by THEN
    -- The rollback binary does not write this flag on handoff or submission.
    NEW.self_close_eligible := false;
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER feedback_issue_identity_guard
BEFORE INSERT OR UPDATE OF team_id, issue_number, source_ref, self_close_eligible, assignee_user_id, stage ON feedback
FOR EACH ROW EXECUTE FUNCTION feedback_issue_identity();
--> statement-breakpoint
ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS summary text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active'
    CONSTRAINT projects_status_check CHECK (status IN ('planned', 'active', 'paused', 'completed', 'canceled')),
  ADD COLUMN IF NOT EXISTS lead_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS target_date date,
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;
CREATE TABLE IF NOT EXISTS project_updates (
  id text PRIMARY KEY,
  team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  author_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  health text NOT NULL DEFAULT 'on_track' CONSTRAINT project_updates_health_check CHECK (health IN ('on_track', 'at_risk', 'off_track')),
  body_markdown text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS project_updates_project_created_idx ON project_updates(team_id, project_id, created_at);
--> statement-breakpoint
ALTER TABLE work_log_entries
  ADD COLUMN IF NOT EXISTS issue_id text REFERENCES feedback(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS issue_key_snapshot text,
  ADD COLUMN IF NOT EXISTS issue_title_snapshot text;
CREATE INDEX IF NOT EXISTS work_log_entries_issue_idx ON work_log_entries(team_id, issue_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS feedback_saved_views (
  id text PRIMARY KEY,
  team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  owner_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope text NOT NULL DEFAULT 'personal',
  name text NOT NULL,
  query_text text NOT NULL DEFAULT '',
  filters_json jsonb NOT NULL DEFAULT '{}',
  sort_key text NOT NULL DEFAULT 'priority',
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS feedback_saved_views_owner_idx ON feedback_saved_views(team_id, owner_user_id);
