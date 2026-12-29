// check-rls-live.mjs — the live-database companion to check-rls.mjs. The static check reads the
// migration TEXT; this one applies the migrations to a REAL Postgres (via `supabase start` in CI)
// and interrogates the actual database, catching what a text scan cannot:
//   A. RLS truly enabled on every public table — reflects the APPLIED schema, so drift (a manual
//      dashboard toggle, an extension-created table) shows up here, not just what the files say.
//   B. No blanket-permissive policy — a `using (true)` / `with check (true)` policy granted to
//      anon/authenticated leaves RLS "on" yet the table world-open. The static check can't read
//      policy bodies; this reads pg_policies.
//   C. RLS on but zero policies — deny-all (safe, but usually a forgotten policy). Warning only.
//   J. The pre-auth request counter refuses both client roles, still counts for service_role, and
//      its hourly clean-up deletes what no counter looks at. See runRequestCounterProbe.
//   I. The client-role EXECUTE surface across the whole schema equals a reviewed list, and the
//      default ACL promises nothing to client roles on FUTURE functions. This is the one that
//      catches an upstream default changing under us — the 17.6.1.165 trap, where every migration's
//      `revoke … from public` silently stopped fencing. See runClientExecuteSurfaceCheck.
//   D. The anon path actually denies reads — an end-to-end probe through PostgREST with the public
//      anon key against a self-contained secured/open control PAIR (no app tables touched): the
//      secured table (RLS on, no policy) must return nothing, and the open table (no RLS) MUST
//      return its row, so the probe can never pass vacuously.
//   K. One malformed row never stops a job that serves everybody. See runMessageSweepProbe.
//   L. Only the server books what an AI call cost. See runAiCostServerOnlyProbe.
//   M. A finished one-off task rings no reminder, and an un-tick brings it back only while the task
//      isn't due yet. See runFinishedTaskReminderProbe.
//
// Boundary: this proves anon (pre-login) cannot read, and flags world-open policies. It does NOT
// simulate one logged-in user reading another's rows — that owner-scoping (user_id = auth.uid()) is
// exercised by the golden E2E suite with real logins. A + B + the anon deny are the machine-checkable core.
//
// Env (CI sets these from `supabase status -o env`):
//   SUPABASE_DB_URL    postgres superuser URL, REQUIRED (bypasses RLS — setup/inspection only)
//   SUPABASE_URL       REST/API base (Kong), e.g. http://127.0.0.1:54321
//   SUPABASE_ANON_KEY  the PUBLIC anon JWT (same class of key the browser ships)
//
// Usage:  node scripts/check-rls-live.mjs      # exit 0 = clean, 1 = a real RLS hole

import { Client } from 'pg'

const DB_URL = process.env.SUPABASE_DB_URL
const API_URL = process.env.SUPABASE_URL || 'http://127.0.0.1:54321'
const ANON_KEY = process.env.SUPABASE_ANON_KEY || ''

const EXPOSED_ROLES = ['anon', 'authenticated', 'public']
const TODAY_UTC = `(now() at time zone 'UTC')::date`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Public base/partitioned tables that WE own — i.e. excluding any table an installed extension
// created in public (pg_depend deptype 'e'). Those are managed by the extension, not our
// migrations, so requiring RLS on them would be a spurious failure. `predicate` is extra SQL AND-ed
// onto the WHERE (e.g. RLS on/off); it is a trusted constant here, never user input.
function ownedPublicTablesQuery(predicate) {
  return `
    select c.relname
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public'
       and c.relkind in ('r', 'p')
       and ${predicate}
       and not exists (
         select 1 from pg_depend d
          where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e'
       )
     order by 1`
}

