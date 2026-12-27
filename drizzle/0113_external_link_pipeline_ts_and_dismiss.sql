ALTER TABLE feedback_external_links
  ADD COLUMN IF NOT EXISTS pipeline_updated_at timestamptz,
  ADD COLUMN IF NOT EXISTS dismissed_at timestamptz;
