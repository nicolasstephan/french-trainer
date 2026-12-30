"""Opens a Claude chat in the Hub when the on-track check (check_track.mjs -> french-data/health.json) found something.

    python tools/notify_track.py            the daily task's last step
    python tools/notify_track.py --test     open a sample chat

The chat tells Nicolas what is off and suggests what to do; it changes nothing by itself. The same findings open a chat
at most once in 7 days, new ones at once; the app's home screen shows them as long as they last. If the Hub is not
running, nothing is marked as told and the next run tries again.
Hand-over: the prompt goes to ~/.hub/notices/<key>.md; Get-ProjectPrompt (hub scripts/lib.ps1) gives it to the chat.
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

KEY = "french-trainer"
TITLE = "Not on track: French Trainer"
SERVER = "http://127.0.0.1:8770"
ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT.parent / "french-data"
STAMP = DATA / "imports" / "logs" / "last_notice.json"
HAND = Path.home() / ".hub" / "notices" / f"{KEY}.md"
REPEAT = 7 * 86400

PROMPT = """# French Trainer: the daily run found something off track

Findings ({when}):

{items}

Numbers: `{numbers}`

How:
1. Start your first message with the findings, in plain words and short, so Nicolas sees at once what is going on.
2. Look for the cause before suggesting anything: hub note `{hub}/projects/{key}.md`, `tools/check_track.mjs` (what each
   finding means, `--dry` runs it again), `js/srs.js` and `js/app.js` (the rules), `../french-data/progress.json` (answers).
3. Suggest one thing to do, with the reason, and ask. Read only until Nicolas answers: no changes to code, settings or data.
"""
TEST = """# French Trainer: test of the on-track message

This is only a test. Say in one or two lines that the on-track message of the daily run works and will open a chat like
this one when words pile up or something else is off. Don't look at or change anything.
"""


def server(path, body=None):
    req = urllib.request.Request(SERVER + path, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json", "Origin": SERVER})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        return json.loads(e.read() or b"{}")


def open_chat(prompt, title):
    """True when a chat with the message is open in the Hub."""
    try:
        if any(s["title"] == title and not s["ended"] for s in server("/api/sessions")["sessions"]):
            print("notice: the last chat about this is still open, no new one")
            return False
        HAND.parent.mkdir(parents=True, exist_ok=True)
        HAND.write_text(prompt, encoding="utf-8")
        r = server("/api/sessions", {"kind": "project", "key": KEY, "title": title, "cols": 110, "rows": 34})
        if not r.get("ok"):
            raise RuntimeError(r.get("error") or "the Hub did not start the chat")
    except (OSError, RuntimeError, ValueError) as e:   # URLError is an OSError: the Hub is not running
        HAND.unlink(missing_ok=True)
        print(f"notice: no chat opened, next run tries again ({e})")
        return False
    print(f"notice: chat opened in the Hub ({r['session']['id']})")
    return True


def main():
    if "--test" in sys.argv:
        open_chat(TEST, "Test: French Trainer on track")
        return
    f = DATA / "health.json"
    if not f.exists():
        return
    health = json.loads(f.read_text(encoding="utf-8"))
    items = health.get("items") or []
    if not items:
        STAMP.unlink(missing_ok=True)
        return
    keys = [i["k"] for i in items]
    if STAMP.exists():
        last = json.loads(STAMP.read_text(encoding="utf-8"))
        if set(keys) <= set(last["keys"]) and time.time() - last["t"] < REPEAT:
            return
    prompt = PROMPT.format(when=time.strftime("%Y-%m-%d %H:%M", time.localtime(health["t"])), key=KEY,
                           hub=Path(os.environ.get("HUB", "D:/00_Hub")).as_posix(),
                           items="\n".join(f"- {i['text']}" for i in items), numbers=json.dumps(health.get("numbers")))
    if open_chat(prompt, TITLE):
        STAMP.write_text(json.dumps({"keys": keys, "t": int(time.time())}), encoding="utf-8")


if __name__ == "__main__":
    main()
