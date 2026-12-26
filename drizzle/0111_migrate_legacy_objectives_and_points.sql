-- Match importTeamIssue's team-scoped replay key before the INSERT trigger allocates an ORF number.
DO $$
DECLARE
  target record;
  issue_id text;
  issue feedback%ROWTYPE;
  origin_system CONSTANT text := 'legacy-objective';
BEGIN
  FOR target IN
    WITH scored AS (
      SELECT DISTINCT team_id, objective_id FROM point_ledger WHERE round(points::numeric, 2) <> 0
    )
    SELECT o.*, 'legacy-objective:' || o.id AS external_id, s.objective_id IS NOT NULL AS scored,
           p.id AS valid_project, u.id AS assignee, coalesce(o.created_by, e.created_by_user_id) AS author,
           o.created_at::timestamp AT TIME ZONE 'Asia/Shanghai' AS opened_at,
           e.created_at AS settled_at, e.created_by_user_id AS settler
    FROM objectives o
    LEFT JOIN scored s ON s.team_id = o.team_id AND s.objective_id = o.id
    LEFT JOIN projects p ON p.team_id = o.team_id AND p.id = o.project_id
    LEFT JOIN users u ON jsonb_array_length(o.challenger_user_ids) = 1
                     AND u.id::text = o.challenger_user_ids ->> 0
                     AND EXISTS (
                       SELECT 1 FROM team_members tm WHERE tm.team_id = o.team_id AND tm.user_id = u.id
                     )
    LEFT JOIN LATERAL (
      SELECT created_at, created_by_user_id FROM objective_settlement_events
      WHERE team_id = o.team_id AND objective_id = o.id
      ORDER BY created_at DESC, id DESC LIMIT 1
    ) e ON true
    WHERE s.objective_id IS NOT NULL OR o.flow_status = 'frozen'
    ORDER BY o.created_at, o.id
  LOOP
    -- JSON.stringify([teamId, externalId]) has no space after the comma.
    issue_id := 'fb-' || encode(sha256(convert_to(
      '[' || to_json(target.team_id)::text || ',' || to_json(target.external_id)::text || ']', 'UTF8'
    )), 'hex');
    PERFORM pg_advisory_xact_lock(hashtextextended(issue_id, 0));
    CONTINUE WHEN EXISTS (
      SELECT 1 FROM feedback_import_origins
      WHERE team_id = target.team_id AND external_id = target.external_id
    );

    -- A previous manual conversion already has this ID but no origin row. Preserve its edits.
    IF NOT EXISTS (SELECT 1 FROM feedback WHERE team_id = target.team_id AND id = issue_id) THEN
      INSERT INTO feedback (
        id, team_id, title, description, project_id, assignee_user_id, stage, resolution,
        team_adopted, self_close_eligible, created_by, created_at, updated_by, updated_at,
        closed_by_user_id, closed_at
      ) VALUES (
        issue_id, target.team_id, target.title,
        concat_ws(E'\n\n',
          nullif(target.description, ''),
          CASE WHEN btrim(target.why_it_matters) <> '' THEN E'## 为什么重要\n\n' || target.why_it_matters END,
          CASE WHEN btrim(target.boundary) <> '' THEN E'## 范围边界\n\n' || target.boundary END,
          CASE WHEN btrim(target.success_definition) <> '' THEN E'## 成功标准\n\n' || target.success_definition END,
          (SELECT E'## 验收指标\n\n' || string_agg(
             concat_ws(E'\n  - ', '- ' || r.title,
               nullif(replace(r.detail, E'\n', E'\n    '), ''),
               format('基线 %s · 当前 %s · 目标 %s %s', r.baseline, r.current, r.target, r.unit),
               '验收结论 ' || CASE r.accepted_result
                 WHEN 'completed' THEN '已通过'
                 WHEN 'falsified' THEN '已证伪'
                 WHEN 'overturned' THEN '已推翻'
                 WHEN 'abandoned' THEN '已放弃'
                 WHEN 'unreviewed' THEN NULL
                 ELSE nullif(btrim(r.accepted_result), '')
               END),
             E'\n' ORDER BY r.sort_order, r.id)
           FROM results r WHERE r.team_id = target.team_id AND r.objective_id = target.id),
          (SELECT format(E'## 交付说明\n\n%s · %s（北京时间）\n\n%s', l.submitted_by,
             to_char(l.submitted_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS'), l.body)
           FROM objective_loot l WHERE l.team_id = target.team_id AND l.objective_id = target.id
           ORDER BY l.submitted_at DESC, l.id DESC LIMIT 1),
          format('> 迁移自历史目标（%s · 周期 %s）', target.id, target.cycle)),
        target.valid_project, target.assignee,
        CASE WHEN target.scored THEN 'closed' ELSE 'triage' END::feedback_stage,
        CASE WHEN target.scored THEN 'resolved'::feedback_resolution END,
        target.scored, false, target.author, target.opened_at,
        CASE WHEN target.scored THEN target.settler ELSE target.author END,
        greatest(target.opened_at, CASE WHEN target.scored THEN target.settled_at END),
        CASE WHEN target.scored THEN target.settler END,
        CASE WHEN target.scored THEN target.settled_at END
      ) RETURNING * INTO issue;

      INSERT INTO feedback_cause_categories (team_id, feedback_id, category, sort_order)
      VALUES (issue.team_id, issue.id, '历史目标', 0);
      IF NOT target.scored THEN
        INSERT INTO feedback_cause_categories (team_id, feedback_id, category, sort_order)
        VALUES (issue.team_id, issue.id, '旧目标接续', 1);
      END IF;

      INSERT INTO feedback_participants (team_id, feedback_id, user_id, first_participated_at, last_participated_at)
      VALUES (issue.team_id, issue.id, issue.created_by, issue.created_at, issue.created_at);

      -- The database owns the global activity sequence. Historical imports send no notifications.
      INSERT INTO feedback_activity_events (id, team_id, feedback_id, actor_user_id, activity_type, payload, created_at)
      VALUES ('fact-' || issue.id, issue.team_id, issue.id, issue.created_by, 'feedback.imported',
        jsonb_build_object(
          'title', issue.title, 'createIntent', 'team', 'stage', issue.stage, 'resolution', issue.resolution,
          'assigneeUserId', issue.assignee_user_id, 'projectId', issue.project_id, 'priority', issue.priority,
          'parentId', issue.parent_id, 'milestoneId', issue.milestone_id, 'imported', true,
          'externalId', target.external_id, 'sourceSystem', origin_system
        ), issue.created_at);
    END IF;

    INSERT INTO feedback_import_origins (team_id, source_system, external_id, feedback_id, created_at)
    VALUES (target.team_id, origin_system, target.external_id, issue_id, transaction_timestamp());
  END LOOP;
END $$;
--> statement-breakpoint
INSERT INTO point_records (
  id, team_id, billing_month, source_kind, user_id, issue_id, issue_key_snapshot, issue_title_snapshot,
  points, note, created_by, updated_by, created_at, updated_at
)
SELECT 'legacy-ledger:' || pl.id, pl.team_id, to_char(coalesce(e.achievement_end, e.achievement_start), 'YYYY-MM'),
       'issue', pl.user_id, f.id, 'ORF-' || f.issue_number, f.title, round(pl.points::numeric, 2),
       coalesce(btrim(pl.reason), ''), e.created_by_user_id, e.created_by_user_id, pl.created_at, pl.created_at
FROM point_ledger pl
JOIN objective_settlement_events e ON e.team_id = pl.team_id AND e.objective_id = pl.objective_id
                                  AND e.id = pl.settlement_event_id
JOIN feedback_import_origins origin ON origin.team_id = pl.team_id AND origin.external_id = 'legacy-objective:' || pl.objective_id
JOIN feedback f ON f.team_id = pl.team_id AND f.id = origin.feedback_id
WHERE round(pl.points::numeric, 2) <> 0 AND e.achievement_start IS NOT NULL
ON CONFLICT (id) DO NOTHING;
