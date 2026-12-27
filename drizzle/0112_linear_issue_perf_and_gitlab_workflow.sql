-- Performance indexes for comments, feedback reads, activity summaries, and outbox
CREATE INDEX IF NOT EXISTS comment_threads_team_target_idx
  ON comment_threads (team_id, target_type, target_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS comment_messages_thread_created_idx
  ON comment_messages (thread_id, created_at, id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS feedback_activity_events_team_feedback_seq_idx
  ON feedback_activity_events (team_id, feedback_id, sequence DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS feedback_activity_events_team_feedback_type_seq_idx
  ON feedback_activity_events (team_id, feedback_id, activity_type, sequence DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS feedback_activity_events_team_actor_created_idx
  ON feedback_activity_events (team_id, actor_user_id, created_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS feedback_user_views_team_user_feedback_idx
  ON feedback_user_views (team_id, user_id, feedback_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS feedback_team_created_id_idx
  ON feedback (team_id, created_at DESC, id DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS feedback_team_updated_created_id_idx
  ON feedback (team_id, updated_at DESC, created_at DESC, id DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS feedback_team_stage_priority_idx
  ON feedback (team_id, stage, priority);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS feedback_team_open_due_date_idx
  ON feedback (team_id, due_date)
  WHERE stage <> 'closed' AND due_date IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS feedback_event_dispatches_pending_idx
  ON feedback_event_dispatches (status, updated_at)
  WHERE status IN ('pending', 'failed');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS feedback_gitlab_issues_team_iid_idx
  ON feedback_gitlab_issues (team_id, issue_iid);
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    CREATE INDEX IF NOT EXISTS feedback_title_trgm_idx
      ON feedback USING gin (title gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS feedback_description_trgm_idx
      ON feedback USING gin (description gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS feedback_cause_categories_category_trgm_idx
      ON feedback_cause_categories USING gin (category gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS feedback_gitlab_issues_path_trgm_idx
      ON feedback_gitlab_issues USING gin (gitlab_project_path gin_trgm_ops);
  END IF;
END $$;
--> statement-breakpoint
-- Rich GitLab MR developer workflow fields on feedback_external_links
ALTER TABLE feedback_external_links
  ADD COLUMN IF NOT EXISTS target_branch text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS pipeline_status text,
  ADD COLUMN IF NOT EXISTS approval_count integer,
  ADD COLUMN IF NOT EXISTS approvals_required integer,
  ADD COLUMN IF NOT EXISTS merge_status text,
  ADD COLUMN IF NOT EXISTS has_closing_keyword boolean NOT NULL DEFAULT false;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'feedback_external_links_pipeline_status_check'
  ) THEN
    ALTER TABLE feedback_external_links
      ADD CONSTRAINT feedback_external_links_pipeline_status_check
      CHECK (pipeline_status IS NULL OR pipeline_status IN ('pending', 'running', 'success', 'failed', 'canceled'));
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS feedback_external_links_lookup_idx
  ON feedback_external_links (team_id, instance_key, repo_external_id, provider, link_kind, external_key);
--> statement-breakpoint
-- Durable asynchronous GitLab webhook delivery queue
CREATE TABLE IF NOT EXISTS gitlab_webhook_deliveries (
  id text PRIMARY KEY,
  delivery_key text UNIQUE,
  event_kind text NOT NULL,
  instance_key text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'done', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS gitlab_webhook_deliveries_pending_idx
  ON gitlab_webhook_deliveries (status, next_attempt_at)
  WHERE status IN ('pending', 'failed');
--> statement-breakpoint
-- Deduplication cache for ORF attachment uploads to GitLab
CREATE TABLE IF NOT EXISTS feedback_gitlab_upload_cache (
  team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  instance_key text NOT NULL,
  gitlab_project_id text NOT NULL,
  attachment_id text NOT NULL,
  gitlab_markdown text NOT NULL,
  gitlab_url text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, instance_key, gitlab_project_id, attachment_id)
);
