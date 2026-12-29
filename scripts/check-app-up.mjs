// check-app-up.mjs — can people use the app right now, and is its database filling up?
//
// In December 2026 the back end refused every request for 17 days, sign-in included, with HTTP 402: a
// limit of the free plan was used up. The page itself still loaded, and the uptime check asked only for
// the page, so no message said that the app was down. Two workflows call this file now, and it decides
// and writes for both:
//
//   frontend-uptime.yml → checkApp    asks the page AND the back end
//   cron-health.yml     → checkSize   judges how big the database is, to warn before the limit
//
// THE RULES
//   * One trouble, one issue. A check that finds the same trouble again says nothing. When it is over,
//     one comment says so and the issue closes. The hidden last line of the issue is the memory
//     between two runs.
//   * One bad look is a hiccup. "Down" means three looks within about five minutes, all of them bad.
//   * A run that can't tell goes red (pipeline-failure-alert.yml reports that). It never says "up" and
//     never says "down". A run that finds the app down stays green, because the issue already says it.
//
// Usage:  node scripts/check-app-up.mjs --practice 402    # shows the messages, sends nothing
//         402, 503, … = what the back end answers · none = it is silent · page = only the page is
//         broken · size = the database fills up

import { argv } from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'

const PAGE = 'https://todoclaw-psi.vercel.app' // the prod origin (docs/INVENTORY.md)
const PAGE_MARK = '<title>TodoClaw</title>' // a provider's error page does not carry it
const WITNESS = 'https://www.google.com/generate_204' // has nothing to do with the app or with GitHub
const LOOKS = 3
const GAP_MS = 120_000

// Supabase's free plan allows 500 MB: https://supabase.com/docs/guides/platform/billing-on-supabase
// What counts: every database of the project, with indexes and dead rows, without the write-ahead log.
// It is averaged over the billing period and added up over all projects of the account
// (https://supabase.com/docs/guides/platform/database-size). This check sees one project, as big as it
// is right now. Supabase does not say if its MB is 1,000,000 or 1,048,576 bytes; the smaller warns earlier.
export const LIMIT_BYTES = 500 * 1_000_000
const LEVELS = [100, 90, 70] // percent of the limit, each told once
const CLEAR = 60 // clearly below again

// ─── what an answer means ─────────────────────────────────────────────────────────────────────────
// An answer is { status, body }; status 0 is silence. `says` is for people, `kind` picks the advice.

const unclear = (says, why) => ({ grade: 'unclear', says: `${says} (${why})` })

// The page has one healthy answer, the app itself. All else is an alarm, as it was before.
function readPage({ status, body }) {
  if (status === 200 && body.includes(PAGE_MARK)) return { grade: 'good', says: 'loads as usual' }
  const says = status ? `answers with ${status}, but not with the app` : 'does not answer'
  return { grade: 'bad', kind: 'page', says }
}

// 200 and 401 are healthy: the public key may not read that table, so "no" is the right answer.
// 402, 5xx and silence are an outage. Any other answer proves neither, and must not pass for "up":
// 403 and 429 may be about this runner alone, 404 and a redirect mean that the address may lead
// elsewhere, and a 401 about the key or its token (PGRST30x) is given before the database is asked.
function readBack({ status, body }) {
  const noProof = `answers with ${status}, which proves nothing`
  if (status === 401 && /api key|jwt|PGRST30/i.test(body)) {
    return unclear(noProof, 'it refuses the key in SUPABASE_ANON_KEY')
  }
  if (status === 200 || status === 401) return { grade: 'good', says: 'answers as usual' }
  if (status === 0) return { grade: 'bad', kind: 'broken', says: 'does not answer' }
  if (status === 402) {
    const reasons = [...new Set(body.match(/\b(exceed\w{0,40}_quota|overdue_payment)\b/g))]
    const says = 'refuses every request with error 402, sign-in included'
    return {
      grade: 'bad',
      kind: 'limit',
      says: reasons.length
        ? `${says}. The reason it gives: \`${reasons.slice(0, 5).join(', ')}\``
        : says,
    }
  }
  if (status >= 500) {
    const kind = status === 540 ? 'paused' : 'broken'
    return { grade: 'bad', kind, says: `answers with error ${status}` }
  }
  const alone = status === 403 || status === 429
  return unclear(noProof, alone ? 'it may be about this check alone' : 'the address may be wrong')
}

