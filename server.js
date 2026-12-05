const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");
const luamin = require("luamin");

const DATA = process.env.DATA_DIR || "/data/pastes";
const MAX = 512 * 1024;
const IMG = "https://i.ibb.co/4RB7qMyG/IMG-abce0c50-ee35-4bc0-894f-a6e28e881068.jpg";
const DISCORD = "https://discord.gg/TZn6BdUgj";
fs.mkdirSync(DATA, { recursive: true });

const app = express();
app.set("trust proxy", true);
app.use(express.json({ limit: "2mb" }));
app.use((req, res, next) => { console.log(req.method, req.url); next(); });
app.use(express.static("public", {
  setHeaders: (res, p) => {
    if (p.endsWith(".html")) res.setHeader("Cache-Control", "no-cache");
    else res.setHeader("Cache-Control", "public, max-age=604800");
  },
}));

const baseUrl = (req) => `https://${req.get("host")}`;
console.log("[destroya] arrancando, data =", DATA);

function pack(src) {
  const hex = Buffer.from(src, "utf8").toString("hex");
  const parts = hex.match(/.{1,20000}/g) || [];
  return (
    "-- empaquetado\nlocal t={" + parts.map((p) => `"${p}"`).join(",") + "}\n" +
    'loadstring((table.concat(t):gsub("%x%x",function(c)return string.char(tonumber(c,16))end)))()\n'
  );
}
function ofuscar(src) {
  try { return pack(luamin.minify(src)); }
  catch { return pack(src); }
}

function pageProteccion(req, id) {
  const url = `${baseUrl(req)}/r/${id}`;
  return `<!doctype html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Script protegido</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;background:#04070d;color:#e8f2ff;
    font:16px/1.6 ui-sans-serif,system-ui,sans-serif;display:grid;place-items:center;padding:22px;overflow-x:hidden}
  .bg{position:fixed;inset:-6%;z-index:-2;
    background:url("${IMG}") center/cover no-repeat;
    animation:pan 22s ease-in-out infinite alternate}
  .veil{position:fixed;inset:0;z-index:-1;
    background:radial-gradient(120% 70% at 50% 20%,rgba(60,140,220,.22),transparent 60%),
    linear-gradient(180deg,rgba(3,7,14,.55),rgba(3,6,12,.9) 70%,#03060c)}
  @keyframes pan{from{transform:scale(1) translate(0,0)}to{transform:scale(1.14) translate(-2%,-2%)}}
  @keyframes float{from{transform:translateY(0)}to{transform:translateY(-9px)}}
  @keyframes glow{0%,100%{box-shadow:0 0 0 rgba(99,210,255,0)}50%{box-shadow:0 0 46px rgba(99,210,255,.35)}}
  .card{max-width:430px;width:100%;text-align:center;padding:20px;border-radius:20px;
    background:linear-gradient(180deg,rgba(9,18,32,.72),rgba(5,11,20,.9));
    border:1px solid rgba(120,190,255,.22);backdrop-filter:blur(18px);
    box-shadow:0 30px 80px -30px #000;animation:glow 6s ease-in-out infinite}
  .art{width:100%;border-radius:14px;display:block;margin-bottom:16px;
    animation:float 5s ease-in-out infinite alternate;border:1px solid rgba(120,190,255,.22)}
  h1{font-size:17px;margin:0 0 8px;letter-spacing:.06em}
  p{font-size:13px;color:#a9c1dc;margin:0 0 14px}
  code{display:block;font:11.5px/1.5 ui-monospace,monospace;color:#9fe0ff;background:rgba(2,6,12,.7);
    border:1px solid rgba(120,190,255,.2);border-radius:10px;padding:10px;word-break:break-all;margin-bottom:12px}
  button{font:inherit;font-weight:600;font-size:14px;border:0;border-radius:12px;padding:13px 18px;
    width:100%;cursor:pointer;color:#031018;background:linear-gradient(135deg,#63d2ff,#8ee0ff);
    box-shadow:0 14px 30px -14px rgba(99,210,255,.9);margin-bottom:8px}
  .ghost{background:rgba(255,255,255,.07);color:#cfe6ff;border:1px solid rgba(120,190,255,.24);
    box-shadow:none;font-size:12.5px;padding:11px}
  .tag{font-size:10px;letter-spacing:.34em;text-transform:uppercase;color:#63d2ff;margin-bottom:10px}
  a{text-decoration:none}
</style></head><body>
<div class="bg"></div><div class="veil"></div>
<main class="card">
  <img class="art" src="${IMG}" alt="Destroya">
  <div class="tag">Enlace protegido</div>
  <h1>Esto no es una imagen cualquiera</h1>
  <p>El código no se muestra aquí. Copia el cargador y pégalo en <b>Delta</b>:</p>
  <code id="ld">loadstring(game:HttpGet("${url}"))()</code>
  <button id="cp">Copiar cargador</button>
  <a href="${DISCORD}" target="_blank" rel="noopener"><button class="ghost">Entrar al Discord</button></a>
</main>
<script>
document.getElementById("cp").onclick = async () => {
  await navigator.clipboard.writeText(document.getElementById("ld").textContent);
  document.getElementById("cp").textContent = "Copiado";
};
</script></body></html>`;
}

