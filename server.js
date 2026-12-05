'use strict';
const express = require('express');
const crypto = require('crypto');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

/* ============================================================
   CONFIGURACION
   ============================================================ */
const PORT = process.env.PORT || 8080;
const KEY = process.env.PANEL_KEY || 'DestroyaKey';
const GK = process.env.GK || '';          // clave de Gemini, desde FadeHost
const ROOT = __dirname;
const DATA = path.join(ROOT, 'data');
const PASTES = path.join(DATA, 'pastes');

const MAX_BYTES = 512 * 1024;             // 512 KB por paste
const TOTAL_CAP = 200 * 1024 * 1024;      // 200 MB de techo global
const MAX_COUNT = 600;                    // techo de archivos
const BG = 'https://i.ibb.co/4RB7qMyG/IMG-abce0c50-ee35-4bc0-894f-a6e28e881068.jpg';

/* ============================================================
   ARRANQUE DEL ALMACEN
   ============================================================ */
fs.mkdirSync(PASTES, { recursive: true });

// migra pastes viejos que quedaron sueltos en /data
for (const f of fs.readdirSync(DATA)) {
  const p = path.join(DATA, f);
  try {
    if (fs.statSync(p).isFile()) fs.renameSync(p, path.join(PASTES, f));
  } catch (e) { /* colision, se ignora */ }
}

let usedBytes = 0;
let usedCount = 0;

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

/* ============================================================
   APP
   ============================================================ */
const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '3mb' }));
app.disable('x-powered-by');

const baseUrl = (req) => `https://${req.get('host')}`;

// middleware de autenticacion por cabecera
const auth = (req, res, next) =>
  req.get('x-key') === KEY ? next() : res.status(401).json({ error: 'clave' });

// limitador por IP en memoria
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

/* ============================================================
   PNG GENERADO A MANO (favicon)
   ============================================================ */
const CRC_T = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_T[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
}

let pngCache = null;

