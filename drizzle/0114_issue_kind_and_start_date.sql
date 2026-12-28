ALTER TABLE feedback
  ADD COLUMN item_kind text NOT NULL DEFAULT 'feedback'
    CONSTRAINT feedback_item_kind_check CHECK (item_kind IN ('task', 'feedback')),
  ADD COLUMN start_date date;
--> statement-breakpoint
CREATE INDEX feedback_team_start_due_idx ON feedback (team_id, start_date, due_date, issue_number);
--> statement-breakpoint
CREATE INDEX feedback_team_due_start_idx ON feedback (team_id, due_date, start_date, issue_number);
--> statement-breakpoint
CREATE INDEX feedback_task_project_idx ON feedback (team_id, project_id, milestone_id) WHERE item_kind = 'task';
