-- Migration: ai_cost_booked_by_server_only (TOD-209)
--
-- Intent: only the server knows what an AI call cost, so only the server books it. ai_budget_add moves
-- two ledgers at once: the monthly pool that everybody shares (the kill-switch input) and one user's
-- own monthly sub-cap. It becomes a service_role function, like the chat transcript writes and the
-- weather cache.
--
-- Name, arguments and rules stay as they were (20260713010000): no negative amount, at most $0.20 for
-- each call, once for each usage row, booked into the month of that row. One thing changes inside: the
-- user whose ledger moves now comes from the usage row, because there is no JWT to read it from.
--
-- The Edge Functions pass adminClient() for this one call (recordUsage in _shared/guardrails.ts). The
-- checks before a call (ai_budget_check, ai_user_budget_check, ai_usage_check_and_record) stay under
-- the caller's JWT.
--
-- Deploy order: the database goes first. Until the new functions are up, the old ones get "permission
-- denied" here and carry on, because the bookkeeping is best-effort: the user sees nothing, and what is
-- spent in those minutes isn't booked.
--
-- Proven against a real database by check L in scripts/check-rls-live.mjs.
--
-- ----------------------------------------------------------------------------
-- Down path (manual reversal):
--   -- re-create public.ai_budget_add(uuid, bigint) from 20260713010000, then:
--   grant execute on function public.ai_budget_add(uuid, bigint) to authenticated;
--   -- (recordUsage must then call it with the caller's client again.)
-- ----------------------------------------------------------------------------

create or replace function public.ai_budget_add(p_usage_id uuid, p_micros bigint)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row    public.ai_usage;
  v_period text;
  v_micros bigint;
begin
  -- Carried over from 20260706: never REDUCE a ledger, and clamp positives to the per-call ceiling
  -- (~2.5× one legit call's max cost). A single add moves a ledger by ≤ $0.20.
  if p_micros < 0 then
    raise exception 'invalid_micros' using errcode = 'P0001';
  end if;

  -- Bind the increment to a REAL usage row, billed at most once. FOR UPDATE serializes concurrent
  -- calls for the same id so the billed_at check-and-set is atomic (the second caller re-reads the
  -- now-billed row and no-ops).
  select * into v_row from public.ai_usage where id = p_usage_id for update;
  if not found then
    raise exception 'usage_not_found' using errcode = 'P0001';
  end if;
  if v_row.billed_at is not null then
    return;  -- idempotent: already billed, do not double-count
  end if;

  -- Bill the slot into the period it was RATE-LIMITED in (the usage row's called_at).
  v_period := to_char((v_row.called_at at time zone 'utc'), 'YYYY-MM');
  v_micros := least(p_micros, 200000);

  update public.ai_usage set billed_at = now() where id = p_usage_id;

  -- Global monthly pool (the kill-switch input).
  insert into public.ai_budget_ledger (period, spent_micros)
  values (v_period, v_micros)
  on conflict (period) do update
    set spent_micros = public.ai_budget_ledger.spent_micros + excluded.spent_micros,
        updated_at = now();

  -- Per-user monthly sub-cap ledger (keyed on the usage row's owner, never a parameter).
  insert into public.ai_user_budget_ledger (period, user_id, spent_micros)
  values (v_period, v_row.user_id, v_micros)
  on conflict (period, user_id) do update
    set spent_micros = public.ai_user_budget_ledger.spent_micros + excluded.spent_micros,
        updated_at = now();
end;
$$;

revoke all on function public.ai_budget_add(uuid, bigint) from public, anon, authenticated;
grant execute on function public.ai_budget_add(uuid, bigint) to service_role;
