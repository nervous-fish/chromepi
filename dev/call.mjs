// Dev harness: node dev/call.mjs '<json array of [method, params]>'  — talks to the extension directly.
import { WebSocketServer } from "ws";
const steps = JSON.parse(process.argv[2]);
const port = Number(process.env.PORT || 47619);
const s = new WebSocketServer({ host: "127.0.0.1", port });
const timer = setTimeout(() => { console.error("no extension connection"); process.exit(1); }, 45000);
s.on("connection", (ws) => {
  ws.on("message", async (raw) => {
    const m = JSON.parse(String(raw));
    if (m.type !== "hello") return;
    clearTimeout(timer);
    for (const [method, params] of steps) {
      const id = String(Math.random());
      const res = await new Promise((r) => {
        const h = (d) => { const x = JSON.parse(String(d)); if (x.id === id) { ws.off("message", h); r(x); } };
        ws.on("message", h);
        ws.send(JSON.stringify({ id, method, params }));
      });
      if (res.result?.data && process.env.SAVE) { const f = `${process.env.SAVE}${++globalThis.n || (globalThis.n = 1)}.jpg`; (await import("node:fs")).writeFileSync(f, Buffer.from(res.result.data, "base64")); res.result.data = f; }
      const out = res.error ? `ERROR ${res.error}` : JSON.stringify(res.result, null, 1);
      console.log(`== ${method}\n${out.length > 6000 ? out.slice(0, 6000) + "…" : out}`);
    }
    process.exit(0);
  });
});
