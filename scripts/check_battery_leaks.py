#!/usr/bin/env python3
"""The hook battery leaves nothing in the temp folder, however a run of it ends.

    npm run check:temp-leaks                               # this check
    python3 scripts/check_battery_leaks.py --selftest      # its own cases

It runs the battery (`test:hooks` in package.json) three ways, side by side, each with a new
and empty TMPDIR of its own, and looks in that folder when the run is over. What is there, the
battery made and left behind.

    passes    as CI runs it                                          it must exit 0
    fails     against a hook that lets every call through            it must exit 1, by its total
    stopped   SIGTERM once it has made its first sandboxes           it must end within 30 s

WHY. Each run used to leave 42 folders, about 7 MB, on a pass too, and nothing said so. On 24
December 2026 a sweep that ran the battery once per broken hook had left thousands of them. The
battery now runs inside contained() from scripts/scratch_run.py, one folder per run, removed
when the run ends. That holds only while the battery's entry point does it, and the battery
itself cannot see what is left after it: so this looks from outside.

The three endings are three cases because they take different ways out. A timeout sends SIGTERM,
and Python's own answer to that is to stop without running a single `finally`.

This is not the kit's scripts/check_temp_leaks.py, which runs every `test:*` script in
package.json. Here some of those never end (`test:watch`) or need a browser, and the kit's has
no case for a run that fails.

Exit 0: all three ended as they should and left nothing. Exit 1: something was left, or a run
did not end as it should, so it has shown nothing. Exit 2: the check could not run.
"""
import json
import os
import re
import signal
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from scratch_run import contained  # noqa: E402

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ALLOW_ALL = "import sys\nsys.exit(0)\n"     # a hook that lets every call through
RUN_LIMIT = 600                             # seconds for a whole run
START_LIMIT = 120                           # …for the first sandboxes to appear
TERM_LIMIT = 30                             # …to end after a SIGTERM
SANDBOXES = 3                               # folders made before the SIGTERM is sent