let crcTable = null;
function crc32(buf) {
  if (!crcTable) {
    crcTable = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c;
    }
  }
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const t = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
}
function noisePng(w, h) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  let o = 0;
  for (let y = 0; y < h; y++) {
    raw[o++] = 0;
    for (let x = 0; x < w; x++) {
      const v = 14 + Math.random() * 40;
      raw[o++] = v; raw[o++] = v + 8; raw[o++] = v + 30;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const hits = new Map();
function limited(ip, max = 20) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < 60000);
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > max;
}

const meta = (f) => path.join(DATA, f + ".json");

app.post("/api/create", (req, res) => {
  if (limited(req.ip)) return res.status(429).json({ error: "Espera un momento" });

  const code = typeof req.body.code === "string" ? req.body.code : "";
  if (!code.trim()) return res.status(400).json({ error: "No hay código" });
  if (Buffer.byteLength(code) > MAX) return res.status(413).json({ error: "Máximo 512 KB" });

  const obf = req.body.obf !== false;
  const final = obf ? ofuscar(code) : code;
  const id = crypto.randomBytes(5).toString("hex");

  fs.writeFileSync(path.join(DATA, id + ".lua"), final);
  fs.writeFileSync(meta(id), JSON.stringify({
    id,
    name: String(req.body.name || "pegado.txt").slice(0, 80),
    size: Buffer.byteLength(final),
    obf,
    created: Date.now(),
  }));

  console.log("[destroya] creado", id, Buffer.byteLength(final), "bytes");
  res.json({ url: `${baseUrl(req)}/r/${id}`, raw: `${baseUrl(req)}/o/${id}`, id });
});

app.get("/r/:id", (req, res) => {
  const id = req.params.id.replace(/[^a-z0-9]/g, "");
  const file = path.join(DATA, id + ".lua");
  if (!fs.existsSync(file)) return res.status(404).type("text").send("404");

  const ua = (req.headers["user-agent"] || "").toLowerCase();
  const accept = (req.headers.accept || "").toLowerCase();

  let score = 0;
  if (accept.includes("text/html")) score += 1;
  if (req.headers["sec-fetch-dest"] === "document") score += 2;
  if (req.headers["sec-fetch-mode"] === "navigate") score += 2;
  if (/mozilla|chrome|safari|firefox|edg\//.test(ua)) score += 1;
  if (/roblox|delta|krnl|fluxus|hydrogen|codex|argon|trigon|wave|synapse|wininet|okhttp|dalvik|httpclient/.test(ua)) score -= 2;

  const wantPage = req.query.img ? true : score >= 3;
  res.set("Vary", "Accept, User-Agent");

  if (wantPage) {
    res.set("Cache-Control", "public, max-age=60");
    return res.type("html").send(pageProteccion(req, id));
  }

  const body = fs.readFileSync(file);
  res.set({
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
});

app.get("/o/:id", (req, res) => {
  const id = req.params.id.replace(/[^a-z0-9]/g, "");
  const file = path.join(DATA, id + ".lua");
  if (!fs.existsSync(file)) return res.status(404).type("text").send("404");
  const body = fs.readFileSync(file);
  res.set({
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
  });
  res.end(body);
});

app.get("/admin", (req, res) => res.sendFile(path.join(__dirname, "public/admin.html")));

app.get("/api/stats", (req, res) => {
  const n = fs.readdirSync(DATA).filter((f) => f.endsWith(".lua")).length;
  res.json({ total: n });
});

app.get("/api/list", (req, res) => {
  const items = fs.readdirSync(DATA)
    .filter((f) => f.endsWith(".json"))
    .map((f) => { try { return JSON.parse(fs.readFileSync(path.join(DATA, f), "utf8")); } catch { return null; } })
    .filter(Boolean)
    .sort((a, b) => b.created - a.created);
  res.json({ items });
});

app.delete("/api/paste/:id", (req, res) => {
  const id = req.params.id.replace(/[^a-z0-9]/g, "");
  for (const ext of [".lua", ".json"]) {
    const p = path.join(DATA, id + ext);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }
  res.json({ ok: true });
});

app.post("/api/wipe", (req, res) => {
  for (const f of fs.readdirSync(DATA)) fs.unlinkSync(path.join(DATA, f));
  res.json({ ok: true });
});

app.listen(process.env.PORT ?? 8080, "0.0.0.0", () => {
  console.log("[destroya] escuchando en", process.env.PORT ?? 8080);
});