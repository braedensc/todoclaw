-- Migration: message_sweeps_tolerate_malformed_rows (TOD-209)
--
-- Intent: a value that one row carries must never decide whether anybody else gets their messages.
-- The minute jobs run one query for EVERYBODY, and those queries read values that clients write
-- themselves and of which only the size is checked: a switch in user_schedule.config, the done marks
-- in daily_state.done, the time zone name, a chore's anchor date and frequencyDays. Turning such a
-- value into a boolean, a local time or a date raises when it doesn't fit, and one raise ends the
-- whole query. So the sweeps no longer convert what they can compare, and they have an answer for a
-- value they can't use. A malformed value now concerns its own row only.
--
--   • notification_candidates: the switch is compared as text. Only true counts as on, which is also
--     what the dispatcher asks for before it sends (_shared/dispatch.ts, dueKind).
--   • due_task_reminders: a done mark is compared as text; the local day uses sweep_timezone().
--   • expire_stale_reminders: the next occurrence uses sweep_timezone().
--   • sweep_timezone (new): the stored zone, or UTC for a name Postgres doesn't know. Only the two
--     sweeps use it. set_task_reminder and the triggers still refuse such a zone: whoever sets a
--     reminder should see the error, not get it at another hour.
--   • next_recurring_fire_at: same answers as before for every real chore, with two bounds. The
--     cadence stops at 100 years, so that adding it can't leave the date range. And the search starts
--     at the last occurrence before today; it used to walk there from the anchor, up to 100,000 steps
--     for each row and each run, which is long when the anchor lies far back.
--
-- One conversion stays, in expire_stale_reminders: frequencyDays to a whole number. It can't raise
-- there. A reminder on a chore whose value doesn't convert can't exist, because set_task_reminder and
-- the triggers on tasks convert it first and refuse the write.
--
-- Everything else in the four functions is VERBATIM from the latest definitions:
-- 20260825173000 (notification_candidates), 20260722161000 (due_task_reminders) and 20260712000000
-- (expire_stale_reminders, next_recurring_fire_at). Keep it based on the latest body in any future
-- re-create. `create or replace` keeps the existing grants; they are restated below anyway.
--
-- Proven against a real database by check K in scripts/check-rls-live.mjs.
--
-- ----------------------------------------------------------------------------
-- Down path (manual reversal):
--   -- re-create the four functions from the migrations named above, then:
--   drop function if exists public.sweep_timezone(text);
-- ----------------------------------------------------------------------------

-- ============================================================================
-- sweep_timezone — a zone the sweeps can always compute with
-- ============================================================================
-- `when others` on purpose: whatever is wrong with the name, the answer is the same.
create function public.sweep_timezone(p_tz text)
returns text
language plpgsql
stable
set search_path = public
as $$
begin
  perform now() at time zone p_tz;
  return coalesce(p_tz, 'UTC');
exception when others then
  return 'UTC';
end;
$$;

-- No grant: only the two SECURITY DEFINER sweeps below call it, as their owner.
revoke all on function public.sweep_timezone(text) from public, anon, authenticated;

-- ============================================================================
-- next_recurring_fire_at — the next occurrence, in a bounded number of steps
-- ============================================================================
create or replace function public.next_recurring_fire_at(
  p_due    date,
  p_time   time,
  p_freq   int,
  p_offset int,
  p_tz     text
)
returns timestamptz
language plpgsql
stable
set search_path = public
as $$
declare
  v_tz     text := coalesce(p_tz, 'UTC');
  v_freq   int  := least(greatest(coalesce(p_freq, 1), 1), 36500);
  v_offset int  := greatest(coalesce(p_offset, 0), 0);
  v_fire   timestamptz;
  v_start  int;
begin
  if p_due is null or p_time is null then
    return null;  -- no anchor ⇒ no reminder (the picker is gated on a due time; defensive here)
  end if;
  if not isfinite(p_due) then
    return 'infinity'::timestamptz;  -- never. Not null: fire_at is NOT NULL, so null would raise.
  end if;

  -- Every occurrence before today is over, and an offset only makes a reminder earlier. So start near
  -- today (one cadence early, to be safe) and not at the anchor.
  v_start := greatest(((now() at time zone v_tz)::date - p_due) / v_freq - 1, 0);

  -- Each step is at least a day, so this many always get past the offset.
  for k in v_start .. v_start + v_offset / 1440 + 5 loop
    v_fire := (((p_due + (k * v_freq))::timestamp + p_time) at time zone v_tz)
              - make_interval(mins => v_offset);
    exit when v_fire > now();
  end loop;
  return v_fire;
