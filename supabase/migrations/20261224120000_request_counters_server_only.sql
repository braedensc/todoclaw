-- Migration: the pre-auth request counters — called by the server only, with a bound on their tables.
--
-- Two functions count requests per client address before anyone is signed in:
--   edge_ip_throttle  (20260722162000)  five Edge Functions, through _shared/ip-throttle.ts
--   invite_throttle   (20260707044212)  redeem-invite
-- This brings the first in line with the second, and gives both of their tables an upper bound.
--
--   1. edge_ip_throttle may be executed by service_role only, like invite_throttle. Its only callers
--      are our own Edge Functions; _shared/ip-throttle.ts reaches it through the service-role client
--      from the same change on.
--   2. `bucket` and `ip` are cut to 64 characters in the function, and the table refuses more. The
--      longest bucket in use has 15 characters, the longest way to write an IPv6 address 45.
--   3. Once an hour pg_cron deletes the rows that no counter looks at any more. Until now a row went
--      only when the same key came back (edge_ip_events), or never (invite_attempts).
--
-- Order of deploy: either way round works. service_role already holds EXECUTE (20260722162000), so the
-- new function code runs against the old database; and ipThrottleOk() lets a request through when the
-- call fails, so the old function code keeps answering against the new one. Until both are live,
-- requests are not counted, and none is refused that is allowed today.
--
-- ----------------------------------------------------------------------------
-- Down path (manual reversal):
--   select cron.unschedule('purge-request-counters');
--   alter table public.edge_ip_events
--     drop constraint edge_ip_events_bucket_length, drop constraint edge_ip_events_ip_length;
--   -- (keep the revoke: only the server needs this function. The body from 20260722162000 can be
--   -- restored with `create or replace`, which leaves the grants alone.)
-- ----------------------------------------------------------------------------

-- ── 1. Bound the columns ────────────────────────────────────────────────────────────────────────
-- Every counter in this table looks back 60 seconds, so what it holds is worth nothing a minute later.
-- Starting empty costs one minute of counting, and the checks need no look at old rows.
truncate table public.edge_ip_events;

alter table public.edge_ip_events
  add constraint edge_ip_events_bucket_length check (char_length(bucket) <= 64),
  add constraint edge_ip_events_ip_length check (char_length(ip) <= 64);

-- ── 2. The function: same signature, same verdicts, keys cut to what the table holds ────────────
-- Cut, not refused: a refused insert would be an error, and an error lets the request through.
create or replace function public.edge_ip_throttle(
  p_bucket         text,
  p_ip             text,
  p_limit          integer,
  p_window_seconds integer
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_bucket text := left(p_bucket, 64);
  v_ip     text := left(p_ip, 64);
  v_count  integer;
begin
  if v_ip is null or length(v_ip) = 0 then
    return true;  -- unknown IP (e.g. local serve) ⇒ neither bypass nor lock out
  end if;

  -- Housekeeping: drop this key's expired rows, so an active key never waits for the hourly job.
  delete from public.edge_ip_events
   where bucket = v_bucket and ip = v_ip
     and at <= now() - make_interval(secs => p_window_seconds);

  select count(*) into v_count
    from public.edge_ip_events
   where bucket = v_bucket and ip = v_ip
     and at > now() - make_interval(secs => p_window_seconds);

  if v_count >= p_limit then
    return false;
  end if;

  insert into public.edge_ip_events (bucket, ip) values (v_bucket, v_ip);
  return true;
end;
$$;

comment on table public.edge_ip_events is
  'Per-IP request events for the coarse Edge-Function throttle. One row per allowed request per '
  '(bucket, ip); written and read ONLY by the SECURITY DEFINER edge_ip_throttle function, which only '
  'service_role may execute. A key''s expired rows go when it returns, all others with the hourly '
  'purge-request-counters job. RLS on with no policies — no direct access.';

comment on table public.invite_attempts is
  'Per-IP redeem-attempt log behind invite_throttle. RLS on with NO grants/policies → invisible to '
  'app roles; reachable only via the DEFINER throttle function. Reads are time-windowed (10 minutes); '
  'rows older than an hour go with the hourly purge-request-counters job.';

-- ── 3. Only the server may call it ──────────────────────────────────────────────────────────────
-- Every client role by name: `from public` alone does not remove a role's own grant (20260827020000).
revoke all on function public.edge_ip_throttle(text, text, integer, integer)
  from public, anon, authenticated;
grant execute on function public.edge_ip_throttle(text, text, integer, integer) to service_role;

-- ── 4. The hourly clean-up ──────────────────────────────────────────────────────────────────────
-- An hour is 60 times the longest window here (60 seconds) and six times invite_throttle's (600), so
-- the job never touches a row that still counts. cron.schedule upserts by job name, so running this
-- again is safe. The body reads no Vault secret: it does the same on a local or fresh stack.
select cron.schedule(
  'purge-request-counters',
  '27 * * * *',
  $$
  delete from public.edge_ip_events where at < now() - interval '1 hour';
  delete from public.invite_attempts where attempted_at < now() - interval '1 hour';
  $$
);
