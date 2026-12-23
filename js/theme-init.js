// Sets <html data-theme> and <html data-style> before the CSS loads, so the page never flashes the wrong look.
// Shared by Nicolas's apps (hub: templates/styles/theme-init.js). Load it as a plain, blocking script in <head>,
// before the stylesheets: <script src="js/theme-init.js"></script>. js/theme.js takes over afterwards.
// View link (Nicolas, 2026-11-18): #view=<base64url JSON {key: value}> seeds this app's view settings in browser
// storage, then leaves the URL. Made by viewLink() in theme.js ("Copy view link"), so a Claude chat in another Chrome
// profile (the backup account) sees Nicolas's exact view. Only view settings: data never lives in browser storage.
try {
  var vh = location.hash.match(/[#&]view=([A-Za-z0-9_-]+)/);
  if (vh) {
    var vb = atob(vh[1].replace(/-/g, "+").replace(/_/g, "/"));
    var vo = JSON.parse(new TextDecoder().decode(Uint8Array.from(vb, function (c) { return c.charCodeAt(0); })));
    for (var vk in vo) if (typeof vo[vk] === "string") localStorage.setItem(vk, vo[vk]);
    history.replaceState(null, "", location.pathname + location.search);
  }
} catch (e) { /* bad or blocked: the page opens with its own settings */ }
try {
  var s = localStorage, d = document.documentElement, m = s.getItem("theme") || "system";
  d.dataset.theme = m === "system" ? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") : m;
  // an app's default look: <html data-default-style="hud"> (new apps since 2026-10-29), else "standard"
  d.dataset.style = new URLSearchParams(location.search).get("style") || s.getItem("style") || d.dataset.defaultStyle || "standard";
} catch (e) { /* storage blocked: system theme, the app's default style */ document.documentElement.dataset.style = document.documentElement.dataset.defaultStyle || "standard"; }
