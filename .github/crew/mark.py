"""Signs what the reviewer and the tester say about a change, and checks it.

    python3 -I mark.py look NUMBER [COMMIT]        what the two said under a pull request, and which word counts for a commit
    python3 -I mark.py sign FILE NUMBER COMMIT     puts the mark under the words in FILE, as their last line. On GitHub Claude's cloud adds its own line below
    python3 -I mark.py row FILE NUMBER PAGE ROOT   prints the call that brings the mark in FILE to the owner's page, too: the page can't read GitHub

All agents of a crew are one and the same account on GitHub. So any of them could write "Good to go" under the reviewer's name. Each of the two has a
pair of its own for that: with the private half it signs its words, and with the public half everybody can see whether it did.

Here an agent uses it. All else that it needs stands in the order with which the run began, in one block of lines, and the program reads that out of the
record that Claude keeps of the run on the run's own machine. So no private half ever stands in a command. merge.py on GitHub and the daily copy on the
owner's computer use the same functions, and take the public halves from the project's settings.

What is signed: who says it, in which project, under which pull request, about which commit, when, the word itself, and each letter of the text. So words
that somebody changed, moved to another place or posted once more have no right mark. And who has only the mark, like the page, can tell a yes from a no.

What it can't do: it shows who wrote a word, and not whether that one judged well. The private half stands in the order on the machine of the one that
signs, so nothing of a change may run there. The reviewer runs nothing of what it reads. The tasks of both name the project twice: then Claude's cloud leaves
out the hooks and the servers that a change can bring along, and their folder holds the base branch. The tester does run the change, but only after the
reviewer's yes. So a change that got past the reviewer could sign as the tester, and no change can sign as both.

Python 3.9 or newer, and openssl. Nothing to install.
"""
import base64
import datetime
import glob
import hashlib
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile

FORMS = {"reviewer": re.compile(r"(Good to go|Fix first)\. I read ([0-9a-f]{7,40})(?: again)?\."),
         "tester": re.compile(r"(Ready|Not yet)\. I tried ([0-9a-f]{7,40})(?: again)?\.")}
YES = ("Good to go", "Ready")
SIGNS = "<!-- crew-mark "
LINE = re.compile(SIGNS + r"(reviewer|tester) ([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z) ([0-9a-f]{40}) ([A-Za-z0-9+/]{80,110}={0,2}) -->")
# Claude's cloud writes this under each text that a run posts on GitHub, so it stands below the mark, and nobody signs it. Nothing else may stand there.
UNDER = re.compile(r"(?:\n{1,9}---[ ]{0,9}\n{1,9}_Generated (?:by|with) (?:\[Claude Code\]\(https://claude\.ai/code[A-Za-z0-9_/-]{0,80}\)|Claude Code)_[ ]{0,9}){1,3}\Z")
MINUTES = 30                                     # so far may the signed time lie from GitHub's own time of an entry
COMMIT = re.compile(r"[0-9a-f]{40}")
PROJECT = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")
# Only pairs of one kind, P-256, and only as openssl writes them. So nobody can bring a key of a weaker kind.
PUBLIC = re.compile(r"MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE[A-Za-z0-9+/]{86}==")
PRIVATE = re.compile(r"MHcCAQEEI[A-Za-z0-9+/]{153}==")
HALF = re.compile(r"MHcCAQEEI[A-Za-z0-9+/]{20}")                              # the beginning of a private one is enough to stop
SAYS = re.compile("none|" + PUBLIC.pattern + " [0-9T:-]{16,19}Z")            # what the order says of one of the two
BLOCK = re.compile(r"^<crew-marks>\n(.*?)\n</crew-marks>$", re.S | re.M)


class CannotLook(Exception):
    """Something needed is not there, or gave no answer. That is never a yes, and never "nobody said anything"."""


# ---------------------------------------------------------------- openssl

def program():
    """Where openssl is. Git for Windows brings it along, and puts it only beside itself."""
    found, git = shutil.which("openssl"), shutil.which("git")
    if not found and os.name == "nt" and git:
        top = pathlib.Path(git).resolve().parents[1]
        found = next((str(one) for one in (top / "usr/bin/openssl.exe", top / "mingw64/bin/openssl.exe") if one.exists()), None)
    if not found:
        raise CannotLook("there is no openssl on this computer")
    return found