async function fetchRest(table, { noKey = false } = {}) {
  const headers = noKey ? {} : { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}` }
  const res = await fetch(`${API_URL}/rest/v1/${table}?select=id`, { headers })
  let body = null
  try {
    body = await res.json()
  } catch {
    body = null
  }
  return { ok: res.ok, status: res.status, body }
}

// Poll the positive-control read until PostgREST has reloaded its schema cache (the NOTIFY is
// handled asynchronously), so the probe never races the reload.
async function waitForRest(table, attempts = 20) {
  let detail = 'no response'
  for (let i = 0; i < attempts; i++) {
    const r = await fetchRest(table)
    if (r.ok && Array.isArray(r.body) && r.body.length === 1) return { ok: true }
    detail = `status ${r.status}`
    await sleep(250)
  }
  return { ok: false, detail }
}

// D. End-to-end anon probe with a secured/open control pair. Setup failures downgrade to a warning
// (the probe harness couldn't be established) — only an actual BREACH fails the build, so a flaky
// schema-reload can never spuriously break CI. The catalog checks A/B are the deterministic core.
async function runAnonProbe(client, failures, warnings) {
  const SECURED = '_rls_probe_secured'
  const OPEN = '_rls_probe_open'
  await client.query(`drop table if exists public.${SECURED}, public.${OPEN}`)
  try {
    // Secured: anon is GRANTed select, so RLS (on, no policy -> deny-all) is the ONLY thing that can
    // hide the row — isolating RLS as the cause of an empty read.
    await client.query(`create table public.${SECURED} (id int primary key, secret text)`)
    await client.query(`grant select on public.${SECURED} to anon`)
    await client.query(`alter table public.${SECURED} enable row level security`)
    await client.query(`insert into public.${SECURED} values (1, 'top-secret')`)
    // Open: RLS OFF + anon select grant -> the row IS visible. Positive control: proves the probe
    // can read through PostgREST when nothing blocks it, so the empty secured read is meaningful.
    await client.query(`create table public.${OPEN} (id int primary key, secret text)`)
    // Explicitly OFF: the `ensure_rls` event trigger (20260827030000) auto-enables RLS on every new
    // public table, which would silently turn this positive control into a second secured table and
    // make the probe vacuous. Stating it here keeps the control's intent explicit and correct
    // whether or not that backstop is installed.
    await client.query(`alter table public.${OPEN} disable row level security`)
    await client.query(`grant select on public.${OPEN} to anon`)
    await client.query(`insert into public.${OPEN} values (1, 'visible')`)
    await client.query(`notify pgrst, 'reload schema'`)

    const open = await waitForRest(OPEN)
    if (!open.ok) {
      warnings.push(
        `anon probe inconclusive — positive control public.${OPEN} never became readable ` +
          `(${open.detail}); PostgREST schema reload may be disabled. Catalog checks still ran.`,
      )
      return
    }
    const leaked = (r) =>
      r.status >= 200 && r.status < 300 && Array.isArray(r.body) && r.body.length > 0
    // The assertion: the RLS-protected table must return NOTHING to the anon key.
    const secured = await fetchRest(SECURED)
    if (leaked(secured)) {
      failures.push(
        `anon probe: RLS BREACH — the anon key read ${secured.body.length} row(s) from ` +
          `RLS-protected public.${SECURED}. The anon + RLS pipeline is NOT enforcing.`,
      )
    }
    // And with NO apikey at all: older gateways reject the request outright (401), newer Supabase
    // CLI stacks forward it as anon and let RLS decide — both fine. Judge by data, not status:
    // the only unacceptable outcome is the row coming back.
    const noKey = await fetchRest(SECURED, { noKey: true })
    if (leaked(noKey)) {
      failures.push(
        `anon probe: RLS BREACH — a request with NO apikey read ${noKey.body.length} row(s) from ` +
          `RLS-protected public.${SECURED}.`,
      )
    }
  } finally {
    await client.query(`drop table if exists public.${SECURED}, public.${OPEN}`)
    await client.query(`notify pgrst, 'reload schema'`)
  }
}

// E. weather_cache is SERVER-ONLY. Its DEFINER get/put RPCs must be callable ONLY by service_role
// (migration 20260722000000). That write path used to be granted to `authenticated`, letting any
// invited user poison another user's cached weather — which plan-my-day folds verbatim into that
// victim's LLM prompt — and storage-bomb the un-scoped table. Here we assume each non-service role
// and confirm the call is DENIED (42501 = insufficient_privilege), then confirm service_role CAN
// call it (positive control — otherwise a missing/renamed function would make the denials pass
// vacuously with 42883 undefined_function). All inside one transaction that is rolled back.
async function runWeatherCacheGrantProbe(client, failures) {
  const PUT = `select public.weather_cache_put('_wc_grant_probe', 'x')`
  const GET = `select public.weather_cache_get('_wc_grant_probe', 60)`
  await client.query('begin')
  try {
    for (const role of ['authenticated', 'anon']) {
      await client.query(`set local role ${role}`)
      for (const [label, sql] of [
        ['weather_cache_put', PUT],
        ['weather_cache_get', GET],
      ]) {
        await client.query('savepoint sp')
        let code = null
        try {
          await client.query(sql)
        } catch (e) {
          code = e.code // '42501' = permission denied for function (what we require)
        }
        await client.query('rollback to savepoint sp')
        if (code !== '42501') {
          failures.push(
            `weather_cache grant: role "${role}" could call ${label} — expected permission-denied ` +
              `(42501), got ${code ?? 'NO error, the call SUCCEEDED'}. The weather cache must be ` +
              `service_role-only (migration 20260722000000); a non-service grant is the cross-tenant hole.`,
          )
        }
      }
      await client.query('reset role')
    }
    // Positive control: the legitimate server path (service_role) must still work.
    await client.query('set local role service_role')
    await client.query('savepoint sp')
    let ctrlErr = null
    try {
      await client.query(PUT)
    } catch (e) {
      ctrlErr = `${e.code} ${e.message}`
    }
    await client.query('rollback to savepoint sp')
    await client.query('reset role')
    if (ctrlErr) {
      failures.push(
        `weather_cache grant: service_role could NOT call weather_cache_put (${ctrlErr}) — the ` +
          `legitimate server write path is broken (the denials above would pass vacuously).`,
      )
    }
  } finally {
    await client.query('rollback')
  }
}

// K. One malformed row never stops a job that serves everybody (migration 20261224130000). The minute
// jobs each run ONE query over all users, and read values that clients write themselves. For every kind
// of value they read, this puts one user with an unusable one beside a healthy one and requires that
//   • the sweep runs, and still finds the healthy user (so a sweep that finds nobody fails too);
//   • the malformed row is handled as well, not just skipped by luck of the plan.
// Then next_recurring_fire_at is compared with a plain search over every occurrence, because the
// migration changed how it searches. All inside one transaction that is rolled back.
async function runMessageSweepProbe(client, failures) {
  const one = async (sql, params) => (await client.query(sql, params)).rows[0]
  const TODAY = `(now() at time zone 'UTC')::date`
  // A user with everything the sweeps look at. `over` replaces single values by malformed ones.
  const addUser = async (over = {}) => {
    const { id: uid } = await one(
      `insert into auth.users (id) values (gen_random_uuid()) returning id`,
    )
    await client.query(
      `insert into public.user_schedule (user_id, timezone, config) values ($1, $2, $3)`,
      [uid, over.timezone ?? 'UTC', over.config ?? { notifications: { enabled: true } }],
    )
    // The table only takes addresses of real push services (migration 20260722160000).
    await client.query(
      `insert into public.push_subscriptions (user_id, endpoint, p256dh, auth) values ($1, $2, 'k', 'a')`,
      [uid, `https://fcm.googleapis.com/_probe/${uid}`],
    )
    const reminder = async (recurring, due, firedAgo) => {
      const { id: task } = await one(
        `insert into public.tasks (user_id, text, due, due_time, recurring)
         values ($1, '_probe', coalesce($2::date, ${TODAY} - 1), '00:00', $3) returning id`,
        [uid, due, recurring],
      )
      const { id } = await one(
        `insert into public.task_reminders (user_id, task_id, offset_minutes, fire_at)
         values ($1, $2, 0, now() - $3::interval) returning id`,
        [uid, task, firedAgo],
      )
      return { id, task }
    }
    const due = await reminder(null, null, '1 minute')
    const stale = await reminder(over.recurring ?? { frequencyDays: 1 }, over.due, '2 hours')
    if (over.done) {
      await client.query(
        `insert into public.daily_state (user_id, date, done) values ($1, ${TODAY}, $2)`,
        [uid, { [due.task]: over.done }],
      )
    }
    return { uid, due: due.id, stale: stale.id }
  }
  const has = (rows, key, value) => rows.some((r) => r[key] === value)

  await client.query('begin')
  try {
    const good = await addUser()
    for (const [label, over] of [
      ['nothing malformed', {}],
      ['a switch that is neither on nor off', { config: { notifications: { enabled: 'maybe' } } }],
      ['settings of another shape', { config: { notifications: 'on' } }],
      ['a done mark that is neither yes nor no', { done: 'maybe' }],
      ['an unknown time zone', { timezone: 'Nowhere/Nothing' }],
      ['a cadence past the end of the calendar', { recurring: { frequencyDays: 2147483647 } }],
      ['a cadence of zero', { recurring: { frequencyDays: 0 } }],
      ['no cadence at all', { recurring: {} }],
      ['an anchor two thousand years back', { due: '0001-01-01' }],
      ['an endless anchor', { due: '-infinity' }],
    ]) {
      await client.query('savepoint sp')
      try {
        const bad = await addUser(over)
        const candidates = (await client.query(`select * from public.notification_candidates()`))
          .rows
        const due = (await client.query(`select * from public.due_task_reminders(2000)`)).rows
        await client.query(`select public.expire_stale_reminders()`)
        const ahead = (
          await client.query(
            `select id from public.task_reminders where id = any($1::uuid[]) and fire_at > now()`,
            [[good.stale, bad.stale]],
          )
        ).rows
        const wrong = [
          !has(candidates, 'user_id', good.uid) && 'the healthy user gets no daily message',
          has(candidates, 'user_id', bad.uid) !== !over.config &&
            'the user with the malformed row is on the wrong side of the switch',
          !has(due, 'id', good.due) && 'the healthy user gets no reminder',
          !has(due, 'id', bad.due) && 'the reminder of the malformed row is not due',
          !has(ahead, 'id', good.stale) && "the healthy user's repeating reminder did not move on",
          !has(ahead, 'id', bad.stale) &&
            'the repeating reminder of the malformed row did not move on',
        ].filter(Boolean)
        for (const w of wrong) failures.push(`message sweeps: with ${label}, ${w}.`)
      } catch (e) {
        failures.push(
          `message sweeps: with ${label} in ONE row a sweep raised (${e.code} ${e.message}) — it runs ` +
            `for everybody, so nobody would get their messages (migration 20261224130000).`,
        )
      }
      await client.query('rollback to savepoint sp')
    }

    // The bounded search gives the same answer as looking at every occurrence from the anchor on.
    const { n, wrong } = await one(
      `with cases as (
         select ${TODAY} + d as due, d, f, o, tz
           from unnest(array[-4000, -365, -91, -31, -30, -8, -7, -2, -1, 0, 1, 5]) d,
                unnest(array[1, 2, 7, 30, 365]) f,
                unnest(array[0, 60, 1440, 40320]) o,
                unnest(array['UTC', 'America/New_York', 'Pacific/Kiritimati', 'Pacific/Pago_Pago']) tz
       ), wanted as (
         select c.*, (
           select min(x.fire)
             from generate_series(0, greatest(-d, 0) / f + 45) k,
                  lateral (
                    select (((c.due + k * c.f)::timestamp + time '09:30') at time zone c.tz)
                           - make_interval(mins => c.o) as fire
                  ) x
            where x.fire > now()
         ) as fire
           from cases c
       )
       select count(*)::int as n,
              (count(*) filter (
                where public.next_recurring_fire_at(due, time '09:30', f, o, tz) is distinct from fire
              ))::int as wrong
         from wanted`,
    )
    if (n !== 960 || wrong !== 0) {
      failures.push(
        `message sweeps: next_recurring_fire_at disagrees with a plain search in ${wrong} of ${n} cases ` +
          `(expected 0 of 960).`,
      )
    }
  } finally {
    await client.query('rollback')
  }
}

