ALTER TABLE feedback_gitlab_issues
  ADD COLUMN lease_token text,
  ADD COLUMN in_flight_json jsonb NOT NULL DEFAULT '{}'::jsonb;
--> statement-breakpoint
ALTER TABLE feedback_gitlab_notes
  ADD COLUMN lease_token text,
  ADD COLUMN send_attempted boolean NOT NULL DEFAULT false;