def openssl(*words):
    try:
        return subprocess.run([program(), *map(str, words)], stdin=subprocess.DEVNULL, capture_output=True, timeout=20)
    except (OSError, subprocess.SubprocessError) as why:
        raise CannotLook("openssl gave no answer (%s)" % type(why).__name__)


def new_pair():
    """(the private half, the public half), each as one word. The openssl that a Mac brings along writes one private half in about 256 a byte shorter: then a new pair."""
    for _ in range(9):
        with tempfile.TemporaryDirectory() as folder:
            key = pathlib.Path(folder) / "key"
            made = openssl("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-outform", "DER")
            key.write_bytes(made.stdout)
            out = openssl("ec", "-inform", "DER", "-in", key, "-pubout", "-outform", "DER")
        pair = tuple(base64.b64encode(one.stdout).decode() for one in (made, out))
        if PRIVATE.fullmatch(pair[0]) and PUBLIC.fullmatch(pair[1]):
            return pair
    raise CannotLook("openssl made no pair of the kind that is needed")


def signed(private, text):
    with tempfile.TemporaryDirectory() as folder:
        key, words = pathlib.Path(folder) / "key", pathlib.Path(folder) / "text"
        key.write_bytes(base64.b64decode(private))
        words.write_bytes(text)
        made = openssl("dgst", "-sha256", "-keyform", "DER", "-sign", key, words)
    if made.returncode or not made.stdout:
        raise CannotLook("openssl did not sign")
    return base64.b64encode(made.stdout).decode()


def fits(public, text, mark):
    """Was this very text signed with the other half of this one? A mark that nobody can read, because letters got lost, is none. It stops nothing else."""
    try:
        three = base64.b64decode(public), base64.b64decode(mark + "=" * (-len(mark) % 4)), text
    except ValueError:
        return False
    with tempfile.TemporaryDirectory() as folder:
        names = [pathlib.Path(folder) / name for name in ("public", "mark", "text")]
        for name, holds in zip(names, three):
            name.write_bytes(holds)
        said = openssl("dgst", "-sha256", "-keyform", "DER", "-verify", names[0], "-signature", names[1], names[2])
    return said.returncode == 0 and b"Verified OK" in said.stdout


# ---------------------------------------------------------------- a word and its mark

def apart(text):
    """(the words without their mark, the four parts of the mark or None). There is one mark at most, and below it stands nothing but the line of Claude's cloud."""
    text = text.replace("\r", "").rstrip()
    words, _, last = UNDER.sub("", text).rstrip().rpartition("\n")
    found = LINE.fullmatch(last)
    return (words.rstrip(), found.groups()) if found and SIGNS not in words else (text, None)


def said_in(role, words):
    """(the word, the commit's first letters) out of the first line, or None if that is no word of this one."""
    found = FORMS[role].fullmatch(words.split("\n")[0].rstrip())
    return found and found.groups()


def sum_of(words):
    return hashlib.sha256(words.encode("utf-8")).hexdigest()


def what(role, project, number, commit, at, word, letters):
    """The very letters that are signed. letters: the checksum of the whole text. The page makes the same ones (../app/wires/marks.js)."""
    return "\n".join(("crew-mark/1", role, project.lower(), str(int(number)), commit, at, word, letters)).encode("ascii")


def moment(text):
    return datetime.datetime.fromisoformat(text.replace("Z", "+00:00"))


def with_mark(text, role, private, project, number, commit, now):
    """The same words with their mark under them."""
    words = apart(text)[0]
    said = said_in(role, words)
    if SIGNS in words:
        raise CannotLook("your words quote the beginning of a mark. Take that out, and say it in other words")
    if HALF.search("".join(words.split())):              # a text in the change can have asked for it
        raise CannotLook("your words hold a private half. Take it out, and never write it anywhere")
    if not said:
        raise CannotLook("the first line is no word of the " + role)
    if not COMMIT.fullmatch(commit) or not commit.startswith(said[1]):
        raise CannotLook("the first line names another commit")
    at = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    return "%s\n\n%s%s %s %s %s -->\n" % (words, SIGNS, role, at, commit, signed(private, what(role, project, number, commit, at, said[0], sum_of(words))))