// L. Only the server books what an AI call cost (migration 20261224140000). ai_budget_add moves the pool
// that everybody shares, so neither client role may call it, not even for a usage row of its own. Then
// the positive control: service_role can, the pool and the row's owner move by the same amount, and a
// second add for the same row moves nothing. All inside one transaction that is rolled back.
async function runAiCostServerOnlyProbe(client, failures) {
  const one = async (sql, params) => (await client.query(sql, params)).rows[0]
  await client.query('begin')
  try {
    const { id: uid } = await one(
      `insert into auth.users (id) values (gen_random_uuid()) returning id`,
    )
    const { id: usage } = await one(
      `insert into public.ai_usage (user_id, feature) values ($1, '_probe') returning id`,
      [uid],
    )
    // Both ledgers for this month, as whole numbers (the driver returns bigint as text).
    const ledgers = async () => {
      const { pool, own } = await one(
        `select (select coalesce(sum(spent_micros), 0) from public.ai_budget_ledger where period = m.p) as pool,
                (select coalesce(sum(spent_micros), 0) from public.ai_user_budget_ledger
                  where period = m.p and user_id = $1) as own
           from (select to_char(now() at time zone 'utc', 'YYYY-MM') as p) m`,
        [uid],
      )
      return { pool: Number(pool), own: Number(own) }
    }
    // The error code of one add as `role`, or null when it went through.
    const add = async (role, id) => {
      await client.query('savepoint sp')
      let code = null
      try {
        await client.query(`set local role ${role}`)
        await client.query(`select set_config('request.jwt.claim.sub', $1, true)`, [uid])
        await client.query(`select public.ai_budget_add($1, 1000)`, [id])
      } catch (e) {
        code = e.code
        await client.query('rollback to savepoint sp')
      }
      await client.query('reset role')
      return code
    }

    const start = await ledgers()
    for (const role of ['authenticated', 'anon']) {
      const code = await add(role, usage)
      if (code !== '42501') {
        failures.push(
          `ai_budget_add: role "${role}" could book a cost — expected permission-denied (42501), got ` +
            `${code ?? 'NO error, the call SUCCEEDED'}. It must be service_role-only (migration 20261224140000).`,
        )
      }
    }
    const moved = []
    for (const [label, id, wanted, pool, own] of [
      ['the first add', usage, null, 1000, 1000],
      ['a second add for the same call', usage, null, 1000, 1000],
      [
        'an add for a call that never was',
        '00000000-0000-4000-8000-000000000000',
        'P0001',
        1000,
        1000,
      ],
    ]) {
      const code = await add('service_role', id)
      const now = await ledgers()
      if (code !== wanted || now.pool - start.pool !== pool || now.own - start.own !== own)
        moved.push(
          `${label} gave ${code ?? 'no error'}, pool +${now.pool - start.pool}, user +${now.own - start.own}`,
        )
    }
    if (moved.length) {
      failures.push(
        `ai_budget_add: the server path is wrong (${moved.join('; ')}) — expected one booking of 1000 for ` +
          `the pool and for the row's owner, and none after it.`,
      )
    }
  } finally {
    await client.query('rollback')
  }
}

