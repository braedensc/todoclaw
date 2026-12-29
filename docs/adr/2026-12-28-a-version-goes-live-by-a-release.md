# ADR 2026-12-28 — `main` is the test version, and a version goes live when its release is published

**Date:** 2026-12-28 · **Post-launch** (releases, keys) · **Status:** Accepted

Until now a merge into `main` was live within minutes: Vercel built it for everybody, and `deploy.yml`
applied its migrations and Edge Functions after green CI (ADR-0022). Since ADR 2026-12-23 a green
Dependabot update merges without a person, so changes reached people that nobody had looked at.
Braeden asked for one place in between and one click that belongs to him (2026-12-27).

## Decision

- **`main` is the test version.** Vercel shows it at an address of its own, and `test-site.yml` brings
  its migrations and functions to a second Supabase project with made-up data only.
- **A version goes live when Braeden publishes the release `release-N`.** `release.yml` asks who
  pressed, whether the commit is on `main` and whether its checks are green. Then come the migrations,
  the functions, the page, and a look whether the app answers. Each step waits for the one before it.
- **Vercel follows the branch `production`.** It gets one commit for each release, made by the helper,
  Braeden's own GitHub App. A rule keeps everybody else out. The branch holds no workflow files, so a
  push to it starts nothing.
- **The keys for prod work only at a release's tag.** A run on `main` or on any other branch can't use
  them. So `on-time.yml`, which has no key, starts the backup, the health check, the daily database check
  and the hourly messages at the version that is live. Each of them asks `release.py` first.
- **Going back is a release, too.** It takes the older files, and it leaves the database as it is.

`docs/SERVICES.md` says how to do each of these.

## Why this way

- **Vercel's own "promote" button moves only the page.** The database and the functions have to be there
  before it, in that order, and nobody would know later which version was live when.
- **A copy of prod's data in the test version** would be a second place to protect. Made-up rows show
  the same screens.
- **A branch can't reach the live keys any more.** Whoever may push can write a workflow. Until now such a
  workflow on `main` was one merge away from the database's password.

## What it asks of a change

- **A migration has to work with the version before it.** For some minutes the old page meets the new
  database, and after going back for longer. So first add, and take away in a later release.
- **A change of a job by the clock counts from the next release on**, because the live version's copy runs.
- **Such a job has to call `pipeline-failure-alert.yml` itself.** It is started with GitHub's own key, and
  no `workflow_run` alarm hears of that. Seen here on 2026-12-26: a CI run that `github-actions[bot]`
  started ended, and neither the alarm nor the deploy heard of it.
- **The test project uses the second of two free Supabase projects.** Over the free limits it stops, and
  prod does not, because it lies in an organization of its own.

## What it replaces

- **ADR-0006**: "No staging project". The one production project stays the only one with real data.
- **ADR-0022**: the trigger (green CI on `main`), its gate and the start by hand. The commands, their
  order, `--no-verify-jwt` and the look at each function are taken over as they were.

## Not proven here

The steps ran with stand-ins for `supabase` and `curl`. What only the real thing can show is the first
release, the first job that `on-time.yml` starts, and one way back and forward again.
