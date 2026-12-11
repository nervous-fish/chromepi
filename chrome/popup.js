// pi in Chrome — settings popup. All reads/writes go through the background worker to a
// connected pi, which owns ~/.pi/agent/pi-in-chrome.json (same file as /chrome-allow etc.).

const $ = (id) => document.getElementById(id);
const HINTS = {
  ask: "pi asks you in the terminal (headless runs: denied).",
  allowlist: "Only sites marked Allow below. Everything else is denied.",
  all: "Every site except those marked Block. Use with care.",
};

let config = null;
let currentHost = null;

const send = (msg) => chrome.runtime.sendMessage({ type: "pi-config", ...msg });

function lookup(host) {
  if (!config || !host) return undefined;
  if (config.sites[host]) return { d: config.sites[host], key: host };
  const parts = host.split(".");
  for (let i = 1; i < parts.length; i++) {
    const k = `*.${parts.slice(i).join(".")}`;
    if (config.sites[k]) return { d: config.sites[k], key: k };
  }
  return undefined;
}

function badge(el, d, via) {
  el.className = `badge ${d || "none"}`;
  el.textContent = d ? (d === "allow" ? "allowed" : "blocked") + (via ? ` via ${via}` : "") : `not listed · ${config.mode === "all" ? "allowed" : config.mode === "ask" ? "asks" : "denied"}`;
}

function render() {
  $("ui").hidden = false;
  $("offline").hidden = true;
  for (const b of $("modes").children) b.classList.toggle("sel", b.dataset.mode === config.mode);
  $("mode-hint").textContent = HINTS[config.mode] || "";

  if (currentHost) {
    $("cur-sec").hidden = false;
    $("cur-host").textContent = currentHost;
    const hit = lookup(currentHost);
    badge($("cur-badge"), hit?.d, hit && hit.key !== currentHost ? hit.key : null);
    $("cur-allow").hidden = hit?.d === "allow" && hit.key === currentHost;
    $("cur-block").hidden = hit?.d === "block" && hit.key === currentHost;
    $("cur-forget").hidden = !config.sites[currentHost];
  }

  const list = $("list");
  list.replaceChildren();
  const entries = Object.entries(config.sites).sort(([a], [b]) => a.replace(/^\*\./, "").localeCompare(b.replace(/^\*\./, "")));
  if (!entries.length) {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = "No sites yet";
    list.append(li);
  }
  for (const [site, d] of entries) {
    const li = document.createElement("li");
    const host = document.createElement("span");
    host.className = "host";
    host.textContent = site;
    host.title = site;
    const b = document.createElement("span");
    b.className = `badge ${d}`;
    b.textContent = d === "allow" ? "allowed" : "blocked";
    b.title = "Click to toggle";
    b.onclick = () => op({ op: "set", site, decision: d === "allow" ? "block" : "allow" });
    const x = document.createElement("button");
    x.className = "x";
    x.textContent = "×";
    x.title = `Remove ${site}`;
    x.onclick = () => op({ op: "remove", site });
    li.append(host, b, x);
    list.append(li);
  }
}

async function op(msg) {
  $("err").textContent = "";
  const r = await send(msg);
  if (!r) {
    $("err").textContent = "No answer from the extension background.";
    return false;
  }
  if (r?.offline) return offline();
  if (r?.error) {
    $("err").textContent = r.error;
    return false;
  }
  config = r.config;
  $("path").textContent = r.path || "";
  render();
  return true;
}

function offline() {
  $("status").textContent = "no pi";
  $("status").className = "status";
  $("ui").hidden = true;
  $("offline").hidden = false;
}

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  try {
    const u = new URL(tab?.url || "");
    if (u.protocol === "http:" || u.protocol === "https:") currentHost = u.hostname.toLowerCase();
  } catch {}
  const r = await send({ op: "get" });
  if (!r) {
    $("err").textContent = "No answer from the extension background. Reload the extension.";
    return;
  }
  if (r?.offline) return offline();
  if (r?.error) {
    $("err").textContent = r.error;
    return;
  }
  $("status").textContent = "connected";
  $("status").className = "status on";
  config = r.config;
  $("path").textContent = r.path || "";
  render();
}

$("modes").addEventListener("click", (e) => {
  const m = e.target?.dataset?.mode;
  if (m) op({ op: "mode", mode: m });
});
$("cur-allow").onclick = () => op({ op: "set", site: currentHost, decision: "allow" });
$("cur-block").onclick = () => op({ op: "set", site: currentHost, decision: "block" });
$("cur-forget").onclick = () => op({ op: "remove", site: currentHost });
$("add").addEventListener("submit", async (e) => {
  e.preventDefault();
  const v = $("add-site").value;
  if (!v.trim()) return;
  if (await op({ op: "set", site: v, decision: "allow" })) $("add-site").value = "";
});

init();
