-- Migration: finished_tasks_ring_no_reminder (TOD-211)
--
-- Intent: a one-off task that is finished rings no reminder, whatever day it was finished on. The
-- sweep only looked at TODAY's done marks, so a task finished on an earlier day still rang.
--
--   • due_task_reminders: a one-off task with completed_at is skipped. Repeating chores ring as
--     before. Its offset_minutes is the time really left when a reminder was brought back (below),
--     so the message doesn't name a lead time that has passed.
--   • task_reminders_untick (new trigger on tasks): what an un-tick does with a reminder whose time
--     came while the task was ticked. From the due time on, it is retired. Before the due time, it
--     rings now. If several passed, only the latest one does.
--
-- Everything else in due_task_reminders is VERBATIM from 20261224130000. Keep it based on the latest
-- body in any future re-create.
--
-- Proven against a real database by check M in scripts/check-rls-live.mjs.
--
-- ----------------------------------------------------------------------------
-- Down path (manual reversal):
--   -- re-create due_task_reminders from 20261224130000, then:
--   drop trigger if exists task_reminders_untick on public.tasks;
--   drop function if exists public.task_reminders_untick_fn();
-- ----------------------------------------------------------------------------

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
  select r.id, r.user_id, t.id, t.text, t.due, t.due_time, us.timezone,
         -- A one-off row normally fires exactly offset_minutes before the due time. A row that fires
         -- later than that reports what is left. The date bound keeps a date that no time of day
         -- fits on from raising, which would end the sweep for everybody.
         case
           when t.recurring is null and t.due <= date '9999-12-31' then
             least(
               r.offset_minutes,
               greatest(0, ceil((
                 extract(epoch from public.reminder_fire_at(
                   t.due, t.due_time, public.sweep_timezone(us.timezone), 0))
                 - extract(epoch from r.fire_at)) / 60))
             )::int
           else r.offset_minutes
         end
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
       -- one-off: not finished, on any day, and not marked done today. The mark is compared as text,
       -- never cast.
       or (
         t.completed_at is null
         and (ds.done ->> t.id::text) is distinct from 'true'
       )
     )
   order by r.fire_at
   -- Bound each sweep. Clamp the caller's value to [1, 2000] so a bad p_limit can't unbound the run.
   limit least(greatest(coalesce(p_limit, 500), 1), 2000);
$$;

revoke all on function public.due_task_reminders(int) from public, anon, authenticated;
grant execute on function public.due_task_reminders(int) to service_role;

-- ============================================================================
-- task_reminders_untick — a reminder held back by a tick
-- ============================================================================
-- DEFINER, like the other task_reminders triggers: clients may not write that table themselves
-- (20260722100000). It only touches the reminders of the tasks row that the caller just updated
-- under RLS (task_id = new.id).
create function public.task_reminders_untick_fn()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tz  text;
  v_due timestamptz;
begin
  if new.due is null or new.due_time is null or new.due > date '9999-12-31' then
    return new;
  end if;

  select timezone into v_tz from public.user_schedule where user_id = new.user_id;
  -- A zone Postgres doesn't know counts as UTC, as in the sweeps: an un-tick must not fail on it.
  v_due := public.reminder_fire_at(
    new.due, new.due_time, public.sweep_timezone(coalesce(v_tz, 'UTC')), 0);

  if v_due <= now() then
    update public.task_reminders
       set sent_at = now()
     where task_id = new.id and sent_at is null and fire_at <= now();
    return new;
  end if;

  -- Held back: the fire time has passed and the reminder never went out. Either it is still pending,
  -- or it fired while the task was ticked, when nothing is sent, and was expired an hour later.
  with held as (
    select r.id, row_number() over (order by r.fire_at desc) as n
      from public.task_reminders r
     where r.task_id = new.id
       and r.fire_at <= now()
       and (r.sent_at is null or r.fire_at >= old.completed_at)
  )
  update public.task_reminders r
     set fire_at = case when h.n = 1 then now() else r.fire_at end,
         sent_at = case when h.n = 1 then null else coalesce(r.sent_at, now()) end
    from held h
   where r.id = h.id;

  return new;
end;
$$;

revoke all on function public.task_reminders_untick_fn() from public, anon, authenticated;

create trigger task_reminders_untick
  after update of completed_at on public.tasks
  for each row
  when (old.completed_at is not null and new.completed_at is null and new.recurring is null)
  execute function public.task_reminders_untick_fn();
