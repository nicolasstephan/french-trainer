// Is the learning on track? Run by the daily task (tools/sentences_task.ps1), by hand: node tools/check_track.mjs --dry
// Replays the answer log with the app's own rules (js/srs.js) and compares the last two weeks with the plan of
// 2026-12-30 (80 % recall, best remembered first, one new word per 15 cards; simulated on the real cards).
// Writes ../french-data/health.json { version, t, items: [{ k, text }], numbers }; the app shows the items on the home
// screen, the task opens a chat in the Hub about them (notify_track.py).
//   --dry            print only
//   --push           commit and push health.json (only when the items changed or it is older than 20 h)
//   --failed "a, b"  steps of the daily run that failed
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as S from "../js/srs.js";

const DAY = 86400, NEW_EVERY = 15;                                  // NEW_EVERY as in js/app.js
const PLAN = Date.parse("2026-12-30T12:00:00+01:00") / 1000;        // the rules in use since then; earlier answers don't count
const WINDOW = 14, MIN_DAYS = 7;                                    // days looked at; days needed for a trend
// limits, with what the simulation expects
const PILE_UP = 100;        // more waiting words than two weeks ago (expected: about level)
const ON_TIME = 0.6;        // promised words seen within 3 days of their day (expected: about 80 %)
const RECALL_OFF = 0.1;     // right first try below the prediction, for reviews done on time
const LOW_CARDS = 0.5;      // share of the daily goal, average over a week
const QUEUE_LOW = 20, STUCK = 4, STUCK_WORDS = 15;                   // new words left; days with a miss, of 30; that many such words
const pct = (x) => `${Math.round(100 * x)} %`;

