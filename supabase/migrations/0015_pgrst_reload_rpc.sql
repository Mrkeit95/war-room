-- RPC that PostgREST can expose so we can force a schema cache reload
-- without touching the dashboard. Run once via REST after any DDL that
-- PostgREST hasn't picked up.
create or replace function public.pgrst_reload()
returns void
language plpgsql
security definer
as $$
begin
  perform pg_notify('pgrst', 'reload schema');
end;
$$;
notify pgrst, 'reload schema';
