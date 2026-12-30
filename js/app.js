// French Trainer: cloze cards from the private data repo (words.json + sentences.json), progress in progress.json.
// Scheduling: js/srs.js (learning ladder + FSRS). Card state is rebuilt from answer logs:
// the Lingvist history (words.json) + this app's answers (progress.json, v2: log per card).
import { GitHubStore } from "./github-store.js";
import { STYLES, getStyle, setStyle, getThemeMode, setThemeMode } from "./theme.js";
import { checkForUpdate } from "./update-check.js";
import { STAGES, GRADUATE, LADDER, stageOf, replayAll, answer, grade, reviewOrder, daysUntil, keepsHistory } from "./srs.js";
import { initReader, openLibrary, emptyReading, mergeReading, readingDays, key as formKey, DEFAULT_READ_PAGES, PAGE_WORDS } from "./reader.js";
import { initStats, renderStats } from "./stats.js";
import { initSystem, renderSystem } from "./system.js";
import { initSuggestions } from "./suggestions.js";

const $ = (id) => document.getElementById(id);
const LS = {
  get(k, def = null) { try { const v = localStorage.getItem(k); return v == null ? def : JSON.parse(v); } catch { return def; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* full or blocked: session only */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* blocked */ } },
};
const nowS = () => Math.floor(Date.now() / 1000);

let words = [];            // words.json entries (with Lingvist history)
let sentences = {};        // id -> { lemma, pos, gender, gloss, meanings, sentences: [{fr, de, hint}] }
let progress = { version: 2, log: {}, days: {}, reading: emptyReading() };   // log: id -> [[unix s, ok], ...] answers given in this app
let cards = new Map();     // id -> scheduler state (replayed)
let iter = 0;              // answers given so far (all cards): the ladder's clock
let byId = new Map(), byLemma = new Map(), byForm = new Map();
let progressStore = null, saveTimer = null;
let current = null, previous = null, phase = "ask", missed = false;   // ask -> (retype) -> shown

// ---------- data ----------

function config() { return { repo: LS.get("ft.repo", ""), token: LS.get("ft.token", "") }; }

// local development: http://127.0.0.1:<port>/French%20Trainer/?local reads ../french-data directly (progress stays in this browser)
const LOCAL = /^(127\.0\.0\.1|localhost)$/.test(location.hostname) && new URLSearchParams(location.search).has("local");

async function loadData() {
  if (LOCAL) {
    const get = async (f) => { const r = await fetch(`../french-data/${f}`, { cache: "no-store" }); return r.ok ? r.json() : null; };
    words = withExtra((await get("words.json"))?.words, (await get("extra_words.json"))?.words);
    sentences = (await get("sentences.json")) ?? {};
    progress = mergeProgress(null, LS.get("ft.progress"));
    syncStatus("ok");
    start();
    return;
  }
  const { repo, token } = config();
  if (!repo || !token) { show("setup"); return; }
  show("loading");
  const store = (path) => new GitHubStore({ repo, token, path });
  try {
    progressStore = store("progress.json");
    const [w, x, s, p] = await Promise.all([store("words.json").loadRaw(), store("extra_words.json").loadRaw(),
      store("sentences.json").loadRaw(), progressStore.load()]);
    words = withExtra(w?.words, x?.words);
    sentences = s ?? {};
    LS.set("ft.cache", { words, sentences });
    progress = mergeProgress(p, LS.get("ft.progress"));
    syncStatus("ok");
  } catch (e) {
    const cache = LS.get("ft.cache");
    if (!cache) { error(e.message); show("setup"); return; }
    error(`Offline (${e.message}); using the copy on this device.`);
    syncStatus("offline");
    ({ words, sentences } = cache);
    progress = mergeProgress(null, LS.get("ft.progress"));
  }
  start();
}

/** Lingvist cards + the queue of new words (no history; introduced by newWordCapacity, in queue order). */
function withExtra(lingvist, extra) {
  const out = lingvist ?? [], have = new Set(out.map((w) => w.id));
  for (const w of extra ?? []) if (!have.has(w.id)) out.push({ ...w, history: [], extra: true });
  return out;
}

/** Remote + local progress: union of the answer logs (v1 files from the first version had no log and are dropped);
 *  settings (daily goal): the most recently changed wins. */
function mergeProgress(...srcs) {
  const out = { version: 2, log: {}, days: {}, reading: mergeReading(...srcs.map((x) => x?.reading)) };
  for (const src of srcs) {
    if (!src) continue;
    if (src.goal && (src.goalSet ?? 0) >= (out.goalSet ?? 0)) { out.goal = src.goal; out.goalSet = src.goalSet ?? 0; }
    if (src.maxNew != null && (src.maxNewSet ?? 0) >= (out.maxNewSet ?? -1)) { out.maxNew = src.maxNew; out.maxNewSet = src.maxNewSet ?? 0; }
    for (const [id, log] of Object.entries(src.log ?? {})) {
      const seen = new Map((out.log[id] ?? []).map((e) => [e[0], e]));
      for (const e of log) seen.set(e[0], e);
      out.log[id] = [...seen.values()].sort((a, b) => a[0] - b[0]);
    }
    for (const [d, n] of Object.entries(src.days ?? {})) out.days[d] = Math.max(out.days[d] ?? 0, n);
    // flagged sentences: the latest change per card wins (unflagging is kept as on: 0)
    for (const [id, f] of Object.entries(src.flags ?? {})) {
      if (!out.flags) out.flags = {};
      if ((f.t ?? 0) >= (out.flags[id]?.t ?? -1)) out.flags[id] = f;
    }
    // Opus reviews already shown (id -> the "reviewed" time seen)
    for (const [id, r] of Object.entries(src.reviewSeen ?? {})) {
      out.reviewSeen ??= {};
      out.reviewSeen[id] = Math.max(out.reviewSeen[id] ?? 0, r);
    }
  }
  return out;
}

function start() {
  index();
  home();
}

/** The Lingvist answers that count for a word: none if it was never practiced in this app (it starts as a new word). */
const pastOf = (w) => (w.history?.length && keepsHistory(progress.log[w.id]) ? w.history : []);