/** One look: nobody can use the app if either part is bad. */
function gradeOf({ page, back }) {
  if (page.grade === 'bad' || back.grade === 'bad') return 'bad'
  return page.grade === 'good' && back.grade === 'good' ? 'good' : 'unclear'
}

/** All looks of a run. A 'hiccup' (some good, some not) starts no alarm and ends none. */
function verdict(looks) {
  const grades = looks.map(gradeOf)
  if (grades.every((g) => g === grades[0])) return grades[0]
  return grades.includes('good') ? 'hiccup' : 'unclear'
}

/** What a run has to say. `alarm` is the one that is not over yet, or null. `fresh` is what the owner
 *  has not been told: each kind needs another remedy, so each is worth one message, once. */
function decide(looks, alarm) {
  const found = verdict(looks)
  // If somebody closed it by hand while the trouble is still there, it is all told again.
  const told = alarm?.open ? alarm.memory.told : []
  const { page, back } = looks.at(-1)
  const fresh = found === 'bad' ? [back.kind, page.kind].filter((k) => k && !told.includes(k)) : []
  let news = null
  if (fresh.length) news = told.length ? 'changed' : 'down'
  else if (found === 'good' && alarm) news = 'back'
  return { found, news, fresh, told }
}

// ─── the words ────────────────────────────────────────────────────────────────────────────────────

const ADVICE = {
  limit: `**What 402 usually means here:** a limit of Supabase's free plan is used up, so Supabase has switched the app off. In December 2026 it was the size of the database.

**Look here first:** the [usage page](https://supabase.com/dashboard/org/_/usage) shows which limit it is. A paid plan brings the app back at once. Without one, make room and wait for the next billing period. The [billing page](https://supabase.com/dashboard/org/_/billing) has the date.`,
  paused: `**What 540 means:** Supabase has paused the project. It does that with free projects that are hardly used.

**Look here first:** open the project in the [Supabase dashboard](https://supabase.com/dashboard) and resume it.`,
  broken: `**Look here first:** [Supabase's status page](https://status.supabase.com). If all is well there, open the [project](https://supabase.com/dashboard/project/_) and look at its logs.`,
  page: `**For the front page, look here first:** the newest deployment in the [Vercel dashboard](https://vercel.com/dashboard), then [Vercel's status page](https://www.vercel-status.com).`,
}
const RARE =
  'GitHub starts this check only a few times a day, so these times can be some hours off.'

const utc = (iso) => `${iso.slice(0, 16).replace('T', ' ')} UTC`

function howLong(from, to) {
  const hours = (Date.parse(to) - Date.parse(from)) / 3_600_000
  if (hours < 2) return `${Math.round(hours * 60)} minutes`
  return hours < 48 ? `${Math.round(hours)} hours` : `${Math.round(hours / 24)} days`
}

const answers = ({ page, back }) => `- **Front page:** ${page.says}.
- **Back end (Supabase):** ${back.says}.`

const adviceFor = (kinds) => kinds.map((k) => ADVICE[k]).join('\n\n')

const downText = (look, kinds, { since, before }) => `**Nobody can use TodoClaw right now.**

- **Since:** the check at ${utc(since)} was the first to fail.${before ? ` The last check that went well was at ${utc(before)}.` : ''}
${answers(look)}

${adviceFor(kinds)}

This issue stays quiet unless the answer changes. When the app works again, a comment here says so and this issue closes itself, so please leave it open. ${RARE}`

const changedText = (look, kinds) => `**TodoClaw is still down, but the answer has changed.**

${answers(look)}

${adviceFor(kinds)}`

