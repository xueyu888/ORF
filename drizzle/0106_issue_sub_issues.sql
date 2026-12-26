ALTER TABLE feedback ADD COLUMN IF NOT EXISTS parent_id text NULL REFERENCES feedback(id) ON DELETE SET NULL;
ALTER TABLE feedback ADD CONSTRAINT feedback_parent_not_self_check CHECK (parent_id IS NULL OR parent_id <> id);
CREATE INDEX IF NOT EXISTS feedback_team_parent_idx ON feedback(team_id, parent_id);
--> statement-breakpoint
-- Commands already own the ordered row locks. Direct writes must never wait for
-- a parent in reverse order. Run before feedback_issue_identity_guard allocates a number.
CREATE FUNCTION feedback_check_parent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.parent_id IS NULL OR NEW.parent_id = NEW.id THEN RETURN NEW; END IF;
  PERFORM 1 FROM feedback
    WHERE team_id = NEW.team_id AND id = NEW.parent_id AND parent_id IS NULL AND stage <> 'closed'
    FOR SHARE NOWAIT;
  IF NOT FOUND OR EXISTS (SELECT 1 FROM feedback WHERE team_id = NEW.team_id AND parent_id = NEW.id) THEN
    RAISE EXCEPTION 'Invalid issue parent' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER feedback_check_parent_guard
BEFORE INSERT OR UPDATE OF parent_id ON feedback
FOR EACH ROW EXECUTE FUNCTION feedback_check_parent();
