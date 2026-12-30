// Scheduler: Lingvist-style learning ladder + FSRS-5 for long-term memory.
//
// Learning ladder (the "5 times right" part, like Lingvist's short steps):
//   a card has a level 0..5. Right on the first try -> level + 1; a miss keeps the level (the counter is never
//   reset; a long-term card that slips goes to 4, one right brings it back) and the card comes back soon
//   (after LADDER[0] cards). Shortcuts to level 5, as in Lingvist: right the very first time
//   the word is seen (already known), or right after a gap of a day or more (it held overnight).
//   Below 5 the card comes back after LADDER[level] other cards (2, 4, 8, 16, 32: iterations, not minutes,
//   like Memrise / Quizlet; Lingvist uses time, ×5 per step). Retyping after a miss never counts.
//   The iteration counter is the number of answers given so far (all cards, in time order).
// Long term (level 5): FSRS-6 (open-spaced-repetition) tracks stability S (days until recall drops to 90 %)
//   and difficulty D on every answer; the next review is when predicted recall falls to RETENTION.
//   The weights W are fitted to your own answers (tools/fit_fsrs.py, Lingvist + this app); the FSRS defaults
//   (averages of Anki users) overestimated your recall by 5-15 points, so intervals were ~1.5x too long.
//   With the fitted weights the prediction matches your real results, so 90 % means 90 %.
//   Days count from 4:00 local time (as in the fit and in Anki); answers on the same day are short-term reviews.
//   A review is due from the start of its day (4:00), not at the hour of the last answer: "tomorrow" is due all day.
// Which due card first: see reviewOrder. Promised words come back on their day; the old backlog fills the rest.
//
// State is never stored: it is rebuilt by replaying a card's answer log [[unix s, ok], ...]
// (Lingvist history from words.json, see keepsHistory, + answers in this app). Changing the rules here re-schedules everything.

export const DAY = 86400;
export const LADDER = [2, 4, 8, 16, 32];   // cards in between until the next sighting at level 0..4
export const GRADUATE = 5;
export const RETENTION = 0.9;
const MAX_DAYS = 365;

// FSRS-6 weights (21); refit with: python tools/fit_fsrs.py --write
export const W = [0.0426, 0.3074, 1.2133, 3.9077, 6.4649, 0.7944, 3.1785, 0.001, 1.7239, 0.1008, 0.659, 1.4512, 0.072, 0.2422, 1.569, 0.6014, 1.8729, 0.8053, 0.2109, 0.1835, 0.2359];   // fitted 2026-11-16 (tools/fit_fsrs.py), 8683 reviews
const DECAY = -W[20], FACTOR = Math.pow(0.9, 1 / DECAY) - 1;
const clampD = (d) => Math.min(10, Math.max(1, d));
const d0 = (g) => clampD(W[4] - Math.exp(W[5] * (g - 1)) + 1);
/** Predicted recall after t days at stability s. */
export const recall = (t, s) => Math.pow(1 + (FACTOR * t) / s, DECAY);
const interval = (s, r = RETENTION) => (s / FACTOR) * (Math.pow(r, 1 / DECAY) - 1);
/** Day number, days starting at 4:00 local time. */
const dayNo = (t) => Math.floor((t - new Date(t * 1000).getTimezoneOffset() * 60 - 4 * 3600) / DAY);
/** 4:00 local time of day number n (unix s). */
const dayStart = (n) => { const t = n * DAY + 4 * 3600; return t + new Date(t * 1000).getTimezoneOffset() * 60; };
/** Days from now until `due` (0 = today or overdue, 1 = tomorrow). */
export const daysUntil = (due, now) => Math.max(0, dayNo(due) - dayNo(now));

function fsrs(c, g, now) {
  if (!c.s) { c.s = W[g - 1]; c.d = d0(g); return; }
  const t = dayNo(now) - dayNo(c.last);
  if (t < 1) {
    // same-day review: small change, never down after a right answer
    const inc = Math.exp(W[17] * (g - 3 + W[18])) * Math.pow(c.s, -W[19]);
    c.s *= g >= 3 ? Math.max(inc, 1) : inc;
  } else {
    const r = recall(t, c.s);
    c.s = g === 1
      ? Math.min(W[11] * Math.pow(c.d, -W[12]) * (Math.pow(c.s + 1, W[13]) - 1) * Math.exp(W[14] * (1 - r)),
        c.s / Math.exp(W[17] * W[18]))
      : c.s * (Math.exp(W[8]) * (11 - c.d) * Math.pow(c.s, -W[9]) * (Math.exp(W[10] * (1 - r)) - 1) + 1);
  }
  c.s = Math.max(c.s, 0.001);
  const dp = c.d - W[6] * (g - 3) * (10 - c.d) / 9;
  c.d = clampD(W[7] * d0(4) + (1 - W[7]) * dp);
}