const backText = (since, now) =>
  `**TodoClaw works again.** It was down for about ${howLong(since, now)}: the check at ${utc(since)} was the first to fail, and at ${utc(now)} the front page and the back end answered as usual. ${RARE}`

function sizeText(level) {
  const size = level < 100 ? `has reached ${level} percent of` : 'is over'
  const more = {
    70: 'More comments come at 90 and at 100 percent. ',
    90: 'One more comment comes at 100 percent. ',
  }
  return `**TodoClaw's database ${size} the ${LIMIT_BYTES / 1_000_000} MB that Supabase's free plan allows.** Over that limit, Supabase can switch the app off for everybody, as in December 2026.

**Look here first:** the [database report](https://supabase.com/dashboard/project/_/observability/database) shows the size. Make room, or move to a [paid plan](https://supabase.com/dashboard/org/_/billing). After a move, this check has to learn the new limit: \`LIMIT_BYTES\` in \`scripts/check-app-up.mjs\`.

${more[level] ?? ''}When the database is under ${CLEAR} percent again, this issue closes itself, so please leave it open.`
}

// ─── the one issue ────────────────────────────────────────────────────────────────────────────────

const BOT = 'github-actions[bot]'
const markOf = (name) => new RegExp(`<!-- alarm:${name} (.*) -->`)
const mark = (name, memory) => `<!-- alarm:${name} ${JSON.stringify(memory)} -->`

/** The newest alarm of that name, unless it is over. Only the bot's own issues count: the project is
 *  public, and somebody else's look-alike must not keep an alarm silent. */
async function findAlarm({ github, context }, name) {
  const { data } = await github.rest.issues.listForRepo({
    ...context.repo,
    creator: BOT,
    state: 'all',
    per_page: 100,
  })
  const issue = data.find((i) => markOf(name).test(i.body ?? ''))
  const memory = issue && JSON.parse(issue.body.match(markOf(name))[1])
  return issue && !memory.over ? { name, issue, memory, open: issue.state === 'open' } : null
}

async function raise({ github, context }, name, title, text, memory) {
  const { owner } = context.repo
  const body = `${text}\n\ncc @${owner}\n\n${mark(name, memory)}`
  await github.rest.issues.create({ ...context.repo, title, body, assignees: [owner] })
}

/** One comment, then the memory: if the second fails, a message comes twice, and none is lost. */
async function comment({ github, context }, { name, issue, memory }, text, change, state = 'open') {
  const where = { ...context.repo, issue_number: issue.number }
  await github.rest.issues.createComment({ ...where, body: `${text}\n\ncc @${context.repo.owner}` })
  const body = issue.body.replace(markOf(name), () => mark(name, { ...memory, ...change }))
  await github.rest.issues.update({ ...where, body, state })
}

// ─── is the app up? ───────────────────────────────────────────────────────────────────────────────

/** Follows no redirect, because the key would go along. */
export async function ask(fetch, question, ms = 20_000) {
  try {
    const res = await fetch(question, { redirect: 'manual', signal: AbortSignal.timeout(ms) })
    return { status: res.status, body: await res.text().catch(() => '') }
  } catch {
    return { status: 0, body: '' }
  }
}

/** The question of keepalive.yml, because that one got the 402 in December. Null when a setting is
 *  missing or broken: nobody was asked, and that is not the same as no answer. Only an old key (eyJ…) is
 *  a token too. Supabase wants a new one (sb_…) in `apikey` alone, or may refuse it before it looks. */
function backQuestion({ SUPABASE_URL = '', SUPABASE_ANON_KEY = '' }) {
  const key = SUPABASE_ANON_KEY.trim()
  if (!key) return null
  try {
    const url = new URL('/rest/v1/tasks?select=id&limit=1', SUPABASE_URL.trim())
    const token = key.startsWith('sb_') ? {} : { Authorization: `Bearer ${key}` }
    return new Request(url, { headers: { apikey: key, ...token } })
  } catch {
    return null
  }
}

