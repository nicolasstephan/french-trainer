"""Generate cloze sentences for every word in ../french-data/words.json.

Uses headless Claude Code (`claude -p`, the subscription; no API key needed).
Writes ../french-data/sentences.json, keyed by card id, and is resumable: words that
already have sentences in the current format are skipped (older entries, e.g. English
translations, are redone first), so re-run it after new imports.
Translations are German, as direct as possible (cognates first), with the target's
translation marked [[like this]] in "de", plus other meanings of the word.

    python tools/make_sentences.py                 # all missing words
    python tools/make_sentences.py --limit 40      # try a small batch first
    python tools/make_sentences.py --redo cou,parmi
    python tools/make_sentences.py --push          # commit + push sentences.json after every batch (scheduled job)
    python tools/make_sentences.py --alts --limit 400 --push   # alternatives for sentences made before "alt" existed
    python tools/make_sentences.py --flagged --push            # words flagged in the app (⚑): checked and fixed by Opus
    python tools/make_sentences.py --from-book --push          # queued book words not seen yet: redo with the book sentence

Flagged words: the app's ⚑ button writes progress.json "flags" (id -> {t, on, fr, q}). --flagged sends those words'
sentences to a stronger model (--review-model, default Opus), which fixes or replaces wrong ones; the entry gets
"reviewed" (unix s), "review" (what was changed, German) and "review_idx" (the flagged sentence), so the flag counts as
done in the app, which shows the word first in the next session with the note. "q" is an optional question about the
word or its context; its answer is added to the entry's "qa" ([{t, q, a, fr}]), which every later rewrite keeps.

"alt" per sentence: other words that are also right in the gap. The app then says "also right, but another word is
wanted" instead of counting a miss. Entries with alt checked carry "alts": 1.

Model: Sonnet by default (--model; same quality for this job at a fraction of Opus's usage). Batches of 60 words,
one at a time with a pause in between (--batch, --jobs, --pause), so a run doesn't eat the whole usage allowance;
a usage-limit error stops the run (the rest waits for the next one). Each finished batch is saved at once.
Scheduled: tools/sentences_task.ps1 registers a daily Windows task that runs this with --push.

Words from a book (added in the reader, or queued from the coming pages): one of the sentences is the book's own
sentence, shortened to a complete sentence of at most BOOK_MAX words if it is longer. The place comes from the reader
(progress.json reading.added: book, paragraph, sentence, form), else the first sentence of the book with a form of
the word from your position on. The book's form can differ from the card's word (marchait for marcher): such a
sentence carries its own "target"; it also gets "book" (id) and "p" (paragraph).

Difficulty follows the stage: new/learning words get short, simple sentences built from
vocabulary you already know well; familiar/known words get longer, more natural ones.
"""
import argparse
import json
import random
import re
import shutil
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

PER_WORD = 3
BATCH = 60
JOBS = 1
PAUSE = 60            # seconds between batches
MODEL = "sonnet"
LEVEL = {
    "new": "A2: short (6-10 words), present or passé composé, everyday context",
    "learning": "A2: short (6-10 words), everyday context",
    "young": "B1: 8-14 words, natural everyday or news context",
    "familiar": "B1-B2: 10-16 words, varied tenses and contexts",
    "known": "B2: 10-18 words, natural, idiomatic, varied contexts",
}