// due: unix s (long term); dueIter: iteration (ladder)
export const blank = () => ({ miss: false, level: 0, s: 0, d: 0, last: 0, due: 0, dueIter: 0, reps: 0, lapses: 0, ok: 0 });

/** Applies one answer (ok = right on the first try) at unix seconds `now`, as answer number `iter`. */
export function answer(c, ok, now, iter) {
  const first = c.reps === 0, gap = now - c.last;
  fsrs(c, ok ? 3 : 1, now);
  c.reps++;
  if (ok) {
    c.ok++;
    // right at first sight (already known) or after a night (it held) -> long term, like Lingvist
    c.level = first || gap >= DAY ? GRADUATE : Math.min(c.level + 1, GRADUATE);
  } else {
    c.lapses++;
    c.level = Math.min(c.level, GRADUATE - 1);   // the counter stays; a long-term card drops back into the ladder
  }
  c.miss = !ok;
  c.last = now;
  if (c.level < GRADUATE) {
    c.dueIter = iter + LADDER[ok ? c.level : 0] + 1;   // a missed card comes back soon
    c.due = now;                                          // ladder cards are due by iteration, not time
  } else {
    c.due = dayStart(dayNo(now) + Math.min(Math.max(Math.round(interval(c.s)), 1), MAX_DAYS));
  }
  return c;
}

export const FRESH_DAYS = 14;   // due (or left half-learned) at most this long ago = still in rotation; older = backlog

/** Sort order for due reviews and waiting half-learned cards (their due is the last answer).
 *  1. In rotation (due within FRESH_DAYS): least stable first, so yesterday's words come back before anything else;
 *     if a day is too short for all of them, the well-known ones wait, which costs the least.
 *  2. Backlog: most recently seen first. (Oldest due first would hide every word behind the backlog for weeks.) */
export function reviewOrder(now) {
  const old = (c) => (now - c.due > FRESH_DAYS * DAY ? 1 : 0);
  return (a, b) => old(a) - old(b) || (old(a) ? b.last - a.last : a.s - b.s || a.due - b.due);
}

/** Words answered only in Lingvist start over as new words (Nicolas, 2026-12-30): their Lingvist history counts only
 *  if the word was also answered in this app before FRESH_START. The date is fixed, so the old history does not come
 *  back once such a word gets its first answer here. Only scheduling ignores it; words.json and Stats keep it. */
export const FRESH_START = 1798621395;
export const keepsHistory = (log) => !!log?.some((e) => e[0] < FRESH_START);

/** All cards from their answer logs ({id: [[unix s, ok], ...]}), replayed in global time order so the
 *  iteration counter is right. Returns { cards: Map(id -> state), iter: answers so far }. */
export function replayAll(logs) {
  const all = [];
  for (const [id, log] of Object.entries(logs)) for (const [t, ok] of log) all.push([t, ok, id]);
  all.sort((a, b) => a[0] - b[0]);
  const cards = new Map(Object.keys(logs).map((id) => [id, blank()]));
  all.forEach(([t, ok, id], i) => answer(cards.get(id), !!ok, t, i));
  return { cards, iter: all.length };
}

export const STAGES = ["new", "learning", "young", "familiar", "known"];
export function stageOf(c) {
  if (!c.ok) return "new";
  if (c.level < GRADUATE) return "learning";
  if (c.s < 7) return "young";
  if (c.s < 30) return "familiar";
  return "known";
}

/** Compare the typed answer with the target. Returns "ok", "accent" (only accents/case differ) or "wrong". */
export function grade(typed, target) {
  const norm = (s) => s.normalize("NFC").replace(/[’ʼ`]/g, "'").replace(/\s+/g, " ").trim().toLowerCase();
  const bare = (s) => norm(s).normalize("NFD").replace(/[̀-ͯ]/g, "");
  if (norm(typed) === norm(target)) return "ok";
  if (bare(typed) === bare(target)) return "accent";
  return "wrong";
}