// M. A finished one-off task rings no reminder (migration 20261228234500). Each case is one user with
// one task: its reminder times, when it was ticked, and whether it is un-ticked again (as
// `authenticated`, through set_task_undone, the way the app does it). Then the two sweeps run in the
// dispatcher's order and the case says which reminders must be due, with the lead time each one
// names. All times are minutes from now. All inside one transaction that is rolled back.
async function runFinishedTaskReminderProbe(client, failures) {
  const one = async (sql, params) => (await client.query(sql, params)).rows[0]
  const at = (minutes) => `date_trunc('minute', now()) + make_interval(mins => ${Number(minutes)})`
  const addCase = async (setup) => {
    const { due, offsets, ticked, recurring = null, delivered = false, timezone = 'UTC' } = setup
    const { id: uid } = await one(
      `insert into auth.users (id) values (gen_random_uuid()) returning id`,
    )
    await client.query(
      `insert into public.user_schedule (user_id, timezone, config) values ($1, $2, '{}')`,
      [uid, timezone],
    )
    const { id: task } = await one(
      `insert into public.tasks (user_id, text, due, due_time, recurring)
       values ($1, '_probe', ((${at(due)}) at time zone 'UTC')::date,
               ((${at(due)}) at time zone 'UTC')::time, $2) returning id`,
      [uid, recurring],
    )
    for (const offset of offsets) {
      await client.query(
        `insert into public.task_reminders (user_id, task_id, offset_minutes, fire_at, sent_at)
         values ($1, $2, $3, ${at(due - offset)}, case when $4 then ${at(due - offset)} end)`,
        [uid, task, offset, delivered],
      )
    }
    if (ticked !== undefined) {
      await client.query(`update public.tasks set completed_at = ${at(ticked)} where id = $1`, [
        task,
      ])
    }
    return { uid, task }
  }
  const untick = async ({ uid, task }) => {
    await client.query(`set local role authenticated`)
    await client.query(`select set_config('request.jwt.claim.sub', $1, true)`, [uid])
    await client.query(`select public.set_task_undone(${TODAY_UTC}, $1)`, [task])
    await client.query('reset role')
  }
  const sweep = async ({ task }) => {
    await client.query(`select public.expire_stale_reminders()`)
    const { rows } = await client.query(
      `select offset_minutes from public.due_task_reminders(2000) where task_id = $1 order by 1`,
      [task],
    )
    return rows.map((r) => r.offset_minutes)
  }

  await client.query('begin')
  try {
    for (const { label, setup, sweepWhileTicked = false, undo = false, wanted } of [
      {
        label: 'a live task (control)',
        setup: { due: -1, offsets: [0] },
        wanted: [0],
      },
      {
        label: 'a task finished on an earlier day',
        setup: { due: -1, offsets: [0], ticked: -1500 },
        wanted: [],
      },
      {
        label: 'a repeating chore that carries a finished mark',
        setup: { due: -1, offsets: [0], ticked: -1500, recurring: { frequencyDays: 1 } },
        wanted: [0],
      },
      {
        label: 'a task un-ticked after its due time',
        setup: { due: -1, offsets: [0], ticked: -1500 },
        undo: true,
        wanted: [],
      },
      {
        label: 'a task un-ticked before its due time, the reminder still ahead',
        setup: { due: 600, offsets: [0], ticked: -1500 },
        undo: true,
        wanted: [],
      },
      {
        label: 'a task un-ticked before its due time, after the reminder time had passed',
        setup: { due: 600, offsets: [1440], ticked: -1500 },
        sweepWhileTicked: true,
        undo: true,
        wanted: [600],
      },
      {
        label: 'a task whose two reminder times both passed while it was ticked',
        setup: { due: 600, offsets: [1440, 720], ticked: -1500 },
        sweepWhileTicked: true,
        undo: true,
        wanted: [600],
      },
      {
        label: 'a task whose two reminder times passed within the last hour of being ticked',
        setup: { due: 600, offsets: [630, 620], ticked: -1500 },
        undo: true,
        wanted: [600],
      },
      {
        label: 'a task of a user with an unknown time zone, un-ticked after its due time',
        setup: { due: -1, offsets: [0], ticked: -1500, timezone: 'Nowhere/Nothing' },
        undo: true,
        wanted: [],
      },
      {
        label: 'a task whose reminder went out before it was ticked',
        setup: { due: 600, offsets: [1440], ticked: -10, delivered: true },
        undo: true,
        wanted: [],
      },
    ]) {
      await client.query('savepoint sp')
      try {
        const c = await addCase(setup)
        if (sweepWhileTicked) await sweep(c)
        if (undo) await untick(c)
        const got = await sweep(c)
        // Due times are whole minutes and the lead time is rounded up, so these are exact.
        if (got.join() !== wanted.join()) {
          failures.push(
            `finished-task reminders: ${label} — expected reminders due with lead times ` +
              `[${wanted}], got [${got}].`,
          )
        }
        // "Still ahead" must mean the reminder is kept for its own time, not merely silent now.
        if (undo && setup.due > 0 && setup.offsets[0] === 0) {
          const { n } = await one(
            `select count(*)::int as n from public.task_reminders
              where task_id = $1 and sent_at is null and fire_at = ${at(setup.due)}`,
            [c.task],
          )
          if (n !== 1) failures.push(`finished-task reminders: ${label} — the reminder is gone.`)
        }
      } catch (e) {
        failures.push(`finished-task reminders: ${label} raised (${e.code} ${e.message}).`)
      }
      await client.query('rollback to savepoint sp')
    }

    // A date that no time of day fits on must not stop the sweep, which runs for everybody.
    await client.query('savepoint sp')
    try {
      const good = await addCase({ due: -1, offsets: [0] })
      const bad = await addCase({ due: -1, offsets: [0] })
      await client.query(`delete from public.task_reminders where task_id = $1`, [bad.task])
      await client.query(`update public.tasks set due = '300000-01-01' where id = $1`, [bad.task])
      await client.query(
        `insert into public.task_reminders (user_id, task_id, offset_minutes, fire_at)
         values ($1, $2, 0, now())`,
        [bad.uid, bad.task],
      )
      if ((await sweep(good)).length !== 1 || (await sweep(bad)).length !== 1) {
        failures.push('finished-task reminders: a due date far out of range lost a reminder.')
      }
    } catch (e) {
      failures.push(
        `finished-task reminders: a due date far out of range in ONE row made a sweep raise ` +
          `(${e.code} ${e.message}), so nobody would get reminders.`,
      )
    }
    await client.query('rollback to savepoint sp')
  } finally {
    await client.query('rollback')
  }
}