function placeholderPng() {
  if (pngCache) return pngCache;
  const w = 8, h = 8;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  let o = 0;
  for (let y = 0; y < h; y++) {
    raw[o++] = 0;
    for (let x = 0; x < w; x++) {
      raw[o++] = 12; raw[o++] = 13; raw[o++] = 20;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  pngCache = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
  return pngCache;
}

/* ============================================================
   OFUSCADOR (minifica + empaqueta en hex)
   ============================================================ */
let luamin = null;
try { luamin = require('luamin'); } catch (e) {}

function pack(src) {
  let min = src;
  try { if (luamin) min = luamin.minify(src); } catch (e) {}
  const hex = Buffer.from(min, 'utf8').toString('hex');
  return 'local h="' + hex + '"local b={}for i=1,#h,2 do b[#b+1]=string.char(tonumber(h:sub(i,i+1),16))end local f,e=loadstring(table.concat(b))if not f then error(e)end return f()';
}

/* ============================================================
   LIMPIADOR DE LUA
   Quita comentarios y cadenas para que el conteo de bloques
   no se confunda con palabras dentro de textos.
   ============================================================ */
function stripLua(s) {
  let out = '', i = 0;
  const n = s.length;

  while (i < n) {
    // comentario
    if (s[i] === '-' && s[i + 1] === '-') {
      if (s[i + 2] === '[') {
        const m = /^\[(=*)\[/.exec(s.slice(i + 2));
        if (m) {
          const close = ']' + m[1] + ']';
          const e = s.indexOf(close, i + 2 + m[0].length);
          i = e === -1 ? n : e + close.length;
          continue;
        }
      }
      const j = s.indexOf('\n', i);
      i = j === -1 ? n : j;
      continue;
    }

    // cadena larga [[ ]]
    if (s[i] === '[') {
      const m = /^\[(=*)\[/.exec(s.slice(i));
      if (m) {
        const close = ']' + m[1] + ']';
        const e = s.indexOf(close, i + m[0].length);
        out += ' ';
        i = e === -1 ? n : e + close.length;
        continue;
      }
    }

    // cadena normal
    if (s[i] === '"' || s[i] === "'") {
      const q = s[i];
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

    out += s[i];
    i++;
  }
  return out;
}

/* ============================================================
   BALANCE DE BLOQUES
   Pila real con numero de linea. Distingue el `do` de un bucle
   del `do` suelto, y no cuenta `elseif` como `if`.
   ============================================================ */
function luaBalance(src) {
  const clean = stripLua(src);
  const re = /\b(for|while|function|if|do|repeat|end|until)\b/g;
  const stack = [], extra = [];
  let pendingLoop = false, line = 1, pos = 0, m;

  const advance = (idx) => {
    for (let i = pos; i < idx; i++) if (clean[i] === '\n') line++;
    pos = idx;
  };

  while ((m = re.exec(clean)) !== null) {
    advance(m.index);
    const w = m[1];
    if (w === 'for' || w === 'while') { pendingLoop = true; stack.push(line); }
    else if (w === 'do') { if (pendingLoop) pendingLoop = false; else stack.push(line); }
    else if (w === 'function' || w === 'if' || w === 'repeat') stack.push(line);
    else if (stack.length) stack.pop();
    else extra.push(line);
  }
  return { unclosed: stack, extra };
}
/* ============================================================
   REGLAS DE LINEA
   ============================================================ */
const RULES = [
  { id: 'wait', sev: 'MEDIO', re: /(?<![\w.:])wait\s*\(/, t: '`wait()` obsoleto e impreciso', f: 'Usa `task.wait()`.' },
  { id: 'Wait', sev: 'BAJO', re: /(?<![\w.:])Wait\s*\(/, t: '`Wait()` con mayúscula no existe', f: 'Es `task.wait()`.' },
  { id: 'delay', sev: 'MEDIO', re: /(?<![\w.:])delay\s*\(/, t: '`delay()` obsoleto', f: 'Usa `task.delay()`.' },
  { id: 'spawn', sev: 'MEDIO', re: /(?<![\w.:])spawn\s*\(/, t: '`spawn()` obsoleto', f: 'Usa `task.spawn()`.' },
  { id: 'gwc', sev: 'BAJO', re: /game\.Workspace/, t: '`game.Workspace` es alias redundante', f: 'Usa `workspace`.' },
  { id: 'children', sev: 'MEDIO', re: /:GetChildren\(\)/, t: '`GetChildren` recorre toda la jerarquía', f: 'Filtra por nombre o usa `GetDescendants` una sola vez.' },
  { id: 'reqparent', sev: 'MEDIO', re: /require\s*\(\s*script\.Parent/, t: '`require` sobre `script.Parent` rompe si el módulo no está', f: 'Usa `WaitForChild` y `pcall`.' },
  { id: 'g', sev: 'BAJO', re: /_G\./, t: 'Contaminas `_G`', f: 'Usa una tabla local o un módulo.' },
  { id: 'spcf', sev: 'ALTO', re: /SetPrimaryPartCFrame/, t: '`SetPrimaryPartCFrame` recalcula el modelo entero', f: 'Usa `PivotTo`.' },
  { id: 'wfcnotimeout', sev: 'MEDIO', re: /WaitForChild\s*\([^)]*\)\s*:\s*WaitForChild/, t: '`WaitForChild` encadenado sin timeout', f: 'Si un eslabón no existe, cuelga para siempre. Añade un segundo argumento.' },
  { id: 'reqasset', sev: 'MEDIO', re: /require\s*\(\s*\d{5,}/, t: '`require` de un asset por número', f: 'Envuelve en `pcall` por si el asset fue borrado.' },
  { id: 'randomseed', sev: 'BAJO', re: /math\.randomseed/, t: '`math.randomseed` repetido', f: 'Llama una sola vez al inicio.' },
  { id: 'charDirect', sev: 'ALTO', re: /LocalPlayer\.Character\b/, t: '`Character` sin comprobar nil', f: 'Envuelve en `if LocalPlayer.Character then` o usa `CharacterAdded`.' },
  { id: 'humanoidDirect', sev: 'ALTO', re: /Humanoid\b(?!.*if )/, t: '`Humanoid` sin comprobar nil', f: 'Si el personaje no cargó, lanza "attempt to index nil".' }
];

/* ============================================================
   REGLAS DE RENDIMIENTO
   ============================================================ */
const PERF = [
  { id: 'loopnowait', impact: 'alto', re: /while\s+true\s+do/, look: /task\.wait|wait\s*\(|RunService|:Wait\(/, t: '`while true do` sin yield: congela el hilo del juego' },
  { id: 'newinloop', impact: 'alto', re: /Instance\.new/, look: /for\s|while\s/, t: '`Instance.new` dentro de un bucle: crea objetos sin parar' },
  { id: 'heavyframe', impact: 'alto', re: /RenderStepped:Connect|Heartbeat:Connect/, look: /Instance\.new|GetChildren|SetPrimaryPartCFrame/, t: 'Trabajo pesado dentro de un evento por frame' },
  { id: 'tweenframe', impact: 'medio', re: /RenderStepped:Connect|Heartbeat:Connect/, look: /TweenService:Create/, t: 'Creas un Tween cada frame: fuga de memoria' },
  { id: 'connectloop', impact: 'alto', re: /:Connect\s*\(/, look: /for\s|while\s/, t: 'Conexiones creadas dentro de un bucle: se multiplican' },
  { id: 'descendloop', impact: 'medio', re: /GetDescendants\(\)/, look: /for\s|while\s/, t: '`GetDescendants` dentro de un bucle' },
  { id: 'printspam', impact: 'bajo', re: /print\s*\(/, look: /$/, t: '`print` suelto', many: 30 }
];

/* ============================================================
   HUELLAS DE PROPOSITO
   ============================================================ */
const PURPOSES = [
  {
    id: 'skin', name: 'cambio de skins',
    mark: [/Shirt|Pants/, /TextureId|MeshId/, /HumanoidDescription/],
    need: [
      [/Shirt|Pants|TextureId|MeshId/, 'GRAVE', 'no asigna ropa ni malla al Humanoid, así que nunca se ve el cambio'],
      [/Humanoid/, 'ALTO', 'no busca el Humanoid del personaje'],
      [/CharacterAdded/, 'ALTO', 'no espera a que el personaje cargue, se aplica en el vacío']
    ]
  },
  {
    id: 'aimbot', name: 'aimbot / asistencia de puntería',
    mark: [/ScreenPointToRay/, /Camera\.CFrame|CFrame\.lookAt/, /Mouse\.Hit|GetMouseLocation/],
    need: [
      [/Camera\.CFrame|CFrame\.lookAt/, 'GRAVE', 'nunca mueve la cámara, no apunta a nada'],
      [/ScreenPointToRay|Mouse\.Hit|GetMouseLocation/, 'ALTO', 'no calcula hacia dónde está mirando el jugador'],
      [/RunService|Heartbeat|RenderStepped/, 'ALTO', 'no corre en un bucle, así que solo apunta una vez']
    ]
  },
  {
    id: 'farm', name: 'auto farm',
    mark: [/while\s+true/, /:FireServer/, /:Activate/, /PivotTo|CFrame/],
    need: [
      [/:FireServer|:Activate/, 'GRAVE', 'no dispara ningún remoto ni activa herramienta, no produce nada'],
      [/task\.wait|wait\s*\(/, 'GRAVE', 'el bucle no tiene yield, congela el juego'],
      [/Character|Humanoid/, 'ALTO', 'no comprueba el personaje antes de actuar']
    ]
  },
  {
    id: 'esp', name: 'ESP / resaltado',
    mark: [/BillboardGui/, /Highlight/, /Drawing\.new/],
    need: [
      [/BillboardGui|Highlight|Drawing\.new/, 'GRAVE', 'no crea ningún marcador visual'],
      [/PlayerAdded|CharacterAdded|GetPlayers/, 'ALTO', 'no recorre jugadores, no marca a nadie'],
      [/Destroy\(\)|:Remove\(\)/, 'MEDIO', 'no limpia los marcadores, se acumulan']
    ]
  },
  {
    id: 'gui', name: 'panel / interfaz',
    mark: [/ScreenGui/, /TextButton|TextLabel/, /SetCoreGuiEnabled/],
    need: [
      [/ScreenGui/, 'GRAVE', 'no monta un ScreenGui, no hay nada que ver'],
      [/TextButton|TextLabel/, 'ALTO', 'no crea controles'],
      [/Destroy\(\)/, 'MEDIO', 'no destruye la interfaz al cerrar']
    ]
  },
  {
    id: 'teleport', name: 'teletransporte',
    mark: [/PivotTo/, /CFrame\s*=\s*CFrame\.new/, /Teleport/],
    need: [
      [/PivotTo|CFrame\s*=/, 'GRAVE', 'no mueve el personaje'],
      [/Character|HumanoidRootPart/, 'ALTO', 'no referencia el personaje']
    ]
  }
];

const WEIGHT = { GRAVE: 25, ALTO: 12, MEDIO: 5, BAJO: 1 };

/* ============================================================
   ANALISIS
   ============================================================ */
function staticAnalyze(code) {
  const lines = code.split('\n');
  const findings = [];
  const perf = [];
  const seen = new Set();
  const hitsPurp = [];

  const push = (arr, item, key) => {
    if (seen.has(key)) return;
    seen.add(key);
    arr.push(item);
  };

  // 1. estructura
  const bal = luaBalance(code);
  if (bal.unclosed.length) {
    push(findings, {
      line: bal.unclosed[0], severity: 'GRAVE',
      title: bal.unclosed.length + ' bloque(s) sin cerrar',
      why: 'Hay `function`, `if`, `for`, `while` o `do` abiertos que nunca reciben su `end`. El script ni compila.',
      fix: 'Cierra cada bloque. Empieza por la línea marcada.'
    }, 'bal-unclosed');
  }
  if (bal.extra.length) {
    push(findings, {
      line: bal.extra[0], severity: 'GRAVE',
      title: bal.extra.length + ' `end` sobrante(s)',
      why: 'Cierras bloques que nunca abriste. Error de compilación inmediato.',
      fix: 'Elimina los `end` de las líneas marcadas.'
    }, 'bal-extra');
  }

  // 2. reglas
  let instances = 0, nested = 0, prints = 0, longLines = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const ln = raw.replace(/--.*$/, '');
    const n = i + 1;

    for (const r of RULES) {
      if (r.re.test(ln)) {
        push(findings, { line: n, severity: r.sev, title: r.t, why: r.t, fix: r.f }, r.id + n);
      }
    }

    for (const p of PERF) {
      if (!p.re.test(ln)) continue;
      const ahead = lines.slice(i, i + 14).join('\n');
      if (p.look && p.look !== /$/ && !p.look.test(ahead)) continue;
      if (p.id === 'printspam') { prints++; continue; }
      push(perf, { line: n, impact: p.impact, title: p.t }, p.id + n);
    }

    if (/Instance\.new/.test(ln)) instances++;

    if (/^\s*(for|while)\b/.test(ln) && /^\s{4,}(for|while)\b/.test(lines[i + 1] || '')) {
      nested++;
      if (nested <= 3) push(perf, { line: n, impact: 'medio', title: 'Bucles anidados: coste cuadrático' }, 'nest' + n);
    }

    if (raw.length > 300 && longLines < 3) {
      longLines++;
      push(findings, { line: n, severity: 'BAJO', title: 'Línea de ' + raw.length + ' caracteres', why: 'Difícil de revisar y propensa a errores al editar.', fix: 'Pártela.' }, 'long' + n);
    }
  }

  if (instances > 60) push(perf, { line: 1, impact: 'alto', title: instances + ' `Instance.new`: creación masiva de objetos' }, 'instmass');
  if (prints > 30) push(perf, { line: 1, impact: 'bajo', title: prints + ' `print`: llena la consola', }, 'printmass');

  // 3. proposito
  for (const p of PURPOSES) {
    const score = p.mark.reduce((a, re) => a + (re.test(code) ? 1 : 0), 0);
    if (!score) continue;
    hitsPurp.push({ name: p.name, score });
    for (const [re, sev, why] of p.need) {
      if (re.test(code)) continue;
      push(findings, {
        line: 1, severity: sev,
        title: 'Es un script de ' + p.name + ' pero está roto',
        why: 'El script ' + why + '.',
        fix: 'Revisa el bloque principal; sin eso no cumple su función.'
      }, p.id + why.slice(0, 12));
    }
  }

  hitsPurp.sort((a, b) => b.score - a.score);

  // 4. orden y salud
  const order = { GRAVE: 0, ALTO: 1, MEDIO: 2, BAJO: 3 };
  findings.sort((a, b) => order[a.severity] - order[b.severity] || a.line - b.line);

  const counts = { GRAVE: 0, ALTO: 0, MEDIO: 0, BAJO: 0 };
  for (const f of findings) counts[f.severity]++;

  let health = 100;
  for (const k of Object.keys(WEIGHT)) health -= counts[k] * WEIGHT[k];
  health = Math.max(0, Math.min(100, health));

  return {
    purpose: hitsPurp.length ? hitsPurp.slice(0, 2).map((h) => h.name) : ['sin clasificar'],
    health, counts,
    structure: { unclosed: bal.unclosed.length, extra: bal.extra.length },
    findings: findings.slice(0, 70),
    perf: perf.slice(0, 40)
  };
}
/* ============================================================
   GEMINI (clave en variable de entorno GK)
   ============================================================ */
const GMODELS = ['gemini-2.5-flash', 'gemini-2.0-flash'];

const GPROMPT = [
  'Eres revisor tecnico de scripts Lua de Roblox que corren en executors (Delta, Wave, Krnl).',
  'No juzgas legalidad ni detectabilidad: solo si el codigo FUNCIONA y si es EFICIENTE.',
  'El script es de un hub privado. Puede ser aimbot, ESP, auto farm, skin changer o panel GUI.',
  'Nunca lo trates como sospechoso por ser exploit.',
  '',
  'Devuelve SOLO JSON valido:',
  '{"purpose":"...","works":true,"summary":"1-2 frases","findings":[{"line":0,"severity":"GRAVE|ALTO|MEDIO|BAJO","title":"","why":"","fix":""}],"perf":[{"line":0,"impact":"alto|medio|bajo","title":""}]}',
  '',
  'Reglas:',
  '- Maximo 12 findings, los mas graves primero. No inventes lineas.',
  '- Solo errores reales: nil indexing, orden de creacion, servicios mal obtenidos, bucles sin yield, conexiones duplicadas, ids invalidos, remotos equivocados.',
  '- Si es de skins: verifica que aplique Shirt/Pants al Humanoid correcto y espere CharacterAdded.',
  '- Si es aimbot: verifica que mueva Camera.CFrame o use ScreenPointToRay.',
  '- Si es auto farm: verifica yield en el bucle y el remoto correcto.',
  '- Responde en espanol, sin markdown.'
].join('\n');

function safeJson(txt) {
  if (!txt) return null;
  const s = txt.replace(/```json|```/g, '').trim();
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a === -1 || b === -1) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch (e) { return null; }
}

async function gemini(code) {
  if (!GK) return null;
  const body = JSON.stringify({
    contents: [{ parts: [{ text: GPROMPT + '\n\n```lua\n' + code + '\n```' }] }],
    generationConfig: { temperature: 0.2, maxOutputTokens: 2048, responseMimeType: 'application/json' }
  });

  for (let attempt = 0; attempt < 3; attempt++) {
    for (const model of GMODELS) {
      const ctrl = new AbortController();
      const tm = setTimeout(() => ctrl.abort(), 22000);
      try {
        const r = await fetch(
          'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent',
          { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': GK }, body, signal: ctrl.signal }
        );
        clearTimeout(tm);
        if (!r.ok) continue;
        const j = await r.json();
        const txt = j?.candidates?.[0]?.content?.parts?.[0]?.text;
        const parsed = safeJson(txt);
        if (parsed) return parsed;
      } catch (e) { clearTimeout(tm); }
    }
    await new Promise((r) => setTimeout(r, 900 * (attempt + 1)));
  }
  return null;
}

/* ============================================================
   RUTAS PUBLICAS
   ============================================================ */
app.get('/health', (req, res) => {
  res.set('cache-control', 'no-store');
  res.json({ ok: true, up: Math.floor(process.uptime()), count: usedCount, ai: !!GK });
});

app.get('/s/:id.png', (req, res) => {
  res.set('content-type', 'image/png');
  res.set('cache-control', 'public, max-age=604800');
  res.send(placeholderPng());
});

app.get('/o/:id', (req, res) => {
  const id = req.params.id.replace(/[^a-z0-9]/g, '');
  const f = path.join(PASTES, id + '.lua');
  if (!fs.existsSync(f)) return res.status(404).type('text/plain').send('-- paste no encontrado');
  res.set('cache-control', 'no-cache');
  res.type('text/plain; charset=utf-8').send(fs.readFileSync(f, 'utf8'));
});

app.get('/v/:id', (req, res) => res.redirect(302, '/o/' + req.params.id));

app.get('/r/:id', (req, res) => {
  const id = req.params.id.replace(/[^a-z0-9]/g, '');
  const f = path.join(PASTES, id + '.lua');
  if (!fs.existsSync(f)) return res.status(404).send(page404());

  const st = fs.statSync(f);
  let name = 'Script protegido';
  try { name = fs.readFileSync(path.join(PASTES, id + '.name'), 'utf8').slice(0, 80); } catch (e) {}

  res.set('cache-control', 'no-cache');
  res.type('text/html; charset=utf-8').send(pageScript(name, id, st.size));
});

/* ============================================================
   RUTAS PRIVADAS
   ============================================================ */
app.get('/api/stats', auth, (req, res) => {
  res.json({ bytes: usedBytes, count: usedCount, cap: TOTAL_CAP, max: MAX_BYTES });
});

app.get('/api/pastes', auth, (req, res) => {
  const list = [];
  for (const f of fs.readdirSync(PASTES)) {
    if (!f.endsWith('.lua')) continue;
    const id = f.slice(0, -4);
    const st = fs.statSync(path.join(PASTES, f));
    let name = 'sin título';
    try { name = fs.readFileSync(path.join(PASTES, id + '.name'), 'utf8').slice(0, 80); } catch (e) {}
    list.push({
      id, name, size: st.size, date: st.mtimeMs,
      r: baseUrl(req) + '/r/' + id,
      o: baseUrl(req) + '/o/' + id
    });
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
  if (usedCount >= MAX_COUNT) return res.status(507).json({ error: 'límite de ' + MAX_COUNT + ' pastes' });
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
  const st = fs.statSync(f);
  fs.unlinkSync(f);
  usedBytes -= st.size;
  usedCount--;
  try { fs.unlinkSync(path.join(PASTES, id + '.name')); } catch (e) {}
  res.json({ ok: true });
});

app.post('/api/analyze', limit(10, 60000), auth, async (req, res) => {
  const code = String(req.body.code || '');
  if (!code.trim()) return res.status(400).json({ error: 'vacío' });
  if (code.length > 400000) return res.status(413).json({ error: 'muy grande' });

  const local = staticAnalyze(code);
  let ai = null;
  if (req.body.ai !== false) ai = await gemini(code.slice(0, 60000));
  res.json({ static: local, ai });
});

/* ============================================================
   ESTATICOS Y PORTADA
   ============================================================ */
app.get('/', (req, res) => {
  res.set('cache-control', 'no-cache');
  res.sendFile(path.join(ROOT, 'index.html'));
});
app.get('/admin', (req, res) => res.redirect(302, '/#pastes'));

app.use(express.static(ROOT, {
  index: false,
  setHeaders: (r, p) => {
    if (p.endsWith('.html')) r.setHeader('cache-control', 'no-cache');
    else r.setHeader('cache-control', 'public, max-age=604800');
  }
}));

/* ============================================================
   PLANTILLA DEL ENLACE PROTEGIDO
   ============================================================ */
function pageScript(name, id, size) {
  return `<!doctype html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${name} · Destroya</title>
<meta name="robots" content="noindex">
<link rel="icon" href="/s/x.png">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{min-height:100vh;display:grid;place-items:center;background:#05060a;font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:#eef0f6;overflow:hidden}
body::before{content:"";position:fixed;inset:-20%;background:url('${BG}') center/cover;opacity:.16;filter:blur(2px);animation:drift 40s ease-in-out infinite alternate;z-index:0}
body::after{content:"";position:fixed;inset:0;background:radial-gradient(circle at 50% 40%,rgba(255,51,85,.18),transparent 60%),linear-gradient(180deg,rgba(5,6,10,.35),#05060a 85%);z-index:1}
@keyframes drift{to{transform:scale(1.14) translate3d(-3%,-2%,0)}}
.wrap{position:relative;z-index:2;width:min(430px,92vw);padding:36px 26px;border-radius:26px;text-align:center;background:rgba(12,13,20,.62);backdrop-filter:blur(22px) saturate(150%);border:1px solid rgba(255,255,255,.09);box-shadow:0 30px 90px rgba(0,0,0,.6),inset 0 1px 0 rgba(255,255,255,.07);animation:up .7s cubic-bezier(.2,.9,.2,1) both}
@keyframes up{from{opacity:0;transform:translateY(26px) scale(.97)}}
.badge{display:inline-flex;align-items:center;gap:7px;padding:6px 12px;border-radius:999px;font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:#ffb0bd;border:1px solid rgba(255,51,85,.4);background:rgba(255,51,85,.1);margin-bottom:18px}
.dot{width:6px;height:6px;border-radius:50%;background:#ff3355;box-shadow:0 0 0 0 rgba(255,51,85,.7);animation:pulse 1.9s infinite}
@keyframes pulse{70%{box-shadow:0 0 0 9px rgba(255,51,85,0)}}
h1{font-size:23px;line-height:1.25;letter-spacing:-.02em;margin-bottom:10px}
p{font-size:13.5px;line-height:1.65;color:#8b90a3;margin-bottom:24px}
.btn{display:flex;align-items:center;justify-content:center;gap:9px;width:100%;padding:14px;border-radius:14px;border:0;font-size:13.5px;font-weight:650;letter-spacing:.03em;cursor:pointer;text-decoration:none;background:linear-gradient(135deg,#ff3355,#ff7a3d);color:#fff;box-shadow:0 14px 34px rgba(255,51,85,.32);transition:.25s}
.btn:hover{transform:translateY(-2px);box-shadow:0 20px 44px rgba(255,51,85,.45)}
.meta{display:flex;justify-content:center;gap:16px;margin-top:20px;font-size:11px;letter-spacing:.1em;color:#5c6175;text-transform:uppercase}
.meta b{color:#9aa0b5;font-weight:600}
.line{height:1px;background:linear-gradient(90deg,transparent,rgba(255,255,255,.14),transparent);margin:22px 0 0}
</style></head><body>
<div class="wrap">
  <span class="badge"><i class="dot"></i>acceso restringido</span>
  <h1>${name}</h1>
  <p>Este enlace no muestra código. Se ejecuta únicamente dentro de un executor y el acceso completo se entrega en el servidor.</p>
  <a class="btn" href="https://discord.gg/TZn6BdUgj" target="_blank" rel="noopener">Obtener acceso en Discord</a>
  <div class="line"></div>
  <div class="meta"><span><b>${(size / 1024).toFixed(1)}</b> KB</span><span><b>${id}</b></span></div>
</div></body></html>`;
}

function page404() {
  return `<!doctype html><meta charset="utf-8"><title>No encontrado</title>
<body style="margin:0;height:100vh;display:grid;place-items:center;background:#05060a;color:#eef0f6;font-family:system-ui">
<div style="text-align:center"><h1 style="font-size:60px;margin:0;color:#ff3355">404</h1>
<p style="color:#8b90a3">Ese enlace ya no existe.</p>
<a href="/" style="color:#ff7a3d">Volver</a></div></body>`;
}

/* ============================================================
   ARRANQUE
   ============================================================ */
setInterval(() => {
  fetch('http://127.0.0.1:' + PORT + '/health').catch(() => {});
}, 14 * 60 * 1000);

app.listen(PORT, '0.0.0.0', () => {
  console.log('[destroya] escuchando en ' + PORT + ' · ' + usedCount + ' pastes · IA ' + (GK ? 'activa' : 'sin GK'));
});