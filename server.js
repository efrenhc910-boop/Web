'use strict';
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 8080;
const KEY = process.env.PANEL_KEY || 'DestroyaKey';
const GK = process.env.GK || '';
const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const DATA = path.join(ROOT, 'data');
const SITE = path.join(DATA, 'site');
const PASTES = path.join(DATA, 'pastes');
const BACKUPS = path.join(DATA, 'backups');
const DISCORD = 'https://discord.gg/TZn6BdUgj';
const MAX_BYTES = 512 * 1024;
const TOTAL_CAP = 200 * 1024 * 1024;
const MAX_COUNT = 600;

/* ---------- carpetas persistentes ---------- */
function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else if (!fs.existsSync(d)) fs.copyFileSync(s, d);
  }
}
fs.mkdirSync(PASTES, { recursive: true });
fs.mkdirSync(BACKUPS, { recursive: true });
try { if (fs.existsSync(PUBLIC)) copyDir(PUBLIC, SITE); } catch (e) {}

let usedBytes = 0, usedCount = 0;
function recount() {
  usedBytes = 0; usedCount = 0;
  for (const f of fs.readdirSync(PASTES)) {
    if (!f.endsWith('.lua')) continue;
    try {
      usedBytes += fs.statSync(path.join(PASTES, f)).size;
      usedCount++;
    } catch (e) {}
  }
}
recount();

/* ---------- app ---------- */
const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '4mb' }));
app.disable('x-powered-by');
const baseUrl = (req) => 'https://' + req.get('host');
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const auth = (req, res, next) => (req.get('x-key') === KEY ? next() : res.status(401).json({ error: 'clave' }));

const hits = new Map();
function limit(max, ms) {
  return (req, res, next) => {
    const now = Date.now();
    const arr = (hits.get(req.ip) || []).filter((t) => now - t < ms);
    if (arr.length >= max) return res.status(429).json({ error: 'demasiadas peticiones' });
    arr.push(now);
    hits.set(req.ip, arr);
    next();
  };
}
const FAVICON = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

/* ---------- ofuscador ---------- */
let luamin = null;
try { luamin = require('luamin'); } catch (e) {}
function pack(src) {
  let min = src;
  try { if (luamin) min = luamin.minify(src); } catch (e) {}
  const hex = Buffer.from(min, 'utf8').toString('hex');
  return 'local h="' + hex + '"local b={}for i=1,#h,2 do b[#b+1]=string.char(tonumber(h:sub(i,i+1),16))end local f,e=loadstring(table.concat(b))if not f then error(e)end return f()';
}