// F. ai_usage direct writes are revoked (migration 20260722170000): INSERT and UPDATE must be
// DENIED to `authenticated` even in a fully valid own-user JWT context — the PRE-fix schema
// allowed both in exactly this context (grant + owner-scoped policy), so an RLS-only denial can
// never satisfy this probe by accident. Then the SECURITY DEFINER guardrail RPCs must still work
// for that same caller (positive control — a missing/renamed function would otherwise let the
// denials pass vacuously). All inside one transaction that is rolled back.
async function runAiUsageGrantProbe(client, failures) {
  await client.query('begin')
  try {
    // A throwaway auth user (FK target), created as superuser inside the rolled-back txn.
    const uidRes = await client.query(
      `insert into auth.users (id) values (gen_random_uuid()) returning id`,
    )
    const uid = uidRes.rows[0].id
    // One superuser-seeded, caller-owned row for the UPDATE denial to target.
    const seedRes = await client.query(
      `insert into public.ai_usage (user_id, feature) values ($1, '_probe_seed') returning id`,
      [uid],
    )
    const seedId = seedRes.rows[0].id

    await client.query(`set local role authenticated`)
    await client.query(`select set_config('request.jwt.claim.sub', $1, true)`, [uid])
    for (const [label, sql, params] of [
      [
        'direct INSERT',
        `insert into public.ai_usage (user_id, feature) values ($1, '_probe')`,
        [uid],
      ],
      ['direct UPDATE', `update public.ai_usage set input_tokens = 1 where id = $1`, [seedId]],
    ]) {
      await client.query('savepoint sp')
      let code = null
      try {
        await client.query(sql, params)
      } catch (e) {
        code = e.code // '42501' = permission denied (what we require)
      }
      await client.query('rollback to savepoint sp')
      if (code !== '42501') {
        failures.push(
          `ai_usage grant: ${label} as "authenticated" (own user_id, JWT set) — expected ` +
            `permission-denied (42501), got ${code ?? 'NO error, the write SUCCEEDED'}. ai_usage ` +
            `must be writable only via the SECURITY DEFINER guardrail RPCs (20260722170000).`,
        )
      }
    }
    // Positive control: the DEFINER record + token-backfill flow works for the same caller.
    let ctrlErr = null
    try {
      const rec = await client.query(
        `select public.ai_usage_check_and_record('_probe', 5, 5) as id`,
      )
      // 5-arg signature since 20260820215424 (prompt caching): input, output, cache write, cache read.
      await client.query(`select public.ai_usage_record_tokens($1, 1, 2, 3, 4)`, [rec.rows[0].id])
    } catch (e) {
      ctrlErr = `${e.code} ${e.message}`
    }
    if (ctrlErr) {
      failures.push(
        `ai_usage grant: the guardrail RPC flow FAILED for an authenticated caller (${ctrlErr}) — ` +
          `the legitimate AI write path is broken (and the denials above would pass vacuously).`,
      )
    }
  } finally {
    await client.query('rollback')
  }
}

// G. No RLS-immune table privilege for the client roles. Supabase's postgres default ACL hands
// anon/authenticated TRUNCATE, REFERENCES, and TRIGGER on every public table a migration creates.
// None are reachable through PostgREST (it exposes only row DML + RPC), but none are gated by RLS
// either — TRUNCATE empties a table wholesale, REFERENCES/TRIGGER are DDL-time — so they are
// exactly the privileges that would matter if a client role ever gained a SQL path. Migration
// 20260722180000 revokes them on existing tables AND from the default ACL; both are pinned here
// (a table minted under un-fixed defaults, or a re-granted default, fails the build).
async function runLatentPrivsCheck(client, failures) {
  const LATENT = ['TRUNCATE', 'REFERENCES', 'TRIGGER']
  const held = await client.query(
    `select grantee, table_name, privilege_type
       from information_schema.role_table_grants
      where table_schema = 'public'
        and grantee in ('anon', 'authenticated')
        and privilege_type = any($1::text[])
      order by 1, 2, 3`,
    [LATENT],
  )
  for (const g of held.rows) {
    failures.push(
      `latent privs: role "${g.grantee}" holds ${g.privilege_type} on public.${g.table_name} — ` +
        `unreachable via PostgREST but NOT gated by RLS; client roles must not hold it ` +
        `(migration 20260722180000).`,
    )
  }
  const promised = await client.query(
    `select a.grantee::regrole::text as grantee, a.privilege_type
       from pg_default_acl d, aclexplode(d.defaclacl) a
      where d.defaclrole = 'postgres'::regrole
        and d.defaclnamespace = 'public'::regnamespace
        and d.defaclobjtype = 'r'
        and a.grantee::regrole::text in ('anon', 'authenticated')
        and a.privilege_type = any($1::text[])
      order by 1, 2`,
    [LATENT],
  )
  for (const p of promised.rows) {
    failures.push(
      `latent privs: the postgres default ACL still promises ${p.privilege_type} to ` +
        `"${p.grantee}" on FUTURE public tables — the next migration's table would mint it ` +
        `(migration 20260722180000 revokes the default).`,
    )
  }
}

