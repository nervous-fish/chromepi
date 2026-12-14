// pi in Chrome — background service worker.
// Connects to local pi sessions over WebSocket (127.0.0.1:47615-47619) and executes
// browser commands via chrome.tabs / chrome.debugger (CDP).
// Security: pi's server only accepts connections whose Origin is this extension's id.
// Site permissions are enforced on the pi side (allowlist + prompts).

const PORTS = [47615, 47616, 47617, 47618, 47619];
const sockets = new Map(); // port -> WebSocket
const attached = new Set(); // tabIds with debugger attached
const consoleLogs = new Map(); // tabId -> [{level,text,url,ts}]
const netLogs = new Map(); // tabId -> Map(requestId -> entry)
const MAX_LOG = 500;

// ---------------------------------------------------------------- connection

function setBadge() {
  const n = [...sockets.values()].filter((s) => s.readyState === WebSocket.OPEN).length;
  chrome.action.setBadgeText({ text: n ? String(n) : "" });
  chrome.action.setBadgeBackgroundColor({ color: "#e48a7a" });
  chrome.action.setTitle({ title: n ? `pi in Chrome — ${n} pi session(s) connected` : "pi in Chrome — no pi session" });
}

const probing = new Set();

// Probe with fetch first: a refused fetch is a silently caught rejection, whereas a refused
// WebSocket logs "connection refused" errors on chrome://extensions. pi's ws server answers
// plain HTTP with 426, which still counts as "up".
async function connect(port) {
  const existing = sockets.get(port);
  if (existing && (existing.readyState === WebSocket.OPEN || existing.readyState === WebSocket.CONNECTING)) return;
  if (probing.has(port)) return;
  probing.add(port);
  try {
    await fetch(`http://127.0.0.1:${port}/`, { cache: "no-store", signal: AbortSignal.timeout(1500) });
  } catch {
    return;
  } finally {
    probing.delete(port);
  }
  let ws;
  try {
    ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  } catch {
    return;
  }
  sockets.set(port, ws);
  ws.onopen = () => {
    ws.send(JSON.stringify({ type: "hello", version: chrome.runtime.getManifest().version }));
    setBadge();
  };
  ws.onclose = () => {
    if (sockets.get(port) === ws) sockets.delete(port);
    setBadge();
  };
  ws.onerror = () => {};
  ws.onmessage = async (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.type === "config-result") {
      const p = configPending.get(msg.rid);
      if (p) {
        configPending.delete(msg.rid);
        p(msg);
      }
      return;
    }
    if (msg.type === "pong" || !msg.id) return;
    const tabId = msg.params?.tabId;
    const dialogBefore = tabId != null && dialogs.has(tabId);
    try {
      const handler = HANDLERS[msg.method];
      if (!handler) throw new Error(`Unknown method: ${msg.method}`);
      if (stopped && ACTION_LABEL[msg.method] && msg.method !== "screenshot")
        throw new Error("The user pressed Stop in the browser. Do not continue browser actions; wait for the user's next instruction.");
      if (tabId != null && ACTION_LABEL[msg.method] && !dialogBefore) await working(tabId, ACTION_LABEL[msg.method]);
      let result = await handler(msg.params || {});
      // An action can succeed and leave a dialog open (e.g. beforeunload on navigate).
      if (tabId != null && !dialogBefore && dialogs.has(tabId)) result = { ...(result || {}), dialog: dialogs.get(tabId) };
      ws.send(JSON.stringify({ id: msg.id, result }));
    } catch (e) {
      if (e instanceof DialogOpen && !dialogBefore) {
        // The action itself opened the dialog (click on "Delete" -> confirm()). That's a result, not a failure.
        ws.send(JSON.stringify({ id: msg.id, result: { dialog: e.dialog, interrupted: msg.method } }));
      } else {
        ws.send(JSON.stringify({ id: msg.id, error: String(e?.message || e), dialog: e instanceof DialogOpen ? e.dialog : undefined }));
      }
    }
  };
}

// ---------------------------------------------------------------- Stop button
// Pill "Stop" -> every connected pi gets {type:"stop"} and aborts its run; actions are refused
// until pi sends "resume" (on its next run).
let stopped = false;
chrome.storage.session.get("stopped").then((r) => (stopped = !!r.stopped));
function userStop(tabId) {
  stopped = true;
  chrome.storage.session.set({ stopped: true });
  for (const ws of sockets.values()) if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "stop", tabId }));
  setTimeout(() => HANDLERS.overlay_idle(), 1500);
}
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (m?.type === "pi-stop") userStop(sender.tab?.id);
  // Popup page only (by URL: content scripts report the web page URL), as toolbar popup or opened in a tab.
  if (m?.type === "pi-config" && sender.id === chrome.runtime.id && sender.url?.startsWith(chrome.runtime.getURL("popup.html"))) {
    configRequest(m).then(reply);
    return true; // async reply
  }
});

// ---------------------------------------------------------------- popup <-> pi settings relay
const configPending = new Map();
async function configRequest(m) {
  connectAll();
  // any connected pi works: they all share ~/.pi/agent/pi-in-chrome.json
  let ws;
  for (let i = 0; i < 20 && !ws; i++) {
    ws = [...sockets.values()].find((s) => s.readyState === WebSocket.OPEN);
    if (!ws) await sleep(150);
  }
  if (!ws) return { offline: true };
  const rid = Math.random().toString(36).slice(2);
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      configPending.delete(rid);
      resolve({ error: "pi did not answer" });
    }, 4000);
    configPending.set(rid, (r) => {
      clearTimeout(t);
      resolve(r);
    });
    ws.send(JSON.stringify({ type: "config", rid, op: m.op, site: m.site, decision: m.decision, mode: m.mode }));
  });
}

function connectAll() {
  for (const p of PORTS) connect(p);
}