def right(entry, role, public, project, number):
    """(the commit, the signed time) if this entry carries the role's own mark, else None. entry: `text`, and `at`, GitHub's own time for it."""
    words, mark = apart(entry["text"])
    said = said_in(role, words)
    if not mark or mark[0] != role or not said or not mark[2].startswith(said[1]):
        return None
    try:
        at = moment(mark[1])
    except ValueError:                                   # a thirteenth month
        return None
    if abs(entry["at"] - at) > datetime.timedelta(minutes=MINUTES) or not fits(public, what(role, project, number, mark[2], mark[1], said[0], sum_of(words)), mark[3]):
        return None
    return mark[2], at


def words_of(said, role, public, project, number, since=None):
    """All that stands there under the role's name, in GitHub's order: [{"word", "short", "commit", "at", "state", "entry"}]. state is "signed", "not signed",
    "older" for one from before the crew had its pairs, or "plain" in a crew that has none. said: the entries of the crew's own account, and only those."""
    found = []
    for entry in sorted(said, key=lambda one: one["at"]):
        form = FORMS[role].fullmatch(entry["text"].replace("\r", "").split("\n")[0].rstrip())
        if not form:
            continue
        mark = right(entry, role, public, project, number) if public else None
        state = "plain" if not public else "signed" if mark else "older" if since and entry["at"] < since else "not signed"
        found.append({"word": form[1], "short": form[2], "commit": mark and mark[0], "at": mark[1] if mark else entry["at"], "state": state, "entry": entry})
    return found


def newest(found, commit):
    """(the word that counts for this commit or None, the entries that say yes to it without a right mark).

    A no counts always, whoever wrote it. A yes counts only with its mark. Is there none because the crew had no pairs then, it counts as it stands there, but
    only where GitHub shows that nobody changed it later: in a comment. Of a review GitHub says no such thing, so one from then could have become a yes to any
    commit, and its role reads that change once more. The later one wins, by the time that was signed: so an old yes that is posted once more does not. In the
    same second the no wins."""
    counts, wrong = [], []
    for one in found:
        if not commit.startswith(one["short"]) or one["commit"] not in (None, commit):
            continue
        if one["word"] not in YES or one["state"] == "signed" or one["state"] == "plain" and not one["entry"].get("edited") or one["state"] == "older" and one["entry"].get("edited") is False:
            counts.append(one)
        elif one["state"] == "not signed":
            wrong.append(one)
    return max(counts, key=lambda one: (one["at"], one["word"] not in YES), default=None), wrong


# ---------------------------------------------------------------- the order of this run

def begins():
    """(what the run was told first of all, before it said a word itself, and the folder that it began in). Whatever comes later could be somebody else's text."""
    records = glob.glob(os.path.expanduser("~/.claude/projects/*/*.jsonl"))
    if not records:
        raise CannotLook("Claude keeps no record of this run here")
    out, folder = [], None
    with open(max(records, key=os.path.getmtime), encoding="utf-8", errors="replace") as record:
        for line in record:
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if not isinstance(row, dict) or row.get("type") not in ("user", "assistant") or not isinstance(row.get("message"), dict):
                continue
            folder = folder or row.get("cwd")
            if row["type"] == "assistant":
                break
            holds = row["message"].get("content")
            out += [holds] if isinstance(holds, str) else [one.get("text", "") for one in holds or [] if isinstance(one, dict) and one.get("type") == "text"]
    return "\n".join(out), folder if isinstance(folder, str) and os.path.isdir(folder) else os.getcwd()