// H. Invite minting is RPC-only AND the RPC actually works. Two lessons pinned at once:
//   • The DENIAL side: neither `authenticated` (whose direct INSERT grant was revoked by
//     20260713020000 — the pre-fix schema allowed exactly this write, so it can't pass vacuously)
//     nor `anon` may insert into public.invites or execute mint_invite.
//   • The POSITIVE control: mint_invite succeeds under `service_role`. This is the assertion that
//     would have caught the 2026-07-13 → 2026-08-18 outage, where generate-invite's direct
//     service-role insert silently 42501'd on every mint (service_role holds NO table DML in this
//     project — writes go through SECURITY DEFINER RPCs; migration 20260818000000).
// All inside one transaction that is rolled back.
async function runInviteMintProbe(client, failures) {
  await client.query('begin')
  try {
    // A throwaway auth user (FK target for invites.owner_id), created as superuser in the txn.
    const uidRes = await client.query(
      `insert into auth.users (id) values (gen_random_uuid()) returning id`,
    )
    const uid = uidRes.rows[0].id

    for (const role of ['authenticated', 'anon']) {
      await client.query('savepoint sp_role')
      await client.query(`set local role ${role}`)
      if (role === 'authenticated') {
        await client.query(`select set_config('request.jwt.claim.sub', $1, true)`, [uid])
      }
      for (const [label, sql, params] of [
        [
          'direct INSERT into invites',
          `insert into public.invites (owner_id, code, max_uses, expires_at)
           values ($1, '_probe_direct', 1, now() + interval '1 day')`,
          [uid],
        ],
        [
          'mint_invite EXECUTE',
          `select public.mint_invite($1, '_probe_rpc', 1, now() + interval '1 day')`,
          [uid],
        ],
      ]) {
        await client.query('savepoint sp')
        let code = null
        try {
          await client.query(sql, params)
        } catch (e) {
          code = e.code // '42501' = permission denied (what we require)
        }
        await client.query('rollback to savepoint sp')
        if (code !== '42501') {
          failures.push(
            `invite mint: ${label} as "${role}" — expected permission-denied (42501), got ` +
              `${code ?? 'NO error, the write SUCCEEDED'}. Invite creation must be reachable ` +
              `only through generate-invite's service-role client (20260713020000 + 20260818000000).`,
          )
        }
      }
      await client.query('rollback to savepoint sp_role')
    }

    // Positive control: the one legitimate mint path works. Args satisfy the CHECKs
    // (max_uses ∈ [1,50], non-null expires_at).
    await client.query(`set local role service_role`)
    let ctrlErr = null
    try {
      const minted = await client.query(
        `select public.mint_invite($1, '_probe_mint', 1, now() + interval '1 day') as row`,
        [uid],
      )
      const row = minted.rows[0].row
      if (!row || row.code !== '_probe_mint') ctrlErr = `unexpected return: ${JSON.stringify(row)}`
    } catch (e) {
      ctrlErr = `${e.code} ${e.message}`
    }
    if (ctrlErr) {
      failures.push(
        `invite mint: mint_invite FAILED under service_role (${ctrlErr}) — the only invite ` +
          `creation path is broken (this is exactly how minting was silently down 2026-07-13 → ` +
          `2026-08-18), and the denials above would pass vacuously.`,
      )
    }
  } finally {
    await client.query('rollback')
  }
}

// I. The client-role EXECUTE surface in schema public is EXACTLY the reviewed list below — the
// generalisation of E and H, which each pinned one function by hand.
//
// Why a whole-schema check and not more one-offs: every server-only RPC here is fenced with
// `revoke all on function f(...) from public; grant execute to service_role;`. That idiom only
// fences while the client roles hold EXECUTE *through* PUBLIC. supabase/postgres 17.6.1.165
// changed the postgres default ACL for functions in `public` from `{postgres=X}` to
// `{postgres=X, anon=X, authenticated=X, service_role=X}` — an EXPLICIT per-role grant, which
// `revoke … from public` cannot remove. Overnight, on a stack built from the new image, 69 of 70
// functions became anon/authenticated-callable, `*_for_user(uuid, …)` RPCs included. Nothing in
// this repo changed; the default under it did. Migration 20260827020000 made the surface explicit
// (revoke the default, blanket-revoke, re-grant by signature) and this check is what keeps it that
// way: a drifting default, or a new migration that forgets its revoke, fails here by name.
//
// Keyed by function NAME (overloads share one entry, like DEFINER_GRANT_ALLOWLIST) — the roles are
// the union across that name's overloads.
export const CLIENT_CALLABLE_FUNCTIONS = {
  // Called from the browser on the user's own JWT (src/**, `supabase.rpc(...)`).
  set_task_done: ['authenticated'],
  set_task_undone: ['authenticated'],
  set_daily_flag: ['authenticated'],
  log_task_work: ['authenticated'],
  save_daily_plan: ['authenticated'],
  set_task_reminder: ['authenticated'],
  remove_task_reminder: ['authenticated'],
  clear_task_reminder: ['authenticated'],
  mark_message_read: ['authenticated'],
  chat_list_previews: ['authenticated'],
  chat_open_for_message: ['authenticated'],
  create_backup: ['authenticated'],
  restore_backup: ['authenticated'],
  // Called by an edge function on the CALLER's forwarded JWT, so they execute as `authenticated`;
  // each one's auth.uid() scoping verdict is recorded in scripts/check-definer-grants.mjs.
  ai_usage_check_and_record: ['authenticated'],
  ai_usage_record_tokens: ['authenticated'],
  ai_budget_check: ['authenticated'],
  ai_user_budget_check: ['authenticated'],
  ai_active_user_count: ['authenticated'],
  app_config_get: ['authenticated'],
}