// Keep the service worker alive while connected (WebSocket activity extends lifetime, Chrome 116+).
setInterval(() => {
  for (const ws of sockets.values()) if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping" }));
}, 20000);
// While awake, retry connections frequently; alarms wake us when asleep.
setInterval(connectAll, 3000);
chrome.alarms.create("pi-reconnect", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(connectAll);
chrome.runtime.onStartup.addListener(connectAll);
chrome.runtime.onInstalled.addListener(connectAll);
// (toolbar click now opens popup.html; it triggers connectAll itself)
connectAll();

// ---------------------------------------------------------------- visual overlay
// Injected into the page's isolated world. Closed shadow root + aria-hidden host, so it is
// invisible to read_page/get_text and to the page's own scripts/MutationObservers, and
// pointer-events:none so it never intercepts input. Colors: pi dark theme.

function piOverlay(cmd, a) {
  const VERSION = 7; // bump when overlay markup/CSS changes so open pages rebuild it
  let o = window.__piOverlay;
  if (o && o.v !== VERSION) {
    o.host.remove();
    o = undefined;
  }
  // Remove orphans: after an extension reload/update the isolated world is new, so a previous
  // instance's host is still in the DOM but unreachable via window.__piOverlay.
  for (const h of document.querySelectorAll("pi-overlay")) if (!o || h !== o.host) h.remove();
  if (cmd === "hide" && !o) return true; // nothing to hide; don't build an overlay just to hide it
  if (!o) {
    const host = document.createElement("pi-overlay");
    host.setAttribute("aria-hidden", "true");
    host.style.cssText = "all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;display:block";
    const root = host.attachShadow({ mode: "closed" });
    const css = new CSSStyleSheet();
    css.replaceSync(`
      :host { all: initial; }
      * { box-sizing: border-box; }
      .wrap { position: fixed; inset: 0; pointer-events: none; opacity: 0; transition: opacity .25s; }
      .wrap.on { opacity: 1; }
      /* pi brand colors (pi-logo.js): coral #e48a7a, blue #4f8eb3, yellow #eab65d */
      .frame { position: fixed; inset: 0; padding: 6px;
        background: linear-gradient(90deg, #e48a7a, #eab65d, #4f8eb3, #e48a7a, #eab65d, #4f8eb3, #e48a7a) 0 0 / 300% 100%;
        -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0); -webkit-mask-composite: xor; mask-composite: exclude;
        animation: flow 6s linear infinite; }
      @keyframes flow { to { background-position: 150% 0; } }
      .glow { position: fixed; inset: 0; box-shadow: inset 0 0 26px 6px rgba(228,138,122,.35); animation: pulse 2.4s ease-in-out infinite; }
      @keyframes pulse { 50% { box-shadow: inset 0 0 14px 2px rgba(79,142,179,.25); } }
      /* Top, not bottom: page inputs (chat boxes, cookie banners, submit bars) live at the bottom. */
      .label { position: fixed; top: 14px; left: 50%; transform: translateX(-50%); display: flex; align-items: center; gap: 9px;
        padding: 7px 16px 7px 11px; border-radius: 999px; background: #22252a; color: #f2f2f2; border: 1px solid rgba(255,255,255,.12);
        font: 500 13px/1.2 system-ui, -apple-system, "Segoe UI", sans-serif; box-shadow: 0 6px 20px rgba(0,0,0,.35); white-space: nowrap; }
      .wrap.on .label { pointer-events: auto; } /* only the pill takes input (Stop); the frame never does */
      /* Standing aside for pi's own press: no input, and it must not look pressable. */
      .wrap.on .label.aside { pointer-events: none; opacity: .35; }
      .stop { all: unset; display: flex; align-items: center; gap: 5px; margin: -3px -10px -3px 4px; padding: 4px 10px 4px 8px; border-radius: 999px;
        background: #e48a7a; color: #22252a; font: 600 12px/1 system-ui, sans-serif; cursor: pointer; }
      .stop:hover { background: #eab65d; }
      .stop:focus-visible { outline: 2px solid #4f8eb3; outline-offset: 2px; }
      .stop i { width: 8px; height: 8px; border-radius: 2px; background: currentColor; display: block; }
      .wrap.stopped .label { background: #4f8eb3; }
      .wrap.stopped .stop { display: none; }
      .logo { width: 16px; height: 16px; display: block; animation: bob 1.6s ease-in-out infinite; }
      @keyframes bob { 50% { transform: translateY(-2px); } }
      .act { color: #eab65d; }
      .act:empty { display: none; }
      /* .cursor carries position only (translate). .arrow carries lean/press (rotate/scale) about the tip,
         so press animations never fight the position transform. */
      .cursor { position: fixed; left: 0; top: 0; width: 0; height: 0; opacity: 0; transition: opacity .2s; will-change: transform; }
      .cursor.on { opacity: 1; }
      .arrow { position: absolute; left: -3px; top: -2px; transform-origin: 3px 2px; filter: drop-shadow(0 2px 3px rgba(0,0,0,.4)); }
      .arrow svg { display: block; transform-origin: 3px 2px; }
      .ripple { position: fixed; width: 36px; height: 36px; margin: -18px 0 0 -18px; border-radius: 50%;
        border: 3px solid #e48a7a; background: rgba(234,182,93,.25); animation: rip .5s ease-out forwards; }
      @keyframes rip { from { transform: scale(.3); opacity: 1; } to { transform: scale(1.6); opacity: 0; } }
      .tag { position: fixed; padding: 3px 8px; border-radius: 6px; background: #4f8eb3; color: #fff; border: 1px solid rgba(0,0,0,.15);
        font: 600 12px/1.2 ui-monospace, Consolas, monospace; animation: tag 1.2s ease-out forwards; }
      @keyframes tag { 0% { opacity: 0; transform: translateY(4px); } 15%, 75% { opacity: 1; transform: none; } 100% { opacity: 0; } }
    `);
    root.adoptedStyleSheets = [css];
    const wrap = document.createElement("div");
    wrap.className = "wrap";
    // The pi logo: 4x4 pixels (same grid as pi-logo.js)
    const C = "#e48a7a", B = "#4f8eb3", Y = "#eab65d";
    const px = [[0,0,C],[1,0,C],[2,0,C],[0,1,B],[2,1,C],[0,2,B],[1,2,B],[3,2,Y],[0,3,B],[3,3,Y]]
      .map(([x, y, c]) => `<rect x="${x}" y="${y}" width="1" height="1" fill="${c}"/>`).join("");
    const logo = `<svg class="logo" viewBox="0 0 4 4" shape-rendering="crispEdges">${px}</svg>`;
    wrap.innerHTML = `<div class="glow"></div><div class="frame"></div><div class="label">${logo}<span class="msg">pi is working here</span><span class="act"></span><button class="stop" title="Stop pi"><i></i>Stop</button></div>`;
    wrap.querySelector(".stop").addEventListener("click", (ev) => {
      ev.stopPropagation();
      // CDP input is isTrusted too, so tell pi's own press apart by position: a press within 1px of
      // the point pi is pressing is pi's, never the user's (same check as Claude in Chrome).
      const p = window.__piOverlay?.press;
      if (p && Math.abs(ev.clientX - p.x) <= 1 && Math.abs(ev.clientY - p.y) <= 1) return;
      wrap.classList.add("stopped");
      wrap.querySelector(".msg").textContent = "Stopping pi…";
      wrap.querySelector(".act").textContent = "";
      try { chrome.runtime.sendMessage({ type: "pi-stop" }); } catch {}
    });
    const cursor = document.createElement("div");
    cursor.className = "cursor";
    // tip of the arrow is at (3,2) in svg coords; .arrow offsets by (-3,-2) so the tip sits exactly at the cursor point
    cursor.innerHTML = `<div class="arrow"><svg viewBox="0 0 24 24" width="26" height="26"><path d="M3 2 L3 19.5 L7.8 15.2 L11 22 L14 20.6 L10.9 14 L17.5 14 Z" fill="#e48a7a" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg></div>`;
    root.append(wrap, cursor);
    o = window.__piOverlay = { v: VERSION, host, root, wrap, cursor, act: wrap.querySelector(".act"), x: innerWidth / 2, y: innerHeight / 2, hidden: false };
    o.arrow = cursor.querySelector(".arrow");
    cursor.style.transform = `translate(${o.x}px, ${o.y}px)`;
  }
  if (!o.host.isConnected) document.documentElement.appendChild(o.host);
  const at = (x, y) => `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px)`;
  switch (cmd) {
    case "state":
      { const b = o.wrap.querySelector(".stop").getBoundingClientRect(); return { on: o.wrap.classList.contains("on"), stopped: o.wrap.classList.contains("stopped"), cursor: o.cursor.classList.contains("on"), hosts: document.querySelectorAll("pi-overlay").length, stopBtn: { x: b.x + b.width / 2, y: b.y + b.height / 2 } }; }
    case "show":
      if (o.wrap.classList.contains("stopped")) return true; // stay in "Stopping" until hidden
      o.wrap.classList.add("on");
      o.act.textContent = a.label ? `· ${a.label}` : "";
      return true;
    case "aside": { // pi is about to press at (x,y): the pill must not take it
      o.press = { x: a.x, y: a.y };
      const label = o.wrap.querySelector(".label");
      const r = label.getBoundingClientRect();
      const m = 8;
      const under = a.x >= r.left - m && a.x <= r.right + m && a.y >= r.top - m && a.y <= r.bottom + m;
      label.classList.toggle("aside", under);
      label.inert = under;
      return under;
    }
    case "back": {
      const label = o.wrap.querySelector(".label");
      label.classList.remove("aside");
      label.inert = false;
      // keep o.press a moment: the click event can be dispatched after the CDP call returns
      const p = o.press;
      setTimeout(() => { if (o.press === p) o.press = undefined; }, 500);
      return true;
    }
    case "hide":
      o.wrap.classList.remove("on", "stopped");
      o.wrap.querySelector(".msg").textContent = "pi is working here";
      o.cursor.classList.remove("on");
      o.act.textContent = "";
      return true;
    case "visible": // temporarily hide everything (for model screenshots)
      o.host.style.display = a.on ? "block" : "none";
      return new Promise((r) => {
        const t = setTimeout(() => r(true), 120); // rAF never fires while the window is hidden
        requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); r(true); }));
      });
    case "move": {
      o.wrap.classList.add("on");
      if (a.label !== undefined) o.act.textContent = a.label ? `· ${a.label}` : "";
      const first = !o.cursor.classList.contains("on");
      o.cursor.classList.add("on");
      // Start from where the cursor visually IS (mid-animation too), not where it was headed.
      const cur = new DOMMatrixReadOnly(getComputedStyle(o.cursor).transform);
      const from = first ? { x: a.x, y: a.y } : { x: cur.m41, y: cur.m42 };
      const to = { x: a.x, y: a.y };
      o.x = to.x;
      o.y = to.y;
      o.moveAnim?.cancel();
      o.leanAnim?.cancel();
      o.cursor.style.transform = at(to.x, to.y); // end state; the animation plays over it
      const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
      const dx = to.x - from.x, dy = to.y - from.y, dist = Math.max(Math.hypot(dx, dy), 1e-6);
      if (first || reduce || dist < 0.5) return true;
      // Motion model: Fitts-law duration, slight arc, small overshoot that settles, lean into the travel.
      const smooth = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * t * (10 - 15 * t + 6 * t * t)); // smootherstep
      const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
      const ms = Math.round(clamp(80 + 70 * Math.log2(dist / 24 + 1), 140, a.ms ?? 380));
      const over = Math.min(0.03 * dist, 4);
      const arc = (dx * 0.8 - dy * 0.6 > 0 ? -1 : 1) * Math.min(0.1 * dist, 30);
      const N = 16, pts = [];
      for (let i = 0; i <= N; i++) {
        const t = i / N;
        const fix = over * smooth((t - 0.66) / 0.34);
        const u = ((dist + over) * smooth(t / 0.8) - fix) / dist; // progress along the line, with overshoot
        const c = (arc * Math.sin(Math.PI * clamp(u, 0, 1))) / dist; // perpendicular offset
        pts.push({ x: from.x + dx * u - dy * c, y: from.y + dy * u + dx * c });
      }
      o.moveAnim = o.cursor.animate(pts.map((p) => ({ transform: at(p.x, p.y) })), { duration: ms });
      o.leanAnim = o.arrow.animate(
        pts.map((p, i) => {
          const prev = pts[Math.max(i - 1, 0)], next = pts[Math.min(i + 1, N)];
          const v = i % N === 0 ? 0 : (((next.x - prev.x) - (next.y - prev.y)) * Math.SQRT1_2 * N) / (2 * ms);
          return { transform: `rotate(${(9 * Math.tanh(v / 1.8)).toFixed(2)}deg)` };
        }),
        { duration: ms },
      );
      // setTimeout, not rAF/onfinish: hidden windows throttle those and would stall the action.
      return new Promise((r) => setTimeout(() => r(true), ms + 20));
    }
    case "click": {
      const n = a.count || 1;
      for (let i = 0; i < n; i++) {
        const rip = document.createElement("div");
        rip.className = "ripple";
        rip.style.left = `${a.x}px`;
        rip.style.top = `${a.y}px`;
        rip.style.animationDelay = `${i * 120}ms`;
        if (a.button === "right") rip.style.borderStyle = "dashed";
        o.root.appendChild(rip);
        setTimeout(() => rip.remove(), 700 + i * 120);
      }
      // press: squash the arrow (not the positioned wrapper) about its tip
      o.arrow.querySelector("svg").animate([{ transform: "scale(1)" }, { transform: "scale(.8)" }, { transform: "scale(1)" }], { duration: 200, easing: "ease-out" });
      return true;
    }
    case "tag": { // floating text bubble near the cursor (keys, typing)
      const t = document.createElement("div");
      t.className = "tag";
      t.textContent = a.text;
      t.style.left = `${Math.min(innerWidth - 160, o.x + 18)}px`;
      t.style.top = `${Math.min(innerHeight - 30, o.y + 18)}px`;
      o.root.appendChild(t);
      setTimeout(() => t.remove(), 1300);
      return true;
    }
  }
}