/** Lookup maps + scheduler state from words, sentences and the answer logs. */
function index() {
  byId = new Map(words.map((w) => [w.id, w]));
  byLemma = new Map();
  byForm = new Map(words.map((w) => [formKey(w.word), w.id]));
  for (const [id, s] of Object.entries(sentences)) {
    const key = (s.lemma || "").toLowerCase();
    if (!key) continue;
    if (!byLemma.has(key)) byLemma.set(key, []);
    byLemma.get(key).push(id);
  }
  // the reading goal counts from the first day this version runs (older days: cards only)
  if (!progress.reading.since) progress.reading.since = today();
  ({ cards, iter } = replayAll(Object.fromEntries(words.map((w) => [w.id, [...pastOf(w), ...(progress.log[w.id] ?? [])]]))));
}

const stage = (id) => stageOf(cards.get(id));

// ---------- daily goal ----------

const DEFAULT_GOAL = 60;
const goal = () => progress.goal ?? DEFAULT_GOAL;
/** Local calendar day of a unix time (s) as YYYY-MM-DD. */
const dayKey = (t) => { const d = new Date(t * 1000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const today = () => dayKey(nowS());
// catching up: practice and reading are credited to this past day (tap it in "Last 14 days"); null = today
let creditDay = null;
const activeDay = () => creditDay ?? today();
const dayLabel = (k) => new Date(`${k}T12:00`).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
/** Answers per day, counted from the app's answer log (so several devices add up).
 *  A 3rd element is the day the answer was credited to (catching up), else the day it was given. */
function dayCounts() {
  const n = {};
  for (const log of Object.values(progress.log)) for (const [t, , day] of log) { const k = day ?? dayKey(t); n[k] = (n[k] ?? 0) + 1; }
  return n;
}
const doneToday = () => dayCounts()[activeDay()] ?? 0;
// reading goal: set in pages (progress.reading.pages), counted in words (a page = PAGE_WORDS)
const readPages = () => progress.reading.pages ?? DEFAULT_READ_PAGES;
const readGoal = () => readPages() * PAGE_WORDS;
const pagesOf = (w) => { const p = w / PAGE_WORDS; return p >= 10 || Number.isInteger(p) ? String(Math.round(p)) : p.toFixed(1); };
const readOn = (k) => readGoal() > 0 && k >= (progress.reading.since ?? k);
const readToday = () => ({ n: readingDays(progress.reading, dayKey)[activeDay()] ?? 0, goal: readOn(activeDay()) ? readGoal() : 0 });
/** Share of the day's goals done (0..1), the average of cards and reading; reached = both done. */
function dayScore(k, counts, reads) {
  const c = Math.min(1, (counts[k] ?? 0) / goal());
  const rg = readGoal();
  if (!readOn(k)) return { f: c, reached: c >= 1 };
  const r = Math.min(1, (reads[k] ?? 0) / rg);
  return { f: (c + r) / 2, reached: c >= 1 && r >= 1 };
}

function home() {
  current = null;
  if (creditDay && (creditDay >= today() || creditDay < dayKey(nowS() - 13 * 86400))) creditDay = null;   // a new day began
  const day = activeDay(), past = day !== today();
  const counts = dayCounts(), reads = readingDays(progress.reading, dayKey), g = goal(), n = counts[day] ?? 0;
  const rg = readOn(day) ? readGoal() : 0, rn = reads[day] ?? 0;
  $("today-label").textContent = past ? `Catching up · ${dayLabel(day)}` : "Today";
  $("today-back").hidden = !past;
  $("home").classList.toggle("catching-up", past);
  $("today-n").textContent = n;
  $("today-goal").textContent = g;
  $("goal-fill").style.width = `${Math.min(100, (100 * n) / g)}%`;
  $("goal-fill").parentElement.classList.toggle("reached", n >= g);
  $("read-row").hidden = !rg;
  $("read-n").textContent = pagesOf(rn);
  $("read-goal").textContent = readPages();
  $("read-row").title = `${rn} / ${rg} words (a page = ${PAGE_WORDS} words)`;
  $("read-fill").style.width = `${Math.min(100, (100 * rn) / (rg || 1))}%`;
  $("read-fill").parentElement.classList.toggle("reached", rn >= rg);
  const left = [n < g ? `${g - n} cards` : "", rg && rn < rg ? `${pagesOf(rg - rn)} page${rg - rn > PAGE_WORDS ? "s" : ""} of reading` : ""].filter(Boolean);
  $("today-text").textContent = (!left.length ? `Goal for ${past ? dayLabel(day) : "today"} reached.` + (past ? "" : " Extra practice still counts.")
    : n || rn ? `${left.join(" and ")} to go.` : past ? "Nothing done that day yet." : "Not started yet.")
    + (past ? " Practice and reading now count for that day." : "");
  // last 14 days, oldest first
  const days = [];
  for (let i = 13; i >= 0; i--) days.push(dayKey(nowS() - i * 86400));
  $("days").innerHTML = days.map((k) => {
    const c = counts[k] ?? 0, r = reads[k] ?? 0, sc = dayScore(k, counts, reads);
    const wd = new Date(`${k}T12:00`).toLocaleDateString([], { weekday: "narrow" });
    return `<button type="button" class="day${sc.reached ? " reached" : ""}${k === today() ? " today" : ""}${k === day ? " sel" : ""}" data-day="${k}" `
      + `title="${dayLabel(k)}: ${c} / ${g} cards${r ? ` · ${pagesOf(r)} pages read` : ""}${k === today() ? "" : " · tap to catch up"}">`
      + `<span class="box"><span style="height:${100 * sc.f}%"></span></span>${wd}</button>`;
  }).join("");
  // streak: days in a row with the goal reached (today counts once reached, else the streak runs to yesterday)
  const ok = (i) => dayScore(dayKey(nowS() - i * 86400), counts, reads).reached;
  let streak = 0;
  for (let i = ok(0) ? 0 : 1; ok(i); i++) streak++;
  const reached = days.filter((k) => dayScore(k, counts, reads).reached).length;
  $("streak").textContent = `Goal reached on ${reached} of the last 14 days` + (streak ? ` · streak ${streak} day${streak > 1 ? "s" : ""}` : "");
  const cap = newWordCapacity();
  $("new-text").textContent = !cap.queued && !cap.used ? "No new words queued. Run tools/add_words.py."
    : `New words today: ${cap.used} · allowance ${cap.budget} of ${maxNew()}`
      + (cap.acc != null ? ` (${Math.round(100 * cap.acc)} % right first try, last ${RECENT})` : "")
      + (cap.reason && cap.reason !== "today's new words done" ? ` · now: ${cap.reason}` : "")
      + ` · ${cap.queued} queued`;
  $("practice").textContent = n >= g ? "Practice more" : n ? `Continue · ${n} / ${g}` : past ? `Practice for ${dayLabel(day)}` : "Practice";
  $("read").textContent = !rg || rn >= rg ? "Read" : rn ? `Read · ${pagesOf(rn)} / ${readPages()}` : "Read";
  renderCounts();
  renderStages();
  show("home");
}

function saveSoon(delay = 4000) {
  progress.updated = new Date().toISOString();
  LS.set("ft.progress", progress);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, delay);
}
async function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!progressStore) return;
  syncStatus("saving");
  try { await progressStore.save(progress, "Progress"); error(""); syncStatus("ok"); }
  catch (e) { syncStatus("error", e.message); }
}