PROMPT = """You write French cloze sentences for a vocabulary trainer (like Lingvist). The learner is German.
For each target word below, write {n} different sentences. Rules:
- The sentence must contain the target EXACTLY as given (same spelling, accents, apostrophes, inflection), once.
- The context must make the target the clearly best answer, given the German hint.
- Level per word is given. Prefer these words I already know for the rest of the sentence: {known}.
- Natural, modern French; vary topics; no names of real people.
German translations: always the MOST DIRECT one. If German has (almost) the same word, use it
(caractéristique -> Charakteristik, spécifications -> Spezifikationen, essentiel -> essenziell, agricole -> agrikulturell
only if it is real German usage, otherwise landwirtschaftlich). Prefer cognates and word-for-word translations over
idiomatic ones, as long as the German stays correct. Build each sentence so that this direct translation fits.
Mirror the French grammar in the German so the form of the target is visible: same tense and mood
(futur simple -> werden + Infinitiv, e.g. j'aurai -> ich werde ... haben; futur proche -> werden or gehen + zu only
if natural, else werden; conditionnel -> würde / Konjunktiv II; passé composé -> Perfekt; imparfait -> Präteritum;
plus-que-parfait -> Plusquamperfekt; subjonctif -> Konjunktiv where German allows it), same person and number,
singular/plural and gender kept where German has them. Never replace a French future with a German present.
For each word give: lemma, part of speech (noun/verb/adj/adv/pron/prep/conj/det/other), gender for nouns (m/f),
"gloss": the direct German translation of the target as used, and "meanings": 2-5 other common German meanings
of the lemma (not repeating the gloss; empty list if none).
Per sentence: "de" = full German translation in which the German for the target is wrapped in [[ ]]. Usually one
[[...]]; if the German form is split (werde ... haben, hat ... gesehen, ruft ... an), mark each part:
"Morgen [[werde]] ich mehr Zeit für dich [[haben]]." "hint" = the German for the target as one phrase ("werde haben").
"alt" = other French words that would be EQUALLY correct in the gap: same meaning as the hint, the exact form that
fits the gap (agreement, tense, elision), natural French. Real synonyms only, not the target; usually [].

Reply with JSON only, no prose, shaped:
{{"<id>": {{"lemma": "...", "pos": "...", "gender": null, "gloss": "...", "meanings": ["..."],
  "sentences": [{{"fr": "...", "de": "... [[...]] ...", "hint": "...", "alt": []}}]}}}}

{book_rule}Words (id | target | level):
{words}
"""

BOOK_MAX = 20   # words; a longer book sentence is shortened to a full sentence
BOOK_RULE = """Some words come with a sentence from the book the learner is reading ("book:"). For those, sentence 1 IS that
sentence: keep the book's wording; if it has more than {max} words, shorten it to ONE complete, grammatical sentence of
at most {max} words by cutting clauses or side parts (no paraphrase, no new words, keep tense and names), so that it
still contains the book form of the word exactly and the context still points to it. Give that sentence
"target": the book form exactly as it appears in it. Translate it into German like the others. The other sentences
are your own, with the target as given.
"""


def data_dir():
    return Path(__file__).resolve().parents[1].parent / "french-data"


def ask_claude(prompt, model=MODEL):
    exe = shutil.which("claude") or shutil.which("claude.cmd")
    r = subprocess.run([exe, "-p", "--model", model, "--output-format", "text"], input=prompt,
                       capture_output=True, text=True, encoding="utf-8", timeout=900)
    if r.returncode:
        # skip claude's sign-in warnings: the real error comes after them
        lines = [l for l in (r.stderr + r.stdout).splitlines() if l.strip() and not l.startswith("Warning:")]
        raise RuntimeError(" ".join(lines)[-300:] or f"exit {r.returncode}")
    # the first complete JSON object (replies sometimes add a line of prose or a second block after it)
    start = r.stdout.find("{")
    if start < 0:
        raise ValueError("no JSON in reply")
    return json.JSONDecoder().raw_decode(r.stdout[start:])[0]


def clean_alts(word, alts):
    """Single words or short phrases, not the target itself."""
    out = []
    for a in alts if isinstance(alts, list) else []:
        a = str(a).strip()
        if a and a.lower() != word.lower() and len(a.split()) <= 3 and a not in out:
            out.append(a)
    return out


def word_re(word):
    """The target as a whole word. Either apostrophe matches; an elided form (c', qu', jusqu') runs straight into
    the next word (c'est), so only a target ending in a letter needs a word boundary after it."""
    body = "['’]".join(re.escape(p) for p in re.split("['’]", word))
    tail = "" if word[-1:] in "'’" else r"(?!\w)"
    return re.compile(r"(?<!\w)" + body + tail, re.I)


def check(word, entry):
    """Keep sentences that contain the target as a whole word."""
    keep = []
    for s in entry.get("sentences", []):
        t = str(s.pop("target", None) or "").strip()
        if t and t.lower() != word.lower():
            s["target"] = t   # a book sentence with the word in another form
        if word_re(t or word).search(s.get("fr", "")) and 1 <= s.get("de", "").count("[[") <= 3:
            keep.append(s)
    entry["sentences"] = keep
    for s in entry["sentences"]:
        s["alt"] = clean_alts(s.get("target") or word, s.get("alt"))
    entry["v"] = VERSION
    entry["alts"] = 1
    return entry


