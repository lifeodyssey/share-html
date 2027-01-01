-- Additive error classification for browser upload_failed events.
-- Existing dimensions, RLS, grants, rate limits, retention and rollups are unchanged;
-- error_code is a raw-event-only column (90-day retention) and does not enter analytics_daily keys.
begin;
alter table public.analytics_events add column error_code text check(error_code in ('413','422','429','500','4xx_other','network'));

create or replace function public.record_analytics_event(payload jsonb) returns boolean
language plpgsql security invoker set search_path=public as $$
begin
 if not public.worker_secret_valid() then raise insufficient_privilege; end if;
 insert into public.analytics_events(event_id,traffic_type,event_name,session_id,route,transport,actor_category,actor_evidence,bot_verified,acquisition_category,acquisition,acquisition_evidence,status,outcome,legacy_source,mcp_method,mcp_tool,mcp_client,country_code,error_code)
 values ((payload->>'event_id')::uuid,payload->>'traffic_type',payload->>'event_name',nullif(payload->>'session_id','')::uuid,payload->>'route',payload->>'transport',payload->>'actor_category',payload->>'actor_evidence',coalesce((payload->>'bot_verified')::boolean,false),payload->>'acquisition_category',coalesce(payload->'acquisition','{}'::jsonb),payload->>'acquisition_evidence',(payload->>'status')::integer,payload->>'outcome',payload->>'legacy_source',payload->>'mcp_method',payload->>'mcp_tool',payload->>'mcp_client',case when payload->>'country_code' ~ '^[A-Z]{2}$' then payload->>'country_code' else 'ZZ' end,case when payload->>'error_code' in ('413','422','429','500','4xx_other','network') then payload->>'error_code' else null end)
 on conflict (event_id) do nothing;
 return true;
end $$;
revoke all on function public.record_analytics_event(jsonb) from public,anon,authenticated;
grant execute on function public.record_analytics_event(jsonb) to anon;
commit;