// Persisted in storage.session so a service-worker restart doesn't forget which tabs show the frame.
const workingTabs = new Set();
chrome.storage.session.get("workingTabs").then((r) => (r.workingTabs || []).forEach((t) => workingTabs.add(t)));
const saveWorking = () => chrome.storage.session.set({ workingTabs: [...workingTabs] }).catch(() => {});
let lastOverlayError;
let idleTimer;

async function ov(tabId, cmd, args = {}) {
  try {
    // The overlay is cosmetic: never let it block or fail an action.
    const run = chrome.scripting.executeScript({ target: { tabId }, func: piOverlay, args: [cmd, args] });
    const r = await Promise.race([run, sleep(1500).then(() => { throw new Error("overlay timeout"); })]);
    return r?.[0]?.result;
  } catch (e) {
    lastOverlayError = String(e?.message || e);
    return undefined; // chrome:// pages, PDFs, etc.
  }
}

function armIdle() {
  clearTimeout(idleTimer);
  // Fallback if pi never sends overlay_idle (crash, killed process).
  idleTimer = setTimeout(() => HANDLERS.overlay_idle(), 120000);
}

async function working(tabId, label) {
  if (!workingTabs.has(tabId)) {
    workingTabs.add(tabId);
    saveWorking();
  }
  armIdle();
  await ov(tabId, "show", { label });
}

// Re-show the frame after navigations (injected DOM is wiped on page load).
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === "loading") shotCtx.delete(tabId); // old screenshot geometry no longer applies
  if (info.status === "complete" && workingTabs.has(tabId)) ov(tabId, "show", {});
});
// Window resize/zoom invalidate screenshot geometry too.
chrome.windows.onBoundsChanged?.addListener(async (w) => {
  for (const t of await chrome.tabs.query({ windowId: w.id })) shotCtx.delete(t.id);
});

const ACTION_LABEL = {
  navigate: "navigating", read_page: "reading", page_text: "reading", screenshot: "looking", click: "clicking",
  hover: "hovering", drag: "dragging", type: "typing", key: "pressing keys", scroll: "scrolling", form_input: "filling form",
  javascript: "running script", console_read: "reading console", network_read: "reading network", network_body: "reading network",
  resize: "resizing", upload: "uploading",
};

// ---------------------------------------------------------------- debugger

async function ensureAttached(tabId) {
  if (attached.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
  } catch (e) {
    if (!String(e?.message || e).includes("Another debugger")) throw e;
  }
  attached.add(tabId);
  const t = { tabId };
  await chrome.debugger.sendCommand(t, "Page.enable");
  await chrome.debugger.sendCommand(t, "Runtime.enable");
  await chrome.debugger.sendCommand(t, "Log.enable").catch(() => {});
  await chrome.debugger.sendCommand(t, "Network.enable").catch(() => {});
  await chrome.debugger.sendCommand(t, "Accessibility.enable").catch(() => {});
}

// ---------------------------------------------------------------- JS dialogs (alert/confirm/prompt/beforeunload)
// While a dialog is open the renderer is blocked: Runtime.evaluate and Input events never return.
// So every command races against "a dialog opened" and reports it instead of hanging.
const dialogs = new Map(); // tabId -> { type, message, url, defaultPrompt }
const dialogWaiters = new Map(); // tabId -> Set<fn>

class DialogOpen extends Error {
  constructor(d) {
    super(`A JavaScript ${d.type} dialog is open: "${d.message}". The page is blocked until it is answered. Use chrome_dialog (accept/dismiss).`);
    this.dialog = d;
  }
}

function onDialog(tabId, d) {
  dialogs.set(tabId, d);
  for (const fn of dialogWaiters.get(tabId) || []) fn(d);
}