// ---------- sync button (as in Fitness Assistant): status dot + text; tap = sync now ----------

let lastSync = 0;
function syncStatus(state, msg = "") {
  const el = $("sync");
  if (state === "ok") lastSync = Date.now();
  const at = lastSync ? new Date(lastSync).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
  el.dataset.kind = state === "ok" ? "ok" : state === "error" ? "error" : "";
  el.setAttribute("aria-busy", String(state === "saving" || state === "syncing"));
  el.textContent = LOCAL ? "Local test · this browser only"
    : !progressStore ? "This device only · tap to connect"
    : state === "error" ? `Not synced: ${msg}`
    : state === "saving" ? "Saving…"
    : state === "syncing" ? "Syncing…"
    : state === "offline" ? "Offline · tap to retry"
    : `Synced ${at}`;
  el.title = el.textContent + (progressStore ? " · tap to sync now" : "");
}

/** Pull everything from GitHub (new words, sentences, progress from the phone), merge, push the merged progress. */
async function syncNow() {
  if (LOCAL) return;
  if (!progressStore) { openSettings(); return; }
  syncStatus("syncing");
  const { repo, token } = config();
  const store = (path) => new GitHubStore({ repo, token, path });
  try {
    const [w, x, s, p] = await Promise.all([store("words.json").loadRaw(), store("extra_words.json").loadRaw(),
      store("sentences.json").loadRaw(), progressStore.load()]);
    words = withExtra(w?.words, x?.words);
    sentences = s ?? {};
    LS.set("ft.cache", { words, sentences });
    progress = mergeProgress(p, progress);
    LS.set("ft.progress", progress);
    await progressStore.save(progress, "Progress");
    error("");
    syncStatus("ok");
  } catch (e) {
    syncStatus("error", e.message);
    return;
  }
  index();
  if (!$("home").hidden) home();
  else { renderCounts(); renderStages(); if (!$("words").hidden) renderWords(); if (!$("stats").hidden) renderStats(); }
}

// ---------- picking the next card ----------

// ---------- new words: only when the words in training are going well ----------

const DEFAULT_MAX_NEW = 15;   // new words a day at full capacity
const maxNew = () => progress.maxNew ?? DEFAULT_MAX_NEW;
const RECENT = 50;            // answers that decide today's capacity
// new-word gate (also shown on the How it works page): first-try rate ACC_NONE → no new words, ACC_FULL → full allowance;
// paused while STRUGGLE+ training words were just missed or more than REVIEWS_FIRST reviews are due
const ACC_NONE = 0.75, ACC_FULL = 0.9, STRUGGLE = 3, REVIEWS_FIRST = 15;
const unseen = (id) => cards.get(id).reps === 0;

/** New words introduced today (first answer today, no Lingvist history that counts). */
function newToday() {
  let n = 0;
  for (const [id, log] of Object.entries(progress.log)) {
    if (log.length && !(byId.has(id) && pastOf(byId.get(id)).length) && dayKey(log[0][0]) === today()) n++;
  }
  return n;
}

/** How many new words today, and whether one may come now.
 *  Budget: maxNew × f, f from first-try accuracy over the last RECENT answers (75 % → 0, 90 % → full).
 *  Not now while: 3+ words in training were just missed, the ladder is nearly full, or > 15 reviews are due.
 *  Pace: new words are spread over the day's goal instead of coming in a burst. */
function newWordCapacity() {
  const now = nowS();
  const recent = Object.values(progress.log).flat().sort((a, b) => b[0] - a[0]).slice(0, RECENT);
  const acc = recent.length >= 15 ? recent.filter((e) => e[1]).length / recent.length : null;
  const f = acc == null ? 2 / 3 : Math.min(1, Math.max(0, (acc - ACC_NONE) / (ACC_FULL - ACC_NONE)));
  const budget = Math.round(maxNew() * f), used = newToday();
  const ids = playable();
  const c = (id) => cards.get(id);
  const training = ids.filter((id) => c(id).level < GRADUATE && c(id).reps > 0 && now - c(id).last < SESSION);
  const struggling = training.filter((id) => c(id).miss).length;
  const due = ids.filter((id) => c(id).level >= GRADUATE && c(id).due <= now).length;
  const queued = ids.filter(unseen).length;
  let reason = "";
  if (!queued) reason = "queue empty (run tools/add_words.py)";
  else if (used >= budget) reason = budget ? "today's new words done" : `first-try rate ${Math.round(100 * acc)} %: consolidate first`;
  else if (struggling >= STRUGGLE) reason = `${struggling} words need work first`;
  else if (training.length >= FLIGHT - 2) reason = "enough words in training";
  else if (due > REVIEWS_FIRST) reason = `${due} reviews first`;
  const pace = used < Math.ceil(budget * Math.min(1, (doneToday() + 1) / goal()));
  return { budget, used, acc, queued, reason, ok: !reason && pace, okAnyPace: !reason };
}