/** data: { words, extra, sentences, progress }, now: unix s, failed: names of failed steps. */
export function check({ words, extra, sentences, progress }, now, failed = []) {
  const log = progress.log ?? {}, all = [], name = {};
  const list = [...words, ...extra.map((w) => ({ ...w, history: [] }))];
  for (const w of list) {
    name[w.id] = w.word;
    const own = log[w.id] ?? [];
    for (const [t, ok] of [...(S.keepsHistory(own) ? w.history ?? [] : []), ...own]) if (t <= now) all.push([t, ok, w.id]);
  }
  all.sort((a, b) => a[0] - b[0]);
  const from = Math.max(PLAN, now - WINDOW * DAY), week = Math.max(PLAN, now - 7 * DAY);
  const span = (now - from) / DAY, cards = new Map(), misses = {};
  const waiting = (t) => [...cards.values()].filter((c) => c.level < S.GRADUATE || c.due <= t).length;
  let before = null, promised = 0, onTime = 0, revs = 0, right = 0, expected = 0, answersWeek = 0, newWeek = 0;
  const judge = (c, t) => {                      // t: when the promised word was seen, Infinity = not yet
    if (!c.promise || c.due < from || c.due > now - 3 * DAY) return;
    promised++;
    if (t <= c.due + 3 * DAY) onTime++;
  };
  all.forEach(([t, ok, id], i) => {
    if (before === null && t > from) before = waiting(from);
    let c = cards.get(id);
    if (!c) cards.set(id, (c = S.blank()));
    if (t > week) { answersWeek++; if (!c.reps) newWeek++; }
    if (c.reps && c.level >= S.GRADUATE) {
      judge(c, t);
      if (t > from && t - c.last > DAY / 2 && t - c.due < 7 * DAY) { revs++; right += ok ? 1 : 0; expected += S.recallNow(c, t); }
    }
    if (!ok && t > Math.max(PLAN, now - 30 * DAY)) (misses[id] ??= new Set()).add(Math.floor(t / DAY));
    S.answer(c, !!ok, t, i);
    c.promise = t > PLAN && c.level >= S.GRADUATE;
  });
  before ??= waiting(from);
  for (const c of cards.values()) if (c.level >= S.GRADUATE) judge(c, Infinity);

  const pile = waiting(now), goal = progress.goal ?? 60, daysWeek = (now - week) / DAY;
  const perDay = daysWeek > 0 ? answersWeek / daysWeek : 0, enough = span >= MIN_DAYS;
  const queue = list.filter((w) => !cards.has(w.id) && sentences[w.id]?.sentences?.length).length;
  const items = [], add = (k, text) => items.push({ k, text });

  if (enough && perDay < LOW_CARDS * goal) add("cards", `You did ${Math.round(perDay)} cards a day this week, the goal is ${goal}. `
    + "Reviews and new words both slow down. If that is your normal pace, lower the goal in Settings.");
  if (enough && (pile - before) * WINDOW / span > PILE_UP) add("pile", `Words are piling up: ${pile} waiting, ${pile - before} more than ${Math.round(span)} days ago. `
    + "More cards a day, or a lower \"New words per day\" in Settings, stops it.");
  if (promised >= 30 && onTime / promised < ON_TIME) add("late", `Only ${pct(onTime / promised)} of the promised words came back within 3 days of their day (expected about 80 %).`);
  if (revs >= 80 && right / revs < expected / revs - RECALL_OFF) add("recall", `You remember less than predicted: ${pct(right / revs)} right first try on reviews done on time, `
    + `predicted ${pct(expected / revs)}. The memory model needs a new fit (tools/fit_fsrs.py).`);
  const should = Math.min((progress.maxNew ?? 15) * daysWeek, answersWeek / NEW_EVERY);
  if (queue && should >= 4 && newWeek < should / 2) add("new", `Only ${newWeek} new words in ${answersWeek} cards this week, expected about ${Math.round(should)}. Something is blocking them.`);
  if (queue < QUEUE_LOW) add("queue", `Only ${queue} new words left in the queue. Run tools/add_words.py or add words in the reader.`);
  const stuck = Object.entries(misses).filter(([, d]) => d.size >= STUCK).sort((a, b) => b[1].size - a[1].size);
  if (stuck.length >= STUCK_WORDS) add("stuck", `${stuck.length} words don't stick (missed on ${STUCK} or more days in the last 30): ${stuck.slice(0, 6).map(([id]) => name[id]).join(", ")}.`);
  const flags = Object.entries(progress.flags ?? {}).filter(([id, f]) => f.on && now - f.t > 3 * DAY && (sentences[id]?.reviewed ?? 0) < f.t).length;
  if (flags) add("flags", `${flags} flagged sentence${flags > 1 ? "s have" : " has"} waited more than 3 days for a check.`);
  const bare = list.filter((w) => !sentences[w.id]?.sentences?.length).length;
  if (bare > 120) add("sentences", `${bare} words still have no sentences.`);
  if (failed.length) add("run", `The daily run had errors: ${failed.join(", ")}. Log: french-data/imports/logs/sentences.log.`);
  return { items, numbers: { waiting: pile, before, days: +span.toFixed(1), cardsPerDay: Math.round(perDay), promised, onTime, reviews: revs,
    right: revs ? +(right / revs).toFixed(2) : null, predicted: revs ? +(expected / revs).toFixed(2) : null, newWeek, queue } };
}

function main() {
  const arg = (n) => { const i = process.argv.indexOf(n); return i < 0 ? null : process.argv[i + 1] ?? ""; };
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../french-data"), file = path.join(dir, "health.json");
  const read = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); } catch (e) { if (e.code === "ENOENT") return d; throw e; } };
  const now = Math.floor(Date.now() / 1000);
  const failed = (arg("--failed") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const r = check({ words: read("words.json", { words: [] }).words, extra: read("extra_words.json", { words: [] }).words,
    sentences: read("sentences.json", {}), progress: read("progress.json", {}) }, now, failed);
  console.log(`on track check: ${r.items.length ? "" : "all fine "}${JSON.stringify(r.numbers)}`);
  for (const i of r.items) console.log(`  ! ${i.k}: ${i.text}`);
  if (process.argv.includes("--dry")) return;
  const old = read("health.json", null), keys = (x) => (x?.items ?? []).map((i) => i.k).join();
  if (old && keys(old) === keys(r) && now - old.t < 20 * 3600) return;
  fs.writeFileSync(file, JSON.stringify({ version: 1, t: now, ...r }, null, 1) + "\n");
  if (!process.argv.includes("--push")) return;
  const git = (...a) => execFileSync("git", ["-C", dir, ...a], { stdio: ["ignore", "inherit", "inherit"] });
  git("add", "health.json");
  git("commit", "-q", "-m", "On track check", "--", "health.json");
  for (let n = 0; ; n++) {
    try { git("pull", "-q", "--rebase", "--autostash"); git("push", "-q"); return; } catch (e) { if (n >= 2) throw e; }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