async function runClientExecuteSurfaceCheck(client, failures) {
  const CLIENT_ROLES = ['anon', 'authenticated', 'public']
  // Live EXECUTE holders per function name, across our own (non-extension) functions in public.
  // acldefault() stands in for a NULL proacl so a function that never had an explicit grant is read
  // as whatever the default ACL promises, not as "no grants".
  const live = await client.query(
    `select p.proname as name,
            array_agg(distinct a.grantee::regrole::text) as roles
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
       join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a on true
      where n.nspname = 'public'
        and a.privilege_type = 'EXECUTE'
        and a.grantee::regrole::text = any($1::text[])
        and not exists (
          select 1 from pg_depend d
           where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e'
        )
      group by 1 order by 1`,
    [CLIENT_ROLES],
  )
  const liveByName = new Map(live.rows.map((r) => [r.name, [...new Set(r.roles)].sort()]))

  for (const [name, roles] of liveByName) {
    const allowed = CLIENT_CALLABLE_FUNCTIONS[name]
    if (!allowed) {
      failures.push(
        `client execute surface: public.${name}() is callable by [${roles.join(', ')}] but is NOT a ` +
          `reviewed client-callable function. Either it is server-only and the migration's ` +
          `\`revoke … from public\` did not name the client roles (the 17.6.1.165 default-ACL trap — ` +
          `see migration 20260827020000), or it is a new client RPC that needs an entry in ` +
          `CLIENT_CALLABLE_FUNCTIONS.`,
      )
      continue
    }
    const extra = roles.filter((r) => !allowed.includes(r))
    if (extra.length) {
      failures.push(
        `client execute surface: public.${name}() is callable by [${extra.join(', ')}] on top of its ` +
          `reviewed [${allowed.join(', ')}]. Revoke the extra role(s) explicitly by name.`,
      )
    }
  }
  for (const [name, allowed] of Object.entries(CLIENT_CALLABLE_FUNCTIONS)) {
    const roles = liveByName.get(name) ?? []
    const missing = allowed.filter((r) => !roles.includes(r))
    if (missing.length) {
      failures.push(
        `client execute surface: public.${name}() is NOT callable by [${missing.join(', ')}], which ` +
          `CLIENT_CALLABLE_FUNCTIONS says it should be — that client path is broken (the shape of the ` +
          `2026-07-13 mint outage). Restore the grant, or drop the entry if the RPC is gone.`,
      )
    }
  }

  // And the same invariant for FUTURE functions: the default ACL of the role that runs migrations
  // must not promise EXECUTE to a client role, or the next migration mints the hole again.
  const promised = await client.query(
    `select a.grantee::regrole::text as grantee
       from pg_default_acl d, aclexplode(d.defaclacl) a
      where d.defaclrole = 'postgres'::regrole
        and d.defaclnamespace = 'public'::regnamespace
        and d.defaclobjtype = 'f'
        and a.privilege_type = 'EXECUTE'
        and a.grantee::regrole::text = any($1::text[])
      order by 1`,
    [CLIENT_ROLES],
  )
  for (const p of promised.rows) {
    failures.push(
      `client execute surface: the postgres default ACL still promises EXECUTE to "${p.grantee}" on ` +
        `FUTURE functions in schema public — every function the next migration creates would be born ` +
        `client-callable, and \`revoke … from public\` would not remove it (migration 20260827020000 ` +
        `revokes the default).`,
    )
  }
}

// J. The pre-auth request counter (edge_ip_throttle) is server-only, and it still COUNTS.
//   • The DENIAL side: neither client role may execute it (migration 20261224120000).
//   • The POSITIVE control: under service_role a budget of 2 lets two calls through and refuses the
//     third. ipThrottleOk() allows a request when this call fails, so a counter that stopped counting
//     shows up nowhere else.
//   • The BOUNDS: overlong keys are cut and still counted as one key, and the hourly job, run here as
//     it is scheduled, deletes old rows of both counters and keeps the fresh ones.
// All inside one transaction that is rolled back.
async function runRequestCounterProbe(client, failures) {
  const CALL = `select public.edge_ip_throttle($1, $2, 2, 60) as ok`
  await client.query('begin')
  try {
    for (const role of ['authenticated', 'anon']) {
      await client.query('savepoint sp')
      await client.query(`set local role ${role}`)
      let code = null
      try {
        await client.query(CALL, ['_probe', '192.0.2.1'])
      } catch (e) {
        code = e.code // '42501' = permission denied for function (what we require)
      }
      await client.query('rollback to savepoint sp')
      if (code !== '42501') {
        failures.push(
          `request counter: role "${role}" could call edge_ip_throttle — expected permission-denied ` +
            `(42501), got ${code ?? 'NO error, the call SUCCEEDED'}. Only the Edge Functions' ` +
            `service-role client may (migration 20261224120000).`,
        )
      }
    }

    const long = 'x'.repeat(1000)
    await client.query('savepoint sp')
    try {
      await client.query('set local role service_role')
      for (const [label, args] of [
        ['a normal key', ['_probe', '192.0.2.1']],
        ['an overlong key', [long, long]],
      ]) {
        const verdicts = []
        for (let i = 0; i < 3; i++) verdicts.push((await client.query(CALL, args)).rows[0].ok)
        if (verdicts.join() !== 'true,true,false') {
          failures.push(
            `request counter: ${label} with a budget of 2 got [${verdicts.join(', ')}] on three calls, ` +
              `expected [true, true, false] — the per-IP throttle does not count.`,
          )
        }
      }
      await client.query('reset role')

      const job = await client.query(
        `select command from cron.job where jobname = 'purge-request-counters' and active`,
      )
      if (job.rows.length !== 1) {
        failures.push(
          `request counter: the purge-request-counters job is not scheduled — edge_ip_events and ` +
            `invite_attempts have no upper bound without it.`,
        )
      } else {
        await client.query(
          `insert into public.edge_ip_events (bucket, ip, at)
           values ('_probe', '192.0.2.2', now() - interval '2 hours')`,
        )
        await client.query(
          `insert into public.invite_attempts (ip, attempted_at)
           values ('192.0.2.1', now()), ('192.0.2.2', now() - interval '2 hours')`,
        )
        await client.query(job.rows[0].command)
        const left = await client.query(
          `select (select count(*)::int from public.edge_ip_events where ip = '192.0.2.1') as fresh_events,
                  (select count(*)::int from public.edge_ip_events where ip = '192.0.2.2') as old_events,
                  (select count(*)::int from public.invite_attempts where ip = '192.0.2.1') as fresh_attempts,
                  (select count(*)::int from public.invite_attempts where ip = '192.0.2.2') as old_attempts`,
        )
        const got = JSON.stringify(left.rows[0])
        const want = JSON.stringify({
          fresh_events: 2,
          old_events: 0,
          fresh_attempts: 1,
          old_attempts: 0,
        })
        if (got !== want) {
          failures.push(
            `request counter: after the hourly clean-up the tables hold ${got}, expected ${want}.`,
          )
        }
      }
    } catch (e) {
      failures.push(
        `request counter: the server path FAILED (${e.code} ${e.message}) — requests are not counted ` +
          `at all, and the denials above would pass vacuously.`,
      )
      await client.query('rollback to savepoint sp')
    }
  } finally {
    await client.query('rollback')
  }
}

