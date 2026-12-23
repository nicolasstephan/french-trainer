// "Suggest a change" box for an app's settings, shared by Nicolas's apps (hub: templates/styles/suggestions.js; copied
// into the apps as js/suggestions.js by scripts/sync-styles.ps1, don't edit the copies).
// Suggestions are saved as suggestions.json in the app's private data repo (GitHub contents API, the app's own token).
// The next launch of the Hub (scripts/suggestions.py) opens a Claude chat per app that implements them and writes the
// result back, which shows up here.
//   const suggestions = initSuggestions({ app: "french-trainer", config: () => ({ repo, token }) });
//   suggestions.mount(element);   // the box; suggestions written offline go up on the next start by themselves
// File: { version: 1, items: [{ id, t, u, text, status, note }] }, t / u = created / changed (ms),
// status: open -> working -> done | declined | question; "deleted" = taken back before a run took it.

const FILE = "suggestions.json";
const LABEL = { open: "Waiting for the next Hub launch", working: "In progress", done: "Done", declined: "Not done", question: "Question" };

const CSS = `
.sg { display: grid; gap: 8px; margin: 16px 0 0; }
.sg-title { margin: 0; font-size: 13px; font-weight: 600; color: var(--text); }
.sg-hint, .sg-msg { margin: 0; font-size: 12.5px; line-height: 1.45; color: var(--text-dim); }
.sg-msg:empty { display: none; }
.sg textarea { font: inherit; font-size: 16px; width: 100%; box-sizing: border-box; min-height: 84px; resize: vertical; padding: 8px 10px;
  color: var(--text); background: var(--input-bg, var(--bg)); border: 1px solid var(--input-border, var(--panel-border)); border-radius: 8px; }
.sg-row { display: flex; gap: 10px; align-items: center; }
.sg-row .sg-msg { flex: 1; min-width: 0; }
.sg-send { flex: none; padding: 8px 14px; }
.sg-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
.sg-list:empty { display: none; }
.sg-list li { display: flex; gap: 8px; align-items: flex-start; padding: 8px 0 0; border-top: 1px solid var(--sec-border); font-size: 13px; }
.sg-list li > div { flex: 1; min-width: 0; overflow-wrap: anywhere; white-space: pre-wrap; color: var(--text-mid); }
.sg-list small { display: block; font-size: 12px; color: var(--text-dim); }
.sg-list button { flex: none; width: 32px; min-height: 32px; padding: 0; border: 0; background: transparent; color: var(--text-dim); font-size: 16px; cursor: pointer; }
[data-style="hud"] .sg textarea { border-radius: 0; }
[data-style="hud"] .sg-list small { font-family: var(--mono, monospace); }
`;

const encode = (text) => { let s = ""; for (const b of new TextEncoder().encode(text)) s += String.fromCharCode(b); return btoa(s); };
const decode = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\n/g, "")), (c) => c.charCodeAt(0)));

/** Remote + local items. Once a run has taken a suggestion the file wins; until then the latest change does. */
export function mergeItems(remote, local) {
  const out = new Map(remote.map((i) => [i.id, i]));
  for (const i of local) {
    const r = out.get(i.id);
    if (!r || (r.status === "open" && (i.u ?? 0) > (r.u ?? 0))) out.set(i.id, i);
  }
  return [...out.values()].sort((a, b) => a.t - b.t);
}