const UNSET = 'SUPABASE_URL or SUPABASE_ANON_KEY is missing or broken'

async function lookOnce(fetch, question) {
  const [page, back] = await Promise.all([ask(fetch, PAGE), question && ask(fetch, question)])
  // If nobody answers, the trouble may be this runner's own. Only a stranger's answer rules that out.
  if (!page.status && !back?.status && !(await ask(fetch, WITNESS)).status) {
    const blind = unclear('could not be asked', 'this runner has no network')
    return { page: blind, back: blind }
  }
  return {
    page: readPage(page),
    back: back ? readBack(back) : unclear('could not be asked', UNSET),
  }
}

/** When the last green run started. Good to know, but no reason to hold a message back. */
async function lastGoodRun({ github, context }) {
  try {
    const { data } = await github.rest.actions.listWorkflowRuns({
      ...context.repo,
      workflow_id: 'frontend-uptime.yml',
      status: 'success',
      per_page: 1,
    })
    return data.workflow_runs[0]?.run_started_at
  } catch {
    return undefined
  }
}

/** One run: look, say what is new, and remember it. */
export async function checkApp({
  github,
  context,
  core,
  env,
  fetch = globalThis.fetch,
  now = () => new Date(),
  wait = sleep,
}) {
  const tools = { github, context }
  const alarm = await findAlarm(tools, 'app')
  const question = backQuestion(env)
  const looks = []
  while (looks.length < LOOKS) {
    if (looks.length) await wait(GAP_MS)
    const look = { at: now().toISOString(), ...(await lookOnce(fetch, question)) }
    looks.push(look)
    core.info(`${utc(look.at)}: the front page ${look.page.says}; the back end ${look.back.says}.`)
    // While nothing is wrong, one good look is enough. To end an alarm, all three have to be good.
    if (!alarm && gradeOf(look) === 'good') break
  }

  const last = looks.at(-1)
  const { found, news, fresh, told } = decide(looks, alarm)
  if (news === 'down') {
    const since = alarm?.memory.since ?? looks[0].at
    const before = alarm ? alarm.memory.before : await lastGoodRun(tools)
    const text = downText(last, fresh, { since, before })
    const title = '🚨 TodoClaw is down for everybody'
    await raise(tools, 'app', title, text, { since, before, told: fresh })
  } else if (news === 'changed') {
    await comment(tools, alarm, changedText(last, fresh), { told: [...told, ...fresh] })
  } else if (news === 'back') {
    const text = backText(alarm.memory.since, last.at)
    await comment(tools, alarm, text, { over: last.at }, 'closed')
  }
  if (!question) {
    core.setFailed(`${UNSET}, so nobody watches the back end.`)
  } else if (found === 'unclear') {
    core.setFailed(
      `This run can't tell whether people can use the app: the front page ${last.page.says}; the back end ${last.back.says}.`,
    )
  }
}

// ─── is the database filling up? ──────────────────────────────────────────────────────────────────

/** DB_BYTES is the database's own answer, from cron-health.yml. */
export async function checkSize({ github, context, core, env }) {
  const share = (Number(env.DB_BYTES) / LIMIT_BYTES) * 100
  if (!(share > 0)) {
    core.setFailed('The database did not say how big it is, so nobody is warned if it fills up.')
    return
  }
  const tools = { github, context }
  const alarm = await findAlarm(tools, 'size')
  const told = alarm?.open ? alarm.memory.told : 0
  const level = LEVELS.find((l) => share >= l) ?? 0
  if (level > told) {
    const title =
      level < 100 ? '⚠️ The database is getting full' : '🚨 The database is over its limit'
    if (told) await comment(tools, alarm, sizeText(level), { told: level })
    else await raise(tools, 'size', title, sizeText(level), { told: level })
  } else if (alarm && share < CLEAR) {
    const text = `**The database is under ${CLEAR} percent of its limit again.** Nothing is left to do.`
    await comment(tools, alarm, text, { over: true }, 'closed')
  }
  // The log is public, so it gets the step and not the number.
  core.info(
    level ? `The database is over ${level} percent of its limit.` : 'The database has room.',
  )
}