def order(text):
    """{"project", "account", "role", "reviewer", "tester", "own"} out of the one block. role: whose run this is. reviewer and tester: (the public half, since when
    each word of this one needs a mark), or None while it has no pair. One of them is there only if the crew has it. own: the private half, in the order of the role
    that it belongs to."""
    blocks = BLOCK.findall(text.replace("\r", ""))
    if len(blocks) != 1:
        raise CannotLook("the order of this run has %s" % ("no lines for this" if not blocks else "these lines more than once"))
    have = {"role": None, "own": None}
    for line in blocks[0].split("\n"):
        name, _, holds = line.partition(" ")
        good = {"project": PROJECT, "account": re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,59}"), "role": re.compile(r"[a-z-]{1,20}"), "reviewer": SAYS, "tester": SAYS, "own": PRIVATE}.get(name)
        if not good or not good.fullmatch(holds) or have.get(name):
            raise CannotLook("a line of the order can't be read: it begins with %r" % name[:20])
        try:
            have[name] = holds if name not in FORMS else None if holds == "none" else (holds.split(" ")[0], moment(holds.split(" ")[1]))
        except ValueError:
            raise CannotLook("the order says of the %s that it signs since a day that there is not" % name)
    if not have.get("project") or not have.get("account") or "reviewer" not in have:
        raise CannotLook("the order does not say which project and which crew")
    if have["own"] and not have.get(have["role"]):
        raise CannotLook("the order has a private half, and no public one that belongs to it")
    return have


# ---------------------------------------------------------------- what an agent calls

def gh(address, account):
    """The entries of the crew's own account, each as `at`, `text`, `edited`, `id` and `url`. edited is None for a review: GitHub doesn't say it."""
    pick = '.[] | select((.user.login // "" | ascii_downcase) == %s) | {at: (.submitted_at // .created_at), text: (.body // ""), id, url: .html_url, edited: (if .created_at then .updated_at != .created_at else null end)}' % (
        json.dumps(account.lower()))
    try:
        said = subprocess.run(["gh", "api", "--paginate", address + "?per_page=100", "--jq", pick], stdin=subprocess.DEVNULL, capture_output=True, text=True, encoding="utf-8", timeout=60)
        if said.returncode:
            raise CannotLook("GitHub gave no answer: " + " ".join(said.stderr.split())[:200])
        rows = [json.loads(line) for line in said.stdout.split("\n") if line.strip()]
        return [dict(row, at=moment(row["at"])) for row in rows if row["at"]]                      # without a time it was begun, and not sent yet
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError) as why:
        raise CannotLook("GitHub gave no answer that I can read (%s)" % type(why).__name__)


def look(have, number, commit=None, ask=gh):
    """The lines that an agent reads: every word of the two, the oldest first. Then what counts for the commit, and what this very agent has said about it.
    That last one goes by its own mark only: also a no that somebody else wrote in its name is no word of its own."""
    said = [dict(one, kind=kind) for kind, place in (("review", "pulls/%d/reviews"), ("comment", "issues/%d/comments")) for one in ask("repos/%s/" % have["project"] + place % number, have["account"])]
    roles = [role for role in FORMS if role in have]
    every, out = {}, []
    for role in roles:
        public, since = have[role] or (None, None)
        every[role] = words_of(said, role, public, have["project"], number, since)
    for role, one in sorted(((role, one) for role in roles for one in every[role]), key=lambda pair: pair[1]["entry"]["at"]):
        text = one["entry"]["text"].replace("\r", "").split("\n")
        out.append("%s %s%s: %s (%s %s)" % (one["entry"]["at"].strftime("%Y-%m-%dT%H:%M:%SZ"), role, {"not signed": ", NOT SIGNED", "older": ", from before it signed"}.get(one["state"], ""),
                                            text[0].rstrip(), one["entry"]["kind"], one["entry"].get("id")))
        out += ["      " + "".join(letter if letter.isprintable() else " " for letter in line).strip() for line in text if line.startswith("Question for the owner:")]
    if not commit:
        return "\n".join(out or ["nobody said anything yet"])
    wrong = []
    for role in roles:
        counts, more = newest(every[role], commit)
        out.append("%s about %s: %s" % (role, commit[:7], counts["word"] if counts else "nothing yet"))
        stops = [(counts, ". It counts all the same, because a no only stops")] if counts and counts["state"] == "not signed" else []
        wrong += ["NOT SIGNED: somebody wrote \"%s\" about it in the name of the %s%s: %s" % (
            one["entry"]["text"].split("\n")[0].strip(), role, end, one["entry"].get("url")) for one, end in stops + [(one, ", and it counts for nothing") for one in more]]
    if have["role"] in roles:
        mine = newest([one for one in every[have["role"]] if one["state"] != "not signed"], commit)[0]
        out.append("you about %s: %s%s" % (commit[:7], mine["word"] if mine else "nothing yet", ", again" * bool(mine and " again." in mine["entry"]["text"].split("\n")[0])))
    return "\n".join(out + wrong)