export function initSuggestions({ app, config }) {
  const KEY = `suggest.${app}`;
  const read = () => { try { return JSON.parse(localStorage.getItem(KEY)) ?? {}; } catch { return {}; } };
  // items: last known list; dirty: changes not in the file yet; draft: text typed but not sent
  let st = { items: [], dirty: false, draft: "", ...read() };
  const keep = () => { try { localStorage.setItem(KEY, JSON.stringify(st)); } catch { /* this session only */ } };
  let box = null, busy = null, message = "";

  async function sync() {
    const { repo, token } = config() ?? {};
    if (!repo || !token) { message = st.dirty ? "Saved on this device. It goes up once GitHub is connected." : ""; render(); return; }
    const url = `https://api.github.com/repos/${repo.trim().replace(/^https:\/\/github\.com\//, "").replace(/\/$/, "")}/contents/${FILE}`;
    const headers = { Accept: "application/vnd.github+json", Authorization: `Bearer ${token.trim()}`, "X-GitHub-Api-Version": "2022-11-28" };
    try {
      for (let attempt = 0; ; attempt++) {
        const res = await fetch(url, { headers, cache: "no-store" });
        if (!res.ok && res.status !== 404) throw new Error(`GitHub ${res.status}`);
        const file = res.ok ? await res.json() : null;
        const remote = file ? JSON.parse(decode(file.content)).items ?? [] : [];
        const sent = JSON.stringify(st.items);
        const items = st.dirty ? mergeItems(remote, st.items) : remote;
        if (st.dirty && JSON.stringify(items) !== JSON.stringify(remote)) {
          const put = await fetch(url, { method: "PUT", headers, body: JSON.stringify({ message: "Change suggestions",
            content: encode(JSON.stringify({ version: 1, items }, null, 2) + "\n"), ...(file ? { sha: file.sha } : {}) }) });
          if ((put.status === 409 || put.status === 422) && attempt < 4) continue;   // changed meanwhile: merge again
          if (put.status === 403 || put.status === 404) throw new Error("the token can't write (set Contents to Read and write)");
          if (!put.ok) throw new Error(`GitHub ${put.status}`);
        }
        if (JSON.stringify(st.items) !== sent) continue;   // something was added while this ran
        st.items = items;
        st.dirty = false;
        break;
      }
      message = "";
    } catch (e) {
      message = st.dirty ? `Saved on this device, not sent yet: ${e.message}` : "";
    }
    keep();
    render();
  }
  /** One sync at a time; a change made meanwhile is picked up by one more round. */
  function flush() {
    busy = (busy ?? Promise.resolve()).then(sync);
    return busy;
  }

  function send() {
    const text = st.draft.trim();
    if (!text) return;
    const now = Date.now();
    st.items = [...st.items, { id: crypto.randomUUID(), t: now, u: now, text, status: "open", note: "" }];
    Object.assign(st, { dirty: true, draft: "" });
    if (box) box.querySelector("textarea").value = "";
    message = "Sending…";
    keep();
    render();
    flush();
  }

  function takeBack(id) {
    st.items = st.items.map((i) => (i.id === id && i.status === "open" ? { ...i, status: "deleted", u: Date.now() } : i));
    st.dirty = true;
    keep();
    render();
    flush();
  }

  function render() {
    if (!box) return;
    box.querySelector(".sg-msg").textContent = message;
    const live = st.items.filter((i) => ["open", "working", "question"].includes(i.status));
    const past = st.items.filter((i) => i.status === "done" || i.status === "declined").slice(-5);
    box.querySelector(".sg-list").replaceChildren(...[...past, ...live].reverse().map((i) => {
      const li = document.createElement("li"), text = document.createElement("div"), small = document.createElement("small");
      text.textContent = i.text;
      small.textContent = (LABEL[i.status] ?? i.status) + (i.note ? `: ${i.note}` : "");
      text.append(small);
      li.append(text);
      if (i.status === "open") {
        const x = Object.assign(document.createElement("button"), { type: "button", textContent: "×", title: "Take back" });
        x.setAttribute("aria-label", "Take back this suggestion");
        x.addEventListener("click", () => takeBack(i.id));
        li.append(x);
      }
      return li;
    }));
  }

  function mount(el) {
    if (!document.getElementById("sg-css")) document.head.append(Object.assign(document.createElement("style"), { id: "sg-css", textContent: CSS }));
    el.classList.add("sg");
    el.innerHTML = `<h3 class="sg-title">Suggest a change</h3>
      <p class="sg-hint">What should be different in this app? Claude implements it after the next launch of the Hub.</p>
      <textarea rows="3" aria-label="Suggest a change" placeholder="e.g. Make the text on the start page larger"></textarea>
      <div class="sg-row"><p class="sg-msg" role="status"></p><button type="button" class="ghost sg-send">Send suggestion</button></div>
      <ul class="sg-list"></ul>`;
    box = el;
    const area = el.querySelector("textarea");
    area.value = st.draft;
    area.addEventListener("input", () => { st.draft = area.value; keep(); });
    el.querySelector(".sg-send").addEventListener("click", send);
    // saving the settings sends a suggestion that was typed but not sent
    el.closest("form")?.addEventListener("submit", send);
    render();
    flush();
  }

  if (st.dirty) flush();
  return { mount, refresh: flush };
}