/* ---------- lexer ---------- */
function stripLua(s) {
  let out = '', i = 0;
  const n = s.length;
  while (i < n) {
    const c = s[i];
    if (c === '-' && s[i + 1] === '-') {
      const m = /^--\[(=*)\[/.exec(s.slice(i));
      if (m) {
        const cl = ']' + m[1] + ']';
        const e = s.indexOf(cl, i + m[0].length);
        i = e < 0 ? n : e + cl.length;
        continue;
      }
      const j = s.indexOf('\n', i);
      i = j < 0 ? n : j;
      continue;
    }
    if (c === '[') {
      const m = /^\[(=*)\[/.exec(s.slice(i));
      if (m) {
        const cl = ']' + m[1] + ']';
        const e = s.indexOf(cl, i + m[0].length);
        out += ' ';
        i = e < 0 ? n : e + cl.length;
        continue;
      }
    }
    if (c === '"' || c === "'") {
      const q = c;
      i++;
      while (i < n) {
        if (s[i] === '\\') { i += 2; continue; }
        if (s[i] === q) { i++; break; }
        if (s[i] === '\n') break;
        i++;
      }
      out += ' ';
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function balance(src) {
  const clean = stripLua(src);
  const re = /\b(function|if|elseif|for|while|repeat|do|end|until)\b/g;
  const stack = [], extra = [];
  let pending = false, line = 1, pos = 0, m;
  const adv = (idx) => {
    for (let i = pos; i < idx; i++) if (clean[i] === '\n') line++;
    pos = idx;
  };
  while ((m = re.exec(clean)) !== null) {
    adv(m.index);
    const w = m[1];
    if (w === 'for' || w === 'while') { stack.push(line); pending = true; }
    else if (w === 'do') { if (pending) pending = false; else stack.push(line); }
    else if (w === 'function' || w === 'if' || w === 'repeat') stack.push(line);
    else if (w === 'elseif') { /* no abre bloque */ }
    else if (stack.length) stack.pop();
    else extra.push(line);
  }
  return { unclosed: stack, extra };
}

/* ---------- reglas ---------- */
const RULES = [
  { id: 'nil', sev: 'GRAVE', re: /\bLocalPlayer\.Character\b(?!.*\bif\b)/, t: 'Character sin comprobar nil', f: 'Usa CharacterAdded o un if previo.' },
  { id: 'freeze', sev: 'GRAVE', re: /\bwhile\s+true\s+do/, look: /task\.wait|:Wait\(|RunService/, t: '`while true do` sin yield', f: 'Añade task.wait() dentro.' },
  { id: 'reqasset', sev: 'ALTO', re: /require\s*\(\s*\d{5,}\s*\)/, t: 'require de asset sin pcall', f: 'Envuelve en pcall.' },
  { id: 'reqparent', sev: 'ALTO', re: /require\s*\(\s*script\.Parent/, t: 'require sobre script.Parent', f: 'Usa WaitForChild + pcall.' },
  { id: 'wfc', sev: 'ALTO', re: /:WaitForChild\s*\([^)]*\)/, t: 'WaitForChild sin timeout', f: 'Añade el segundo argumento.' },
  { id: 'svc', sev: 'ALTO', re: /:GetService\s*\(\s*["']{0,1}[a-z]/, t: 'GetService con nombre dudoso', f: 'Debe coincidir exacto con la clase.' },
  { id: 'pivot', sev: 'MEDIO', re: /SetPrimaryPartCFrame/, t: 'SetPrimaryPartCFrame recalcula el modelo', f: 'Usa PivotTo.' },
  { id: 'wait', sev: 'MEDIO', re: /(?<![\w.:])wait\s*\(/, t: 'wait() obsoleto', f: 'Cambia a task.wait().' },
  { id: 'delay', sev: 'MEDIO', re: /(?<![\w.:])delay\s*\(/, t: 'delay() obsoleto', f: 'Cambia a task.delay().' },
  { id: 'spawn', sev: 'MEDIO', re: /(?<![\w.:])spawn\s*\(/, t: 'spawn() obsoleto', f: 'Cambia a task.spawn().' },
  { id: 'conn', sev: 'MEDIO', re: /:Connect\s*\(/, look: /Disconnect|local\s+\w+\s*=\s*[\w.]+:Connect/, t: 'Conexión sin guardar referencia', f: 'Guarda local c = x:Connect(...) y usa Disconnect.' },
  { id: 'gwc', sev: 'BAJO', re: /game\.Workspace/, t: 'game.Workspace redundante', f: 'Usa workspace.' },
  { id: 'g', sev: 'BAJO', re: /\b_G\./, t: 'Contaminas _G', f: 'Usa tabla local.' }
];

const PERF = [
  { id: 'hb', impact: 3, re: /RenderStepped:Connect|Heartbeat:Connect|Stepped:Connect/, look: /Instance\.new|GetChildren|GetDescendants|TweenService/, t: 'Trabajo pesado por frame (60/s)' },
  { id: 'new', impact: 3, re: /Instance\.new/, look: /for\s|while\s/, t: 'Instance.new dentro de bucle' },
  { id: 'connl', impact: 3, re: /:Connect\s*\(/, look: /for\s|while\s/, t: 'Conexiones dentro de bucle' },
  { id: 'desc', impact: 2, re: /GetDescendants\s*\(\s*\)/, look: /for\s|while\s/, t: 'GetDescendants dentro de bucle' },
  { id: 'tween', impact: 2, re: /TweenService:Create/, look: /RenderStepped|Heartbeat/, t: 'Tween creado cada frame' },
  { id: 'nested', impact: 2, re: /^\s*(for|while)\b/, nested: true, t: 'Bucle anidado (coste cuadrático)' }
];

const PURPOSES = [
  { id: 'skin', name: 'cambio de skins', w: [[/Shirt|Pants/, 3], [/HumanoidDescription/, 2]],
    need: [[/Shirt|Pants|HumanoidDescription/, 'GRAVE', 'no asigna ropa al Humanoid'], [/Humanoid/, 'ALTO', 'no obtiene el Humanoid'], [/CharacterAdded|Humanoid/, 'ALTO', 'no espera a que cargue el personaje']] },
  { id: 'aimbot', name: 'aimbot', w: [[/ScreenPointToRay/, 3], [/Camera\.CFrame|CFrame\.lookAt/, 3]],
    need: [[/Camera\.CFrame|CFrame\.lookAt/, 'GRAVE', 'nunca mueve la cámara'], [/ScreenPointToRay|Mouse\.Hit/, 'ALTO', 'no calcula hacia dónde mira'], [/RenderStepped|Heartbeat/, 'ALTO', 'no corre en bucle']] },
  { id: 'esp', name: 'ESP', w: [[/Drawing\.new/, 3], [/BillboardGui/, 3], [/Highlight/, 2]],
    need: [[/Drawing\.new|BillboardGui|Highlight/, 'GRAVE', 'no crea ningún marcador'], [/PlayerAdded|GetPlayers|CharacterAdded/, 'ALTO', 'no recorre jugadores'], [/Destroy\s*\(/, 'MEDIO', 'no limpia los marcadores']] },
  { id: 'farm', name: 'auto farm', w: [[/:FireServer/, 3], [/:Activate/, 3]],
    need: [[/:FireServer|:Activate/, 'GRAVE', 'no dispara ningún remoto'], [/task\.wait|wait\s*\(/, 'GRAVE', 'el bucle no tiene yield'], [/Character|Humanoid/, 'ALTO', 'no comprueba el personaje']] },
  { id: 'gui', name: 'panel', w: [[/ScreenGui/, 3], [/TextButton|TextLabel|Frame/, 2]],
    need: [[/ScreenGui/, 'GRAVE', 'no monta un ScreenGui'], [/TextButton|TextLabel/, 'ALTO', 'no crea controles'], [/Destroy\s*\(/, 'MEDIO', 'no destruye la interfaz']] }
];

const WEIGHT = { GRAVE: 22, ALTO: 10, MEDIO: 4, BAJO: 1 };
const ORDER = { GRAVE: 0, ALTO: 1, MEDIO: 2, BAJO: 3 };
function staticAnalyze(code) {
  const lines = code.split('\n');
  const groups = new Map(), perf = new Map();
  const add = (sev, id, title, why, fix, line) => {
    if (!groups.has(id)) groups.set(id, { id, severity: sev, title, why, fix, count: 0, lines: [] });
    const g = groups.get(id);
    g.count++;
    if (g.lines.length < 5 && !g.lines.includes(line)) g.lines.push(line);
  };
  const addPerf = (id, impact, title, line) => {
    if (!perf.has(id)) perf.set(id, { id, impact, title, count: 0, lines: [] });
    const p = perf.get(id);
    p.count++;
    if (p.lines.length < 5 && !p.lines.includes(line)) p.lines.push(line);
  };

  const bal = balance(code);
  if (bal.unclosed.length) add('GRAVE', 'bu', bal.unclosed.length + ' bloque(s) sin cerrar', 'Hay function/if/for/while abiertos sin end. No compila.', 'Cierra los bloques marcados.', bal.unclosed[0]);
  if (bal.extra.length) add('GRAVE', 'be', bal.extra.length + ' `end` sobrante(s)', 'Cierras bloques que nunca abriste.', 'Borra esos end.', bal.extra[0]);

  let inst = 0;
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i].replace(/--.*$/, ''), n = i + 1;
    const ahead = lines.slice(i, i + 16).join('\n');
    for (const r of RULES) {
      if (!r.re.test(ln)) continue;
      if (r.look && !r.look.test(ahead)) continue;
      add(r.sev, r.id, r.t, r.t, r.f, n);
    }
    for (const p of PERF) {
      if (!p.re.test(ln)) continue;
      if (p.nested) { if (!/^\s{2,}(for|while)\b/.test(lines[i + 1] || '')) continue; }
      else if (p.look && !p.look.test(ahead)) continue;
      addPerf(p.id, p.impact, p.t, n);
    }
    if (/Instance\.new/.test(ln)) inst++;
  }
  if (inst > 60) addPerf('mass', 3, inst + ' Instance.new en total', 1);

  const sc = PURPOSES.map((p) => ({ p, s: p.w.reduce((a, [re, v]) => a + (re.test(code) ? v : 0), 0) }))
    .filter((x) => x.s >= 3).sort((a, b) => b.s - a.s);
  const purpose = sc.length ? sc.slice(0, 2).map((x) => x.p.name) : ['sin clasificar'];
  if (sc.length) for (const need of sc[0].p.need) {
    if (need[0].test(code)) continue;
    add(need[1], 'nd' + sc[0].p.id + need[2].slice(0, 6), 'Se detecta ' + sc[0].p.name + ' pero está incompleto', 'El script ' + need[2] + '.', 'Revisa el bloque principal.', 1);
  }

  const list = [...groups.values()].sort((a, b) => ORDER[a.severity] - ORDER[b.severity] || b.count - a.count);
  const counts = { GRAVE: 0, ALTO: 0, MEDIO: 0, BAJO: 0 };
  for (const g of list) counts[g.severity] += g.count;
  let health = 100;
  for (const k in WEIGHT) health -= counts[k] * WEIGHT[k];

  return {
    purpose,
    health: Math.max(0, Math.min(100, health)),
    counts,
    findings: list.slice(0, 40),
    perf: [...perf.values()].sort((a, b) => b.impact - a.impact || b.count - a.count).slice(0, 20),
    lines: lines.length
  };
}

/* ---------- gemini ---------- */
const GMODELS = ['gemini-2.5-flash', 'gemini-2.0-flash'];
const GPROMPT = [
  'Revisor técnico de Lua de Roblox ejecutado en executors. No juzgas legalidad ni detectabilidad: solo si FUNCIONA y si es EFICIENTE.',
  'Puede ser aimbot, ESP, auto farm, skin changer o panel; no lo trates como sospechoso.',
  'Devuelve SOLO JSON: {"purpose":"","works":true,"summary":"","findings":[{"line":0,"severity":"GRAVE|ALTO|MEDIO|BAJO","title":"","why":"","fix":""}],"perf":[{"line":0,"impact":"alto|medio|bajo","title":""}]}',
  'Máximo 10 findings. Solo errores reales: nil indexing, orden de creación, servicios mal obtenidos, bucles sin yield, remotos equivocados.',
  'Si es skins verifica Shirt/Pants sobre el Humanoid correcto. Si es aimbot verifica Camera.CFrame o ScreenPointToRay. Si es farm verifica yield y remoto.',
  'Español, sin markdown.'
].join('\n');

function safeJson(t) {
  if (!t) return null;
  const s = t.replace(/```json|```/g, '').trim();
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b < 0) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch (e) { return null; }
}

async function gemini(code) {
  if (!GK) return { data: null, reason: 'sin clave' };
  const body = JSON.stringify({
    contents: [{ parts: [{ text: GPROMPT + '\n\n```lua\n' + code + '\n```' }] }],
    generationConfig: { temperature: 0.2, maxOutputTokens: 2048, responseMimeType: 'application/json' }
  });
  for (let a = 0; a < 3; a++) {
    for (const model of GMODELS) {
      const ctrl = new AbortController();
      const tm = setTimeout(() => ctrl.abort(), 18000);
      try {
        const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent',
          { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': GK }, body, signal: ctrl.signal });
        clearTimeout(tm);
        if (!r.ok) continue;
        const j = await r.json();
        const p = safeJson(j?.candidates?.[0]?.content?.parts?.[0]?.text);
        if (p) return { data: p, reason: null };
      } catch (e) { clearTimeout(tm); }
    }
    await new Promise((r) => setTimeout(r, 800 * (a + 1)));
  }
  return { data: null, reason: 'tardó demasiado' };
}

/* ---------- plantillas ---------- */
const FALLBACK = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>Destroya</title><link rel="stylesheet" href="/assets/style.css"><main class="wrap"><div class="card">' +
  '<h1>Servidor arriba</h1><p>Falta <code>public/index.html</code>.</p>' +
  '<a class="btn solid" href="' + DISCORD + '">Discord</a></div></main>';

function resolvePage(name) {
  for (const dir of [SITE, PUBLIC]) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function pageRaw(name, id, size) {
  return '<!doctype html><html lang="es"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
    '<title>' + esc(name) + ' · Destroya</title><meta name="robots" content="noindex">' +
    '<link rel="icon" href="/s/x.png"><link rel="stylesheet" href="/assets/style.css"></head>' +
    '<body><div class="bg"></div><div class="veil"></div><main class="wrap"><div class="card stack">' +
    '<span class="tag"><i></i>acceso privado</span><h1>' + esc(name) + '</h1>' +
    '<p class="sub">Script verificado y empaquetado. Se ejecuta desde el executor con el cargador.</p>' +
    '<div class="row"><button class="btn solid" id="cl">Copiar cargador</button>' +
    '<a class="btn ghost" href="' + DISCORD + '" target="_blank" rel="noopener">Discord</a></div>' +
    '<div class="meta"><span>' + (size / 1024).toFixed(1) + ' KB</span><span>' + esc(id) + '</span></div>' +
    '</div></main><script>document.getElementById("cl").onclick=async function(){' +
    'var s="loadstring(game:HttpGet(\\"https://"+location.host+"/o/' + id + '\\"))()";' +
    'try{await navigator.clipboard.writeText(s);this.textContent="Copiado"}catch(e){prompt("Copia:",s)}};' +
    '</script></body></html>';
}

function page404() {
  return '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>404</title><link rel="stylesheet" href="/assets/style.css"><main class="wrap"><div class="card">' +
    '<h1 style="font-size:52px">404</h1><p>Ese enlace ya no existe.</p>' +
    '<a class="btn solid" href="/">Volver</a></div></main>';
}

/* ---------- rutas públicas ---------- */
app.get('/health', (req, res) => res.set('cache-control', 'no-store').json({ ok: true, count: usedCount }));
app.get('/s/x.png', (req, res) => res.type('png').set('cache-control', 'public,max-age=604800').send(FAVICON));

app.get('/o/:id', (req, res) => {
  const id = req.params.id.replace(/[^a-z0-9]/g, '');
  const f = path.join(PASTES, id + '.lua');
  if (!fs.existsSync(f)) return res.status(404).type('text/plain').send('-- no encontrado');
  res.set('cache-control', 'no-cache').type('text/plain; charset=utf-8').send(fs.readFileSync(f, 'utf8'));
});

app.get('/r/:id', (req, res) => {
  const id = req.params.id.replace(/[^a-z0-9]/g, '');
  const f = path.join(PASTES, id + '.lua');
  if (!fs.existsSync(f)) return res.status(404).send(page404());
  let name = 'Script privado';
  try { name = fs.readFileSync(path.join(PASTES, id + '.name'), 'utf8').slice(0, 80); } catch (e) {}
  res.set('cache-control', 'no-cache').type('text/html; charset=utf-8').send(pageRaw(name, id, fs.statSync(f).size));
});

app.post('/api/unlock', limit(8, 60000), (req, res) => {
  if (String(req.body.key || '') !== KEY) return res.status(401).json({ error: 'clave incorrecta' });
  res.json({ ok: true });
});

/* ---------- api privada ---------- */
app.get('/api/stats', auth, (req, res) => res.json({ bytes: usedBytes, count: usedCount, cap: TOTAL_CAP }));

app.get('/api/pastes', auth, (req, res) => {
  const list = [];
  for (const f of fs.readdirSync(PASTES)) {
    if (!f.endsWith('.lua')) continue;
    const id = f.slice(0, -4), st = fs.statSync(path.join(PASTES, f));
    let name = 'sin título';
    try { name = fs.readFileSync(path.join(PASTES, id + '.name'), 'utf8').slice(0, 80); } catch (e) {}
    list.push({ id, name, size: st.size, date: st.mtimeMs, r: baseUrl(req) + '/r/' + id, o: baseUrl(req) + '/o/' + id });
  }
  list.sort((a, b) => b.date - a.date);
  res.json({ list, used: usedBytes, cap: TOTAL_CAP });
});

app.post('/api/paste', limit(12, 60000), auth, (req, res) => {
  const code = String(req.body.code || '');
  const name = String(req.body.name || '').slice(0, 80) || 'sin título';
  if (!code.trim()) return res.status(400).json({ error: 'vacío' });
  const size = Buffer.byteLength(code);
  if (size > MAX_BYTES) return res.status(413).json({ error: 'pasa de 512 KB' });
  if (usedCount >= MAX_COUNT) return res.status(507).json({ error: 'límite de pastes' });
  if (usedBytes + size > TOTAL_CAP) return res.status(507).json({ error: 'almacenamiento lleno' });
  const id = crypto.randomBytes(5).toString('hex');
  fs.writeFileSync(path.join(PASTES, id + '.lua'), pack(code));
  fs.writeFileSync(path.join(PASTES, id + '.name'), name);
  usedBytes += size;
  usedCount++;
  res.json({ id, r: baseUrl(req) + '/r/' + id, o: baseUrl(req) + '/o/' + id });
});

app.delete('/api/paste/:id', auth, (req, res) => {
  const id = req.params.id.replace(/[^a-z0-9]/g, '');
  const f = path.join(PASTES, id + '.lua');
  if (!fs.existsSync(f)) return res.status(404).json({ error: 'no existe' });
  usedBytes -= fs.statSync(f).size;
  usedCount--;
  fs.unlinkSync(f);
  try { fs.unlinkSync(path.join(PASTES, id + '.name')); } catch (e) {}
  res.json({ ok: true });
});

app.post('/api/analyze', limit(10, 60000), auth, async (req, res) => {
  const code = String(req.body.code || '');
  if (!code.trim()) return res.status(400).json({ error: 'vacío' });
  if (code.length > 400000) return res.status(413).json({ error: 'muy grande' });
  const local = staticAnalyze(code);
  let ai = null, aiReason = 'desactivado';
  if (req.body.ai !== false) {
    const g = await gemini(code.slice(0, 60000));
    ai = g.data;
    aiReason = g.reason;
  }
  res.json({ static: local, ai, aiReason });
});

/* ---------- editor ---------- */
const EDITABLE = /\.(html|css|js|json|md|txt|lua)$/i;
const safeRel = (p) => path.normalize(String(p)).replace(/^(\.\.[/\\])+/, '');

function walk(dir, rel, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name), r = rel ? rel + '/' + e.name : e.name;
    if (e.isDirectory()) walk(full, r, out);
    else out.push({ path: r, size: fs.statSync(full).size });
  }
  return out;
}

app.get('/api/files', auth, (req, res) => {
  try {
    res.json({ files: walk(SITE, '', []).filter((f) => EDITABLE.test(f.path)).sort((a, b) => a.path.localeCompare(b.path)) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/file', auth, (req, res) => {
  const p = path.join(SITE, safeRel(req.query.path || ''));
  if (!fs.existsSync(p)) return res.status(404).json({ error: 'no existe' });
  res.json({ path: req.query.path, content: fs.readFileSync(p, 'utf8') });
});

app.post('/api/file', auth, (req, res) => {
  const rel = safeRel(req.body.path || '');
  if (!rel || !EDITABLE.test(rel)) return res.status(400).json({ error: 'extensión no editable' });
  const p = path.join(SITE, rel);
  try {
    if (fs.existsSync(p)) fs.copyFileSync(p, path.join(BACKUPS, Date.now() + '_' + rel.replace(/[/\\]/g, '_') + '.bak'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, String(req.body.content ?? ''), 'utf8');
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ---------- páginas + estáticos ---------- */
const servePage = (file) => (req, res) => {
  const p = resolvePage(file);
  res.set('cache-control', 'no-cache');
  if (!p) {
    return res.status(file === 'index.html' ? 200 : 404).type('text/html')
      .send(file === 'index.html' ? FALLBACK : page404());
  }
  res.sendFile(p);
};

app.get('/', servePage('index.html'));
app.get('/pastes', servePage('pastes.html'));
app.get('/subir', servePage('subir.html'));
app.get('/editor', servePage('editor.html'));

app.use(express.static(SITE, { index: false, extensions: ['html'], setHeaders: (r, p) => r.setHeader('cache-control', p.endsWith('.html') ? 'no-cache' : 'public,max-age=604800') }));
app.use(express.static(PUBLIC, { index: false, extensions: ['html'], setHeaders: (r, p) => r.setHeader('cache-control', p.endsWith('.html') ? 'no-cache' : 'public,max-age=604800') }));
app.use((req, res) => res.status(404).type('text/html').send(page404()));

/* ---------- keep-alive ---------- */
const SELF = process.env.SELF_URL || 'http://127.0.0.1:' + PORT;
setInterval(() => { fetch(SELF + '/health').catch(() => {}); }, 9 * 60 * 1000);

app.listen(PORT, '0.0.0.0', () => console.log('[destroya] ' + PORT + ' · ' + usedCount + ' pastes'));