const playable = () => words.filter((w) => sentences[w.id]?.sentences?.length).map((w) => w.id);
// Ladder cards answered within SESSION are "in flight": they come back by iteration and go first.
// Older half-learned cards (e.g. from the last Lingvist session) wait with the due reviews.
// At most FLIGHT cards are on the ladder at once; past that the gaps are filled with reviews.
const SESSION = 3600, FLIGHT = 8;

/** The new-word queue: `ids` not seen yet, Lingvist-only words mixed 1:1 with the others (others = book and tapped
 *  words by rank, then Lexique frequency words; Lingvist words in the order Lingvist introduced them).
 *  Places are counted over all words that were new at FRESH_START, also those introduced since; otherwise the
 *  alternation would start over at every card and a Lingvist word would never get its turn. */
function newQueue(ids) {
  const fresh = words.filter((w) => !keepsHistory(progress.log[w.id]));
  const tier = (w) => (w.source === "freq" ? 1 : 0);
  const others = fresh.filter((w) => w.extra).sort((a, b) => tier(a) - tier(b) || (a.rank ?? 1e9) - (b.rank ?? 1e9));
  const ling = fresh.filter((w) => !w.extra).sort((a, b) => (a.history?.[0]?.[0] ?? 1e12) - (b.history?.[0]?.[0] ?? 1e12));
  const place = new Map([...others.map((w, i) => [w.id, 2 * i]), ...ling.map((w, i) => [w.id, 2 * i + 1])]);
  return ids.filter(unseen).sort((a, b) => place.get(a) - place.get(b));
}

/** 1. in-flight ladder cards whose turn has come, 2. due reviews / waiting half-learned cards (reviewOrder: words in
 *  rotation, then the backlog; reviews first while the ladder is full), 3. with nothing due: the in-flight card whose turn comes next. */
function pick(ahead = false) {
  const now = nowS();
  const c = (id) => cards.get(id);
  const all = playable();
  const ids = all.filter((id) => id !== previous);
  const learning = (id) => c(id).level < GRADUATE;
  const inFlight = (id) => learning(id) && c(id).reps > 0 && now - c(id).last < SESSION;
  const flying = all.filter(inFlight).length;
  const byIter = (a, b) => c(a).dueIter - c(b).dueIter, byDue = (a, b) => c(a).due - c(b).due;
  const order = reviewOrder(now), byNeed = (a, b) => order(c(a), c(b));
  const turn = ids.filter((id) => inFlight(id) && c(id).dueIter <= iter).sort(byIter);
  const reviews = ids.filter((id) => !learning(id) && c(id).due <= now).sort(byNeed);
  const waiting = ids.filter((id) => learning(id) && !inFlight(id) && !unseen(id)).sort(byNeed);
  // new words from the queue, in queue order, only while there is capacity (newWordCapacity)
  const cap = newWordCapacity();
  const fresh = cap.okAnyPace ? newQueue(ids) : [];
  const fill = flying >= FLIGHT ? [...reviews, ...waiting] : [...reviews, ...waiting].sort(byNeed);
  const soonest = ids.filter(inFlight).sort(byIter);
  const reviewed = ids.filter(reviewPending);
  return reviewed[0] ?? turn[0] ?? (cap.ok ? fresh[0] : null) ?? fill[0] ?? soonest[0] ?? fresh[0]
    ?? (ahead ? ids.filter((id) => !unseen(id)).sort(byDue)[0] : null)
    ?? (all.includes(previous) && (learning(previous) || c(previous).due <= now) ? previous : null);
}

function next(ahead = false) {
  renderCounts();
  renderStages();
  const id = pick(ahead);
  if (!id) { finished(); return; }
  current = id;
  phase = "ask";
  missed = false;
  renderCard();
}

function finished() {
  current = null;
  const ids = playable();
  const upcoming = ids.map((id) => cards.get(id).due).filter((d) => d > nowS()).sort((a, b) => a - b)[0];
  $("done-text").textContent = !ids.length
    ? "No sentences yet. Run tools/make_sentences.py and push french-data."
    : `Nothing due among the ${ids.length} cards with sentences.` + (upcoming ? ` Next one due ${new Date(upcoming * 1000).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}.` : "");
  show("done");
}

// ---------- card ----------

/** The card's word as a whole word in a sentence. Either apostrophe matches; an elided form (c', qu', jusqu')
 *  runs straight into the next word (c'est), so only a word ending in a letter needs a boundary after it. */
function wordRe(word) {
  const body = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/['’]/g, "['’]");
  return new RegExp(`(?<![\\p{L}])${body}${/['’]$/.test(word) ? "" : "(?![\\p{L}])"}`, "iu");
}

const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
let target = "", curSent = null;

function renderCard() {
  const w = byId.get(current), s = sentences[current], c = cards.get(current);
  // just checked by Opus after a flag: the flagged sentence (in its new version) with the note
  const rv = reviewPending(current);
  const sent = s.sentences[rv && s.review_idx < s.sentences.length ? s.review_idx : c.reps % s.sentences.length];
  // a sentence taken from a book can have the word in another form (marchait for marcher): its own "target"
  const m = wordRe(sent.target || w.word).exec(sent.fr);
  const before = m ? sent.fr.slice(0, m.index) : sent.fr + " ", after = m ? sent.fr.slice(m.index + m[0].length) : "";
  target = m ? m[0] : w.word;
  curSent = sent;
  $("sentence").innerHTML = `${esc(before)}<span class="solution" id="solution" hidden></span><input class="gap" id="gap" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="go" aria-label="Missing word">${esc(after)}`;
  fitGap();
  $("gap").addEventListener("input", fitGap);
  // German translation with the target's translation marked [[...]] (older entries: plain English)
  // split German forms are marked in parts: [[werde]] ... [[haben]]
  $("translation").innerHTML = sent.de ? esc(sent.de).replace(/\[\[(.+?)\]\]/g, "<mark>$1</mark>") : esc(sent.en || "");
  const more = (s.meanings ?? []).filter(Boolean);
  $("meanings").textContent = more.length ? `auch: ${more.join(", ")}` : "";
  $("review-note").hidden = !rv;
  // an answer usually names the word, so it only shows once the gap is filled (renderQa)
  $("review-note-text").textContent = rv ? (s.review || "Geprüft.") + (newAnswer(s) ? " Antwort auf deine Frage: nach dem Lösen." : "") : "";
  $("qa").innerHTML = "";
  qaOpen = rv && newAnswer(s);
  renderStage();
  renderSeen();
  renderFlag();
  $("pos").textContent = "";
  feedback("", "");
  $("related").innerHTML = "";
  $("next").textContent = "Check";
  show("trainer");
  $("gap").focus();
}

