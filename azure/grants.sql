-- Run as the migration owner in a dedicated database after the schema migrations.
-- Create these three unprivileged login roles through the DBA's secret-management flow first.
BEGIN;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO marshal_web, marshal_worker, marshal_gateway;
GRANT USAGE ON SCHEMA drizzle TO marshal_web, marshal_worker;
GRANT SELECT ON drizzle.__drizzle_migrations TO marshal_web, marshal_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO marshal_web, marshal_worker;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO marshal_web, marshal_worker;
REVOKE UPDATE, DELETE ON azure_policies FROM marshal_web;
REVOKE INSERT, UPDATE, DELETE ON azure_policies FROM marshal_worker;
REVOKE ALL ON azure_turns, azure_sandboxes FROM marshal_web;

-- A gateway compromise must not grant access to the event payloads, credentials or job descriptions.
CREATE OR REPLACE VIEW marshal_active_turns WITH (security_barrier = true) AS
select a.fingerprint,t.id,t.job,j.harness,
       (select policy from azure_policies order by revision desc limit 1) as policy
from azure_turns a join turns t on t.id=a.turn join jobs j on j.id=t.job
where ((j.harness in ('claude','copilot') and (t.model is null or t.model='claude-sonnet-5-5'))
       or (j.harness='codex' and coalesce(t.model,j.model)='gpt-5.3-codex'))
and t.state='running' and t.credential='proxy'
and j.attempt=t.attempt and j.stop_requested_at is null and t.deadline>clock_timestamp()
and not exists(select 1 from llm_closed_turns c where c.turn_id=t.id)
and exists(select 1 from azure_runs r where r.id::text=t.run_id and r.task='runTurn'
           and r.state='running' and r.lease is not null and r.available>clock_timestamp())
and not exists(select 1 from events e where e.job=t.job and e.type='control.requested'
  and e.payload->>'kind' in ('stop','interrupt') and e.seq > coalesce((
  select max(s.seq) from events s where s.job=t.job and s.type='turn.started' and s.payload->>'turn_id'=t.id),0));
REVOKE ALL ON marshal_active_turns FROM PUBLIC, marshal_web, marshal_worker;
GRANT SELECT ON marshal_active_turns TO marshal_gateway;
GRANT SELECT (id, job) ON turns TO marshal_gateway;
GRANT SELECT (id, turn_id, end_reason, cost_nano_usd, settled_at),
      INSERT (id, turn_id, endpoint, model, cost_nano_usd),
      UPDATE (settled_at, end_reason, usage, cost_nano_usd, upstream_status)
ON llm_calls TO marshal_gateway;
COMMIT;