function dialogPromise(tabId) {
  let fn;
  const p = new Promise((_, reject) => {
    fn = (d) => reject(new DialogOpen(d));
  });
  let set = dialogWaiters.get(tabId);
  if (!set) dialogWaiters.set(tabId, (set = new Set()));
  set.add(fn);
  p.cleanup = () => set.delete(fn);
  p.catch(() => {});
  return p;
}

async function cdp(tabId, method, params = {}) {
  await ensureAttached(tabId);
  const open = dialogs.get(tabId);
  if (open && method !== "Page.handleJavaScriptDialog") throw new DialogOpen(open);
  const run = chrome.debugger.sendCommand({ tabId }, method, params);
  const dlg = dialogPromise(tabId);
  const racers = [run, dlg];
  // Input events wait for the renderer to ack; a minimized/hidden window never does.
  if (method.startsWith("Input."))
    racers.push(
      sleep(5000).then(() => {
        throw new Error("Input event not processed: the Chrome window is probably minimized or hidden. Restore it and retry.");
      }),
    );
  try {
    return await Promise.race(racers);
  } finally {
    dlg.cleanup();
  }
}

chrome.debugger.onDetach.addListener((src) => {
  attached.delete(src.tabId);
  dialogs.delete(src.tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  attached.delete(tabId);
  consoleLogs.delete(tabId);
  netLogs.delete(tabId);
  shotCtx.delete(tabId);
  dialogs.delete(tabId);
});

function pushLog(tabId, entry) {
  let arr = consoleLogs.get(tabId);
  if (!arr) consoleLogs.set(tabId, (arr = []));
  arr.push(entry);
  if (arr.length > MAX_LOG) arr.splice(0, arr.length - MAX_LOG);
}

function fmtRemote(o) {
  if (!o) return "";
  if (o.value !== undefined) return typeof o.value === "string" ? o.value : JSON.stringify(o.value);
  if (o.unserializableValue) return o.unserializableValue;
  return o.description || o.type;
}

chrome.debugger.onEvent.addListener((src, method, p) => {
  const tabId = src.tabId;
  if (!tabId) return;
  const ts = Date.now();
  if (method === "Page.javascriptDialogOpening") {
    onDialog(tabId, { type: p.type, message: p.message, url: p.url, defaultPrompt: p.defaultPrompt, hasBrowserHandler: p.hasBrowserHandler });
    return;
  }
  if (method === "Page.javascriptDialogClosed") {
    dialogs.delete(tabId);
    return;
  }
  if (method === "Runtime.consoleAPICalled") {
    const top = p.stackTrace?.callFrames?.[0];
    pushLog(tabId, { level: p.type, text: (p.args || []).map(fmtRemote).join(" "), url: top ? `${top.url}:${top.lineNumber + 1}` : "", ts });
  } else if (method === "Runtime.exceptionThrown") {
    const d = p.exceptionDetails || {};
    pushLog(tabId, { level: "exception", text: d.exception?.description || d.text, url: d.url ? `${d.url}:${d.lineNumber + 1}` : "", ts });
  } else if (method === "Log.entryAdded") {
    const e = p.entry;
    pushLog(tabId, { level: e.level, text: `[${e.source}] ${e.text}`, url: e.url || "", ts });
  } else if (method.startsWith("Network.")) {
    let m = netLogs.get(tabId);
    if (!m) netLogs.set(tabId, (m = new Map()));
    if (method === "Network.requestWillBeSent") {
      m.set(p.requestId, { requestId: p.requestId, method: p.request.method, url: p.request.url, type: p.type, ts });
      if (m.size > MAX_LOG) m.delete(m.keys().next().value);
    } else if (method === "Network.responseReceived") {
      const e = m.get(p.requestId);
      if (e) Object.assign(e, { status: p.response.status, mime: p.response.mimeType });
    } else if (method === "Network.loadingFailed") {
      const e = m.get(p.requestId);
      if (e) Object.assign(e, { failed: p.errorText || "failed" });
    } else if (method === "Network.loadingFinished") {
      const e = m.get(p.requestId);
      if (e) e.size = p.encodedDataLength;
    }
  }
});

// ---------------------------------------------------------------- helpers

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Decode a base64 PNG, resize to (w,h) and re-encode as base64 JPEG. Runs in the service worker,
// so the page itself is never re-laid-out for the capture.
async function downscaleJpeg(b64png, w, h, quality) {
  const bytes = Uint8Array.from(atob(b64png), (c) => c.charCodeAt(0));
  const bmp = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
  try {
    const canvas = new OffscreenCanvas(w, h);
    const g = canvas.getContext("2d");
    g.imageSmoothingQuality = "high";
    g.drawImage(bmp, 0, 0, w, h);
    const blob = await canvas.convertToBlob({ type: "image/jpeg", quality });
    const buf = new Uint8Array(await blob.arrayBuffer());
    let bin = "";
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return btoa(bin);
  } finally {
    bmp.close();
  }
}

async function waitForLoad(tabId, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs;
  await sleep(150);
  while (Date.now() < end) {
    const t = await chrome.tabs.get(tabId);
    if (t.status === "complete") return t;
    await sleep(200);
  }
  return chrome.tabs.get(tabId);
}

// Wait until the DOM stops mutating (quiet for `quietMs`) or `maxMs` passes, then 2 animation frames.
// Fixes stale snapshots after clicks that open/close widgets with transitions.
async function settle(tabId, quietMs = 150, maxMs = 1500) {
  try {
    await cdp(tabId, "Runtime.evaluate", {
      awaitPromise: true,
      expression: `new Promise((resolve) => {
        const end = Date.now() + ${maxMs};
        let t;
        const done = () => {
          obs.disconnect();
          const t = setTimeout(() => resolve(true), 100); // rAF stalls in hidden windows
          requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); resolve(true); }));
        };
        const bump = () => { clearTimeout(t); t = setTimeout(done, Math.max(0, Math.min(${quietMs}, end - Date.now()))); };
        const obs = new MutationObserver(bump);
        obs.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
        bump();
      })`,
    });
  } catch {
    await sleep(300);
  }
}

function tabInfo(t) {
  return { tabId: t.id, windowId: t.windowId, title: t.title, url: t.url, active: t.active, status: t.status, groupId: t.groupId };
}

async function addToPiGroup(tabId) {
  try {
    const groups = await chrome.tabGroups.query({ title: "pi" });
    if (groups.length) {
      await chrome.tabs.group({ tabIds: [tabId], groupId: groups[0].id });
      if (groups[0].color !== "orange") await chrome.tabGroups.update(groups[0].id, { color: "orange" });
    }
    else {
      const gid = await chrome.tabs.group({ tabIds: [tabId] });
      await chrome.tabGroups.update(gid, { title: "pi", color: "orange" }); // closest preset to pi coral (custom colors unsupported)
    }
  } catch {}
}

// Runs in the page (via Runtime.callFunctionOn on the ref's node). Centers the element (instant),
// takes the center of its first visible client rect, then hit-tests: the topmost element at that
// point must be the target, inside it, or a <label> for it. Returns why not, otherwise.
const LOCATE_FN = `function (doCenter) {
  const el = this.nodeType === 1 ? this : this.parentElement;
  if (!el || !el.isConnected) return { ok: false, why: 'detached' };
  if (doCenter) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const rects = [...el.getClientRects()].filter(r => r.width > 0 && r.height > 0);
  if (!rects.length) return { ok: false, why: 'hidden' };
  // first rect that is (partly) inside the viewport, clipped to it
  const vw = innerWidth, vh = innerHeight;
  let r = rects.find(r => r.right > 0 && r.bottom > 0 && r.left < vw && r.top < vh) || rects[0];
  const L = Math.max(r.left, 0), T = Math.max(r.top, 0), R = Math.min(r.right, vw), B = Math.min(r.bottom, vh);
  if (R <= L || B <= T) return { ok: false, why: 'offscreen' };
  const pts = [[(L + R) / 2, (T + B) / 2], [L + (R - L) * 0.3, (T + B) / 2], [L + (R - L) * 0.7, (T + B) / 2], [(L + R) / 2, T + (B - T) * 0.3], [(L + R) / 2, T + (B - T) * 0.7]];
  const owns = (hit) => {
    if (!hit) return false;
    // walk out of shadow roots
    for (let n = hit; n; n = n.parentElement || (n.getRootNode() instanceof ShadowRoot ? n.getRootNode().host : null)) if (n === el) return true;
    const lab = hit.closest && hit.closest('label');
    return !!(lab && el.labels && [...el.labels].includes(lab));
  };
  let cover = null;
  for (const [x, y] of pts) {
    let hit = document.elementsFromPoint(x, y).find(h => h.localName !== 'pi-overlay') || null;
    while (hit && hit.shadowRoot) { const d = hit.shadowRoot.elementFromPoint(x, y); if (!d || d === hit) break; hit = d; }
    if (owns(hit) || (hit && el.contains(hit))) return { ok: true, x, y };
    if (!cover && hit) cover = hit;
  }
  const d = cover ? (cover.tagName.toLowerCase() + (cover.id ? '#' + cover.id : '') + (cover.className && typeof cover.className === 'string' ? '.' + cover.className.trim().split(/\\s+/).slice(0, 2).join('.') : '')) : 'nothing';
  return { ok: false, why: 'covered', by: d, x: pts[0][0], y: pts[0][1] };
}`;

// Describes what a point would hit, like Claude's post-click report: kind (button/link/field/other),
// accessible-ish label and visible text. Runs in the page.
const DESCRIBE_AT = `function (x, y) {
  let el = document.elementsFromPoint(x, y).find(h => h.localName !== 'pi-overlay') || null;
  while (el && el.shadowRoot) { const d = el.shadowRoot.elementFromPoint(x, y); if (!d || d === el) break; el = d; }
  if (!el) return { kind: 'nothing' };
  if (el.matches('iframe,frame,embed,object')) return { kind: 'frame', tag: el.localName };
  const field = 'input:not([type=button],[type=submit],[type=reset],[type=image],[type=checkbox],[type=radio]),select,textarea,[contenteditable]:not([contenteditable=false]),[role=textbox],[role=combobox],[role=searchbox]';
  const btn = 'button,summary,input[type=button],input[type=submit],input[type=reset],input[type=checkbox],input[type=radio],[role=button],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=switch]';
  let t = el.closest(field + ',' + btn + ',a[href],[role=link]');
  if (!t) {
    // role-less control: climb to the outermost small pointer/onclick/tabindex ancestor (icon -> toggle span)
    t = el;
    for (let n = el, i = 0; n && n !== document.body && i < 6; n = n.parentElement, i++) {
      const cs = getComputedStyle(n);
      if (n.matches('[role=row],[role=gridcell],tr,td,li')) break;
      if (cs.cursor === 'pointer' || n.hasAttribute('onclick') || n.hasAttribute('tabindex')) t = n;
    }
  }
  const cls = typeof t.className === 'string' ? t.className.trim().split(/\\s+/).filter(c => /toggle|expand|collapse|close|open|menu|btn|button|tree|caret|chevron|arrow|sort/i.test(c)).slice(0, 2).join(' ') : '';
  const txt = (n) => (n ? (n.innerText || n.textContent || '') : '').replace(/\\s+/g, ' ').trim().slice(0, 80);
  const label = (t.getAttribute('aria-labelledby') || '').split(/\\s+/).map(id => txt(document.getElementById(id))).join(' ').trim()
    || t.getAttribute('aria-label') || t.getAttribute('title') || t.getAttribute('alt') || (t.labels && t.labels[0] && txt(t.labels[0])) || t.getAttribute('placeholder') || '';
  const kind = t.matches(field) ? 'field' : t.matches(btn) ? 'button' : t.matches('a[href],[role=link]') ? 'link' : 'other';
  const text = kind === 'field' ? (t.value != null ? String(t.value).slice(0, 80) : '') : txt(t);
  return { kind, tag: t.localName, label: String(label).slice(0, 80), text: text || cls, href: t.href ? String(t.href).slice(0, 200) : undefined };
}`;

async function describeAt(tabId, x, y) {
  try {
    const r = await cdp(tabId, "Runtime.evaluate", { expression: `(${DESCRIBE_AT})(${x}, ${y})`, returnByValue: true });
    return r.result.value;
  } catch (e) {
    if (e instanceof DialogOpen) throw e;
    return undefined;
  }
}

async function locate(tabId, backendNodeId, { center = true } = {}) {
  let objectId;
  try {
    ({ object: { objectId } } = await cdp(tabId, "DOM.resolveNode", { backendNodeId }));
  } catch {
    throw new Error(`Element ref=e${backendNodeId} no longer exists (page changed). Re-read the page.`);
  }
  const r = await cdp(tabId, "Runtime.callFunctionOn", { objectId, functionDeclaration: LOCATE_FN, arguments: [{ value: center }], returnByValue: true });
  return r.result.value;
}

/** Aim point for a ref: centered, visible and actually hit-testable. Throws a helpful error otherwise. */
async function nodeCenter(tabId, backendNodeId, opts) {
  const v = await locate(tabId, backendNodeId, opts);
  if (v.ok) return { x: v.x, y: v.y };
  const ref = `e${backendNodeId}`;
  if (v.why === "covered") throw new Error(`Element ref=${ref} is covered by <${v.by}> at its position, so a click would hit that instead. Close the overlay/popup or pick another element. No mouse event was sent.`);
  if (v.why === "hidden") throw new Error(`Element ref=${ref} is not displayed (zero size or hidden). Re-read the page. No mouse event was sent.`);
  if (v.why === "offscreen") throw new Error(`Element ref=${ref} could not be scrolled into view. No mouse event was sent.`);
  throw new Error(`Element ref=${ref} is no longer in the page. Re-read the page. No mouse event was sent.`);
}

function parseRef(ref) {
  const m = /^e?(\d+)$/.exec(String(ref).trim());
  if (!m) throw new Error(`Invalid ref "${ref}" (expected like e123)`);
  return Number(m[1]);
}

const KEYS = {
  enter: ["Enter", "Enter", 13, "\r"], tab: ["Tab", "Tab", 9], escape: ["Escape", "Escape", 27], esc: ["Escape", "Escape", 27],
  backspace: ["Backspace", "Backspace", 8], delete: ["Delete", "Delete", 46], space: [" ", "Space", 32, " "],
  arrowup: ["ArrowUp", "ArrowUp", 38], arrowdown: ["ArrowDown", "ArrowDown", 40], arrowleft: ["ArrowLeft", "ArrowLeft", 37],
  arrowright: ["ArrowRight", "ArrowRight", 39], up: ["ArrowUp", "ArrowUp", 38], down: ["ArrowDown", "ArrowDown", 40],
  left: ["ArrowLeft", "ArrowLeft", 37], right: ["ArrowRight", "ArrowRight", 39], home: ["Home", "Home", 36], end: ["End", "End", 35],
  pageup: ["PageUp", "PageUp", 33], pagedown: ["PageDown", "PageDown", 34],
};
for (let i = 1; i <= 12; i++) KEYS[`f${i}`] = [`F${i}`, `F${i}`, 111 + i];
const MODS = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, shift: 8 };

