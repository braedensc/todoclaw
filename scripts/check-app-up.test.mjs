// Tests for check-app-up.mjs. A made-up GitHub keeps the issues in memory and made-up answers stand in
// for the network, so whole weeks play in a moment. `sent` holds every message the owner would get.

import { describe, it, expect, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as check from './check-app-up.mjs'
import { LIMIT_BYTES, ask, checkApp, checkSize, madeUpGithub, practice } from './check-app-up.mjs'

const HOUR = 3_600_000
const SETTINGS = { SUPABASE_URL: 'https://db.example.test', SUPABASE_ANON_KEY: 'public-key' }
const LAST_GOOD = '2026-12-05T18:25:37Z'

// One look: what the page, the back end and the third party answer. A number is a status, 0 is silence.
const UP = { page: 200, back: 401, witness: 204 }
const DOWN = { ...UP, back: 402 }

/** A world with a clock. `run(...looks)` is one run of the check; the last look given repeats. */
function world() {
  let clock = Date.parse('2026-12-06T00:27:16Z')
  const greenRuns = [{ run_started_at: LAST_GOOD }]
  const github = madeUpGithub({ runs: greenRuns })
  const w = {
    github,
    sent: github.sent,
    asked: [],
    log: [],
    red: [],
    tools: {
      github,
      context: { repo: { owner: 'the-owner', repo: 'todoclaw' } },
      core: { info: (line) => w.log.push(line), setFailed: (why) => w.red.push(why) },
    },
    pass: (hours) => (clock += hours * HOUR),
    async run(...looks) {
      return w.runWith(SETTINGS, ...looks)
    },
    async runWith(env, ...looks) {
      let n = 0
      const started = clock
      const redBefore = w.red.length
      await checkApp({
        ...w.tools,
        env,
        now: () => new Date(clock),
        wait: async (ms) => {
          n += 1
          clock += ms
        },
        fetch: async (question) => {
          const address = question.url ?? question
          w.asked.push(question)
          const look = looks[Math.min(n, looks.length - 1)]
          const part = address.includes('vercel')
            ? 'page'
            : address.includes('google')
              ? 'witness'
              : 'back'
          const status = look[part]
          if (!status) throw new TypeError('fetch failed')
          const page = look.title ?? '<title>TodoClaw</title>'
          return new Response(part === 'page' ? page : (look.body ?? null), { status })
        },
      })
      if (w.red.length === redBefore) {
        greenRuns.unshift({ run_started_at: new Date(started).toISOString() })
      }
      return { looks: n + 1, minutes: (clock - started) / 60_000 }
    },
  }
  return w
}

describe('what counts as down', () => {
  it.each([402, 500, 503, 540, 544, 0])(
    'the back end answers %i: down, and the owner is told',
    async (back) => {
      const w = world()
      await w.run({ ...UP, back })
      expect(w.sent).toHaveLength(1)
      expect(w.sent[0].body).toContain('Nobody can use TodoClaw right now')
      expect(w.sent[0].body).toContain(back ? `error ${back}` : 'does not answer')
      expect(w.red).toEqual([])
    },
  )

  it.each([200, 401])('the back end answers %i: up, with one look and no message', async (back) => {
    const w = world()
    expect(await w.run({ ...UP, back })).toEqual({ looks: 1, minutes: 0 })
    expect(w.sent).toEqual([])
    expect(w.red).toEqual([])
  })

  it.each([403, 404, 429, 302, 418])(
    'the back end answers %i: neither, so the run is red',
    async (back) => {
      const w = world()
      await w.run({ ...UP, back })
      expect(w.sent).toEqual([])
      expect(w.red).toHaveLength(1)
      expect(w.red[0]).toContain(`answers with ${back}`)
      expect(w.red[0]).toContain("can't tell")
      const alone = back === 403 || back === 429
      expect(w.red[0]).toContain(alone ? 'about this check alone' : 'the address may be wrong')
    },
  )

  it('a 401 about the key or its token is not "up": the database was not even asked', async () => {
    for (const body of [
      '{"message":"Invalid API key"}',
      '{"message":"Legacy API keys are disabled"}',
      '{"message":"No API key found in request"}',
      '{"message":"Invalid JWT"}',
      '{"code":"PGRST301","message":"No suitable key or wrong key type"}',
    ]) {
      const w = world()
      await w.run({ ...UP, body })
      expect(w.sent).toEqual([])
      expect(w.red[0]).toContain('it refuses the key in SUPABASE_ANON_KEY')
    }
    const w = world()
    await w.run({ ...UP, body: '{"code":"42501","message":"permission denied for table tasks"}' })
    expect(w.red).toEqual([])
  })

  it('the front page has its alarm as before: an error, silence, or a page that is not the app', async () => {
    for (const page of [
      { page: 500 },
      { page: 0 },
      { page: 200, title: '<title>Not found</title>' },
    ]) {
      const w = world()
      await w.run({ ...UP, ...page })
      expect(w.sent).toHaveLength(1)
      expect(w.sent[0].body).toMatch(/Front page:\*\* (answers with|does not answer)/)
      expect(w.sent[0].body).toContain('answers as usual')
      expect(w.sent[0].body).toContain('vercel.com/dashboard')
    }
  })

  it('one or two bad looks are a hiccup; three within about five minutes are not', async () => {
    const w = world()
    await w.run(DOWN, UP)
    await w.run(DOWN, DOWN, UP)
    expect(w.sent).toEqual([])
    expect(w.red).toEqual([])
    expect(await w.run(DOWN)).toEqual({ looks: 3, minutes: 4 })
    expect(w.sent).toHaveLength(1)
  })

  it('every look has to be bad, in whatever part; one that proves nothing makes the run red', async () => {
    const w = world()
    await w.run({ ...UP, back: 429 }, DOWN, DOWN)
    expect(w.sent).toEqual([])
    expect(w.red).toHaveLength(1)
    await w.run({ ...UP, page: 500 }, DOWN, { ...UP, page: 500 })
    expect(w.sent).toHaveLength(1)
  })
})

describe('a check that could not look', () => {
  it('no network on the runner: red, and not a word about the app being down', async () => {
    const w = world()
    await w.run({ page: 0, back: 0, witness: 0 })
    expect(w.sent).toEqual([])
    expect(w.red[0]).toContain('this runner has no network')
  })

  it('the same silence, but a third party answers: then it is the app', async () => {
    const w = world()
    await w.run({ page: 0, back: 0, witness: 204 })
    expect(w.sent).toHaveLength(1)
    expect(w.red).toEqual([])
  })

  it.each([
    ['no address', { SUPABASE_ANON_KEY: 'public-key' }],
    ['an empty address, as GitHub hands over an unset one', { ...SETTINGS, SUPABASE_URL: '' }],
    ['something that is no address', { ...SETTINGS, SUPABASE_URL: 'db.example' }],
    ['no key', { ...SETTINGS, SUPABASE_ANON_KEY: '' }],
  ])('%s: red, never "up", and the front page keeps its alarm', async (_, env) => {
    const w = world()
    await w.runWith(env, UP)
    expect(w.sent).toEqual([])
    expect(w.red[0]).toContain('is missing or broken, so nobody watches the back end')
    await w.runWith(env, { ...UP, page: 500 })
    expect(w.sent).toHaveLength(1)
    expect(w.sent[0].body).toContain('**Back end (Supabase):** could not be asked')
    expect(w.red).toHaveLength(2)
  })

  it('a run that can not tell does not end an alarm either', async () => {
    const w = world()
    await w.run(DOWN)
    await w.run({ ...UP, back: 429 })
    await w.run({ page: 0, back: 0, witness: 0 })
    expect(w.sent).toHaveLength(1)
    expect(w.github.issues[0].state).toBe('open')
  })
})

describe('how often the owner hears of it', () => {
  it('18 days down with four checks a day: exactly two messages, and the issue is closed', async () => {
    const w = world()
    for (let run = 0; run < 18 * 4; run++) {
      await w.run(DOWN)
      w.pass(6)
    }
    expect(w.sent).toHaveLength(1)
    await w.run(UP)
    expect(w.sent).toHaveLength(2)
    expect(w.sent[1].body).toContain('TodoClaw works again')
    expect(w.sent[1].body).toContain('about 18 days')
    expect(w.github.issues).toHaveLength(1)
    expect(w.github.issues[0].state).toBe('closed')
  })

  it('eight weeks of a healthy app with a hiccup every day: not one message', async () => {
    const w = world()
    for (let day = 0; day < 56; day++) {
      await w.run(DOWN, UP)
      for (let run = 0; run < 3; run++) {
        w.pass(8)
        await w.run(UP)
      }
    }
    expect(w.sent).toEqual([])
    expect(w.red).toEqual([])
  })

  it('a hiccup does not end an alarm: it takes three good looks', async () => {
    const w = world()
    await w.run(DOWN)
    await w.run(UP, DOWN, UP)
    expect(w.github.issues[0].state).toBe('open')
    await w.run(UP)
    expect(w.github.issues[0].state).toBe('closed')
    expect(w.sent).toHaveLength(2)
  })

  it('an answer that means something else is told once; the old one again is not', async () => {
    const w = world()
    await w.run(DOWN)
    await w.run({ ...UP, back: 503 })
    expect(w.sent).toHaveLength(2)
    expect(w.sent[1].body).toContain('still down, but the answer has changed')
    expect(w.sent[1].body).toContain('error 503')
    for (const back of [500, 0, 402, 503]) await w.run({ ...UP, back })
    await w.run(UP, UP, { ...UP, page: 500 }) // a hiccup of the page is not told either
    expect(w.sent).toHaveLength(2)
    await w.run(UP)
    expect(w.sent).toHaveLength(3)
  })

  it('a second outage is a new issue with its own start, even if the first was closed by hand', async () => {
    const w = world()
    await w.run(DOWN)
    w.github.issues[0].state = 'closed'
    w.pass(5)
    await w.run(UP)
    w.pass(24 * 7)
    await w.run(UP)
    await w.run({ page: 0, back: 0, witness: 0 })
    w.pass(6)
    await w.run(DOWN)
    expect(w.github.issues).toHaveLength(2)
    expect(w.sent[2].body).toContain('the check at 2026-12-13 11:39 UTC was the first to fail')
    expect(w.sent[2].body).toContain('that went well was at 2026-12-13 05:35 UTC')
  })

  it('closed by hand while the app is still down: said again, with the true start', async () => {
    const w = world()
    await w.run(DOWN)
    w.github.issues[0].state = 'closed'
    w.pass(30)
    await w.run(DOWN)
    expect(w.sent).toHaveLength(2)
    expect(w.sent[1].body).toContain('the check at 2026-12-06 00:27 UTC was the first to fail')
    expect(w.sent[1].body).toContain('last check that went well was at 2026-12-05 18:25 UTC')
    await w.run(DOWN)
    expect(w.sent).toHaveLength(2)
  })

  it("a stranger's issue with the same words does not keep the alarm silent", async () => {
    const w = world()
    await w.run(DOWN)
    const copy = { ...w.github.issues[0], number: 7, user: { login: 'a-stranger' } }
    const other = world()
    other.github.issues.unshift(copy)
    await other.run(DOWN)
    expect(other.sent).toHaveLength(1)
    // …and a hundred newer ones do not make it forget its own.
    for (let n = 8; n < 108; n++) other.github.issues.unshift({ ...copy, number: n })
    const bots = { body: 'about something else', user: { login: 'github-actions[bot]' } }
    for (let n = 108; n < 148; n++) other.github.issues.unshift({ ...bots, number: n })
    await other.run(DOWN)
    expect(other.sent).toHaveLength(1)
  })

  it('a comment that GitHub refuses fails the run, and the next run says it', async () => {
    const w = world()
    await w.run(DOWN)
    const { createComment } = w.github.rest.issues
    w.github.rest.issues.createComment = async () => {
      throw new Error('502')
    }
    await expect(w.run(UP)).rejects.toThrow('502')
    w.github.rest.issues.createComment = createComment
    await w.run(UP)
    expect(w.sent[1].body).toContain('TodoClaw works again')
  })
})

describe('the message', () => {
  it('names the start, both answers, what 402 usually means and where to look first', async () => {
    const w = world()
    await w.run({
      ...DOWN,
      body: 'due to the following violations: exceed_db_size_quota. <b>x</b>',
    })
    const { title, body, assignees } = w.github.issues[0]
    expect(title).toBe('🚨 TodoClaw is down for everybody')
    expect(assignees).toEqual(['the-owner'])
    expect(body).toContain('cc @the-owner')
    expect(body).toContain('the check at 2026-12-06 00:27 UTC was the first to fail')
    expect(body).toContain('The last check that went well was at 2026-12-05 18:25 UTC')
    expect(body).toContain('**Front page:** loads as usual')
    expect(body).toContain(
      'error 402, sign-in included. The reason it gives: `exceed_db_size_quota`',
    )
    expect(body).toContain("a limit of Supabase's free plan is used up")
    expect(body).toContain('https://supabase.com/dashboard/org/_/usage')
    expect(body).toContain('only a few times a day')
    // The old alarm in cron-health.yml may still write, so this one speaks only for itself.
    expect(body).toContain('This issue stays quiet unless the answer changes')
    expect(body).not.toContain('<b>') // nothing else of the answer gets into a public issue
  })

  it('says a reason once and stays short, however long the answer is', async () => {
    const w = world()
    const long = `exceed${'_x'.repeat(50_000)}_quota`
    const many = Array.from({ length: 9_000 }, (_, n) => `exceed_${n}_quota`)
    await w.run({ ...DOWN, body: ['exceed_db_size_quota', long, ...many, ...many].join(', ') })
    const five = ['exceed_db_size_quota', ...many.slice(0, 4)].join(', ')
    expect(w.sent[0].body).toContain(`The reason it gives: \`${five}\`.`)
    const other = world()
    await other.run({ ...DOWN, body: 'exceed_db_size_quota (exceed_db_size_quota)' })
    expect(other.sent[0].body).toContain('The reason it gives: `exceed_db_size_quota`.')
  })

  it.each([
    [540, 'Supabase has paused the project'],
    [503, 'https://status.supabase.com'],
  ])('error %i gets its own advice, not that of a 402', async (back, advice) => {
    const w = world()
    await w.run({ ...UP, back })
    expect(w.sent[0].body).toContain(advice)
    expect(w.sent[0].body).not.toContain('What 402 usually means')
  })

  it.each([
    [1, '68 minutes'],
    [6, '6 hours'],
    [24 * 17, '17 days'],
  ])(
    'after %i hours the last message says for how long, and names the owner',
    async (h, length) => {
      const w = world()
      await w.run(DOWN)
      w.pass(h)
      await w.run(UP)
      expect(w.sent[1].body).toContain(`It was down for about ${length}:`)
      expect(w.sent[1].body).toContain('cc @the-owner')
    },
  )

  it('goes out without the last good check when GitHub does not give it', async () => {
    const w = world()
    w.github.rest.actions.listWorkflowRuns = async () => {
      throw new Error('403')
    }
    await w.run(DOWN)
    expect(w.sent[0].body).toContain('was the first to fail.\n')
  })

  it('never carries the key, and neither does the log', async () => {
    const w = world()
    await w.run(DOWN)
    await w.run({ ...UP, back: 403 })
    expect(JSON.stringify([w.sent, w.log, w.red])).not.toContain('public-key')
    const question = w.asked.find((q) => q.url)
    expect(question.url).toBe('https://db.example.test/rest/v1/tasks?select=id&limit=1')
    expect(question.headers.get('apikey')).toBe('public-key')
  })

  it('shows an old key, which is a token, twice, and a new one only where Supabase wants it', async () => {
    const headers = async (SUPABASE_ANON_KEY) => {
      const w = world()
      await w.runWith({ ...SETTINGS, SUPABASE_ANON_KEY }, UP)
      return Object.fromEntries(w.asked.find((q) => q.url).headers)
    }
    expect(await headers('eyJold')).toEqual({ apikey: 'eyJold', authorization: 'Bearer eyJold' })
    expect(await headers(' sb_publishable_new\n')).toEqual({ apikey: 'sb_publishable_new' })
  })

  it('can be seen without sending it', async () => {
    const shown = await practice('402')
    expect(shown).toContain('a new issue: 🚨 TodoClaw is down for everybody')
    expect(shown).toContain('refuses every request with error 402')
    expect(shown).toContain('TodoClaw works again')
    expect(shown).not.toContain('<!--')
    expect(await practice('page')).toContain('answers with 500, but not with the app')
    expect(await practice('403')).toContain('no message, but a red run')
    expect(await practice('401')).toContain('no message: that is a healthy answer')
    await expect(practice('4o2')).rejects.toThrow('--practice takes')
  })
})

describe('asking for real', () => {
  let server
  afterEach(() => new Promise((done) => (server ? server.close(done) : done())))
  const serve = async (handler) => {
    server = createServer(handler)
    await new Promise((ready) => server.listen(0, '127.0.0.1', ready))
    return `http://127.0.0.1:${server.address().port}`
  }

  it('reports status and body, and does not carry the key to where a redirect leads', async () => {
    const visited = []
    const base = await serve((req, res) => {
      visited.push(req.url)
      if (req.url === '/away') res.writeHead(302, { location: '/elsewhere' }).end()
      else res.writeHead(402).end('exceed_db_size_quota')
    })
    expect(await ask(fetch, `${base}/`)).toEqual({ status: 402, body: 'exceed_db_size_quota' })
    expect((await ask(fetch, `${base}/away`)).status).toBe(302)
    expect(visited).toEqual(['/', '/away'])
  })

  it('an answer that breaks off keeps its status', async () => {
    const base = await serve((_, res) => {
      res.writeHead(402, { 'content-length': 100 })
      res.write('exceed_', () => res.destroy())
    })
    expect(await ask(fetch, base)).toEqual({ status: 402, body: '' })
  })

  it('a server that takes too long, hangs up or is not there is silence', async () => {
    const base = await serve((req) => (req.url === '/slow' ? null : req.socket.destroy()))
    expect((await ask(fetch, `${base}/slow`, 50)).status).toBe(0)
    expect((await ask(fetch, `${base}/hangs-up`)).status).toBe(0)
    server.closeAllConnections()
    await new Promise((done) => server.close(done))
    server = undefined
    expect((await ask(fetch, `${base}/gone`)).status).toBe(0)
  })
})

describe('the size of the database', () => {
  const sizes = async (w, ...percents) => {
    for (const p of percents) {
      await checkSize({ ...w.tools, env: { DB_BYTES: String((LIMIT_BYTES * p) / 100) } })
    }
  }

  it('says nothing under 70 percent, one issue from 70 and one more word from 90 and from 100', async () => {
    const w = world()
    await sizes(w, 10, 69.9)
    expect(w.sent).toEqual([])
    await sizes(w, 70, 75, 89.9)
    expect(w.sent).toHaveLength(1)
    expect(w.sent[0].body).toContain('reached 70 percent of the 500 MB')
    expect(w.sent[0].body).toContain('learn the new limit: `LIMIT_BYTES`') // or it warns for ever
    await sizes(w, 90, 99, 80, 91)
    expect(w.sent).toHaveLength(2)
    expect(w.sent[1].body).toContain('reached 90 percent')
    await sizes(w, 100, 130, 95, 101)
    expect(w.sent).toHaveLength(3)
    expect(w.sent[2].body).toContain('is over the 500 MB')
    expect(w.github.issues).toHaveLength(1)
  })

  it('a database that is over the limit at the first look is not called "getting full"', async () => {
    const w = world()
    await sizes(w, 130)
    expect(w.sent).toHaveLength(1)
    expect(w.github.issues[0].title).toBe('🚨 The database is over its limit')
    expect(w.sent[0].body).not.toMatch(/reached|One more comment/)
  })

  it('closes itself only when it is clearly below, and starts again after that', async () => {
    const w = world()
    await sizes(w, 72, 69, 60)
    expect(w.github.issues[0].state).toBe('open')
    await sizes(w, 59.9)
    expect(w.github.issues[0].state).toBe('closed')
    await sizes(w, 40, 65, 95)
    expect(w.github.issues).toHaveLength(2)
    expect(w.sent).toHaveLength(3)
    expect(w.sent[2].body).toContain('One more comment comes at 100 percent')
    w.github.issues[0].state = 'closed' // by hand, while it is still full
    await sizes(w, 95, 95)
    expect(w.sent).toHaveLength(4)
  })

  it.each([undefined, '', '0', 'permission denied'])(
    'goes red when the size is %j',
    async (DB_BYTES) => {
      const w = world()
      await sizes(w, 75)
      await checkSize({ ...w.tools, env: { DB_BYTES } })
      expect(w.red).toHaveLength(1)
      expect(w.github.issues[0].state).toBe('open')
    },
  )

  it('has an alarm of its own, and keeps the number out of the public log and issue', async () => {
    const w = world()
    await w.run(DOWN)
    await checkSize({ ...w.tools, env: { DB_BYTES: '456789123' } })
    expect(w.github.issues).toHaveLength(2)
    expect(JSON.stringify([w.sent, w.log])).not.toMatch(/456/)
    await w.run(UP)
    expect(w.github.issues.map((i) => i.state)).toEqual(['open', 'closed'])
  })
})

describe('the workflows', () => {
  const read = (name) => readFileSync(`.github/workflows/${name}`, 'utf8')
  const alert = read('pipeline-failure-alert.yml')
  // on-time.yml starts this one with GitHub's own key. No `workflow_run` hears of that, so it calls the alert itself.
  const calls = `    if: failure() && github.ref_type == 'tag'
    permissions:
      contents: read
      issues: write
    uses: ./.github/workflows/pipeline-failure-alert.yml
`
  /** What a step really runs: the first `run: |` or `script: |` after `start`. */
  const linesOf = (file, start, key) => {
    const lines = read(file).split(start)[1].split(`${key}: |\n`)[1].split('\n')
    const indent = lines[0].search(/\S/)
    const end = lines.findIndex((l) => l && l.search(/\S/) < indent)
    return lines.slice(0, end < 0 ? lines.length : end).join('\n')
  }

  it.each([
    [
      'frontend-uptime.yml',
      'checkApp',
      (text) => alert.includes(`- '${text.match(/^name: (.*)$/m)[1]}'`),
      'SUPABASE_URL: ${{ vars.SUPABASE_URL }}',
      'SUPABASE_ANON_KEY: ${{ secrets.SUPABASE_ANON_KEY }}',
    ],
    [
      'cron-health.yml',
      'checkSize',
      (text) => text.includes(`    needs: [health, size]\n${calls}`),
      'id: size',
      'DB_BYTES: ${{ steps.size.outputs.bytes }}',
    ],
  ])(
    '%s calls %s, may do no more than before, and a red run is reported',
    (file, name, reported, ...lines) => {
      const text = read(file)
      expect(text).toContain(`const { ${name} } = await import(`)
      expect(text).toContain('/scripts/check-app-up.mjs`)')
      expect(text).toContain(`await ${name}({ github, context, core, env: process.env })\n`)
      for (const line of lines) expect(text).toContain(` ${line}\n`)
      expect(check[name]).toBeTypeOf('function')
      expect(text.match(/^permissions:\n(?: .*\n)+/m)[0]).toBe(
        'permissions:\n  contents: read\n  issues: write\n',
      )
      expect(reported(text)).toBe(true)
      expect(text).toMatch(/^concurrency: \S+$/m) // two runs at once would open two issues
      expect(text).toMatch(
        /uses: actions\/checkout@(?:v\d+|[0-9a-f]{40} # v\S+)\n +with:\n +persist-credentials: false/,
      )
    },
  )

  it('the page still has the title that the check looks for', () => {
    expect(readFileSync('index.html', 'utf8')).toContain('<title>TodoClaw</title>')
  })

  it.each([
    ['frontend-uptime.yml', 1],
    ['cron-health.yml', 2],
  ])(
    '%s: a question that is never answered fails its step, so it is reported',
    (file, questions) => {
      // Past the limit of its JOB a run counts as cancelled, and the alert only knows "failure".
      expect(alert).toContain("workflow_run.conclusion == 'failure'")
      const limits = (indent) =>
        [...read(file).matchAll(/^( +)timeout-minutes: (\d+)/gm)]
          .filter((m) => m[1].length === indent)
          .map((m) => Number(m[2]))
      const steps = limits(8)
      expect(steps).toHaveLength(questions)
      expect(steps.reduce((a, b) => a + b)).toBeLessThan(limits(4)[0])
    },
  )

  it('the size is asked of every database, hidden in the log, and red when there is no answer', () => {
    const step = linesOf('cron-health.yml', 'name: Ask the database how big it is', 'run')
    const dir = mkdtempSync(join(tmpdir(), 'todoclaw-size-'))
    const out = join(dir, 'out')
    const runWith = (psql) => {
      writeFileSync(join(dir, 'psql'), `#!/bin/sh\n${psql}\n`, { mode: 0o755 })
      writeFileSync(out, '')
      const env = { PATH: `${dir}:${process.env.PATH}`, PGURL: 'the-address', GITHUB_OUTPUT: out }
      const { status, stdout } = spawnSync('bash', ['-e', '-c', step], { env, encoding: 'utf8' })
      return { status, stdout, output: readFileSync(out, 'utf8') }
    }
    try {
      const all = 'select sum(pg_database_size(datname)) from pg_database'
      expect(runWith(`[ "$1 $4" = "the-address ${all}" ] && echo 123456`)).toEqual({
        status: 0,
        stdout: '::add-mask::123456\n',
        output: 'bytes=123456\n',
      })
      const silent = runWith('exit 2')
      expect(silent).toMatchObject({ status: 1, output: '' })
      expect(silent.stdout).toContain("::error::Could not read the database's size")
    } finally {
      rmSync(dir, { recursive: true })
    }
    // Asked even when the other check failed, because it is a job of its own. Judged only when there was an answer, and
    // never after a No of the first question, because no step in it has a condition.
    const job = read('cron-health.yml').split('\n  size:\n')[1].split('\n  alert:\n')[0]
    expect(job).toContain('run: python3 .now/.github/crew/release.py may\n')
    expect(job).not.toMatch(/^ +(if|needs|continue-on-error):/m)
  })

  // The two places where a failing cron health check reaches the owner, run for real.
  const play = (w, file, start, payload, env) => {
    const { github, context, core } = w.tools
    const script = linesOf(file, start, 'script')
    const step = new (async () => {}).constructor('github', 'context', 'core', 'process', script)
    return step(github, { ...context, payload }, core, { env })
  }
  const isRed = (w, file) => {
    const name = read(file).match(/^name: (.*)$/m)[1]
    if (!read(file).includes(calls)) {
      const workflow_run = { name, head_sha: 'abc' }
      return play(w, 'pipeline-failure-alert.yml', 'steps:', { workflow_run })
    }
    // It calls the alert: then GitHub describes the run that called, and not one that ended.
    const run = {
      workflow: name,
      runId: 7,
      runNumber: 3,
      ref: 'refs/tags/release-2',
      sha: 'abcdef0123',
    }
    w.tools.context = { ...w.tools.context, ...run }
    return play(w, 'pipeline-failure-alert.yml', 'steps:', {})
  }
  const cronCheckFails = async (w) => {
    const step = 'name: Open/update a cron-health issue'
    await play(w, 'cron-health.yml', step, {}, { REPORT: 'http:402|60' })
    await isRed(w, 'cron-health.yml')
  }

  it('while the back end is down, the cron health check adds nothing to its alarm', async () => {
    const w = world()
    await w.run(DOWN)
    await cronCheckFails(w)
    await cronCheckFails(w)
    expect(w.sent).toHaveLength(1)
    // A red check of the app itself is told: then nobody knows whether the app is back. So is a missed backup.
    await isRed(w, 'frontend-uptime.yml')
    await isRed(w, 'backup.yml')
    expect(w.sent.slice(1).map((m) => m.what)).toEqual([
      'a new issue: 🚨 App uptime check is failing on main',
      'a new issue: 🚨 DB Backup is failing',
    ])
    expect(w.sent[2].body).toContain(
      '**DB Backup** run [#3](https://github.com/the-owner/todoclaw/actions/runs/7) finished with `failure` on `release-2` (commit `abcdef0`).',
    )
  })

  it('every job that on-time.yml starts says it by itself when it is red', () => {
    const started = [...read('on-time.yml').matchAll(/^ {12}\S.* {2}(\S+\.yml)$/gm)].map(
      (m) => m[1],
    )
    expect(started).toEqual(['backup.yml', 'cron-health.yml', 'migration-drift.yml', 'notify.yml'])
    for (const file of started) {
      const text = read(file)
      const jobs = [...text.split('\njobs:\n')[1].matchAll(/^ {2}(\w+):$/gm)].map((m) => m[1])
      expect(jobs.pop()).toBe('alert')
      expect(text).toContain(`    needs: [${jobs.join(', ')}]\n${calls}`)
      // Started by the clock itself it would run on main, which has no key for what is live.
      expect(text).toMatch(/^on:\n {2}workflow_dispatch:\n\n/m)
    }
    expect(alert).toMatch(/^on:\n {2}workflow_call:\n {2}workflow_run:\n/m)
    expect(alert).toContain("- 'On time'\n")
  })

  it.each([
    ['the app is up', async () => {}],
    ['only the front page is down', (w) => w.run({ ...UP, page: 500 })],
    ['only the size has an alarm', (w) => checkSize({ ...w.tools, env: { DB_BYTES: '5e8' } })],
    [
      'somebody opened an old alarm again',
      async (w) => {
        await w.run(DOWN)
        await w.run(UP)
        w.github.issues[0].state = 'open'
      },
    ],
    [
      'a stranger wrote a look-alike',
      async (w) => {
        await w.run(DOWN)
        w.github.issues[0].user = { login: 'a-stranger' }
      },
    ],
  ])('%s: the cron health check speaks as before', async (_, prepare) => {
    const w = world()
    await prepare(w)
    const before = w.sent.length
    await cronCheckFails(w)
    expect(w.sent.slice(before).map((m) => m.what)).toEqual([
      'a new issue: 🚨 Cron / dispatch jobs are failing',
      'a new issue: 🚨 Cron health check is failing',
    ])
  })
})