ALT_PROMPT = """You check French cloze sentences for a vocabulary trainer. The learner is German and types the missing
word (___). For each sentence, list other French words that would be EQUALLY correct in the gap: same meaning as the
German hint, the exact form that fits the gap (agreement, tense, mood, elision, e.g. after "l'" or "qu'" only words
starting with a vowel sound), natural French a teacher would accept. Real synonyms only; not the target itself;
not a different form of the target; nothing that changes the meaning. Most gaps have none: then [].

Reply with JSON only, no prose: {{"<id>": [[alternatives for sentence 1], [sentence 2], ...]}}

Sentences (id | target | sentence number | German hint | sentence):
{lines}
"""


REVIEW_MODEL = "opus"
REVIEW_BATCH = 15

REVIEW_PROMPT = """You review French cloze sentences of a vocabulary trainer (like Lingvist). The learner is German, sees the
sentence with the target word as a gap (___) plus the German translation, and types the missing French word.
The learner flagged the sentence marked FLAGGED: something seems wrong with it, or there is a QUESTION about the word or
its context (then the sentence may well be fine). Check every sentence of each word, the flagged one most carefully:
- French: grammatical, natural, modern; the target appears EXACTLY as given (spelling, accents, inflection), once.
- The context makes the target the clearly best answer given the German hint; no other common word fits equally
  well unless it is listed in "alt".
- "de": correct, as direct as possible (cognates first), mirroring the French tense, mood, person and number
  (futur simple -> werden + Infinitiv, conditionnel -> würde / Konjunktiv II, passé composé -> Perfekt, imparfait ->
  Präteritum). The German for the target wrapped in [[ ]] (each part of a split form: [[werde]] ... [[haben]]).
- "hint": the German for the target as one phrase. "alt": other French words EQUALLY correct in the gap, exact form
  that fits; usually [].
- Entry level: lemma, pos (noun/verb/adj/adv/pron/prep/conj/det/other), gender for nouns (m/f), gloss (direct German
  for the target as used), meanings (2-5 other common German meanings of the lemma).
Fix what is wrong; replace a sentence that cannot be fixed with a new one at the same level. Keep correct sentences
unchanged. Keep the number of sentences. A sentence with "target" is from a book and has the word in that form: keep
"target" (and the form in the sentence) unless you replace the sentence.
"review": one short German sentence saying what was wrong and what you changed ("nichts falsch" if nothing).
"answer": only for a word with a QUESTION: answer it in the language it was asked in, as a good French teacher would:
direct and concrete, usually 2-5 sentences, plain text, with a short French example where it helps. The question refers
to the FLAGGED sentence as the learner saw it; quote it if you replaced it.

Reply with JSON only, no prose, shaped:
{{"<id>": {{"lemma": "...", "pos": "...", "gender": null, "gloss": "...", "meanings": ["..."],
  "sentences": [{{"fr": "...", "de": "... [[...]] ...", "hint": "...", "alt": [], "target": "(only if given)"}}], "review": "...", "answer": "(only with a QUESTION)"}}}}

Words:
{words}
"""