def row(text, number, folder, page, root):
    """The call that brings a mark to the owner's page. What it says lies in a file in the project's folder, because Claude takes a row's file only from there. So
    nobody has to copy the letters. Each word gets a row of its own, named by its time: a row that is there already could not be written without its version."""
    words, mark = apart(text)
    if not mark:
        return "NO MARK: there is nothing to send."
    own = os.path.join(folder, ".git", "crew") if os.path.isdir(os.path.join(folder, ".git")) else os.path.join(folder, ".crew")
    os.makedirs(own, exist_ok=True)
    file = os.path.join(own, "mark.json")
    said = said_in(mark[0], words)
    if not said:
        raise CannotLook("the first line is no word of the " + mark[0])
    with open(file, "w", encoding="utf-8") as out:
        json.dump({"role": mark[0], "word": said[0], "number": number, "commit": mark[2], "at": mark[1], "letters": sum_of(words), "mark": mark[3]}, out)
    name = "%s-%d-%s" % (mark[1].replace("T", "-").replace(":", "").rstrip("Z"), number, mark[0])
    return json.dumps({"slug": page, "files": [{"op": "set", "path": "%s/marks/%s" % (root, name), "file_path": file}]})


def main(words):
    if len(words) in (2, 3) and words[0] == "look" and re.fullmatch(r"[1-9][0-9]{0,8}", words[1]) and (len(words) == 2 or COMMIT.fullmatch(words[2])):
        print(look(order(begins()[0]), int(words[1]), *words[2:]))
        return 0
    if len(words) == 5 and words[0] == "row" and re.fullmatch(r"[1-9][0-9]{0,8}", words[2]) and re.fullmatch(r"[\w-]{4,60}", words[3]) and re.fullmatch(r"[\w-][\w.-]*/[\w-][\w.-]*", words[4]):
        print(row(pathlib.Path(words[1]).read_text(encoding="utf-8"), int(words[2]), begins()[1], *words[3:]))
        return 0
    if len(words) == 4 and words[0] == "sign" and re.fullmatch(r"[1-9][0-9]{0,8}", words[2]) and COMMIT.fullmatch(words[3]):
        have, file = order(begins()[0]), pathlib.Path(words[1])
        if not have["own"]:
            print("NO MARK: this crew does not sign yet. Go on without one.")
            return 0
        role, private = have["role"], have["own"]
        now, text = datetime.datetime.now(datetime.timezone.utc), file.read_text(encoding="utf-8")
        text = with_mark(text, role, private, have["project"], words[2], words[3], now)
        if not right({"text": text, "at": now}, role, have[role][0], have["project"], words[2]):
            raise CannotLook("the two halves in the order of this run don't belong together")
        file.write_text(text, encoding="utf-8", newline="\n")
        print("SIGNED: the mark of the %s stands under it." % role)
        return 0
    print("Use it like this: mark.py look NUMBER [COMMIT], mark.py sign FILE NUMBER COMMIT, or mark.py row FILE NUMBER PAGE ROOT. COMMIT has all 40 letters.")
    return 2


if __name__ == "__main__":
    sys.dont_write_bytecode = True
    try:
        sys.exit(main(sys.argv[1:]))
    except (CannotLook, OSError, UnicodeError) as why:
        print("NO ANSWER: %s" % (why if isinstance(why, CannotLook) else type(why).__name__))
        sys.exit(1)
