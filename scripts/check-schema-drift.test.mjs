// check-schema-drift.mjs with a made-up database: when does it blame somebody, and when is an older release live again?

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const db = vi.hoisted(() => ({ prod: [], local: [], taken: [] }))
vi.mock('pg', () => ({
  Client: class {
    constructor({ connectionString }) {
      this.rows = connectionString.includes('localhost') ? db.local : db.prod
    }
    connect = async () => {}
    end = async () => {}
    query = async (sql) => ({
      rows: (sql.includes('schema_migrations') ? db.taken : this.rows).map((obj) => ({ obj })),
    })
  },
}))

const [FIRST, SECOND, BY_HAND] = ['20260101000000', '20260102000000', '20260103000000']
const here = process.cwd()

/** One run at a version that has `ours`, while main has `main` and the database took `taken`. */
async function run({ prod, taken, ours = [FIRST], main = [FIRST, SECOND] }) {
  const dir = mkdtempSync(join(tmpdir(), 'todoclaw-drift-'))
  const folder = (name, versions) => {
    mkdirSync(join(dir, name), { recursive: true })
    for (const one of versions) writeFileSync(join(dir, name, `${one}_step.sql`), '')
  }
  folder('supabase/migrations', ours)
  folder('.now/supabase/migrations', main)
  Object.assign(db, { prod, local: ['table|tasks|rls=true'], taken })
  vi.stubEnv('PROD_DB_URL', 'postgresql://made-up@prod.example.test/postgres')
  vi.stubEnv('LOCAL_DB_URL', 'postgresql://made-up@localhost/postgres')
  vi.stubEnv('MAIN_MIGRATIONS', '.now/supabase/migrations')
  const said = []
  for (const how of ['log', 'warn', 'error'])
    vi.spyOn(console, how).mockImplementation((line) => said.push(line))
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`exit ${code}`)
  })
  vi.resetModules()
  process.chdir(dir)
  try {
    await import('./check-schema-drift.mjs')
    return { code: 0, said: said.join('\n') }
  } catch (err) {
    return { code: Number(err.message.replace('exit ', '')), said: said.join('\n') }
  } finally {
    process.chdir(here)
    rmSync(dir, { recursive: true })
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('check-schema-drift', () => {
  const extra = ['function|new_one()', 'table|tasks|rls=true']

  it('is green when prod has what this version makes', async () => {
    expect((await run({ prod: ['table|tasks|rls=true'], taken: [FIRST] })).code).toBe(0)
  })

  it('names an object that no migration makes', async () => {
    const { code, said } = await run({ prod: extra, taken: [FIRST] })
    expect(code).toBe(1)
    expect(said).toContain('exist in PRODUCTION but in no migration')
    expect(said).toContain('  • function|new_one()')
  })

  it('blames nobody while an older release is live again and the database stayed at the newer one', async () => {
    const { code, said } = await run({ prod: extra, taken: [FIRST, SECOND] })
    expect(code).toBe(0)
    expect(said).toContain(`An older release is live again`)
    expect(said).toContain(SECOND)
    expect(said).not.toContain('in no migration')
  })

  it('a step that stands in no file is no such case', async () => {
    const both = await run({ prod: extra, taken: [FIRST, SECOND, BY_HAND] })
    expect(both.code).toBe(1)
    expect(both.said).toContain('exist in PRODUCTION but in no migration')
    expect((await run({ prod: extra, taken: [FIRST, BY_HAND] })).code).toBe(1)
  })
})