/** Stage tag; in the learning ladder with one pip per correct answer (5 = learned). */
function renderStage() {
  const c = cards.get(current), st = stageOf(c);
  const pips = st === "learning" || st === "new"
    ? " " + "●".repeat(c.level) + "○".repeat(GRADUATE - c.level) : "";
  $("stage").textContent = st + pips;
  $("stage").style.color = `var(--st-${st})`;
}

/** When the word was last practiced (Lingvist or app); set once per card, so answering it doesn't change it to "now". */
function renderSeen() {
  const c = cards.get(current);
  $("seen").textContent = c.reps ? `last seen ${ago(c.last)}` : "first time";
  $("seen").title = c.reps ? new Date(c.last * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "";
}

/** The gap is as wide as the answer or what's typed, whichever is longer (in the gap's own font). */
function fitGap() {
  const gap = $("gap");
  if (!gap) return;
  gap.style.width = `${Math.max(target.length, gap.value.length, 3) + 1.5}ch`;
}

function record(ok) {
  const t = nowS(), before = doneToday();
  if (reviewPending(current)) (progress.reviewSeen ??= {})[current] = sentences[current].reviewed;
  (progress.log[current] ??= []).push(creditDay ? [t, ok ? 1 : 0, creditDay] : [t, ok ? 1 : 0]);
  answer(cards.get(current), ok, t, iter++);
  saveSoon();
  renderCounts();
  if (before < goal() && doneToday() >= goal()) goalReached = true;   // the dialog opens once the answer is shown
}

/** Card goal reached: a dialog to dismiss (Practice more / Read / Menu), not just a toast. */
let goalReached = false;
function goalDialog() {
  goalReached = false;
  const { n, goal: rg } = readToday(), past = creditDay ? ` for ${dayLabel(creditDay)}` : " for today";
  $("goal-dlg-text").textContent = `${goal()} cards done${past}.`
    + (rg && n < rg ? ` ${pagesOf(rg - n)} page${rg - n > PAGE_WORDS ? "s" : ""} of reading to go.` : rg ? " Reading done too: day complete." : "")
    + " Extra practice still counts.";
  $("goal-dlg-read").hidden = !rg || n >= rg;
  $("goal-dlg").showModal();
  $(rg && n < rg ? "goal-dlg-read" : "goal-dlg-more").focus();
}
$("goal-dlg").addEventListener("close", () => {
  const v = $("goal-dlg").returnValue;
  $("goal-dlg").returnValue = "";
  if (v === "read") { if (saveTimer) saveNow(); openLibrary(); }
  else if (v === "home") toHome();
  else $("next").focus();   // Practice more (or Esc): stay on the card
});

/** Another word that is also right in this gap: the sentence's own alternatives (alt, made by make_sentences.py),
 *  or another card of yours with the same part of speech whose German covers this sentence's hint
 *  (not a form of the same lemma: that would be the wrong form). */
function isAlternative(typed) {
  const n = (x) => x.normalize("NFC").replace(/[’ʼ`]/g, "'").trim().toLowerCase();
  const t = n(typed);
  if (t === n(target)) return false;
  if ((curSent?.alt ?? []).some((a) => n(a) === t)) return true;
  const id = byForm.get(formKey(typed.trim())), me = sentences[current], other = id && sentences[id];
  if (!other || id === current || !me || other.pos !== me.pos) return false;
  if ((other.lemma || "").toLowerCase() === (me.lemma || "").toLowerCase()) return false;
  const de = (x) => (x || "").toLowerCase().trim();
  const hint = de(curSent?.hint || me.gloss);
  return !!hint && [other.gloss, ...(other.meanings ?? [])].some((g) => de(g) === hint);
}

function check() {
  const gap = $("gap");
  if (phase === "shown") { previous = current; next(); return; }
  const typed = gap.value;
  // retyping after a miss: empty Enter does nothing; this attempt never counts for the ladder
  if (phase === "retype" && !typed.trim()) { gap.focus(); return; }
  let g = !typed.trim() ? "wrong" : grade(typed, target);   // empty Enter = a miss
  // also correct, but another word is wanted: no miss, no answer counted; try again
  if (g === "wrong" && isAlternative(typed)) {
    gap.value = "";
    fitGap();
    gap.classList.remove("bad");
    feedback(`„${typed.trim()}“ is also right, but another word is wanted here. Try again.`, "alt");
    gap.focus();
    return;
  }

  if (phase === "ask") record(g === "ok");

  if (g === "ok") {
    phase = "shown";
    gap.classList.remove("bad");
    gap.classList.add("good");
    gap.readOnly = true;
    $("solution").hidden = true;
    const c = cards.get(current);
    feedback((missed ? ""
      : c.level < GRADUATE ? `Correct · ${c.level}/${GRADUATE} · again in ${LADDER[c.level]} cards`
      : `Correct · next ${until(c.due)}`), "good");
    afterAnswer();
    return;
  }
  // wrong, empty or accents: show the word, type it once correctly
  phase = "retype";
  missed = true;
  $("solution").textContent = target + " ";
  $("solution").hidden = false;
  gap.value = "";
  fitGap();
  gap.classList.add("bad");
  feedback(g === "accent" ? "Accents" : "", "bad");
  renderStage();
  gap.focus();
}

function until(due) {
  const d = daysUntil(due, nowS());
  return d < 1 ? "today" : d === 1 ? "tomorrow" : `in ${d} days`;
}

function afterAnswer() {
  const s = sentences[current];
  $("pos").textContent = [s.lemma, s.pos, s.gender].filter(Boolean).join(" · ") + (s.gloss ? ` — ${s.gloss}` : "");
  // linked cards: same lemma (word family / other forms)
  const rel = (byLemma.get((s.lemma || "").toLowerCase()) ?? []).filter((id) => id !== current).slice(0, 8);
  $("related").innerHTML = rel.map((id) => {
    const st = stage(id);
    return `<span class="chip" title="${st}"><i style="background:var(--st-${st})"></i>${esc(byId.get(id)?.word ?? "")}</span>`;
  }).join("");
  renderQa();
  renderStage();
  $("next").textContent = "Next";
  renderStages();
  $("next").focus();
  if (goalReached) goalDialog();
}

// ---------- flag: "something is wrong with this sentence" ----------
// Stored in progress.json (flags: id -> {t, on, fr, q}); tools/make_sentences.py --flagged has Opus check the word's
// sentences and sets "reviewed" on the entry. A flag older than that review counts as done.
// q: an optional question about the word or its context; the answers stay on the entry (qa: [{t, q, a, fr}]).

const flagOpen = (id) => { const f = progress.flags?.[id]; return !!f?.on && f.t > (sentences[id]?.reviewed ?? 0); };
// reviewed after a flag and not yet answered since: comes first in the next session, with Opus's note
const reviewPending = (id) => {
  const r = sentences[id]?.reviewed, f = progress.flags?.[id];
  return !!r && !!f?.on && f.t <= r && (progress.reviewSeen?.[id] ?? 0) < r;
};

function renderFlag() {
  const on = flagOpen(current), b = $("flag");
  b.setAttribute("aria-pressed", String(on));
  b.title = on ? "Flagged: the next run checks this word's sentences with Opus. Tap to unflag."
    : "Something wrong, or a question? Flag the sentence: the next run checks it with Opus";
  $("flag-form").hidden = !on;
  $("flag-q").value = on ? progress.flags[current].q ?? "" : "";
}

/** The last review answered a question (it came with the entry's newest answer). */
const newAnswer = (s) => !!s.qa?.length && s.qa.at(-1).t === s.reviewed;
let qaOpen = false;
/** Your questions about this word with Opus's answers, newest first; a new answer is unfolded. */
function renderQa() {
  $("qa").innerHTML = [...(sentences[current].qa ?? [])].reverse()
    .map((x, i) => `<details${qaOpen && !i ? " open" : ""}><summary>${esc(x.q)}</summary><p>${esc(x.a)}</p></details>`).join("");
}

// the question is kept while typing, so going on to the next card doesn't lose it
$("flag-q").addEventListener("input", () => {
  if (!current || !flagOpen(current)) return;
  const f = progress.flags[current], q = $("flag-q").value.trim();
  progress.flags[current] = { t: nowS(), on: 1, fr: f.fr, ...(q ? { q } : {}) };
  saveSoon();
});
$("flag-q").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("flag-form").requestSubmit(); }
});
$("flag-form").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!$("flag-q").value.trim()) return;
  saveSoon(500);
  feedback("Question saved · answered in the next run", "alt");
  (phase === "shown" ? $("next") : $("gap"))?.focus();
});

$("flag").addEventListener("click", () => {
  if (!current) return;
  const on = !flagOpen(current);
  (progress.flags ??= {})[current] = { t: nowS(), on: on ? 1 : 0, fr: curSent?.fr ?? "" };
  saveSoon(1000);
  renderFlag();
  feedback(on ? "Flagged · checked with Opus in the next run" : "Flag removed", "alt");
  (on ? $("flag-q") : phase === "shown" ? $("next") : $("gap"))?.focus();
});

function feedback(text, cls) { const f = $("feedback"); f.textContent = text; f.className = `feedback ${cls}`; }

// ---------- overview ----------

function renderCounts() {
  const now = nowS();
  let learning = 0, due = 0;
  for (const id of playable()) {
    const c = cards.get(id);
    if (!c.reps) continue;   // queued new word
    if (c.level < GRADUATE && c.ok) learning++;
    else if (c.due <= now) due++;
  }
  const n = doneToday(), g = goal();
  $("counts").textContent = words.length ? `${learning} learning · ${due} due · ${n}/${g} ${creditDay ? dayLabel(creditDay) : "today"}` : "";
  $("session-fill").style.width = `${Math.min(100, (100 * n) / g)}%`;
  $("session-fill").parentElement.classList.toggle("reached", n >= g);
}

function renderStages() {
  const n = Object.fromEntries(STAGES.map((s) => [s, 0]));
  for (const w of words) n[stage(w.id)]++;
  const total = words.length || 1;
  $("stage-bar").innerHTML = STAGES.map((s) => `<span style="width:${(100 * n[s]) / total}%;background:var(--st-${s})" title="${s} ${n[s]}"></span>`).join("");
  $("stage-legend").innerHTML = STAGES.map((s) => `<span><i style="background:var(--st-${s})"></i>${s} ${n[s]}</span>`).join("")
    + `<span>sentences ${Object.keys(sentences).length}/${words.length}</span>`;
}

// ---------- word list: every card with its status, sortable ----------

const STATUS = ["queued", ...STAGES];   // queued = new word not seen in this app yet (extra_words.json or Lingvist only)
const statusOf = (id) => (unseen(id) ? "queued" : stage(id));
const stColor = (st) => `var(--st-${st === "queued" ? "new" : st})`;
const wl = { sort: LS.get("ft.wlSort", "status"), rev: false, filter: new Set(), q: "" };
const WL_MAX = 600;

function ago(t) {
  const s = nowS() - t;
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  const d = Math.round(s / 86400);
  return `${d} day${d > 1 ? "s" : ""} ago`;
}

function wordRows() {
  const pos = new Map(newQueue(words.map((w) => w.id)).map((id, i) => [id, i + 1]));
  return words.map((w) => {
    const c = cards.get(w.id), s = sentences[w.id] ?? {}, st = statusOf(w.id);
    let when;
    if (st === "queued") when = `queue #${pos.get(w.id)}`;
    else if (!s.sentences?.length) when = "no sentence yet";
    else if (!c.reps) when = "not practiced";
    else if (c.level < GRADUATE) when = c.dueIter <= iter ? "due now" : `in ${c.dueIter - iter} cards`;
    else when = c.due <= nowS() ? "due now" : until(c.due);
    return { w: w.word, gloss: s.gloss ?? "", lemma: s.lemma ?? "", st, c, fails: c.reps - c.ok, when,
      playable: !!s.sentences?.length, rank: pos.get(w.id) ?? 1e9 };
  });
}

function openWords() {
  $("wl-sort").value = wl.sort;
  renderWords();
  show("words");
}

function renderWords() {
  const all = wordRows();
  const n = Object.fromEntries(STATUS.map((s) => [s, 0]));
  for (const r of all) n[r.st]++;
  $("wl-filter").innerHTML = STATUS.filter((s) => n[s]).map((s) =>
    `<button type="button" class="chip${wl.filter.has(s) ? " on" : ""}" data-st="${s}" aria-pressed="${wl.filter.has(s)}">`
    + `<i style="background:${stColor(s)}"></i>${s} ${n[s]}</button>`).join("");
  const q = wl.q.trim().toLowerCase();
  const rows = all.filter((r) => (!wl.filter.size || wl.filter.has(r.st))
    && (!q || r.w.toLowerCase().includes(q) || r.gloss.toLowerCase().includes(q) || r.lemma.toLowerCase().includes(q)));
  const alpha = (a, b) => a.w.localeCompare(b.w, "fr");
  // weakest first: never right, then the ladder by level, then long term by stability; queued words last
  const strength = (r) => r.st === "queued" ? 99 : r.st === "new" ? 0 : r.st === "learning" ? 1 + r.c.level / 10 : 2 + r.c.s / 1000;
  const due = (r) => r.st === "queued" || !r.c.reps ? Infinity : r.c.level < GRADUATE ? nowS() + (r.c.dueIter - iter) : r.c.due;
  const rate = (r) => (r.c.reps ? r.fails / r.c.reps : 0);
  rows.sort({
    status: (a, b) => b.playable - a.playable || strength(a) - strength(b) || b.fails - a.fails || alpha(a, b),
    alpha,
    due: (a, b) => b.playable - a.playable || due(a) - due(b) || alpha(a, b),
    missed: (a, b) => b.fails - a.fails || rate(b) - rate(a) || alpha(a, b),
    recent: (a, b) => b.c.last - a.c.last || alpha(a, b),
    queue: (a, b) => (a.st === "queued" ? 0 : 1) - (b.st === "queued" ? 0 : 1) || a.rank - b.rank || alpha(a, b),
  }[wl.sort] ?? alpha);
  if (wl.rev) rows.reverse();
  $("wl-dir").textContent = wl.rev ? "↑" : "↓";
  $("wl-count").textContent = rows.length === all.length ? `· ${all.length}` : `· ${rows.length} of ${all.length}`;
  const info = (r) => wl.sort === "recent" ? (r.c.reps ? ago(r.c.last) : "never")
    : wl.sort === "missed" ? `missed ${r.fails}×` : r.when;
  $("wl-list").innerHTML = rows.slice(0, WL_MAX).map((r) => {
    const col = stColor(r.st);
    const pips = r.st === "learning" || (r.st === "new" && r.c.reps)
      ? ` <span class="wl-pips">${"●".repeat(r.c.level)}${"○".repeat(GRADUATE - r.c.level)}</span>` : "";
    const tip = `${r.c.reps} answers, ${r.c.ok} right first try` + (r.c.reps ? `, last ${ago(r.c.last)}` : "")
      + (r.c.level >= GRADUATE ? `, stability ${r.c.s.toFixed(1)} days` : "") + (r.playable ? "" : " · no sentence yet, not in practice");
    return `<div class="wl-row${r.playable ? "" : " off"}" title="${esc(tip)}"><i style="background:${col}"></i>`
      + `<div class="wl-main"><span class="wl-word">${esc(r.w)}</span><span class="wl-gloss">${esc(r.gloss)}</span></div>`
      + `<div class="wl-side"><span class="wl-st" style="color:${col}">${r.st}${pips}</span>`
      + `<span class="wl-when">${esc(info(r))}${r.c.reps ? ` · ${r.c.ok}/${r.c.reps} right` : ""}</span></div></div>`;
  }).join("")
    + (rows.length > WL_MAX ? `<p class="dim small">First ${WL_MAX} of ${rows.length}: search or filter to narrow down.</p>` : "")
    + (!rows.length ? `<p class="dim small">No words match.</p>` : "");
}

$("wl-filter").addEventListener("click", (e) => {
  const b = e.target.closest("[data-st]");
  if (!b) return;
  if (wl.filter.has(b.dataset.st)) wl.filter.delete(b.dataset.st); else wl.filter.add(b.dataset.st);
  renderWords();
});
$("wl-sort").addEventListener("change", (e) => { wl.sort = e.target.value; wl.rev = false; LS.set("ft.wlSort", wl.sort); renderWords(); });
$("wl-dir").addEventListener("click", () => { wl.rev = !wl.rev; renderWords(); });
$("wl-search").addEventListener("input", (e) => { wl.q = e.target.value; renderWords(); });

// ---------- ui ----------

function show(id) {
  for (const s of ["setup", "loading", "home", "trainer", "done", "library", "reader", "words", "stats", "system"]) $(s).hidden = s !== id;
  if (id !== "reader") $("sheet").hidden = true;
  document.querySelector(".stages").hidden = id === "reader" || id === "library" || id === "words" || id === "stats" || id === "system";
}
function error(msg) { $("error").textContent = msg; $("error").hidden = !msg; }

$("answer-form").addEventListener("submit", (e) => { e.preventDefault(); check(); });
$("next").addEventListener("click", () => check());
$("ahead").addEventListener("click", () => next(true));
$("practice").addEventListener("click", () => next());
$("read").addEventListener("click", () => openLibrary());
$("words-btn").addEventListener("click", () => openWords());
// stats: shown first so the charts can measure their width
$("stats-btn").addEventListener("click", () => { show("stats"); renderStats(); scrollTo(0, 0); });
$("st-home").addEventListener("click", () => home());
$("system-btn").addEventListener("click", () => { renderSystem(); show("system"); scrollTo(0, 0); });
$("sy-home").addEventListener("click", () => home());
$("sync").addEventListener("click", () => syncNow());
$("days").addEventListener("click", (e) => {
  const b = e.target.closest("[data-day]");
  if (!b) return;
  creditDay = b.dataset.day === today() || b.dataset.day === creditDay ? null : b.dataset.day;
  home();
});
$("today-back").addEventListener("click", () => { creditDay = null; home(); });
$("wl-home").addEventListener("click", () => home());
const toHome = () => { if (words.length) { if (saveTimer) saveNow(); home(); } };
for (const b of ["to-home", "done-home", "logo-home"]) $(b).addEventListener("click", toHome);
document.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && phase === "shown" && !$("settings").open && !$("goal-dlg").open && current && !e.target.closest?.("#flag-form, #qa, #flag")) { e.preventDefault(); check(); }
});
document.addEventListener("visibilitychange", () => { if (document.hidden && saveTimer) saveNow(); });

