# ADR 2026-12-24 — A session installs only what a lockfile already pins

**Date:** 2026-12-24 · **Post-launch** (local runtime guard, supply chain) · **Status:** Accepted

A supply-chain audit of the development Mac (2026-12-22) found that nothing asked before a
Claude session installed a package here. Sessions run in `bypassPermissions`, and the
PreToolUse hook had no rule about installs. `claude-project-kit` added an install guard on
2026-12-24 (its PR #679, commit `804116d`). This is that guard, ported.

## Decision

The PreToolUse hook blocks a Bash command that installs or fetches a package in a form no
lockfile pins. The block tells the session to print the command for Braeden, with one line on
why the package is needed.

| | Examples |
|---|---|
| Allowed | `npm ci`, `pnpm install --frozen-lockfile`, `yarn install --immutable`, `bun install --frozen-lockfile`, `uv sync --locked`, `poetry install`, `pip install --require-hashes -r <file>`; every read and every removal; `npx <tool>` for a tool the project already has |
| Blocked: adds, updates or re-resolves | `npm install [pkg]`, bare `npm install`, `npm update`, `npm audit fix`, `pnpm add`, `yarn add`, bare `yarn`, `pip install`, `uv add`, `poetry add`, `conda install`, `brew install`, `gem install`, `cargo install`, `go get` |
| Blocked: fetches and runs | `npx`, `npm exec` or `bunx` of a tool the project does not have, `pnpm dlx`, `uvx`, `pipx run`, `npm init <initializer>` |

The whole table is `_PKG_TOOLS` in `.claude/hooks/pre-tool-use.py`. `INSTALL_GUARD_ON = False`
there switches the guard off, by a human's hand.

## Why

- **An install is code execution.** A package's install scripts run at once, and the package
  itself runs the first time anything imports it, as Braeden's account, with his files and
  credentials in reach.
- **Nothing asked.** Under `bypassPermissions` a session could add a package unasked. `npx`
  makes it sharper: in a shell with no terminal it installs a missing package without its
  usual prompt.
- **A model can name a package that does not exist.** Names like that get registered by
  people who wait for them.
- **Review comes too late.** A new dependency is reviewed in the pull request, but the install
  on the Mac happens before anyone reads it.

So choosing which code arrives is Braeden's step, for the same reason a merge is. The lockfile
is the record of that choice, and the rule keeps its writers to two: Braeden, and Dependabot,
whose pull requests merge by ADR 2026-12-23.

## Why bare `npm install` is blocked too

With a lockfile in step, bare `npm install` installs the same tree `npm ci` does. With
`package.json` edited first, it resolves the new entry and rewrites the lockfile, which is the
gated step in two moves. `npm ci` fails instead.

## How `npx` is judged

`npx <tool>` is allowed when the project already has the tool, looked for where npm itself
looks (measured against npm 10.9.8 with `npx --no --offline`):

- a command link, `node_modules/.bin/<tool>`, in the command's directory or any folder above;
- the package itself, or the project's own name or `bin` command, in npm's **local prefix**
  only: the first folder at or above the directory that holds a `package.json` or a
  `node_modules`.

The directory is the payload's `cwd`, moved by each literal `cd` on the line. One the hook
cannot read (a variable, a substitution, no `cwd`) fails closed, and the block names
`npx --no <tool>`, which never downloads. A name with a version (`tool@4`) always asks the
registry, so it is blocked. So is `owner/repo`, which npm reads as a GitHub repository.

`--help` or `-h` allows a command only among the tool's own options, before the first word
that is not an option: `npm install --help` prints help, while `npx cowsay --help` still
fetches `cowsay`.

## What differs from the kit's guard

The table, the reading of a command and the shell lexer it reads through are the kit's, lifted
by name and unchanged. Two things differ:

1. **It reads the Bash tool only.** The kit's hook reads a shell command whichever tool
   carries it (its KIT-984: `Monitor`, the desktop app's terminal). This hook has no such
   routing for any of its shell rules, so a command sent through another tool is read by none
   of them, this guard included. Two battery cases pin that, so a port of KIT-984 flips them on
   purpose. That port is separate work.
2. **The local prefix.** The kit counts a package, and the project's own name, in every folder
   above the directory. A worktree nested inside the main checkout (`.claude/worktrees/<name>`,
   where the desktop app puts a session) is its own prefix. There the kit's rule allowed
   `npx <package>` for a package only the main checkout has installed, and npm asks the
   registry for it. Here it is blocked. The same change belongs upstream.

## Limits

The guard reads command text, so it is advisory, like every Bash guard in this hook. These get
past it:

- any command another tool carries (difference 1 above);
- a tool named by a variable (`$PM install x`); a variable in its path alone does not hide it
  (`$DIR/npm install x` is blocked);
- an install inside a script, a Makefile or a `package.json` script;
- a value flag the table does not know, placed before the subcommand;
- a tool or a subcommand the table does not list (`pip download`, `go run pkg@version`,
  `deno run <url>`, a system package manager such as `apt-get`), and version managers (`nvm`,
  `pyenv`, `corepack prepare`);
- a command nested more than four levels deep in `$(…)`, `sh -c` or `eval`;
- a lockfile entry written by hand and then installed with `npm ci`;
- a session started in another folder that reaches into this repository: it runs under that
  folder's hooks, not these.

One case is blocked that npm would serve locally: inside an npm workspace member, `npx
<package>` for a package hoisted to the workspace root. This repo has no workspaces.

It makes the ordinary path visible and Braeden's. What holds is review of the lockfile diff,
CI's own clean install, `ignore-scripts`, and for a dispatched session the sandbox's network
allowlist.

## Consequences

- A session that needs a package stops and prints the command. A dispatched session asks in
  its ticket.
- A dependency update arrives as Dependabot's pull request, or by Braeden's own install. A
  session that must build on one cherry-picks the bot's commit, so the lockfile is still the
  bot's, then runs `npm ci`. `npm audit fix` is Braeden's step.
- Setup instructions say `npm ci` where they said `npm install` (`README.md`, `docs/SETUP.md`,
  `docs/COLLABORATION.md`).
- The hook gained the kit's shell lexer. The install guard is its only reader; the other Bash
  guards still read a command with regular expressions.
- The battery's counts, and what was broken on purpose to test them, are in
  `.claude/hooks/README.md` (v7).

**Update (2026-12-24) — every tool that carries a command, not only Bash.** TOD-203 ported the
kit's KIT-984. Every shell rule of this hook, this one included, now reads the command a call
carries, whichever tool carries it: Bash, `Monitor`, the desktop app's terminal, or a shell
tool nobody has heard of. So difference 1 is gone, and so is the first of the *Limits*, but for
a command that a tool holds where the hook does not look for one (`.claude/hooks/README.md`, v8,
says where). The two battery cases that pinned the gap are refusals now. `npx <tool>` is judged
in the folder the call names for its shell, else in the payload's `cwd`. A terminal tab that is
open already names none, so there the session's folder is judged.

**Update (2026-12-25) — the same guard as the kit's.** The kit took over the local-prefix rule
(its PR #684), so difference 2 is gone too. This hook took over the kit's longer table of
wrappers (its PR #683), so `timeout 300 npm install x` and `find . -exec npm install x \;` are
blocked. What still gets past: a wrapper the table does not list, and an install inside a
string another command runs (`flock`, `env -S`, `watch`, `ssh`). The lexer has a second reader
now, the guard on which checkout a commit lands in.