def review_flagged(args, data, out, out_path):
    """Words flagged in the app since their last review: a stronger model checks and fixes their sentences."""
    pp = data / "progress.json"
    started = int(time.time())   # a flag or question changed while this runs is newer: it stays open for the next run
    flags = (json.loads(pp.read_text(encoding="utf-8")).get("flags") or {}) if pp.exists() else {}
    todo = [(i, f) for i, f in flags.items()
            if f.get("on") and i in out and f.get("t", 0) > out[i].get("reviewed", 0)]
    print(f"flagged: {len(todo)} words to review with {args.review_model}", flush=True)
    batches = [todo[i:i + REVIEW_BATCH] for i in range(0, len(todo), REVIEW_BATCH)]
    for n, batch in enumerate(batches, 1):
        if n > 1 and args.pause:
            time.sleep(args.pause)
        blocks = []
        for i, f in batch:
            e = out[i]
            sents = "\n".join(f"  {'FLAGGED ' if s['fr'] == f.get('fr') else ''}{k + 1}. "
                              + json.dumps({x: s.get(x) for x in ("fr", "de", "hint", "alt", "target") if s.get(x) is not None}, ensure_ascii=False)
                              for k, s in enumerate(e["sentences"]))
            head = {x: e.get(x) for x in ("lemma", "pos", "gender", "gloss", "meanings")}
            blocks.append(f"{i} | target: {e['word']} | {json.dumps(head, ensure_ascii=False)}\n{sents}"
                          + (f"\n  QUESTION: {json.dumps(f['q'], ensure_ascii=False)}" if f.get("q") else ""))
        try:
            res = ask_claude(REVIEW_PROMPT.format(words="\n\n".join(blocks)), args.review_model)
        except Exception as e:
            if isinstance(e, RuntimeError) and re.search(r"\b(limit|usage|quota|rate)\b", str(e), re.I):
                print(f"review batch {n}/{len(batches)}: usage limit reached, stopping ({str(e)[:200]})", flush=True)
                break
            print(f"review batch {n}/{len(batches)}: failed ({str(e)[:200]})", flush=True)
            continue
        got = 0
        for i, f in batch:
            r = res.get(i)
            if not isinstance(r, dict):
                continue
            word, old = out[i]["word"], out[i]
            note = str(r.pop("review", "") or "").strip()
            answer = str(r.pop("answer", "") or "").strip()
            if f.get("q") and not answer:
                print(f"  {word}: question not answered, tried again next run", flush=True)
                continue
            entry = check(word, r)
            if not entry["sentences"]:   # nothing usable came back: keep the old sentences, try again next run
                print(f"  {word}: review gave no usable sentences, kept", flush=True)
                continue
            entry["word"] = word
            entry["reviewed"] = stamp = max(started, f.get("t", 0))
            if f.get("q"):
                entry["qa"] = (old.get("qa") or []) + [{"t": stamp, "q": f["q"], "a": answer, "fr": f.get("fr", "")}]
            elif old.get("qa"):
                entry["qa"] = old["qa"]
            entry["review"] = note
            # which sentence was flagged: the app shows that one (in its new version) with the note
            entry["review_idx"] = next((k for k, s in enumerate(old["sentences"]) if s["fr"] == f.get("fr")), 0)
            for s in entry["sentences"]:   # a kept book sentence keeps its source
                o = next((x for x in old["sentences"] if x.get("book") and x.get("target") == s.get("target")), None)
                if o and s.get("target"):
                    s["book"], s["p"] = o["book"], o.get("p")
            changed = [s["fr"] for s in entry["sentences"]] != [s["fr"] for s in old["sentences"]]
            out[i] = entry
            got += 1
            print(f"  {word}: {note}" + (" (sentences changed)" if changed else ""), flush=True)
        out_path.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
        print(f"review batch {n}/{len(batches)}: {got}/{len(batch)} words reviewed", flush=True)
        if args.push and got:
            push(data, f"Sentences: {got} flagged words reviewed")


