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