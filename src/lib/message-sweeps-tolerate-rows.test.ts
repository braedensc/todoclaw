// message-sweeps-tolerate-rows.test.ts — CI tripwire for the queries that the minute jobs run for
// EVERYBODY at once (migration 20261224130000). They read values that clients write themselves: a
// switch in the settings, done marks, a time zone name. Converting one of those raises when the value
// doesn't fit, and one raise ends the query for every user. A later migration that re-creates a sweep
// from an old body would bring that back, so this reads the LATEST definition of each.
//
// The behavior itself is proven against a real database: check K in scripts/check-rls-live.mjs.
import { describe, expect, it } from 'vitest'

const migrations = import.meta.glob('../../supabase/migrations/*.sql', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>

/** The newest `create [or replace] function public.<name>(…)`, without its comments. */
function latestBody(name: string): string {
  const create = new RegExp(`create (?:or replace )?function public\\.${name}\\(`, 'g')
  const source = Object.keys(migrations)
    .sort()
    .map((file) => migrations[file] ?? '')
    .filter((sql) => sql.search(create) >= 0)
    .at(-1)
  if (source === undefined) throw new Error(`no migration defines ${name}()`)
  const start = [...source.matchAll(create)].at(-1)!.index
  const end = source.indexOf('$$;', start)
  expect(end, `unterminated body of ${name}()`).toBeGreaterThan(start)
  return source.slice(start, end).replace(/--.*$/gm, '')
}

describe('the sweeps that serve everybody (latest definitions)', () => {
  it.each(['notification_candidates', 'due_task_reminders', 'expire_stale_reminders'])(
    '%s converts no switch or mark, and uses no time zone name as it is stored',
    (name) => {
      const body = latestBody(name)
      expect(body).not.toMatch(/::\s*bool/i)
      expect(body).not.toMatch(/\bcast\s*\(/i)
      expect(body).not.toMatch(/at time zone\s+us\.timezone/i)
    },
  )

  it('the reminder sweeps take the time zone through sweep_timezone()', () => {
    for (const name of ['due_task_reminders', 'expire_stale_reminders'])
      expect(latestBody(name)).toContain('public.sweep_timezone(us.timezone)')
  })

  it('a finished one-off task is skipped, a repeating chore is not', () => {
    expect(latestBody('due_task_reminders')).toMatch(
      /t\.recurring is not null\s+or \(\s*t\.completed_at is null\s+and /,
    )
  })

  it('a done mark counts only when it says so', () => {
    expect(latestBody('due_task_reminders')).toMatch(
      /\(ds\.done ->> t\.id::text\) is distinct from 'true'/,
    )
  })
})