end;
$$;

-- ============================================================================
-- notification_candidates — who may get a daily message
-- ============================================================================
create or replace function public.notification_candidates()
returns table (user_id uuid, timezone text, notifications jsonb)
language sql
security definer
set search_path = public
as $$
  select us.user_id, us.timezone, us.config -> 'notifications'
  from public.user_schedule us
  -- Compared as text, never cast: this one query decides for everybody.
  where (us.config -> 'notifications' ->> 'enabled') = 'true'
    and exists (
      select 1 from public.push_subscriptions ps where ps.user_id = us.user_id
    )
    and not exists (
      -- Guests never get a proactive AI push (TOD-84). is_anonymous defaults to false, so a row
      -- with a null column (older auth schemas) is treated as authenticated, not anonymous.
      select 1 from auth.users au where au.id = us.user_id and au.is_anonymous = true
    );
$$;

revoke all on function public.notification_candidates() from public, anon, authenticated;
grant execute on function public.notification_candidates() to service_role;

-- ============================================================================
-- due_task_reminders — the minute sweep
-- ============================================================================
create or replace function public.due_task_reminders(p_limit int default 500)
returns table (
  id             uuid,
  user_id        uuid,
  task_id        uuid,
  task_text      text,
  due            date,
  due_time       time,
  timezone       text,
  offset_minutes int
)
language sql
security definer
set search_path = public
as $$
  select r.id, r.user_id, t.id, t.text, t.due, t.due_time, us.timezone, r.offset_minutes
    from public.task_reminders r
    join public.tasks t on t.id = r.task_id
    join public.user_schedule us on us.user_id = r.user_id
    left join public.daily_state ds
      on ds.user_id = r.user_id
     and ds.date = (now() at time zone public.sweep_timezone(us.timezone))::date
   where r.sent_at is null
     and r.fire_at <= now()
     and r.fire_at > now() - interval '60 minutes'
     and t.deleted_at is null
     and t.due is not null
     and t.due_time is not null
     -- dormant (future start date, user's local day) ⇒ no push (from 20260717120000_task_start_date)
     and (
       t.start_date is null
       or t.start_date <= (now() at time zone public.sweep_timezone(us.timezone))::date
     )
     and (
       -- recurring: fixed-cadence, fires regardless of done-today
       t.recurring is not null
       -- one-off: not already done today. Compared as text, never cast (see the header).
       or (ds.done ->> t.id::text) is distinct from 'true'
     )
   order by r.fire_at
   -- Bound each sweep. Clamp the caller's value to [1, 2000] so a bad p_limit can't unbound the run.
   limit least(greatest(coalesce(p_limit, 500), 1), 2000);
$$;

revoke all on function public.due_task_reminders(int) from public, anon, authenticated;
grant execute on function public.due_task_reminders(int) to service_role;

-- ============================================================================
-- expire_stale_reminders — one-off rows retire, recurring rows advance
-- ============================================================================
create or replace function public.expire_stale_reminders()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count int;
begin
  with retired as (
    update public.task_reminders r
       set sent_at = now()
      from public.tasks t
     where r.sent_at is null
       and r.fire_at <= now() - interval '60 minutes'
       and t.id = r.task_id
       and t.recurring is null
     returning 1
  ),
  advanced as (
    update public.task_reminders r
       set fire_at = public.next_recurring_fire_at(
                       t.due, t.due_time,
                       (t.recurring ->> 'frequencyDays')::int, r.offset_minutes,
                       public.sweep_timezone(us.timezone))
      from public.tasks t, public.user_schedule us
     where r.sent_at is null
       and r.fire_at <= now() - interval '60 minutes'
       and t.id = r.task_id
       and us.user_id = r.user_id
       and t.recurring is not null
     returning 1
  )
  select (select count(*) from retired) + (select count(*) from advanced) into v_count;
  return v_count;
end;
$$;

revoke all on function public.expire_stale_reminders() from public, anon, authenticated;
grant execute on function public.expire_stale_reminders() to service_role;