def find_book_sentences(data, todo):
    """id -> {book, p, text, form} for queued words that come from a book: the sentence where you tapped the word
    (reader), else the first sentence with a form of it from your reading position on (then before it)."""
    import import_book as ib
    pp = data / "progress.json"
    reading = (json.loads(pp.read_text(encoding="utf-8")).get("reading") or {}) if pp.exists() else {}
    added = reading.get("added") or {}
    rb = reading.get("books") or {}
    books, glosses, lex = {}, {}, []

    def book(bid):
        if bid and bid not in books:
            f = data / "books" / f"{bid}.json"
            books[bid] = json.loads(f.read_text(encoding="utf-8")) if f.exists() else None
            gf = data / "books" / f"{bid}.gloss.json"
            glosses[bid] = json.loads(gf.read_text(encoding="utf-8")) if gf.exists() else {}
        return books.get(bid)

    def lexique_forms():
        if not lex:
            try:
                import add_words
                lex.append(add_words.lexique(data)[0])
            except (SystemExit, Exception):
                lex.append({})
        return lex[0]

    out = {}
    for w in todo:
        src = w.get("source") or ""
        if not (src == "tapped" or src.startswith("book:")):
            continue
        lem = ib.key(w.get("lemma") or w["word"])
        mine = [(k, v) for k, v in added.items() if k == lem or ib.key(v[1] or k) == lem]
        # 1. the sentence where you tapped it in the reader
        hit = next((v for k, v in mine if len(v) >= 6 and v[3] is not None), None)
        if hit and book(hit[2]) and hit[3] < len(books[hit[2]]["paras"]):
            text = books[hit[2]]["paras"][hit[3]]
            spans = ib.sentences(text)
            if hit[4] < len(spans):
                sent = text[spans[hit[4]][0]:spans[hit[4]][1]].strip()
                if word_re(hit[5]).search(sent):
                    out[w["id"]] = {"book": hit[2], "p": hit[3], "text": sent, "form": hit[5]}
                    continue
        # 2. search the book it came from (else the one read last), from your position on, then before it
        bid = src[5:] if src.startswith("book:") else next((v[2] for k, v in mine if len(v) > 2 and v[2]), "")
        bid = bid or max(rb, key=lambda b: rb[b].get("at", 0), default="")
        bk = book(bid)
        if not bk:
            continue
        gl, pos = glosses[bid], (rb.get(bid) or {}).get("pos", 0)

        def is_form(f):
            k = ib.key(f)
            if f[0].isupper():
                return False   # names (le Grand Gobelin) and sentence starts
            if k == lem:
                return True
            if len(k) < 3 or k in ib.CORE:
                return False   # t (a-t-il), function words
            g = gl.get(k)
            if g and g[0]:
                return ib.key(g[0]) == lem
            return any(ib.key(l) == lem for l, _, _ in lexique_forms().get(k, []))

        cands = []
        for p in list(range(pos, len(bk["paras"]))) + list(range(min(pos, len(bk["paras"])) - 1, -1, -1)):
            text = bk["paras"][p]
            for a, b in ib.tokens(text):
                if is_form(text[a:b]):
                    s, e = next(((s, e) for s, e in ib.sentences(text) if a < e), (0, len(text)))
                    sent = text[s:e].strip()
                    if word_re(text[a:b]).search(sent):
                        cands.append({"book": bid, "p": p, "text": sent, "form": text[a:b]})
                    break
            if len(cands) >= 8:
                break
        # a real sentence (capital or quote at the start, end mark at the end; not a verse or a bit of dialogue),
        # the first short enough to keep whole, else the shortest of those (the model shortens it)
        whole = [c for c in cands if re.match(r"[«—–\-\"“]?\s*[A-ZÀ-Ý]", c["text"]) and re.search(r"[.!?…][»”\"]?$", c["text"])
                 and len(ib.words_of(c["text"])) >= 5] or cands
        short = [c for c in whole if len(ib.words_of(c["text"])) <= BOOK_MAX]
        if whole:
            out[w["id"]] = short[0] if short else min(whole, key=lambda c: len(ib.words_of(c["text"])))
    return out


def gapped(fr, word):
    return word_re(word).sub("___", fr, count=1)


def backfill_alts(args, data, out, out_path):
    """Add "alt" to entries made before it existed (one call per batch of words, same pacing as sentences)."""
    todo = [(i, e) for i, e in out.items() if is_current(e) and not e.get("alts")]
    if args.limit:
        todo = todo[:args.limit]
    print(f"alternatives: {len(todo)} words to check", flush=True)
    size = args.batch * 2   # the replies are short
    batches = [todo[i:i + size] for i in range(0, len(todo), size)]
    t0 = time.time()
    for n, batch in enumerate(batches, 1):
        if n > 1 and args.pause:
            time.sleep(args.pause)
        lines = "\n".join(f"{i} | {e['word']} | {k + 1} | {s.get('hint') or e.get('gloss', '')} | {gapped(s['fr'], s.get('target') or e['word'])}"
                          for i, e in batch for k, s in enumerate(e["sentences"]))
        try:
            res = ask_claude(ALT_PROMPT.format(lines=lines), args.model)
        except Exception as e:
            if (isinstance(e, RuntimeError) and re.search(r"\b(limit|usage|quota|rate)\b", str(e), re.I)):
                print(f"alt batch {n}/{len(batches)}: usage limit reached, stopping ({str(e)[:200]})", flush=True)
                break
            print(f"alt batch {n}/{len(batches)}: failed ({str(e)[:200]})", flush=True)
            continue
        got = with_alt = 0
        for i, e in batch:
            r = res.get(i)
            if not isinstance(r, list):
                continue
            for k, s in enumerate(e["sentences"]):
                s["alt"] = clean_alts(s.get("target") or e["word"], r[k] if k < len(r) else [])
                with_alt += bool(s["alt"])
            e["alts"] = 1
            got += 1
        out_path.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
        print(f"alt batch {n}/{len(batches)}: {got}/{len(batch)} words, {with_alt} sentences with alternatives "
              f"({(time.time() - t0) / 60:.0f} min)", flush=True)
        if args.push and got:
            push(data, f"Sentences: alternatives for {got} words")
    left = sum(1 for e in out.values() if is_current(e) and not e.get("alts"))
    print(f"alternatives done: {left} words still without")