// ─── practice ─────────────────────────────────────────────────────────────────────────────────────

/** A made-up GitHub that keeps its issues in memory. `sent` is what the real one would have mailed. */
export function madeUpGithub({ runs = [] } = {}) {
  const issues = []
  const sent = []
  const find = (n) => issues.find((i) => i.number === n)
  return {
    issues,
    sent,
    rest: {
      issues: {
        listForRepo: async ({ creator, state = 'open', per_page = 30 }) => ({
          data: issues
            .filter((i) => !creator || i.user.login === creator)
            .filter((i) => state === 'all' || i.state === state)
            .slice(0, per_page),
        }),
        create: async ({ title, body, assignees }) => {
          const number = issues.length + 1
          // The newest comes first, as at GitHub.
          issues.unshift({ number, title, body, assignees, state: 'open', user: { login: BOT } })
          sent.push({ what: `a new issue: ${title}`, body })
          return { data: { number } }
        },
        createComment: async ({ issue_number, body }) => {
          sent.push({ what: `a comment on: ${find(issue_number).title}`, body })
        },
        update: async ({ issue_number, ...change }) => {
          Object.assign(find(issue_number), change)
          if (change.state === 'closed') sent.at(-1).what += ', and it closes'
        },
      },
      actions: {
        listWorkflowRuns: async ({ workflow_id, status }) => {
          const asked = workflow_id === 'frontend-uptime.yml' && status === 'success'
          return { data: { workflow_runs: asked ? runs : [] } }
        },
      },
    },
  }
}

/** Plays one trouble from start to end, at the times of December 2026. Returns what would be sent. */
export async function practice(what) {
  if (!/^([2-5]\d\d|none|page|size)$/.test(what)) {
    throw new Error('--practice takes 402, 503 or any other status, or none, page or size')
  }
  const github = madeUpGithub({ runs: [{ run_started_at: '2026-12-05T18:25:37Z' }] })
  const red = []
  const tools = {
    github,
    context: { repo: { owner: 'owner', repo: 'todoclaw' } },
    core: { info() {}, setFailed: (why) => red.push(`--- no message, but a red run\n${why}`) },
  }
  if (what === 'size') {
    for (const share of [0.7, 0.9, 1, 0.5]) {
      await checkSize({ ...tools, env: { DB_BYTES: `${LIMIT_BYTES * share}` } })
    }
  } else {
    const answer = { page: 401, none: 0 }[what] ?? Number(what)
    const rounds = [
      { start: '2026-12-06T00:27:16Z', page: what === 'page' ? 500 : 200, back: answer },
      { start: '2026-12-23T03:20:27Z', page: 200, back: 401 },
    ]
    for (const { start, page, back } of rounds) {
      let clock = Date.parse(start)
      await checkApp({
        ...tools,
        env: { SUPABASE_URL: 'https://example.test', SUPABASE_ANON_KEY: 'made-up' },
        now: () => new Date(clock),
        wait: async (ms) => (clock += ms),
        fetch: async (question) => {
          if (question === PAGE) return new Response(PAGE_MARK, { status: page })
          if (question === WITNESS) return new Response(null, { status: 204 })
          if (!back) throw new TypeError('fetch failed')
          return new Response(back === 402 ? 'exceed_db_size_quota' : null, { status: back })
        },
      })
    }
  }
  const messages = github.sent.map(
    (m) => `--- ${m.what}\n${m.body.replace(/\s*<!-- alarm:.* -->/, '')}`,
  )
  return [...messages, ...red].join('\n\n') || '--- no message: that is a healthy answer'
}

if (argv[2] === '--practice') {
  console.log(`PRACTICE. Nothing is sent.\n\n${await practice(argv[3])}`)
}
