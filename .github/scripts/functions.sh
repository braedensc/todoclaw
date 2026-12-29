#!/usr/bin/env bash
# The Edge Functions of one Supabase project: put them there, and look whether each of them answers.
#
#   functions.sh deploy   every folder in supabase/functions/ that has an index.ts. Needs SUPABASE_ACCESS_TOKEN
#   functions.sh look     asks each of them. Needs no key
#
# SUPABASE_PROJECT_REF says which project. release.yml calls this for the live one, test-site.yml for the
# test version. It lies under .github/ because it runs beside a key: like a change of a job, a change here
# waits for the owner.
set -euo pipefail

if [ -z "${SUPABASE_PROJECT_REF:-}" ]; then
  echo "::error::SUPABASE_PROJECT_REF is empty, so nobody can say which project is meant. Nothing was changed."
  exit 1
fi

# Derive the list from the tree instead of hardcoding it. Every Edge Function is a directory under
# supabase/functions/ with an index.ts; globbing */index.ts naturally excludes _shared (a helper dir, no
# index.ts) and any non-function file. A newly added function is now deployed AND smoke-tested
# automatically — a hardcoded omission once left dispatch-reminders undeployed and its pg_cron POST 404'd
# every minute (silently green).
fns=""
for idx in supabase/functions/*/index.ts; do
  [ -f "$idx" ] || continue # zero matches → literal glob; skip it
  name=$(basename "$(dirname "$idx")")
  [ "$name" = "_shared" ] && continue # defensive: _shared has no index.ts today
  fns="${fns:+$fns }$name"
done
if [ -z "$fns" ]; then
  echo "::error::no deployable functions found under supabase/functions/*/index.ts — refusing to deploy nothing"
  exit 1
fi

deploy() {
  if [ -z "${SUPABASE_ACCESS_TOKEN:-}" ]; then
    # A missing token fails the job, so a rotated credential can't leave a project silently running the
    # stale function bundle on a green run.
    echo "::error::The key for the functions is not set, so none was deployed. Put it into the job's place (Settings → Environments) and re-run the failed jobs."
    exit 1
  fi
  echo "Deployable functions: $fns"
  #   --use-api      : bundle server-side, no Docker (removes a whole CI failure class).
  #   --no-verify-jwt: turn OFF the gateway JWT check so the CORS OPTIONS preflight
  #                    reaches the function; each function verifies the JWT itself
  #                    (_shared/auth.ts) and RLS isolates data. Mirrors the
  #                    `verify_jwt = false` in supabase/config.toml (belt-and-suspenders).
  # dispatch-messages / dispatch-reminders have no user JWT (gated by DISPATCH_SECRET);
  # admin / generate-invite are owner-gated; redeem-invite is public — all deploy identically.
  for fn in $fns; do
    echo "::group::deploy $fn"
    supabase functions deploy "$fn" --project-ref "$SUPABASE_PROJECT_REF" --use-api --no-verify-jwt
    echo "::endgroup::"
  done
}

# Cheap post-deploy smoke: prove EVERY function actually landed and is reachable. Auth differs per function,
# so we can't assert one code for all: own-JWT functions answer 401, the DISPATCH_SECRET ones 403,
# redeem-invite validates its body → 400. So the smoke asserts the response is NOT a not-deployed signal
# instead — FAIL on 404 (function absent), 000 (no response/timeout), or 5xx (deployed but crashing); PASS on
# anything else it actually answered with (401/403/400/2xx). Deeper CORS/ALLOWED_ORIGIN verification is a
# separate manual step (needs the site's address) — see docs/SERVICES.md.
#
# Retry with backoff (issue #324): a function's FIRST hit after deploy is a COLD isolate boot, and admin /
# generate-invite additionally run a pre-auth per-IP throttle RPC (ip-throttle.ts) before they can answer —
# so one cold probe can exceed --max-time and 000 an otherwise-healthy deploy. #324 was exactly that: a
# docs-only deploy that failed here alone because generate-invite didn't answer the single 20s probe in
# time. So probe each function up to $TRIES times with linear backoff — the first attempt doubles as a
# warmup, and only a function STILL failing on its LAST attempt fails the step. A persistently-absent (404)
# or crashing (5xx) function still fails: retry absorbs cold-start jitter, it does not paper over a real
# outage. Worst case (a total outage — every fn, every attempt) stays within the step's timeout-minutes.
look() {
  local base="https://${SUPABASE_PROJECT_REF}.supabase.co/functions/v1" TRIES=3 failed="" fn code attempt
  for fn in $fns; do
    code=000
    attempt=1
    while [ "$attempt" -le "$TRIES" ]; do
      # `|| true` + default keeps a curl timeout/connection error (non-zero exit, code 000)
      # from aborting the loop under `set -e`, so every function is probed and reported.
      code=$(curl -sS -o /dev/null -w '%{http_code}' -X POST --max-time 20 \
        -H 'content-type: application/json' -d '{}' "$base/$fn" || true)
      code=${code:-000}
      case "$code" in
        # Not-deployed / no-response / crash — treat as a cold-boot transient: back off and
        # retry, unless this was the last attempt (then it falls through to fail below).
        404 | 000 | 5??)
          if [ "$attempt" -lt "$TRIES" ]; then
            echo "retry: $fn → HTTP $code (attempt $attempt/$TRIES)"
            sleep $((attempt * 2))
          fi
          ;;
        # Any real answer (401/403/400/2xx) → reachable; stop retrying.
        *) break ;;
      esac
      attempt=$((attempt + 1))
    done
    case "$code" in
      404) echo "::error::$fn → HTTP 404 (function not deployed)"; failed="$failed $fn" ;;
      000) echo "::error::$fn → no response / unreachable (curl 000)"; failed="$failed $fn" ;;
      5??) echo "::error::$fn → HTTP $code (deployed but erroring)"; failed="$failed $fn" ;;
      *) echo "✓ $fn → HTTP $code (deployed + reachable)" ;;
    esac
  done
  if [ -n "$failed" ]; then
    echo "::error::post-deploy smoke failed for:$failed"
    exit 1
  fi
  echo "All functions reachable."
}

case "${1:-}" in
  deploy) deploy ;;
  look) look ;;
  *) echo "::error::functions.sh takes one word: deploy or look" && exit 2 ;;
esac
