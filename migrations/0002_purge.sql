-- ============================================================================
-- Catch v0 — migration 0002: expiry purge
-- ----------------------------------------------------------------------------
-- Strategy: pg_cron (chosen — see README "Expiry purge" for rationale).
--   * pg_cron ships with every Supabase plan but must be enabled explicitly.
--   * Everything below is guarded: if pg_cron cannot be enabled, the
--     migration still succeeds, raises a NOTICE, and the fallback path
--     (POST /catch/api/purge + any external scheduler) stays available.
--   * purge_expired() deletes expired BINS; requests go with them via
--     ON DELETE CASCADE. Returns the number of bins purged.
-- ============================================================================

create or replace function public.purge_expired()
returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  n bigint;
begin
  with deleted as (
    delete from public.bins b
    where b.expires_at <= now()
    returning 1
  )
  select count(*) into n from deleted;
  return n;
end;
$$;

revoke execute on function public.purge_expired() from public, anon, authenticated;
grant  execute on function public.purge_expired() to service_role, postgres;

comment on function public.purge_expired() is
  'Catch v0: delete bins past expires_at (requests cascade). Returns bins purged.';

-- ---------------------------------------------------------------------------
-- Enable pg_cron (best-effort) and schedule the purge every 5 minutes.
-- Idempotent: re-running unschedules + reschedules the job.
-- ---------------------------------------------------------------------------
do $$
begin
  -- 1. Try to enable pg_cron (Supabase installs it in `extensions`; newer
  --    projects may prefer `pg_catalog`. Try both, tolerate failure.)
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    begin
      create extension pg_cron with schema extensions;
    exception when others then
      begin
        create extension pg_cron with schema pg_catalog;
      exception when others then
        raise notice 'catch: could not enable pg_cron (%). Using fallback purge (README §Expiry purge).', sqlerrm;
      end;
    end;
  end if;

  -- 2. Schedule (idempotent).
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    begin
      perform cron.unschedule('catch-purge-expired');
    exception when others then
      null; -- job did not exist yet
    end;
    perform cron.schedule(
      'catch-purge-expired',
      '*/5 * * * *',
      'select public.purge_expired();'
    );
    raise notice 'catch: purge scheduled every 5 minutes via pg_cron.';
  else
    raise notice 'catch: pg_cron unavailable — schedule POST /catch/api/purge externally (README §Expiry purge).';
  end if;
end
$$;

-- One-time cleanup of anything already expired (also validates the function).
select public.purge_expired();