def _alive(pgid):
    try:
        os.killpg(pgid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:                 # macOS says this of a group of only zombies
        return True


def _signal(proc, sig):
    try:
        os.killpg(proc.pid, sig)
    except (ProcessLookupError, PermissionError):
        pass


def _gone(proc, seconds):
    """True once no process of the run's group is left, within `seconds`."""
    deadline = time.time() + seconds
    while time.time() < deadline:
        proc.poll()                         # reap the leader, or it reads as alive
        if not _alive(proc.pid):
            return True
        time.sleep(0.05)
    return False


def _made(tmp):
    """How many folders the run has made so far, in its TMPDIR or one folder down."""
    count = 0
    for name in os.listdir(tmp):
        count += 1
        try:
            count += len(os.listdir(os.path.join(tmp, name)))
        except OSError:                     # a file, or a folder that has just gone
            pass
    return count


class Run:
    """One run of the battery, with an empty TMPDIR of its own."""

    def __init__(self, ending, command, repo, work):
        self.ending, self.problem = ending, ""
        self.tmp = os.path.join(work, ending, "tmp")
        self.log = os.path.join(work, ending, "log.txt")
        os.makedirs(self.tmp)
        env = {k: v for k, v in os.environ.items() if not k.endswith("HOOK_UNDER_TEST")}
        env.update(TMPDIR=self.tmp, TEMP=self.tmp, TMP=self.tmp)
        if ending == "fails":
            hook = os.path.join(work, ending, "repo", ".claude", "hooks", "allow_all.py")
            os.makedirs(os.path.dirname(hook))
            with open(hook, "w", encoding="utf-8") as fh:
                fh.write(ALLOW_ALL)
            env["TODOCLAW_HOOK_UNDER_TEST"] = hook
        with open(self.log, "wb") as log:
            self.proc = subprocess.Popen(["/bin/sh", "-c", command], cwd=repo, env=env, stdout=log,
                                         stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                         start_new_session=True)
        self.began = time.time()

    def said(self):
        with open(self.log, encoding="utf-8", errors="replace") as fh:
            return fh.read()

    def stop_midway(self):
        """SIGTERM once the run has made its first sandboxes, to its whole group, as a
        timeout sends it, and nothing gentler first."""
        while _made(self.tmp) < SANDBOXES:
            if self.proc.poll() is not None:
                self.problem = "it ended before it could be stopped"
                return
            if time.time() - self.began > START_LIMIT:
                self.problem = f"it made no sandboxes in {START_LIMIT} s, so it was not stopped midway"
                return
            time.sleep(0.02)
        _signal(self.proc, signal.SIGTERM)
        if not _gone(self.proc, TERM_LIMIT):
            self.problem = f"it did not end within {TERM_LIMIT} s of its SIGTERM"

    def finish(self):
        """Wait for the run to end, and say what is wrong with how it did ("" for nothing)."""
        if self.ending == "stopped":
            self.stop_midway()
        else:
            try:
                self.proc.wait(timeout=max(1, RUN_LIMIT - (time.time() - self.began)))
            except subprocess.TimeoutExpired:
                self.problem = f"it was still running after {RUN_LIMIT} s"
            total = re.search(r"^(\d+)/(\d+) cases passed$", self.said(), re.M)
            want = 0 if self.ending == "passes" else 1
            if not self.problem and self.proc.returncode != want:
                self.problem = f"it exited {self.proc.returncode}, wanted {want}"
            elif not self.problem and (not total or (total.group(1) == total.group(2)) != (want == 0)):
                self.problem = "it printed no total that says it " + (
                    "passed" if want == 0 else "failed: a run that broke off is not a failed one")
        left_running = not self.problem and not _gone(self.proc, 2)
        self.end()
        if left_running:
            self.problem = "it left a process running"

    def end(self):
        """No process of this run outlives the check."""
        for sig in (signal.SIGTERM, signal.SIGKILL):
            if _gone(self.proc, 0.2):
                return
            _signal(self.proc, sig)
            _gone(self.proc, 5)


def group(names):
    """Leftover names by their prefix: {"hook-battery-pl-*": 21, …}."""
    counts = {}
    for name in names:
        key = re.sub(r"(?<=[._-])[A-Za-z0-9_]{6,}$|(?<=^tmp)[a-z0-9_]{8}$", "*", name)
        counts[key] = counts.get(key, 0) + 1
    return ", ".join(f"{n} {key}" for key, n in sorted(counts.items(), key=lambda kv: -kv[1])[:6])


def check(command, repo, work, out=print):
    """Run the battery the three ways; the exit code."""
    out(f"check_battery_leaks: `{command}`, three runs side by side, each with an empty TMPDIR.")
    runs = []
    try:
        for ending in ("passes", "fails", "stopped"):
            runs.append(Run(ending, command, repo, work))
        next(r for r in runs if r.ending == "stopped").finish()      # it has a moment to catch
        for run in runs:
            if run.ending != "stopped":
                run.finish()
    finally:
        for run in runs:
            run.end()
    bad = 0
    for run in runs:
        left = sorted(os.listdir(run.tmp))
        word = "LEAK" if left else "BROKEN" if run.problem else "ok"
        parts = ([f"{len(left)} left in its TMPDIR: {group(left)}"] if left else []) + (
            [run.problem] if run.problem else [])
        out(f"  {word:7}{run.ending:9}" + ("; ".join(parts) or "nothing left behind"))
        if run.problem and run.ending != "stopped":
            lines = run.said().rstrip().splitlines()
            fails = [ln for ln in lines if ln.startswith("[FAIL]")] if run.ending == "passes" else []
            for ln in (fails[:20] or lines[-12:]):
                out("        | " + ln[:300])
        bad += bool(left or run.problem)
    if bad:
        out("A run left something behind, or did not end as it should and so shows nothing. The "
            "battery's entry point must run main() inside contained() (scripts/scratch_run.py).")
        return 1
    out("OK: a run that passes, one that fails and one that is stopped all leave nothing behind.")
    return 0


def battery_command(repo):
    with open(os.path.join(repo, "package.json"), encoding="utf-8") as fh:
        return json.load(fh)["scripts"]["test:hooks"]


# --------------------------------------------------------------------------- selftest

# A battery in ten lines. `mode` says what is wrong with it; "" is one that cleans up.
FAKE = '''
import os, shutil, sys, tempfile, time
sys.path.insert(0, %(scripts)r)
from scratch_run import contained
mode = %(mode)r
def main():
    kept = [tempfile.mkdtemp(prefix="fake-") for _ in range(0 if mode == "no-sandboxes" else 4)]
    time.sleep(%(nap)r)
    failing = "TODOCLAW_HOOK_UNDER_TEST" in os.environ and mode != "never-fails"
    if failing and mode == "breaks-off":
        raise RuntimeError("no total printed")
    if mode == "daemon":
        os.spawnlp(os.P_NOWAIT, "sleep", "sleep", "60")
    print("%%d/3 cases passed" %% (2 if failing else 3))
    if mode == "leaks-on-pass" and not failing or mode == "leaks-on-fail" and failing:
        tempfile.tempdir = None
        os.mkdir(os.path.join(OUTER, "fake-left-ab12cd34"))
    return 1 if failing else 0
OUTER = os.environ["TMPDIR"]
if mode == "ignores-term":
    import signal
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
if mode == "bare":                      # cleans up in a `finally`, which a SIGTERM never runs
    made = tempfile.mkdtemp(prefix="bare-")
    tempfile.tempdir = made
    try:
        code = main()
    finally:
        shutil.rmtree(made)
    sys.exit(code)
sys.exit(contained(main, "fake-run-"))
'''


def selftest():
    import tempfile
    failures = []

    def expect(name, got, want):
        ok = got == want
        print(f"[{'PASS' if ok else 'FAIL'}] {name}" + ("" if ok else f"  (got {got!r}, want {want!r})"))
        failures.extend([] if ok else [name])

    def tried(mode, nap=1.0):
        work = tempfile.mkdtemp(prefix="case-")
        path = os.path.join(work, "battery.py")
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(FAKE % {"scripts": os.path.join(REPO, "scripts"), "mode": mode, "nap": nap})
        lines = []
        code = check(f'"{sys.executable}" "{path}"', work, work, out=lines.append)
        rows = {ln.split()[1]: ln.split()[0] for ln in lines if ln.startswith("  ")
                and ln.split()[0] in ("ok", "LEAK", "BROKEN")}
        return code, rows.get("passes"), rows.get("fails"), rows.get("stopped"), "\n".join(lines)

    global TERM_LIMIT
    expect("a battery that cleans up is fine, however it ends", tried("")[:4], (0, "ok", "ok", "ok"))
    got = tried("leaks-on-pass")
    expect("one that leaves a folder when it passes is a leak", got[:4], (1, "LEAK", "ok", "ok"))
    expect("…named by its prefix, and counted", "1 left in its TMPDIR: 1 fake-left-*" in got[4], True)
    expect("one that leaves a folder only when it fails is a leak",
           tried("leaks-on-fail")[:4], (1, "ok", "LEAK", "ok"))
    expect("one that cleans up in a bare `finally` leaks when it is stopped, and only then",
           tried("bare")[:4], (1, "ok", "ok", "LEAK"))
    expect("a battery that passes against a hook that blocks nothing has shown no failing run",
           tried("never-fails")[:4], (1, "ok", "BROKEN", "ok"))
    got = tried("breaks-off")
    expect("a run that breaks off is not a run that failed", got[:4], (1, "ok", "BROKEN", "ok"))
    expect("…and its last lines are shown", "| RuntimeError: no total printed" in got[4], True)
    got = tried("daemon")
    expect("a process left running is a run that did not end", got[1:3], ("BROKEN", "BROKEN"))
    saved, TERM_LIMIT = TERM_LIMIT, 1
    try:
        got = tried("ignores-term", nap=4.0)
    finally:
        TERM_LIMIT = saved
    expect("one that does not end on its SIGTERM is said to, and is not left running",
           (got[0], got[3], "did not end within 1 s" in got[4]), (1, "BROKEN", True))
    got = tried("no-sandboxes", nap=0.0)
    expect("a run that is over before it could be stopped has shown nothing about a stop",
           (got[:4], "ended before it could be stopped" in got[4]),
           ((1, "ok", "ok", "BROKEN"), True))
    expect("package.json: the battery is the test:hooks script",
           "test_hooks.py" in battery_command(REPO), True)
    print(f"\n{len(failures)} check(s) failed: {', '.join(failures)}" if failures
          else "\nall checks passed")
    return 1 if failures else 0


def main(argv):
    if argv == ["--selftest"]:
        return contained(selftest, "battery-leaks-selftest-")
    if argv:
        print(__doc__.strip().splitlines()[0], "\nusage: check_battery_leaks.py [--selftest]")
        return 2
    try:
        command = battery_command(REPO)
    except (OSError, ValueError, KeyError) as exc:
        print(f"check_battery_leaks: no `test:hooks` in {REPO}/package.json ({exc!r}), so nothing "
              "was checked.")
        return 2

    def run():
        import tempfile
        return check(command, REPO, tempfile.mkdtemp(prefix="runs-"))
    return contained(run, "battery-leaks-")


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
