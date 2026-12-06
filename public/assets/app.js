(function () {
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var path = location.pathname;

  var PAGES = [
    { href: '/', ico: '⌂', label: 'Inicio', note: 'Qué es Destroya' },
    { href: '/pastes', ico: '⌸', label: 'Pastes', note: 'Requiere clave' },
    { href: '/subir', ico: '↑', label: 'Subir y ofuscar', note: 'Archivo, texto y enlaces' },
    { href: '/editor', ico: '✎', label: 'Editor', note: 'Código del sitio' }
  ];

  var hdr = $('#hdr');
  if (hdr) {
    hdr.innerHTML =
      '<button class="fab" id="fab" aria-expanded="false" aria-controls="menu" aria-label="Abrir menú">' +
      '<img src="https://i.ibb.co/HLVBzqx5/Screenshot-20261205-153107-2.jpg" referrerpolicy="no-referrer" alt=""></button>' +
      '<a class="brand" href="/"><b></b>DESTROYA</a>' +
      '<span class="live"><i></i>operativo</span>';
  }

  var menu = $('#menu');
  if (menu) {
    var nav = PAGES.map(function (p) {
      var on = p.href === path ? ' class="on"' : '';
      return '<a href="' + p.href + '"' + on + '><i>' + p.ico + '</i><span>' + p.label +
        '<small>' + p.note + '</small></span></a>';
    }).join('');

    menu.innerHTML =
      '<div class="mtop"><span>Menú</span><button class="mx" id="mx" aria-label="Cerrar">✕</button></div>' +
      '<p class="mlabel">Navegación</p><nav>' + nav + '</nav>' +
      '<p class="mlabel">Comunidad</p><nav><a class="dc" href="https://discord.gg/TZn6BdUgj" target="_blank" rel="noopener">' +
      '<i>◈</i><span>Discord<small>Acceso y soporte</small></span></a></nav>' +
      '<p class="mfoot">Destroya Hub · v5</p>';

    var scrim = $('#scrim'), fab = $('#fab'), mx = $('#mx');
    var set = function (v) {
      menu.classList.toggle('open', v);
      if (scrim) scrim.classList.toggle('on', v);
      document.body.style.overflow = v ? 'hidden' : '';
      if (fab) fab.setAttribute('aria-expanded', String(v));
    };
    if (fab) fab.onclick = function () { set(!menu.classList.contains('open')); };
    if (mx) mx.onclick = function () { set(false); };
    if (scrim) scrim.onclick = function () { set(false); };
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') set(false); });
    menu.querySelectorAll('a').forEach(function (a) {
      a.addEventListener('click', function () { set(false); });
    });
  }

  var tt;
  window.toast = function (m) {
    var el = $('#toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'toast';
      el.className = 'toast';
      document.body.appendChild(el);
    }
    el.textContent = m;
    el.classList.add('on');
    clearTimeout(tt);
    tt = setTimeout(function () { el.classList.remove('on'); }, 1800);
  };

  window.copy = function (text) {
    var done = function () { toast('Copiado'); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { fallback(text); done(); });
    } else {
      fallback(text); done();
    }
  };

  function fallback(t) {
    var a = document.createElement('textarea');
    a.value = t;
    a.style.position = 'fixed';
    a.style.opacity = '0';
    document.body.appendChild(a);
    a.select();
    document.execCommand('copy');
    a.remove();
  }

  window.kb = function (n) {
    return n > 1048576
      ? (n / 1048576).toFixed(1) + ' MB'
      : Math.max(1, Math.round(n / 1024)) + ' KB';
  };

  var c = $('#snow');
  if (c && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    var ctx = c.getContext('2d'), w, h, flakes = [], raf, run = true;
    var build = function () {
      w = c.width = innerWidth;
      h = c.height = innerHeight;
      var n = Math.round(Math.min(90, Math.max(24, innerWidth / 10)));
      flakes = [];
      for (var i = 0; i < n; i++) {
        flakes.push({
          x: Math.random() * w,
          y: Math.random() * h,
          r: 0.7 + Math.random() * 2.2,
          vy: 0.25 + Math.random() * 0.8,
          vx: -0.3 + Math.random() * 0.6,
          a: 0.22 + Math.random() * 0.5
        });
      }
    };
    var tick = function () {
      if (!run) return;
      ctx.clearRect(0, 0, w, h);
      for (var i = 0; i < flakes.length; i++) {
        var f = flakes[i];
        f.y += f.vy;
        f.x += f.vx + Math.sin(f.y / 44) * 0.22;
        if (f.y > h + 4) { f.y = -4; f.x = Math.random() * w; }
        if (f.x < -4) f.x = w + 4;
        if (f.x > w + 4) f.x = -4;
        ctx.beginPath();
        ctx.arc(f.x, f.y, f.r, 0, 6.2832);
        ctx.fillStyle = 'rgba(214,240,255,' + f.a + ')';
        ctx.fill();
      }
      raf = requestAnimationFrame(tick);
    };
    build();
    tick();
    var rt;
    addEventListener('resize', function () {
      clearTimeout(rt);
      rt = setTimeout(build, 200);
    });
    document.addEventListener('visibilitychange', function () {
      run = !document.hidden;
      if (run) tick(); else cancelAnimationFrame(raf);
    });
  }
})();