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

REVOKE UPDATE, DELETE ON agent_catalogs FROM marshal_web;
REVOKE INSERT, UPDATE, DELETE ON agent_catalogs FROM marshal_worker;
REVOKE UPDATE, DELETE ON agent_steps, agent_plans, agent_archive FROM marshal_web;
REVOKE INSERT ON agent_plans FROM marshal_worker;

-- A gateway compromise must not grant access to the event payloads, credentials or job descriptions.
CREATE OR REPLACE VIEW marshal_active_turns WITH (security_barrier = true) AS
select a.fingerprint,t.id,t.job,x.harness,
       case when p.plan is null then pol.policy || '{"agentMeter":true}'::jsonb else
       pol.policy || jsonb_build_object('agentMeter',true,
       'jobCents',least((pol.policy->>'jobCents')::int,(p.plan->>'cents')::int),
       'jobCalls',least((pol.policy->>'jobCalls')::int,(p.plan->>'calls')::int),
       x.harness,jsonb_build_object(
        'enabled',(base.access->>'enabled')::boolean,
        'edit',(base.access->>'edit')::boolean and (x.item#>>'{agent,edit}')::boolean and (ag->>'edit')::boolean,
        'runTests',(base.access->>'runTests')::boolean and (x.item#>>'{connector,runTests}')::boolean and (mc->>'runTests')::boolean,
        'requestPr',(base.access->>'requestPr')::boolean and (x.item#>>'{connector,requestPr}')::boolean and (mc->>'requestPr')::boolean
          and s.position+1=jsonb_array_length(p.plan->'steps'),
        'external',mc->'remote' is not null and mc->'remote'=x.item#>'{connector,remote}',
        'reference',length(mc->>'reference')>0 and mc->>'reference'=x.item#>>'{connector,reference}'
       )) end as policy
from azure_turns a join turns t on t.id=a.turn join jobs j on j.id=t.job
left join agent_plans p on p.job=t.job left join agent_steps s on s.turn=t.id and s.job=t.job
left join lateral (select policy from azure_policies order by revision desc limit 1) pol on true
left join lateral (select catalog from agent_catalogs order by revision desc limit 1) cfg on true
cross join lateral (select coalesce(s.harness,j.harness) as harness,p.plan->'steps'->s.position as item) x
cross join lateral (select pol.policy->x.harness as access) base
left join lateral (select value as ag from jsonb_array_elements(cfg.catalog->'agents') where value->>'id'=s.agent) agent on true
left join lateral (select value as mc from jsonb_array_elements(cfg.catalog->'connectors') where value->>'id'=ag->>'connector') connector on true
where (p.plan is null or (s.agent=x.item#>>'{agent,id}' and s.harness=x.item#>>'{agent,harness}'
 and ag->>'enabled'='true' and ag->>'harness'=s.harness and mc->>'enabled'='true'
 and mc->>'id'=x.item#>>'{connector,id}'
 and (p.plan->>'flow' is null or exists (select 1 from jsonb_array_elements(cfg.catalog->'workflows') w where w->>'id'=p.plan->>'flow' and w->>'enabled'='true'))
 and not exists(select 1 from jsonb_array_elements(x.item->'skills') sk
   where not (ag->'skills' ? (sk->>'id')) or not exists(select 1 from jsonb_array_elements(cfg.catalog->'skills') k where k->>'id'=sk->>'id' and k->>'enabled'='true'))))
and ((x.harness in ('claude','copilot') and (t.model is null or t.model='claude-sonnet-5-5'))
       or (x.harness='codex' and coalesce(t.model,j.model)='gpt-5.3-codex'))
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
CREATE OR REPLACE VIEW marshal_mcp_turns WITH (security_barrier = true) AS
select fingerprint,id from marshal_active_turns where policy->harness->>'enabled'='true' and policy->harness->>'external'='true';
REVOKE ALL ON marshal_mcp_turns FROM PUBLIC,marshal_web,marshal_gateway;
GRANT SELECT ON marshal_mcp_turns TO marshal_worker;
GRANT SELECT (id, job) ON turns TO marshal_gateway;
GRANT SELECT (id, turn_id, end_reason, cost_nano_usd, settled_at),
      INSERT (id, turn_id, endpoint, model, cost_nano_usd),
      UPDATE (settled_at, end_reason, usage, cost_nano_usd, upstream_status)
ON llm_calls TO marshal_gateway;
-- Only numeric ceilings and totals for an active grant are visible to LiteLLM.
CREATE OR REPLACE VIEW marshal_agent_meter WITH (security_barrier = true) AS
select a.fingerprint, jsonb_build_array(
 jsonb_build_array(coalesce((catalog->>'monthly')::int,0),m.total,0,0),
 jsonb_build_array(coalesce((catalog->>'repoMonthly')::int,0),m.repo,0,0),
 jsonb_build_array(coalesce((catalog->'harnessMonthly'->>a.harness)::int,0),m.harness,0,0),
 jsonb_build_array(coalesce((ag->>'monthly')::int,0),m.agent,0,0),
 jsonb_build_array(coalesce(least((ag->>'cents')::int,(p.plan->'steps'->s.position#>>'{agent,cents}')::int),0),
   ja.spent,coalesce(least((ag->>'calls')::int,(p.plan->'steps'->s.position#>>'{agent,calls}')::int),0),ja.calls)
) as caps
from marshal_active_turns a join jobs j on j.id=a.job
left join agent_plans p on p.job=a.job left join agent_steps s on s.turn=a.id
left join lateral (select catalog from agent_catalogs order by revision desc limit 1) cfg on true
left join lateral (select value as ag from jsonb_array_elements(cfg.catalog->'agents') where value->>'id'=s.agent) agent on true
cross join lateral (
 select coalesce(sum(nano),0)::bigint as total, coalesce(sum(nano) filter(where repo=j.repo),0)::bigint as repo,
 coalesce(sum(nano) filter(where harness=a.harness),0)::bigint as harness,coalesce(sum(nano) filter(where agent=s.agent),0)::bigint as agent
 from (select c.cost_nano_usd nano,j2.repo,coalesce(s2.harness,j2.harness) harness,s2.agent from llm_calls c
   join turns t on t.id=c.turn_id join jobs j2 on j2.id=t.job left join agent_steps s2 on s2.turn=t.id
   where c.started_at>=date_trunc('month',now(),'UTC') and c.endpoint in ('messages','responses')
   union all select nano,repo,harness,agent from agent_archive where month=to_char(now() at time zone 'UTC','YYYY-MM')) u
) m
cross join lateral (select count(*) calls,coalesce(sum(cost_nano_usd),0)::bigint spent from llm_calls c
 join agent_steps e on e.turn=c.turn_id where e.job=a.job and e.agent=s.agent) ja;
REVOKE ALL ON marshal_agent_meter FROM PUBLIC, marshal_web, marshal_worker;
GRANT SELECT ON marshal_agent_meter TO marshal_gateway;
COMMIT;
