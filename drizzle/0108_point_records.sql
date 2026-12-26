CREATE TABLE point_records (
  id text PRIMARY KEY,
  team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  billing_month text NOT NULL CHECK (billing_month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  source_kind text NOT NULL CHECK (source_kind IN ('issue', 'special')),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  issue_id text REFERENCES feedback(id) ON DELETE SET NULL,
  issue_key_snapshot text,
  issue_title_snapshot text,
  special_category text,
  grade text CHECK (grade IS NULL OR grade IN (
    'L0.5','L1','L1.5','L2','L2.5','L3','L3.5','L4','L4.5','L5',
    'L5.5','L6','L6.5','L7','L7.5','L8','L8.5','L9','L9.5','L10'
  )),
  points numeric(12, 2) NOT NULL CHECK (points <> 0),
  note text NOT NULL DEFAULT '',
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  updated_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT point_records_shape_check CHECK (
    (source_kind = 'issue' AND special_category IS NULL AND (issue_id IS NOT NULL OR issue_key_snapshot IS NOT NULL))
    OR (source_kind = 'special' AND issue_id IS NULL AND issue_key_snapshot IS NULL AND issue_title_snapshot IS NULL
        AND special_category IS NOT NULL AND btrim(special_category) <> '')
  )
);
--> statement-breakpoint
CREATE INDEX point_records_team_month_idx ON point_records(team_id, billing_month);
CREATE INDEX point_records_team_issue_idx ON point_records(team_id, issue_id) WHERE issue_id IS NOT NULL;
CREATE INDEX point_records_team_user_month_idx ON point_records(team_id, user_id, billing_month);