async function pressKey(tabId, combo) {
  const parts = combo.split("+").map((s) => s.trim()).filter(Boolean);
  let modifiers = 0;
  let keyName = parts.pop();
  for (const p of parts) modifiers |= MODS[p.toLowerCase()] || 0;
  let def = KEYS[keyName.toLowerCase()];
  if (!def) {
    if (keyName.length !== 1) throw new Error(`Unknown key: ${keyName}`);
    const ch = keyName;
    const up = ch.toUpperCase();
    const code = /[a-z]/i.test(ch) ? `Key${up}` : /\d/.test(ch) ? `Digit${ch}` : "";
    def = [ch, code, up.charCodeAt(0), modifiers & ~8 ? undefined : ch];
  }
  const [key, code, vk, text] = def;
  const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
  await cdp(tabId, "Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...base, text });
  await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

async function mouse(tabId, type, x, y, extra = {}) {
  await cdp(tabId, "Input.dispatchMouseEvent", { type, x, y, ...extra });
}

const BUTTONS = { left: 1, right: 2, middle: 4 };

// Last screenshot geometry per tab: coordinates from the model are in screenshot-image pixels.
const shotCtx = new Map();

/** Screenshot-image point -> viewport CSS point. Throws (no event sent) when outside the image. */
async function toViewport(tabId, x, y, what) {
  if (typeof x !== "number" || typeof y !== "number" || !isFinite(x) || !isFinite(y)) throw new Error(`${what}: coordinates must be numbers.`);
  let c = shotCtx.get(tabId);
  if (!c) {
    const m = await cdp(tabId, "Runtime.evaluate", { expression: "JSON.stringify([innerWidth, innerHeight])", returnByValue: true });
    const [w, h] = JSON.parse(m.result.value);
    c = { cssWidth: w, cssHeight: h, imgWidth: w, imgHeight: h, scale: 1 };
  }
  if (x < 0 || y < 0 || x >= c.imgWidth || y >= c.imgHeight)
    throw new Error(`${what}: (${x}, ${y}) is outside the screenshot (${c.imgWidth}x${c.imgHeight}). No mouse event was sent. Take a new screenshot or use a ref.`);
  return { x: x / c.scale, y: y / c.scale };
}

// Real-user-like sequence: hover (lets :hover menus/tooltips react), short pause, then press/release
// with the correct `buttons` bitmask (some widgets check it), small gap between press and release.
async function click(tabId, x, y, button = "left", clickCount = 1, modifiers = 0) {
  x = Math.round(x);
  y = Math.round(y);
  await mouse(tabId, "mouseMoved", x, y, { button: "none", buttons: 0, modifiers });
  await sleep(60);
  for (let i = 1; i <= clickCount; i++) {
    await mouse(tabId, "mousePressed", x, y, { button, buttons: BUTTONS[button] ?? 1, clickCount: i, modifiers });
    await sleep(12);
    await mouse(tabId, "mouseReleased", x, y, { button, buttons: 0, clickCount: i, modifiers });
    if (i < clickCount) await sleep(80);
  }
}

/**
 * Run a mouse press at `p` with the pi pill standing aside (Claude in Chrome's
 * hideIndicatorForToolUse/restoreIndicatorAfterToolUse): if the point is under the pill it goes
 * inert for the press, and its Stop ignores a press at this exact point. Always restored.
 */
async function pressing(tabId, p, fn) {
  await ov(tabId, "aside", { x: Math.round(p.x), y: Math.round(p.y) });
  try {
    return await fn();
  } finally {
    ov(tabId, "back");
  }
}

/**
 * Aim at a ref, animate the cursor there, then re-aim right before pressing: if the page moved
 * during the glide (re-render, lazy load, animation), use the fresh point and snap the cursor.
 */
async function aimRef(tabId, ref) {
  const id = parseRef(ref);
  const p = await nodeCenter(tabId, id); // scrolls into view + hit-test
  await ov(tabId, "move", { x: p.x, y: p.y });
  const q = await nodeCenter(tabId, id, { center: false }); // don't scroll again; just re-check
  if (Math.abs(q.x - p.x) >= 1 || Math.abs(q.y - p.y) >= 1) await ov(tabId, "move", { x: q.x, y: q.y, ms: 160 });
  return q;
}

// ---------------------------------------------------------------- accessibility snapshot

const INTERACTIVE = new Set([
  "button", "link", "textbox", "searchbox", "combobox", "listbox", "option", "checkbox", "radio", "switch", "slider",
  "spinbutton", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "treeitem", "textField", "TextField", "PopUpButton",
  "DisclosureTriangle", "gridcell", "columnheader", "rowheader", "ComboBoxGrouping", "ComboBoxMenuButton",
]);
const SKIP = new Set(["none", "generic", "InlineTextBox", "LineBreak", "presentation", "ignored", "LayoutTable", "LayoutTableRow", "LayoutTableCell"]);
const PROPS = ["focused", "checked", "expanded", "disabled", "selected", "required", "pressed", "invalid", "readonly"];

// Elements that act as controls without an ARIA role (div/span with click handlers, tabindex,
// cursor:pointer roots). Marked in the page with a data attribute, then mapped back via DOM ids.
const CLICKABLE_FN = `(() => {
  const out = [];
  const isNative = (e) => e.matches('a[href],button,input,select,textarea,summary,option,[role],[contenteditable=""],[contenteditable=true],label');
  for (const e of document.querySelectorAll('body *')) {
    if (out.length >= 300) break;
    if (isNative(e) || e.closest('pi-overlay')) continue;
    const cs = getComputedStyle(e);
    // pointer cursor: keep the outermost pointer element, unless the pointer parent is a row/cell/large wrapper (then the small inner control is the real target)
    const par = e.parentElement, parPtr = par && getComputedStyle(par).cursor === 'pointer';
    const parBig = par && (par.matches('[role=row],[role=gridcell],[role=cell],tr,td,li,[role=treeitem]') || par.getBoundingClientRect().width > 3 * e.getBoundingClientRect().width);
    const ptr = cs.cursor === 'pointer' && (!parPtr || parBig);
    if (!(ptr || e.hasAttribute('onclick') || (e.hasAttribute('tabindex') && e.tabIndex >= 0))) continue;
    if (e.closest('a[href],button,[role=button],[role=link],[role=option],[role=menuitem],[role=tab],[role=combobox],[role=listbox],[role=checkbox],[role=switch]')) continue;
    // skip containers (focusable grids/wrappers): they hold other controls or are huge
    if (e.querySelector('a[href],button,input,select,textarea,[role=button],[role=link],[role=combobox],[role=row],[role=gridcell]')) continue;
    const r = e.getBoundingClientRect();
    if (r.width < 4 || r.height < 4 || r.width * r.height > 0.25 * innerWidth * innerHeight || cs.visibility === 'hidden' || cs.display === 'none') continue;
    const label = (e.getAttribute('aria-label') || e.getAttribute('title') || e.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
    const cls = [e, ...e.querySelectorAll('*')].slice(0, 4).map(x => typeof x.className === 'string' ? x.className : (x.className && x.className.baseVal) || '').join(' ');
    const hint = cls.trim().split(/\\s+/).filter(c => /toggle|expand|collapse|close|open|menu|btn|button|tree|caret|chevron|arrow|sort|plus|minus|edit|delete|trash|eye|search|filter|more|dots|ellipsis/i.test(c)).slice(0, 2).join(' ');
    const meaningful = label && label.replace(/[\\s\\u2014\\u2013\\-\\u00b7.]/g, '').length >= 1;
    // Skip pointer-cursor noise: unlabeled spans/svgs inside cells. Keep explicit handlers/tabindex.
    if (!meaningful && !hint && !e.hasAttribute('onclick') && !e.hasAttribute('tabindex')) continue;
    out.push(e);
    e.__piHint = (meaningful ? label : '') || hint || e.tagName.toLowerCase();
  }
  return out;
})()`;

async function clickables(tabId) {
  try {
    const r = await cdp(tabId, "Runtime.evaluate", { expression: CLICKABLE_FN, returnByValue: false });
    if (!r.result?.objectId) return new Map();
    const { result } = await cdp(tabId, "Runtime.getProperties", { objectId: r.result.objectId, ownProperties: true });
    const map = new Map();
    for (const p of result) {
      if (!/^\d+$/.test(p.name) || !p.value?.objectId) continue;
      const [{ node }, hint] = await Promise.all([
        cdp(tabId, "DOM.describeNode", { objectId: p.value.objectId }),
        cdp(tabId, "Runtime.callFunctionOn", { objectId: p.value.objectId, functionDeclaration: "function(){return this.__piHint}", returnByValue: true }),
      ]);
      map.set(node.backendNodeId, hint.result.value);
    }
    await cdp(tabId, "Runtime.releaseObject", { objectId: r.result.objectId }).catch(() => {});
    return map;
  } catch {
    return new Map();
  }
}

async function snapshot(tabId, { filter = "all" } = {}) {
  await cdp(tabId, "DOM.getDocument", { depth: 0 }).catch(() => {});
  const [{ nodes }, extra] = await Promise.all([cdp(tabId, "Accessibility.getFullAXTree"), clickables(tabId)]);
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const root = nodes.find((n) => !n.parentId) || nodes[0];
  const out = [];
  const visit = (n, depth) => {
    if (!n) return;
    const role = n.role?.value || "";
    const name = (n.name?.value || "").replace(/\s+/g, " ").trim();
    const clickHint = n.backendDOMNodeId != null ? extra.get(n.backendDOMNodeId) : undefined;
    if (clickHint !== undefined && !INTERACTIVE.has(role)) {
      // role-less clickable: always show it, labelled by its text/title/class hint
      out.push(`${"  ".repeat(depth)}clickable "${clickHint}" [ref=e${n.backendDOMNodeId}]`);
      extra.delete(n.backendDOMNodeId);
      for (const c of n.childIds || []) visit(byId.get(c), depth + 1);
      return;
    }
    const interactive = INTERACTIVE.has(role);
    let show = !n.ignored && !SKIP.has(role);
    if (role === "StaticText") show = filter === "all" && !!name;
    if (filter === "interactive") show = show && (interactive || role === "heading" || role === "RootWebArea");
    if (show && !interactive && !name && !["RootWebArea", "list", "table", "row", "form", "dialog", "navigation", "main"].includes(role)) show = false;
    if (show) {
      let line = `${"  ".repeat(depth)}${role === "StaticText" ? "text" : role}`;
      if (name) line += ` "${name.length > 200 ? name.slice(0, 200) + "…" : name}"`;
      if (n.backendDOMNodeId && role !== "StaticText" && role !== "RootWebArea") line += ` [ref=e${n.backendDOMNodeId}]`;
      const v = n.value?.value;
      if (v !== undefined && v !== "" && v !== name) line += ` value="${String(v).slice(0, 200)}"`;
      for (const p of n.properties || []) {
        if (PROPS.includes(p.name) && ![false, "false", undefined].includes(p.value?.value)) {
          line += p.value.value === true ? ` ${p.name}` : ` ${p.name}=${p.value.value}`;
        }
        if (p.name === "level") line += ` level=${p.value.value}`;
      }
      out.push(line);
    }
    for (const c of n.childIds || []) visit(byId.get(c), show ? depth + 1 : depth);
  };
  visit(root, 0);
  return out;
}

// ---------------------------------------------------------------- handlers

const HANDLERS = {
  async tabs_list() {
    const tabs = await chrome.tabs.query({});
    return tabs.map(tabInfo);
  },
  async tab_info({ tabId }) {
    return tabInfo(await chrome.tabs.get(tabId));
  },
  async tab_create({ url }) {
    const t = await chrome.tabs.create({ url: url || "about:blank", active: true });
    await addToPiGroup(t.id);
    workingTabs.add(t.id);
    saveWorking();
    armIdle();
    return tabInfo(url ? await waitForLoad(t.id) : t);
  },
  async tab_select({ tabId }) {
    const t = await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(t.windowId, { focused: true });
    return tabInfo(t);
  },
  async tab_close({ tabId }) {
    await chrome.tabs.remove(tabId);
    return { closed: tabId };
  },
  async navigate({ tabId, url }) {
    if (url === "back") await chrome.tabs.goBack(tabId);
    else if (url === "forward") await chrome.tabs.goForward(tabId);
    else if (url === "reload") await chrome.tabs.reload(tabId);
    else await chrome.tabs.update(tabId, { url });
    return tabInfo(await waitForLoad(tabId));
  },
  async read_page({ tabId, filter }) {
    await settle(tabId, 100, 1000);
    const t = await chrome.tabs.get(tabId);
    const lines = await snapshot(tabId, { filter });
    return { tab: tabInfo(t), lines };
  },
  async page_text({ tabId }) {
    const r = await cdp(tabId, "Runtime.evaluate", {
      expression: `(() => { const el = document.querySelector('main, article, [role=main]') || document.body; return { title: document.title, url: location.href, text: el ? el.innerText : '' }; })()`,
      returnByValue: true,
    });
    return r.result.value;
  },
  async screenshot({ tabId }) {
    const t = await chrome.tabs.get(tabId);
    if (!t.active) {
      await chrome.tabs.update(tabId, { active: true });
      await sleep(300);
    }
    const m = await cdp(tabId, "Runtime.evaluate", { expression: "JSON.stringify([innerWidth, innerHeight, devicePixelRatio])", returnByValue: true });
    const [w, h, dpr] = JSON.parse(m.result.value);
    // Target image: CSS-pixel scale, capped at 1568px on the long side (model image limits).
    // Image pixel (x,y) == CSS (x/s, y/s); scale is reported so clicks can be mapped back.
    const s = Math.min(1, 1568 / Math.max(w, h));
    const imgWidth = Math.round(w * s), imgHeight = Math.round(h * s);
    // Capture the viewport as-is (no clip/scale): a scaled clip makes Chrome re-layout the page at
    // another size for the capture, which can leave the real window rendered at the wrong scale.
    // Downscale afterwards, off the page, instead.
    await ov(tabId, "visible", { on: false }); // model sees the page, not our overlay
    const { data: raw } = await cdp(tabId, "Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: false,
    }).finally(() => ov(tabId, "visible", { on: true }));
    const data = await downscaleJpeg(raw, imgWidth, imgHeight, 0.7);
    const ctx = { cssWidth: w, cssHeight: h, imgWidth, imgHeight, scale: s, dpr };
    shotCtx.set(tabId, ctx);
    return { data, mimeType: "image/jpeg", ...ctx };
  },
  async click({ tabId, ref, x, y, button = "left", clickCount = 1, modifiers = 0 }) {
    let p;
    if (ref != null) p = await aimRef(tabId, ref);
    else {
      p = await toViewport(tabId, x, y, "click");
      await ov(tabId, "move", p);
    }
    const target = await describeAt(tabId, p.x, p.y); // what the press will land on (before the page reacts)
    ov(tabId, "click", { x: p.x, y: p.y, count: clickCount, button });
    await pressing(tabId, p, () => click(tabId, p.x, p.y, button, clickCount, modifiers));
    await settle(tabId);
    return { clicked: p, target, tab: tabInfo(await chrome.tabs.get(tabId)) };
  },
  async hover({ tabId, ref, x, y }) {
    let p;
    if (ref != null) p = await aimRef(tabId, ref);
    else {
      p = await toViewport(tabId, x, y, "hover");
      await ov(tabId, "move", p);
    }
    await mouse(tabId, "mouseMoved", Math.round(p.x), Math.round(p.y), { button: "none", buttons: 0 });
    await settle(tabId);
    return { hovered: p, target: await describeAt(tabId, p.x, p.y) };
  },
  async drag({ tabId, from, to }) {
    const a = from.ref != null ? await nodeCenter(tabId, parseRef(from.ref)) : await toViewport(tabId, from.x, from.y, "drag start");
    const b = to.ref != null ? await nodeCenter(tabId, parseRef(to.ref)) : await toViewport(tabId, to.x, to.y, "drag end");
    await ov(tabId, "move", { x: a.x, y: a.y });
    ov(tabId, "click", { x: a.x, y: a.y });
    await pressing(tabId, a, async () => {
      await mouse(tabId, "mouseMoved", a.x, a.y);
      await mouse(tabId, "mousePressed", a.x, a.y, { button: "left", clickCount: 1 });
      ov(tabId, "move", { x: b.x, y: b.y, ms: 500 });
      for (let i = 1; i <= 10; i++) {
        await mouse(tabId, "mouseMoved", a.x + ((b.x - a.x) * i) / 10, a.y + ((b.y - a.y) * i) / 10, { button: "left" });
        await sleep(50);
      }
      await mouse(tabId, "mouseReleased", b.x, b.y, { button: "left", clickCount: 1 });
    });
    return { from: a, to: b };
  },
  async type({ tabId, ref, text }) {
    if (ref != null) {
      const id = parseRef(ref);
      const p = await nodeCenter(tabId, id).catch(() => null);
      if (p) await ov(tabId, "move", { x: p.x, y: p.y });
      await cdp(tabId, "DOM.focus", { backendNodeId: id });
    }
    ov(tabId, "tag", { text: text.length > 24 ? `⌨ ${text.slice(0, 22)}…` : `⌨ ${text}` });
    await cdp(tabId, "Input.insertText", { text });
    await settle(tabId);
    return { typed: text.length };
  },
  async key({ tabId, keys, repeat = 1 }) {
    ov(tabId, "tag", { text: `⌨ ${keys}${repeat > 1 ? ` ×${repeat}` : ""}` });
    for (let i = 0; i < repeat; i++) for (const k of String(keys).split(/\s+/).filter(Boolean)) await pressKey(tabId, k);
    await settle(tabId);
    return { pressed: keys };
  },
  async scroll({ tabId, ref, x, y, direction = "down", amount = 3 }) {
    if (ref != null) {
      await cdp(tabId, "DOM.scrollIntoViewIfNeeded", { backendNodeId: parseRef(ref) });
      await settle(tabId);
      return { scrolledTo: ref };
    }
    ov(tabId, "tag", { text: { up: "↑", down: "↓", left: "←", right: "→" }[direction] + " scroll" });
    if (x == null) {
      const m = await cdp(tabId, "Runtime.evaluate", { expression: "JSON.stringify([innerWidth/2, innerHeight/2])", returnByValue: true });
      [x, y] = JSON.parse(m.result.value);
    } else ({ x, y } = await toViewport(tabId, x, y, "scroll"));
    const d = 100 * amount;
    const deltaX = direction === "left" ? -d : direction === "right" ? d : 0;
    const deltaY = direction === "up" ? -d : direction === "down" ? d : 0;
    await mouse(tabId, "mouseWheel", x, y, { deltaX, deltaY });
    await settle(tabId);
    return { scrolled: { direction, amount } };
  },
  async form_input({ tabId, ref, value }) {
    const pt = await nodeCenter(tabId, parseRef(ref)).catch(() => null);
    if (pt) {
      await ov(tabId, "move", { x: pt.x, y: pt.y });
      ov(tabId, "click", { x: pt.x, y: pt.y });
    }
    const { object } = await cdp(tabId, "DOM.resolveNode", { backendNodeId: parseRef(ref) });
    const r = await cdp(tabId, "Runtime.callFunctionOn", {
      objectId: object.objectId,
      arguments: [{ value }],
      returnByValue: true,
      functionDeclaration: `function (v) {
        const el = this;
        const fire = () => { el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
        if (el instanceof HTMLSelectElement) {
          const opt = [...el.options].find(o => o.value === String(v) || o.text.trim() === String(v));
          if (!opt) return { ok: false, error: 'No option ' + v + '. Options: ' + [...el.options].map(o => o.text.trim()).join(' | ') };
          el.value = opt.value; fire(); return { ok: true, value: opt.text.trim() };
        }
        if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
          el.checked = v === true || v === 'true' || v === 'on' || v === 1; fire(); return { ok: true, checked: el.checked };
        }
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
          const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, String(v)); fire(); return { ok: true, value: el.value };
        }
        if (el.isContentEditable) { el.focus(); el.textContent = String(v); fire(); return { ok: true }; }
        return { ok: false, error: 'Element is not a form field: ' + el.tagName };
      }`,
    });
    const v = r.result.value;
    if (!v?.ok) throw new Error(v?.error || "form_input failed");
    return v;
  },
  async javascript({ tabId, code }) {
    const r = await cdp(tabId, "Runtime.evaluate", { expression: code, awaitPromise: true, returnByValue: true, userGesture: true, replMode: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    const v = r.result;
    return { type: v.type, value: v.value !== undefined ? v.value : v.unserializableValue ?? v.description };
  },
  async console_read({ tabId, clear }) {
    await ensureAttached(tabId);
    const logs = consoleLogs.get(tabId) || [];
    const copy = [...logs];
    if (clear) logs.length = 0;
    return copy;
  },
  async network_read({ tabId, clear }) {
    await ensureAttached(tabId);
    const m = netLogs.get(tabId) || new Map();
    const copy = [...m.values()];
    if (clear) m.clear();
    return copy;
  },
  async network_body({ tabId, requestId }) {
    return cdp(tabId, "Network.getResponseBody", { requestId });
  },
  async resize({ tabId, width, height }) {
    const t = await chrome.tabs.get(tabId);
    await chrome.windows.update(t.windowId, { width, height, state: "normal" });
    return { width, height };
  },
  // Low-cost frame for GIF recording. Skips background tabs (CDP screenshots of hidden tabs can hang).
  async frame({ tabId }) {
    const t = await chrome.tabs.get(tabId);
    if (!t.active) return null;
    const m = await cdp(tabId, "Runtime.evaluate", { expression: "devicePixelRatio", returnByValue: true });
    const { data } = await cdp(tabId, "Page.captureScreenshot", { format: "jpeg", quality: 60 });
    return { data, dpr: m.result.value, url: t.url };
  },
  async dev_stop() { // dev harness: same as pressing the pill's Stop
    userStop();
    return { stopped: true };
  },
  async resume() {
    stopped = false;
    await chrome.storage.session.set({ stopped: false });
    return { resumed: true };
  },
  // Scoping: pi acts only on tabs in the "pi" group. Adopting a tab moves it into the group;
  // dragging a tab out of the group revokes pi's access to it.
  async adopt({ tabId }) {
    await addToPiGroup(tabId);
    return tabInfo(await chrome.tabs.get(tabId));
  },
  async in_pi_group({ tabId }) {
    const t = await chrome.tabs.get(tabId);
    if (t.groupId === -1) return false;
    const g = await chrome.tabGroups.get(t.groupId).catch(() => null);
    return g?.title === "pi";
  },
  async dialog_state({ tabId }) {
    return dialogs.get(tabId) || null;
  },
  async dialog({ tabId, accept, promptText }) {
    const d = dialogs.get(tabId);
    if (!d) throw new Error("No JavaScript dialog is open in this tab.");
    await chrome.debugger.sendCommand({ tabId }, "Page.handleJavaScriptDialog", { accept: !!accept, ...(promptText != null ? { promptText } : {}) });
    dialogs.delete(tabId);
    await sleep(150);
    if (d.type === "beforeunload" && accept) await waitForLoad(tabId);
    return { handled: d, accepted: !!accept, tab: tabInfo(await chrome.tabs.get(tabId)) };
  },
  async overlay_state({ tabId }) {
    return { state: await ov(tabId, "state"), tracked: [...workingTabs] };
  },
  async overlay_debug({ tabId }) {
    lastOverlayError = undefined;
    const r = await ov(tabId, "show", { label: "debug" });
    return { result: r, error: lastOverlayError };
  },
  async overlay_idle() {
    clearTimeout(idleTimer);
    workingTabs.clear();
    saveWorking();
    // Hide everywhere, not just tracked tabs: covers orphans and tabs tracked by a previous worker.
    const tabs = (await chrome.tabs.query({})).filter((t) => /^https?:/.test(t.url || ""));
    await Promise.all(tabs.map((t) => ov(t.id, "hide")));
    return { hidden: tabs.length };
  },
  async reload_extension() {
    setTimeout(() => chrome.runtime.reload(), 100);
    return { reloading: true };
  },
  async upload({ tabId, ref, files }) {
    await cdp(tabId, "DOM.setFileInputFiles", { files, backendNodeId: parseRef(ref) });
    return { uploaded: files };
  },
};