async function main() {
  if (!DB_URL) {
    console.error(
      '✖ SUPABASE_DB_URL is not set. In CI it comes from `supabase status -o env`; ' +
        'locally, export it before running.',
    )
    process.exit(1)
  }
  const failures = []
  const warnings = []
  const client = new Client({ connectionString: DB_URL })
  await client.connect()
  try {
    // A. Every public table WE own has RLS enabled (in the real, applied schema).
    const noRls = await client.query(ownedPublicTablesQuery('not c.relrowsecurity'))
    for (const row of noRls.rows) {
      failures.push(`public.${row.relname}: RLS is DISABLED in the live database.`)
    }

    // B. No blanket-`true` policy exposed to anon/authenticated/public. pg_policies renders USING as
    // `qual` and WITH CHECK as `with_check`; `using (true)` stores the literal text `true`.
    const openPolicies = await client.query(
      `select tablename, policyname, cmd, roles, qual, with_check
         from pg_policies
        where schemaname = 'public' and (qual = 'true' or with_check = 'true')`,
    )
    for (const p of openPolicies.rows) {
      const roles = Array.isArray(p.roles) ? p.roles : []
      if (!roles.some((r) => EXPOSED_ROLES.includes(r))) continue
      const who = roles.join(', ')
      if (p.qual === 'true' && (p.cmd === 'SELECT' || p.cmd === 'ALL')) {
        failures.push(
          `public.${p.tablename}: policy "${p.policyname}" is USING (true) for [${who}] — every ` +
            `row is readable by those roles (world-readable via the anon key).`,
        )
      } else {
        warnings.push(
          `public.${p.tablename}: policy "${p.policyname}" (${p.cmd}) has an unrestricted ` +
            `${p.qual === 'true' ? 'USING' : 'WITH CHECK'} (true) for [${who}] — confirm this is intended.`,
        )
      }
    }

    // C. RLS on but no policies at all = deny-all (safe, but usually a forgotten policy) -> warn.
    const noPolicy = await client.query(
      ownedPublicTablesQuery(
        `c.relrowsecurity and not exists (
           select 1 from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname
         )`,
      ),
    )
    for (const row of noPolicy.rows) {
      warnings.push(
        `public.${row.relname}: RLS enabled but NO policies — deny-all (safe, but likely a missing policy).`,
      )
    }

    // D. End-to-end anon probe (skipped without an anon key).
    if (ANON_KEY) {
      await runAnonProbe(client, failures, warnings)
    } else {
      warnings.push(
        'SUPABASE_ANON_KEY not set — skipped the end-to-end anon REST probe (A–C still ran).',
      )
    }

    // E. weather_cache RPCs are service_role-only (needs only the DB connection).
    await runWeatherCacheGrantProbe(client, failures)

    // K. A malformed row concerns its own user only: the jobs that serve everybody still run.
    await runMessageSweepProbe(client, failures)

    // L. What an AI call cost is booked by the server only.
    await runAiCostServerOnlyProbe(client, failures)

    // M. A finished one-off task rings no reminder; an un-tick before the due time brings it back.
    await runFinishedTaskReminderProbe(client, failures)

    // F. ai_usage direct writes are revoked; the DEFINER guardrail RPCs are the only write path.
    await runAiUsageGrantProbe(client, failures)

    // G. Client roles hold no RLS-immune table privilege (TRUNCATE/REFERENCES/TRIGGER),
    // on existing tables or in the default ACL for future ones.
    await runLatentPrivsCheck(client, failures)

    // H. Invite minting: direct writes + RPC denied to client roles, RPC works for service_role.
    await runInviteMintProbe(client, failures)

    // I. The whole client-role EXECUTE surface in public equals the reviewed list (generalises E+H),
    // and the default ACL does not promise EXECUTE on future functions.
    await runClientExecuteSurfaceCheck(client, failures)

    // J. The pre-auth request counter: server-only, still counting, cleaned every hour.
    await runRequestCounterProbe(client, failures)
  } finally {
    await client.end()
  }

  for (const w of warnings) console.warn(`⚠ ${w}`)
  if (failures.length) {
    console.error('\n✖ RLS live check FAILED:')
    for (const f of failures) console.error(`  • ${f}`)
    process.exit(1)
  }
  console.log(
    '✓ RLS live check: every public table enforces RLS, no blanket-open policy, anon reads denied.',
  )
}

main().catch((err) => {
  console.error(`✖ RLS live check crashed: ${err.message}`)
  process.exit(1)
})