// settings
const dlg = $("settings"), form = $("settings-form");
const suggestions = initSuggestions({ app: "french-trainer", config });
suggestions.mount($("suggest"));
function openSettings() {
  const { repo, token } = config();
  form.repo.value = repo || "nicolasstephan/french-data";
  form.token.value = token;
  form.goal.value = goal();
  form.newmax.value = maxNew();
  form.readgoal.value = readPages();
  $("theme-mode").value = getThemeMode();
  $("style-mode").innerHTML = STYLES.map((s) => `<option value="${s.id}">${s.label}</option>`).join("");
  $("style-mode").value = getStyle();
  suggestions.refresh();
  dlg.showModal();
}
$("settings-open").addEventListener("click", openSettings);
$("setup-open").addEventListener("click", openSettings);
$("settings-cancel").addEventListener("click", () => dlg.close());
$("theme-mode").addEventListener("change", (e) => setThemeMode(e.target.value));
$("style-mode").addEventListener("change", (e) => setStyle(e.target.value));
form.addEventListener("submit", () => {
  const repo = form.repo.value.trim(), token = form.token.value.trim();
  const nm = Math.round(Number(form.newmax.value));
  if (form.newmax.value !== "" && nm >= 0 && nm !== maxNew()) {
    progress.maxNew = nm;
    progress.maxNewSet = nowS();
    saveSoon(500);
  }
  const g = Math.round(Number(form.goal.value));
  if (g >= 1 && g !== goal()) {
    progress.goal = g;
    progress.goalSet = nowS();
    saveSoon(500);
  }
  const rp = Math.round(Number(form.readgoal.value) * 2) / 2;   // half pages allowed
  if (form.readgoal.value !== "" && rp >= 0 && rp !== readPages()) {
    progress.reading.pages = rp;
    progress.reading.goalSet = nowS();
    saveSoon(500);
  }
  error("");
  if (repo !== config().repo || token !== config().token || !words.length) {
    LS.set("ft.repo", repo);
    LS.set("ft.token", token);
    loadData();
  } else if (!$("reader").hidden || !$("library").hidden) { /* stay in the book */ }
  else if (!current) home();
  else renderCounts();
});
$("disconnect").addEventListener("click", () => {
  LS.del("ft.token"); LS.del("ft.cache");
  dlg.close();
  words = []; sentences = {}; progressStore = null;
  renderCounts(); renderStages(); show("setup");
});