# format/rules version of an entry; older entries are redone first
# 1: German + marked translation, 2: German mirrors French tense/mood, split forms marked in parts
VERSION = 2


def is_current(entry):
    """Sentences made with the current rules."""
    return bool(entry and entry.get("sentences") and entry.get("v", 1 if "de" in entry["sentences"][0] else 0) >= VERSION)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default=str(data_dir()))
    ap.add_argument("--limit", type=int, default=0, help="max words this run")
    ap.add_argument("--redo", default="", help="comma-separated words to regenerate")
    ap.add_argument("--extra", action="store_true", help="only the queued new words (extra_words.json, by rank)")
    ap.add_argument("--model", default=MODEL)
    ap.add_argument("--batch", type=int, default=BATCH, help="words per call")
    ap.add_argument("--jobs", type=int, default=JOBS, help="calls at the same time")
    ap.add_argument("--pause", type=int, default=PAUSE, help="seconds between batches")
    ap.add_argument("--push", action="store_true", help="commit and push sentences.json after every batch")
    ap.add_argument("--alts", action="store_true", help="only add alternatives (alt) to existing sentences")
    ap.add_argument("--flagged", action="store_true", help="only review the words flagged in the app (progress.json)")
    ap.add_argument("--review-model", default=REVIEW_MODEL)
    ap.add_argument("--from-book", action="store_true",
                    help="redo queued book/reader words you have not seen yet that have no book sentence")
    args = ap.parse_args()
    data = Path(args.data)
    words = json.loads((data / "words.json").read_text(encoding="utf-8"))["words"]
    xp = data / "extra_words.json"
    extra = json.loads(xp.read_text(encoding="utf-8"))["words"] if xp.exists() else []
    out_path = data / "sentences.json"
    out = json.loads(out_path.read_text(encoding="utf-8")) if out_path.exists() else {}
    redo = {w.strip() for w in args.redo.split(",") if w.strip()}
    qa = {i: e["qa"] for i, e in out.items() if e.get("qa")}   # answered questions survive new sentences
    for w in words + extra:
        if w["word"] in redo:
            out.pop(w["id"], None)
    force = set()
    if args.from_book:
        pp = data / "progress.json"
        log = (json.loads(pp.read_text(encoding="utf-8")).get("log") or {}) if pp.exists() else {}
        src = lambda w: w.get("source") or ""
        old_book = [w for w in extra if (src(w) == "tapped" or src(w).startswith("book:")) and not log.get(w["id"])
                    and out.get(w["id"]) and not any(x.get("book") for x in out[w["id"]]["sentences"])]
        if args.limit:
            old_book = old_book[:args.limit]
        print(f"from book: redoing {len(old_book)} queued words", flush=True)
        force = {w["id"] for w in old_book}   # the old sentences stay until the new ones are in
        extra = old_book
        args.extra = True
    if args.alts:
        backfill_alts(args, data, out, out_path)
        return
    if args.flagged:
        review_flagged(args, data, out, out_path)
        return

    known = [w["word"] for w in words if w["stage"] == "known" and w["first_try_rate"] >= 0.6]
    todo = [w for w in (extra if args.extra else words + extra) if not is_current(out.get(w["id"])) or w["id"] in force]
    # words that had sentences in an older format (English) come first, so the app never goes back to fewer cards
    old = {i for i, e in out.items() if not is_current(e)}
    # hardest first: they need sentences soonest; within a stage the ones Lingvist had due first
    order = {"learning": 0, "new": 1, "young": 2, "familiar": 3, "known": 4}
    # queued new words (tools/add_words.py) first, in queue order: the app introduces them in that order
    todo.sort(key=lambda w: (w["id"] not in old, "rank" not in w, w.get("rank", 0), order[w["stage"]],
                             w.get("due") or "", w["word"]))
    if args.limit:
        todo = todo[:args.limit]
    print(f"{len(todo)} words to do, {len(out)} done")

    book_sents = find_book_sentences(data, todo)
    if book_sents:
        print(f"{len(book_sents)} words get a sentence from the book", flush=True)
    batches = [todo[i:i + args.batch] for i in range(0, len(todo), args.batch)]

    stop = threading.Event()   # set on a usage-limit error: the remaining batches wait for the next run

    def run(batch, n):
        if n > 1 and args.pause:
            time.sleep(args.pause)
        if stop.is_set():
            raise RuntimeError("skipped (usage limit)")
        def line(w):
            b = book_sents.get(w["id"])
            return f"{w['id']} | {w['word']} | {LEVEL[w['stage']]}" + (
                f' | book: "{b["text"]}" (book form: {b["form"]})' if b else "")
        lines = "\n".join(line(w) for w in batch)
        rule = BOOK_RULE.format(max=BOOK_MAX) if any(w["id"] in book_sents for w in batch) else ""
        prompt = PROMPT.format(n=PER_WORD, known=", ".join(random.sample(known, min(150, len(known)))), words=lines,
                               book_rule=rule)
        return ask_claude(prompt, args.model)

    t0, failed = time.time(), 0
    with ThreadPoolExecutor(max_workers=max(1, args.jobs)) as pool:
        futs = {pool.submit(run, b, n): n for n, b in enumerate(batches, 1)}
        for fut in as_completed(futs):   # results are merged here, one at a time
            n, batch = futs[fut], batches[futs[fut] - 1]
            try:
                res = fut.result()
            except Exception as e:  # keep going; the next run retries these
                failed += 1
                if (isinstance(e, RuntimeError) and re.search(r"\b(limit|usage|quota|rate)\b", str(e), re.I)) and not stop.is_set():
                    stop.set()
                    print(f"batch {n}/{len(batches)}: usage limit reached, stopping ({str(e)[:200]})", flush=True)
                elif not stop.is_set():
                    print(f"batch {n}/{len(batches)}: failed ({str(e)[:200]})", flush=True)
                continue
            got = 0
            for w in batch:
                if w["id"] in res:
                    entry = check(w["word"], res[w["id"]])
                    b = book_sents.get(w["id"])
                    if b:   # mark the book's sentence: the one with the book form (or the word, if that is the form)
                        s0 = next((s for s in entry["sentences"] if (s.get("target") or w["word"]) == b["form"]), None)
                        if s0:
                            s0["book"], s0["p"] = b["book"], b["p"]
                    if entry["sentences"]:
                        entry["word"] = w["word"]
                        if w["id"] in qa:
                            entry["qa"] = qa[w["id"]]
                        out[w["id"]] = entry
                        got += 1
            out_path.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
            print(f"batch {n}/{len(batches)}: {got}/{len(batch)} words, total {len(out)} "
                  f"({(time.time() - t0) / 60:.0f} min)", flush=True)
            if args.push and got:
                push(data, f"Sentences: +{got} words ({len(out)} total)")
    print(f"done: {len(out)} words have sentences" + (f", {failed} batches failed (retried next run)" if failed else ""))


def push(data, msg, path="sentences.json"):
    """Commit one data file and push; the app writes only progress.json, so a rebase never conflicts."""
    git = ["git", "-C", str(data)]
    subprocess.run(git + ["add", path], check=False)
    if subprocess.run(git + ["diff", "--cached", "--quiet"]).returncode == 0:
        return
    subprocess.run(git + ["commit", "-q", "-m", msg], check=False)
    for _ in range(3):
        subprocess.run(git + ["pull", "-q", "--rebase", "--autostash"], check=False)
        if subprocess.run(git + ["push", "-q"]).returncode == 0:
            return
        time.sleep(5)
    print("  (push failed; the next batch tries again)")


if __name__ == "__main__":
    main()
