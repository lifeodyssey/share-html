-- Server-side POST /a2a JSON-RPC request telemetry.
-- Existing RLS, grants, functions, rate limits, retention, and cron remain unchanged.
begin;
alter table public.analytics_events drop constraint analytics_events_event_name_check;
alter table public.analytics_events add constraint analytics_events_event_name_check check(event_name in (
 'page_view','upload_started','upload_failed','share_link_copied','share_created','share_create_failed',
 'discovery_read','preview_served','mcp_initialize','mcp_request','page_served',
 'webmcp_available','webmcp_registered','webmcp_call','webmcp_result','a2a_request'
));
alter table public.analytics_events drop constraint analytics_events_transport_check;
alter table public.analytics_events add constraint analytics_events_transport_check check(transport in ('browser','http_api','mcp','webmcp','a2a'));
commit;