// ---------- books ----------

/** A file from the data repo (books/...): GitHub (or ../french-data locally), with an offline copy in Cache Storage. */
async function fetchFile(path) {
  const cacheKey = `https://french-trainer.cache/${path}`;
  const cache = typeof caches === "undefined" ? null : await caches.open("ft-books").catch(() => null);
  try {
    let doc;
    if (LOCAL) {
      const r = await fetch(`../french-data/${path}`, { cache: "no-store" });
      doc = r.ok ? await r.json() : null;
    } else {
      const { repo, token } = config();
      doc = await new GitHubStore({ repo, token, path }).loadRaw();
    }
    if (doc && cache) cache.put(cacheKey, new Response(JSON.stringify(doc))).catch(() => {});
    return doc;
  } catch (e) {
    const hit = await cache?.match(cacheKey);
    if (hit) return hit.json();
    throw e;
  }
}

/** Your own card for a word form in a book (or its lemma): word, stage and German gloss. */
function ownCard(k, lemma) {
  let id = byForm.get(k);
  if (!id && lemma) id = byForm.get(formKey(lemma)) ?? byLemma.get(formKey(lemma))?.[0];
  if (!id) id = byLemma.get(k)?.[0];
  if (!id || !cards.has(id)) return null;
  const s = sentences[id];
  const queued = byId.get(id)?.extra && !cards.get(id).reps;
  return { word: byId.get(id)?.word ?? k, stage: queued ? "queued" : stage(id), gloss: s?.gloss ?? "", meanings: s?.meanings ?? [] };
}

initReader({
  getReading: () => progress.reading,
  save: () => saveSoon(),
  readToday,
  creditDay: () => creditDay,
  fetchFile,
  ownCard,
  show,
  toHome,
});

initStats({
  words: () => words,
  progress: () => progress,
  cards: () => cards,
  goal,
  dayKey,
  readingDays: () => readingDays(progress.reading, dayKey),
  readPages,
  pageWords: PAGE_WORDS,
});

initSystem({
  words: () => words,
  cards: () => cards,
  playable,
  maxNew,
  rules: { RECENT, SESSION, FLIGHT, ACC_NONE, ACC_FULL, STRUGGLE, REVIEWS_FIRST },
});

if (LOCAL) window.__ft = { get target() { return target; }, get iter() { return iter; }, get card() { return cards.get(current); }, get sent() { return curSent; } };

checkForUpdate();
loadData();
