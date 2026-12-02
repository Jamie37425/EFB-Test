/* =========================================================
   EFB launcher
   - Apps are websites (URLs) or HTML files stored on the device.
   - Embedded apps run in iframes that stay alive in the background,
     so you can switch between them from the dock like a real EFB.
   - Everything is saved on the tablet (localStorage + IndexedDB).
   ========================================================= */
(() => {
  'use strict';

  const VERSION = '2.5.4';
  const NATIVE = !!window.EFBNative;   // true when running inside the EFB Android app
  const DEFAULT_OTA_URL = 'https://github.com/Jamie37425/EFB-Test/releases/latest/download';
  const DEFAULT_STAMP = 1794585000000;
  const LS_APPS = 'efb.apps.v1';
  const LS_SETTINGS = 'efb.settings.v1';
  const LS_STAMP = 'efb.stamp.v1';
  const LS_DIRTY = 'efb.dirty.v1';
  const NEW_BUILTINS = ['notes', 'ofp', 'vatradar', 'vpilot'];
  const REMOVED_BUILTINS = ['fenix'];

  const COLORS = [
    '#0a9fd6', '#2563eb', '#1e3a8a', '#0d9488', '#16a34a',
    '#d97706', '#dc2626', '#c026d3', '#7c3aed', '#475569',
  ];

  const DEFAULT_APPS = [{"id":"ofp","name":"Flight Plan","type":"url","url":"apps/ofp.html","icon":"📋","color":"#2563eb","mode":"embed"},{"id":"chk","name":"Checklists","type":"url","url":"apps/checklist.html","icon":"☑","color":"#16a34a","mode":"embed"},{"id":"notes","name":"Notes","type":"url","url":"apps/notes.html","icon":"📝","color":"#ffb300","mode":"embed"},{"id":"calc","name":"Wind & Conv","type":"url","url":"apps/calc.html","icon":"🧭","color":"#0a9fd6","mode":"embed"},{"id":"vpilot","name":"vPilot","type":"url","url":"http://{SIM_PC}:8085/","icon":"🎧","color":"#0891b2","mode":"embed","embedOk":true},{"id":"vatradar","name":"VATSIM Radar","type":"url","url":"https://vatsim-radar.com/","icon":"📡","color":"#0d9488","mode":"embed","pcExternal":true},{"id":"windy","name":"Windy","type":"url","url":"apps/windy.html","icon":"🌀","color":"#7c3aed","mode":"embed","embedOk":true}];

  const DEFAULT_SETTINGS = {"simbriefId":"","callsign":"","dim":0,"iconSize":60,"bg":"default","bgImg":"","customBgs":[],"wake":true,"seconds":false,"dismissedBuiltins":[]};

  /* ---------------- tiny IndexedDB key/value store (for HTML files) ---------------- */
  const idb = (() => {
    let dbp;
    const open = () => dbp || (dbp = new Promise((res, rej) => {
      const r = indexedDB.open('efb', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('files');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }));
    const tx = async (mode, fn) => {
      const db = await open();
      return new Promise((res, rej) => {
        const t = db.transaction('files', mode);
        const req = fn(t.objectStore('files'));
        t.oncomplete = () => res(req ? req.result : undefined);
        t.onerror = t.onabort = () => rej(t.error);
      });
    };
    return {
      get: (k) => tx('readonly', (s) => s.get(k)),
      set: (k, v) => tx('readwrite', (s) => s.put(v, k)),
      del: (k) => tx('readwrite', (s) => s.delete(k)),
      clear: () => tx('readwrite', (s) => s.clear()),
    };
  })();

  /* ---------------- helpers ---------------- */
  const $ = (id) => document.getElementById(id);
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const pad2 = (n) => String(n).padStart(2, '0');
  const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

  function loadJSON(key, fallback) {
    try { const v = JSON.parse(localStorage.getItem(key)); return v ?? fallback; }
    catch { return fallback; }
  }

  let toastTimer;
  function toast(msg, ms = 2200) {
    const t = $('toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, ms);
  }

  /** Turn what the user typed into a usable URL.
   *  "simbrief.com" -> "https://simbrief.com", "apps/x.html" stays relative. */
  function normalizeUrl(raw) {
    const u = (raw || '').trim();
    if (!u) return '';
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u) || /^(data|blob|about):/i.test(u)) return u;  // has a scheme already
    if (/^(\.{0,2}\/)/.test(u)) return u;                    // ./ ../ /
    if (/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?(\/|$)/i.test(u)) return 'http://' + u;  // local network devices
    const segs = u.split('/');
    const first = segs[0];
    const looksLikeDomain = first.includes('.') && (segs.length > 1 || !/\.html?$/i.test(first));
    return looksLikeDomain ? 'https://' + u : u;
  }
  function getPcBase() {
    let custom = (localStorage.getItem('efb.pcBase') || '').trim();
    if (!NATIVE && (location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      return location.origin;
    }
    if (custom) {
      let url = /^https?:\/\//i.test(custom) ? custom.replace(/\/$/, '') : `http://${custom}`.replace(/\/$/, '');
      if (!/:\d+$/.test(url)) url += ':8088';
      return url;
    }
    if (!NATIVE && location.protocol.startsWith('http')) {
      return location.origin;
    }
    return '';
  }

  function getPcHost() {
    const base = getPcBase();
    if (!base) return '';
    try {
      return new URL(base).hostname;
    } catch {
      return base.replace(/^https?:\/\//, '').split(/[:/]/)[0];
    }
  }

  function resolveUrl(u) {
    if (!u) return '';
    const host = getPcHost();
    if (host) {
      u = u.replaceAll('{SIM_PC}', host);
    } else {
      u = u.replaceAll('{SIM_PC}', 'localhost');
    }
    return u;
  }

  const absUrl = (u) => {
    u = resolveUrl(u);
    try { return new URL(u, location.href).href; } catch { return u; }
  };
  const isCrossOrigin = (u) => {
    try { return new URL(absUrl(u)).origin !== location.origin; } catch { return true; }
  };

  /* ---------------- state ---------------- */
  const savedStamp = +(localStorage.getItem(LS_STAMP) || 0);
  const useDefaults = DEFAULT_STAMP > savedStamp;
  let apps = (!useDefaults && loadJSON(LS_APPS, null)) || clone(DEFAULT_APPS);
  let settings = Object.assign({}, DEFAULT_SETTINGS, useDefaults ? {} : loadJSON(LS_SETTINGS, {}));
  if (useDefaults) {
    localStorage.setItem(LS_APPS, JSON.stringify(apps));
    localStorage.setItem(LS_SETTINGS, JSON.stringify(settings));
    localStorage.setItem(LS_STAMP, String(DEFAULT_STAMP));
    localStorage.removeItem(LS_DIRTY);
    try {
      localStorage.removeItem('efb.simbrief.activeFlight');
      localStorage.removeItem('efb.calc.rwyOverrides.v1');
      localStorage.removeItem('efb.calc.lastIcao.v1');
    } catch {}
  }
  const running = new Map();   // appId -> { iframe, blobUrl }
  let activeId = null;
  let editing = false;
  let lastHomeAt = 0;

  const nextSyncStamp = () => Math.max(Date.now(), +(localStorage.getItem(LS_STAMP) || 0) + 1, DEFAULT_STAMP + 1);
  const saveApps = (force = false) => {
    const now = nextSyncStamp();
    localStorage.setItem(LS_STAMP, String(now));
    localStorage.setItem(LS_DIRTY, '1');
    localStorage.setItem(LS_APPS, JSON.stringify(apps));
    syncDefaultsToDisk(now, force);
  };
  const saveSettings = (force = false) => {
    const now = nextSyncStamp();
    localStorage.setItem(LS_STAMP, String(now));
    localStorage.setItem(LS_DIRTY, '1');
    localStorage.setItem(LS_SETTINGS, JSON.stringify(settings));
    syncDefaultsToDisk(now, force);
  };
  const findApp = (id) => apps.find((a) => a.id === id);

  // Two-way sync between Tablet Android App and PC Web Version
  const PC_SERVER = () => getPcBase();
  const apiUrl = (path) => {
    const base = PC_SERVER();
    return base ? `${base}/${path}` : path;
  };

  function syncDefaultsToDisk(stamp = nextSyncStamp(), force = false) {
    if (!location.protocol.startsWith('http') && !PC_SERVER()) return;
    localStorage.setItem(LS_STAMP, String(stamp));
    fetch(apiUrl('api/sync-defaults'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stamp, force: !!force, apps, settings }),
    }).then(async (r) => {
      if (!r.ok) return;
      try {
        const res = await r.json();
        if (res && res.ignored) {
          localStorage.removeItem(LS_DIRTY);
          syncWithServer();
        } else if (res && res.stamp) {
          const appliedStamp = +(res.stamp || 0);
          const curStamp = +(localStorage.getItem(LS_STAMP) || 0);
          if (appliedStamp >= curStamp) {
            localStorage.setItem(LS_STAMP, String(appliedStamp));
            localStorage.removeItem(LS_DIRTY);
          }
        } else {
          localStorage.removeItem(LS_DIRTY);
        }
      } catch {
        localStorage.removeItem(LS_DIRTY);
      }
    }).catch(() => {});
  }

  function ensureBuiltinApps() {
    const dismissed = Array.isArray(settings.dismissedBuiltins) ? settings.dismissedBuiltins : [];
    let changed = false;
    const beforeLen = apps.length;
    apps = apps.filter((a) => !REMOVED_BUILTINS.includes(a.id));
    if (apps.length !== beforeLen) changed = true;
    for (const id of NEW_BUILTINS) {
      if (dismissed.includes(id)) continue;
      const def = DEFAULT_APPS.find((a) => a.id === id);
      if (def && !apps.some((a) => a.id === def.id || a.url === def.url)) {
        const chkIdx = apps.findIndex((a) => a.id === 'chk');
        if (chkIdx >= 0) apps.splice(chkIdx + 1, 0, clone(def));
        else apps.push(clone(def));
        changed = true;
      }
    }
    try { localStorage.removeItem('efb.seededBuiltins.v1'); } catch {}
    return changed;
  }

  let syncingState = false;
  async function syncWithServer() {
    if ((!location.protocol.startsWith('http') && !PC_SERVER()) || syncingState || editing) return;
    syncingState = true;
    try {
      const r = await fetch(apiUrl('api/state?t=' + Date.now()), { cache: 'no-store' });
      if (!r.ok) return;
      const remote = await r.json();
      if (!remote || !Array.isArray(remote.apps)) return;
      const localStamp = +(localStorage.getItem(LS_STAMP) || 0);
      const remoteStamp = +(remote.stamp || 0);
      const isDirty = localStorage.getItem(LS_DIRTY) === '1';
      if (remoteStamp > localStamp || (!isDirty && remoteStamp > 0 && JSON.stringify(remote.apps) !== JSON.stringify(apps))) {
        apps = remote.apps;
        if (remote.settings) settings = Object.assign({}, DEFAULT_SETTINGS, remote.settings);
        localStorage.setItem(LS_APPS, JSON.stringify(apps));
        localStorage.setItem(LS_SETTINGS, JSON.stringify(settings));
        localStorage.setItem(LS_STAMP, String(Math.max(remoteStamp, localStamp)));
        localStorage.removeItem(LS_DIRTY);
        if (ensureBuiltinApps()) saveApps();
        applySettings();
        renderGrid();
      } else if (isDirty && localStamp > remoteStamp) {
        syncDefaultsToDisk(localStamp);
      }
    } catch {} finally {
      syncingState = false;
    }
  }

  /* ---------------- icons ---------------- */
  function renderIcon(el, app) {
    el.textContent = '';
    el.classList.remove('letters');
    el.style.setProperty('--c', app.color || COLORS[0]);
    if (app.iconImg) {
      const img = document.createElement('img');
      img.src = app.iconImg; img.alt = '';
      el.appendChild(img);
      return;
    }
    const txt = (app.icon || '').trim() || (app.name || '?').slice(0, 2).toUpperCase();
    if (/^[A-Za-z0-9]{2,4}$/.test(txt)) el.classList.add('letters');
    el.textContent = txt;
  }

  function appMeta(app) {
    let m;
    if (app.type === 'file') m = 'HTML FILE';
    else if (!isCrossOrigin(app.url)) m = 'LOCAL';
    else { try { m = new URL(absUrl(app.url)).hostname.replace(/^www\./, '').toUpperCase(); } catch { m = 'WEB'; } }
    return app.mode === 'external' ? '↗ ' + m : m;
  }

  /* ================= HOME GRID ================= */
  const grid = $('grid');
  let draggingAppId = null, dragGhost = null, dragMoved = false, dragStartX = 0, dragStartY = 0;

  function renderGrid() {
    grid.textContent = '';
    grid.classList.toggle('editing', editing);
    $('emptyMsg').hidden = apps.length > 0;
    $('btnEdit').classList.toggle('on', editing);
    $('btnEdit').textContent = editing ? 'DONE' : 'EDIT';

    apps.forEach((app, i) => {
      const tile = document.createElement('div');
      tile.className = 'tile' + (running.has(app.id) ? ' running' : '');
      tile.setAttribute('role', 'button');
      tile.tabIndex = 0;
      tile.style.setProperty('--c', app.color);
      tile.dataset.id = app.id;

      const icon = document.createElement('div');
      icon.className = 'tile-icon';
      renderIcon(icon, app);

      const name = document.createElement('div');
      name.className = 'tile-name';
      name.textContent = app.name;

      const meta = document.createElement('div');
      meta.className = 'tile-meta' + (app.mode === 'external' ? ' ext' : '');
      meta.textContent = appMeta(app);

      const ed = document.createElement('div');
      ed.className = 'tile-edit';
      ed.innerHTML =
        `<button data-act="edit" title="Edit app">✎</button>` +
        `<button data-act="del" class="del" title="Delete app">✕</button>`;

      if (draggingAppId === app.id) tile.classList.add('drag-placeholder');

      tile.append(icon, name, meta, ed);
      grid.appendChild(tile);
    });
  }

  // tap / long-press + touch drag-and-drop reordering on tiles
  let pressTimer = null, longPressed = false;

  function cleanupTileDrag(commit = false) {
    if (dragGhost) { dragGhost.remove(); dragGhost = null; }
    const wasDragging = !!draggingAppId && dragMoved;
    draggingAppId = null;
    dragMoved = false;
    if (wasDragging) {
      if (commit) saveApps();
      renderGrid();
    } else {
      grid.querySelectorAll('.drag-placeholder').forEach((el) => el.classList.remove('drag-placeholder'));
    }
  }

  grid.addEventListener('pointerdown', (e) => {
    const tile = e.target.closest('.tile');
    if (!tile) return;
    if (!editing) {
      longPressed = false;
      pressTimer = setTimeout(() => {
        longPressed = true;
        editing = true;
        renderGrid();
        if (navigator.vibrate) navigator.vibrate(30);
      }, 650);
      return;
    }
    // In edit mode: allow dragging unless tapping Edit / Delete buttons
    if (e.target.closest('button')) return;
    const app = findApp(tile.dataset.id);
    if (!app) return;
    draggingAppId = app.id;
    dragMoved = false;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    try { grid.setPointerCapture(e.pointerId); } catch {}
  });

  grid.addEventListener('pointermove', (e) => {
    if (!draggingAppId) return;
    if (!dragMoved && Math.hypot(e.clientX - dragStartX, e.clientY - dragStartY) > 8) {
      dragMoved = true;
      const app = findApp(draggingAppId);
      if (app) {
        dragGhost = document.createElement('div');
        dragGhost.className = 'tile-drag-ghost';
        const gIcon = document.createElement('div');
        gIcon.className = 'tile-icon';
        renderIcon(gIcon, app);
        const gName = document.createElement('div');
        gName.className = 'tile-name';
        gName.textContent = app.name;
        dragGhost.append(gIcon, gName);
        document.body.appendChild(dragGhost);
      }
      renderGrid();
    }
    if (!dragMoved) return;
    e.preventDefault();
    if (dragGhost) {
      dragGhost.style.left = e.clientX + 'px';
      dragGhost.style.top = e.clientY + 'px';
    }
    const overTile = document.elementFromPoint(e.clientX, e.clientY)?.closest('.tile');
    if (overTile && overTile.dataset.id && overTile.dataset.id !== draggingAppId) {
      const fromIdx = apps.findIndex((a) => a.id === draggingAppId);
      const toIdx = apps.findIndex((a) => a.id === overTile.dataset.id);
      if (fromIdx >= 0 && toIdx >= 0 && fromIdx !== toIdx) {
        const [movedApp] = apps.splice(fromIdx, 1);
        apps.splice(toIdx, 0, movedApp);
        renderGrid();
      }
    }
  });

  grid.addEventListener('pointerup', () => {
    clearTimeout(pressTimer);
    if (draggingAppId) {
      const didDrag = dragMoved;
      cleanupTileDrag(true);
      if (didDrag) longPressed = true; // suppress click right after drop
    }
  });
  ['pointercancel', 'pointerleave'].forEach((ev) =>
    grid.addEventListener(ev, () => {
      clearTimeout(pressTimer);
      if (ev === 'pointercancel' && draggingAppId) cleanupTileDrag(true);
    }));
  grid.addEventListener('contextmenu', (e) => e.preventDefault());

  grid.addEventListener('click', (e) => {
    if (Date.now() - lastHomeAt < 450) { e.preventDefault(); e.stopPropagation(); return; }
    if (longPressed) { longPressed = false; return; }
    const tile = e.target.closest('.tile');
    if (!tile) return;
    const app = findApp(tile.dataset.id);
    if (!app) return;
    const act = e.target.closest('button')?.dataset.act;

    if (!editing) { launch(app); return; }

    if (act === 'del') deleteApp(app);
    else openEditor(app);
  });
  grid.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('tile')) { e.preventDefault(); e.target.click(); }
  });

  $('btnEdit').addEventListener('click', () => { editing = !editing; renderGrid(); });
  $('btnAdd').addEventListener('click', () => openEditor(null));

  /* ================= RUNNING APPS ================= */
  const frames = $('frames');

  async function launch(app) {
    if (NATIVE && app.type === 'url' && String(app.url || '').includes('{SIM_PC}') && !getPcHost()) {
      toast(`Searching Wi-Fi for Simulator PC...`, 4000);
      const foundIp = await autoDiscoverPcIp(true);
      if (!foundIp) {
        toast(`Could not auto-find PC — enter your Simulator PC IP in Settings`, 3500);
        $('btnSettings')?.click();
        return;
      }
      toast(`Connected to Simulator PC (${foundIp})`);
    }
    if (app.mode === 'external' || (!NATIVE && app.pcExternal)) { openExternal(app); return; }
    if (running.has(app.id)) { activate(app.id); return; }

    let src, blobUrl = null;
    if (app.type === 'file') {
      const file = await idb.get(app.id).catch(() => null);
      if (!file) { toast('HTML file missing – edit the app and choose the file again'); return; }
      blobUrl = URL.createObjectURL(new Blob([file.html], { type: 'text/html' }));
      src = blobUrl;
    } else {
      src = absUrl(app.url);
    }

    // Android app: websites get their own native full-screen browser under the top bar (nothing can block them)
    if (NATIVE && app.type === 'url' && isCrossOrigin(app.url)) {
      running.set(app.id, { native: true, url: src });
      activate(app.id);
      return;
    }

    const iframe = document.createElement('iframe');
    iframe.setAttribute('allow', 'geolocation; fullscreen; clipboard-read; clipboard-write; screen-wake-lock; autoplay');
    iframe.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
    iframe.title = app.name;
    iframe.src = src;
    frames.appendChild(iframe);
    running.set(app.id, { iframe, blobUrl });
    activate(app.id);

    if (app.type === 'url' && isCrossOrigin(app.url) && !app.embedOk) showHint(app);
  }

  function activate(id) {
    const app = findApp(id);
    if (!app || !running.has(id)) return;
    activeId = id;
    ensureBackGuard();
    $('home').hidden = true;
    $('sbHomeActions').hidden = true;
    $('appview').hidden = false;
    $('sbAppControls').hidden = false;
    running.forEach((r, key) => { if (r.iframe) r.iframe.classList.toggle('active', key === id); });
    if (NATIVE) {
      const r = running.get(id);
      if (r.native) {
        const barPx = Math.round($('statusbar').getBoundingClientRect().bottom * window.devicePixelRatio);
        window.EFBNative.openApp(id, r.url, barPx);
      } else {
        window.EFBNative.hideApps();
        window.EFBNative.setOrb(true);
      }
    }
    renderRunningTabs();
    if ($('embedHint').dataset.app !== id) hideHint();
    renderDock();
  }

  function renderRunningTabs() {
    const wrap = $('sbRunningTabs');
    if (!wrap) return;
    wrap.textContent = '';
    for (const id of running.keys()) {
      const a = findApp(id);
      if (!a) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sb-run-tab' + (id === activeId ? ' active' : '');
      btn.title = `Switch to ${a.name}`;
      const ic = document.createElement('span');
      ic.className = 'ab-icon';
      renderIcon(ic, a);
      const tl = document.createElement('span');
      tl.className = 'ab-title';
      tl.textContent = a.name;
      btn.append(ic, tl);
      btn.addEventListener('click', () => {
        if (id !== activeId) activate(id);
      });
      wrap.appendChild(btn);
    }
  }

  function goHome() {
    lastHomeAt = Date.now();
    activeId = null;
    $('appview').hidden = true;
    $('sbAppControls').hidden = true;
    $('home').hidden = false;
    $('sbHomeActions').hidden = false;
    hideHint();
    if (NATIVE) window.EFBNative.hideApps();
    renderDock();
    renderGrid();
  }
  window.efbGoHome = goHome;

  function closeApp(id) {
    const r = running.get(id);
    if (!r) return;
    if (r.native) window.EFBNative.closeApp(id);
    if (r.iframe) r.iframe.remove();
    if (r.blobUrl) URL.revokeObjectURL(r.blobUrl);
    running.delete(id);
    if (activeId === id) {
      const others = [...running.keys()];
      if (others.length) activate(others[others.length - 1]); else goHome();
    } else {
      renderRunningTabs();
      renderDock();
    }
    renderGrid();
  }

  async function openExternal(app) {
    if (NATIVE && app.type === 'url') { window.EFBNative.openExternal(absUrl(app.url)); return; }
    if (app.type === 'file') {
      const file = await idb.get(app.id).catch(() => null);
      if (!file) { toast('HTML file missing'); return; }
      window.open(URL.createObjectURL(new Blob([file.html], { type: 'text/html' })), '_blank');
    } else {
      window.open(absUrl(app.url), '_blank', 'noopener');
    }
  }

  $('abClose').addEventListener('click', () => activeId && closeApp(activeId));
  $('abReload').addEventListener('click', () => {
    const r = running.get(activeId);
    if (r && r.native) { window.EFBNative.reloadApp(activeId); return; }
    if (r) { const s = r.iframe.src; r.iframe.src = 'about:blank'; setTimeout(() => { r.iframe.src = s; }, 30); }
  });
  $('abExternal').addEventListener('click', () => { const a = findApp(activeId); if (a) openExternal(a); });

  /* embed hint – shown when a 3rd-party site is opened inside the EFB */
  let hintTimer;
  function showHint(app) {
    const h = $('embedHint');
    h.dataset.app = app.id;
    h.hidden = false;
    clearTimeout(hintTimer);
    hintTimer = setTimeout(hideHint, 9000);
  }
  function hideHint() { clearTimeout(hintTimer); $('embedHint').hidden = true; $('embedHint').dataset.app = ''; }
  $('hintDismiss').addEventListener('click', () => {
    const a = findApp($('embedHint').dataset.app);
    if (a) { a.embedOk = true; saveApps(); }   // it works – don't show again for this app
    hideHint();
  });
  $('hintOpenExt').addEventListener('click', () => { const a = findApp($('embedHint').dataset.app); if (a) openExternal(a); hideHint(); });
  $('hintAlwaysExt').addEventListener('click', () => {
    const a = findApp($('embedHint').dataset.app);
    if (!a) return;
    a.mode = 'external'; saveApps();
    closeApp(a.id);
    hideHint();
    openExternal(a);
    toast(a.name + ' will now open outside the EFB');
  });

  /* ================= FLOATING iPad-STYLE HOME BUTTON ================= */
  const orb = $('homeOrb');
  function renderDock() {
    orb.hidden = NATIVE || activeId === null;   // the Android app draws its own native home button
    if (NATIVE) window.EFBNative.setOrb(activeId !== null);
  }

  // Draggable AssistiveTouch-style home button + tap to go home
  (() => {
    const savedPos = loadJSON('efb.orb.pos', null);
    if (savedPos && typeof savedPos.x === 'number' && typeof savedPos.y === 'number') {
      orb.style.left = Math.min(window.innerWidth - 56, Math.max(8, savedPos.x)) + 'px';
      orb.style.top = Math.min(window.innerHeight - 56, Math.max(36, savedPos.y)) + 'px';
      orb.style.right = 'auto';
      orb.style.bottom = 'auto';
    }

    let dragging = false, moved = false, startX = 0, startY = 0, origX = 0, origY = 0;
    orb.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dragging = true; moved = false;
      const rect = orb.getBoundingClientRect();
      startX = e.clientX; startY = e.clientY;
      origX = rect.left; origY = rect.top;
      orb.setPointerCapture(e.pointerId);
    });
    orb.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX, dy = e.clientY - startY;
      if (Math.hypot(dx, dy) > 6) {
        moved = true;
        orb.classList.add('dragging');
        const nx = Math.min(window.innerWidth - 54, Math.max(6, origX + dx));
        const ny = Math.min(window.innerHeight - 54, Math.max(34, origY + dy));
        orb.style.left = nx + 'px';
        orb.style.top = ny + 'px';
        orb.style.right = 'auto';
        orb.style.bottom = 'auto';
      }
    });
    ['pointerup', 'pointercancel'].forEach((ev) => orb.addEventListener(ev, (e) => {
      if (!dragging) return;
      e.preventDefault();
      e.stopPropagation();
      dragging = false;
      orb.classList.remove('dragging');
      if (moved) {
        const rect = orb.getBoundingClientRect();
        localStorage.setItem('efb.orb.pos', JSON.stringify({ x: Math.round(rect.left), y: Math.round(rect.top) }));
      } else {
        lastHomeAt = Date.now();
        setTimeout(goHome, 25);
      }
    }));
    orb.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
  })();
  $('logoBtn')?.addEventListener('click', goHome);

  /* Android back button: go back inside the app first, then to the EFB menu. */
  let guard = false;
  history.replaceState({ efb: 'root' }, '');
  function ensureBackGuard() {
    if (!guard) { history.pushState({ efb: 'guard' }, ''); guard = true; }
  }
  window.addEventListener('popstate', (e) => {
    if (e.state && e.state.efb === 'guard') { guard = true; return; }
    guard = false;
    if (activeId) { goHome(); ensureBackGuard(); }
  });

  /* ================= ADD / EDIT DIALOG ================= */
  const dlg = $('appDialog');
  let editId = null, pendingFile = null, pendingIconImg = null, selColor = COLORS[0];

  // colour swatches
  COLORS.forEach((c) => {
    const b = document.createElement('button');
    b.type = 'button'; b.dataset.c = c;
    b.style.setProperty('--c', c);
    b.title = c;
    $('colorChoices').appendChild(b);
  });
  $('colorChoices').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    selColor = b.dataset.c;
    updateEditorUI();
  });

  const formType = () => dlg.querySelector('input[name="fType"]:checked').value;
  const formMode = () => dlg.querySelector('input[name="fMode"]:checked').value;

  function updateEditorUI() {
    const isFile = formType() === 'file';
    $('rowUrl').hidden = isFile;
    $('rowFile').hidden = !isFile;
    [...$('colorChoices').children].forEach((b) => b.classList.toggle('sel', b.dataset.c === selColor));
    renderIcon($('iconPreview'), {
      name: $('fName').value || '?', icon: $('fIcon').value, iconImg: pendingIconImg, color: selColor,
    });
    $('btnClearIconImg').hidden = !pendingIconImg;
  }

  function openEditor(app) {
    editId = app ? app.id : null;
    pendingFile = null;
    pendingIconImg = app ? app.iconImg || null : null;
    selColor = app ? app.color : COLORS[Math.floor(Math.random() * COLORS.length)];
    $('appDialogTitle').textContent = app ? 'EDIT APP' : 'ADD APP';
    $('fName').value = app ? app.name : '';
    $('fUrl').value = app && app.type === 'url' ? app.url : '';
    $('fIcon').value = app ? app.icon || '' : '';
    $('fFile').value = '';
    $('fIconImg').value = '';
    $('fFileInfo').textContent = app && app.type === 'file'
      ? `Current file: ${app.fileName || 'stored'} – choose a new file to replace it.`
      : 'Single-file HTML pages work best (CSS/JS inside the file).';
    dlg.querySelector(`input[name="fType"][value="${app ? app.type : 'url'}"]`).checked = true;
    dlg.querySelector(`input[name="fMode"][value="${app ? app.mode : 'embed'}"]`).checked = true;
    $('btnDeleteApp').hidden = !app;
    updateEditorUI();
    dlg.showModal();
  }

  dlg.querySelectorAll('input[name="fType"]').forEach((r) => r.addEventListener('change', updateEditorUI));
  $('fName').addEventListener('input', updateEditorUI);
  $('fIcon').addEventListener('input', updateEditorUI);
  $('btnCancelApp').addEventListener('click', () => dlg.close());
  $('btnClearIconImg').addEventListener('click', () => { pendingIconImg = null; $('fIconImg').value = ''; updateEditorUI(); });

  $('fFile').addEventListener('change', async () => {
    const f = $('fFile').files[0];
    if (!f) return;
    const html = await f.text();
    pendingFile = { name: f.name, html };
    $('fFileInfo').textContent = `Loaded: ${f.name} (${Math.round(f.size / 1024)} KB)`;
    if (!$('fName').value) { $('fName').value = f.name.replace(/\.html?$/i, '').slice(0, 24); updateEditorUI(); }
  });

  $('fIconImg').addEventListener('change', async () => {
    const f = $('fIconImg').files[0];
    if (!f) return;
    try { pendingIconImg = await imageToDataUrl(f, 128); updateEditorUI(); }
    catch { toast('Could not read that image'); }
  });

  function imageToDataUrl(file, size) {
    return new Promise((res, rej) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = c.height = size;
        const ctx = c.getContext('2d');
        const s = Math.min(img.width, img.height);   // centre-crop to a square
        ctx.drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, size, size);
        URL.revokeObjectURL(url);
        res(c.toDataURL('image/png'));
      };
      img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('bad image')); };
      img.src = url;
    });
  }

  $('appForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const type = formType();
    const name = $('fName').value.trim();
    const existing = editId ? findApp(editId) : null;
    if (!name) { toast('Please enter a name'); return; }

    const app = existing || { id: uid() };
    const url = normalizeUrl($('fUrl').value);
    if (type === 'url' && !url) { toast('Please enter a web address'); $('fUrl').focus(); return; }
    if (type === 'file' && !pendingFile && !(existing && existing.type === 'file')) { toast('Please choose an HTML file'); return; }

    try {
      if (type === 'file' && pendingFile) {
        await idb.set(app.id, pendingFile);
        app.fileName = pendingFile.name;
      }
      if (type === 'url' && existing && existing.type === 'file') {
        await idb.del(app.id);
        delete app.fileName;
      }
    } catch (err) {
      toast('Could not save the file on this device'); console.error(err); return;
    }

    if (existing && (existing.url !== url || existing.type !== type)) delete app.embedOk;
    Object.assign(app, {
      name, type, url: type === 'url' ? url : '',
      icon: $('fIcon').value.trim(), iconImg: pendingIconImg || undefined,
      color: selColor, mode: formMode(),
    });
    if (!existing) apps.push(app);
    saveApps();
    if (running.has(app.id)) closeApp(app.id);   // restart with the new settings
    dlg.close();
    renderGrid();
    toast(existing ? 'App updated' : 'App added');
  });

  $('btnDeleteApp').addEventListener('click', () => {
    const a = findApp(editId);
    if (a) { dlg.close(); deleteApp(a); }
  });

  function deleteApp(app) {
    if (!confirm(`Delete "${app.name}" from the EFB?`)) return;
    closeApp(app.id);
    apps = apps.filter((a) => a.id !== app.id);
    if (NEW_BUILTINS.includes(app.id)) {
      const dismissed = Array.isArray(settings.dismissedBuiltins) ? settings.dismissedBuiltins : [];
      if (!dismissed.includes(app.id)) {
        settings.dismissedBuiltins = [...dismissed, app.id];
        localStorage.setItem(LS_SETTINGS, JSON.stringify(settings));
      }
    }
    if (app.type === 'file') idb.del(app.id).catch(() => {});
    saveApps();
    renderGrid();
  }

  /* ================= SETTINGS ================= */
  const sdlg = $('settingsDialog');
  $('btnSettings').addEventListener('click', () => {
    $('sSimbriefId').value = settings.simbriefId || '';
    $('simbriefStatus').textContent = settings.callsign ? `Active Callsign: ${settings.callsign}` : '';
    $('sDim').value = settings.dim;
    if ($('sIconSize')) $('sIconSize').value = Math.min(108, Math.max(44, +(settings.iconSize || 60)));
    if ($('sIconSizeVal')) $('sIconSizeVal').textContent = Math.min(108, Math.max(44, +(settings.iconSize || 60))) + 'px';
    $('sWake').checked = settings.wake;
    $('sSeconds').checked = settings.seconds;
    $('sWake').disabled = !NATIVE && !('wakeLock' in navigator);
    const baseAbout = `EFB v${VERSION} · ${apps.length} apps · ` +
      (window.matchMedia('(display-mode: fullscreen), (display-mode: standalone)').matches ? 'installed' : 'running in browser');
    $('aboutLine').textContent = baseAbout;
    fetch(apiUrl('api/info')).then((r) => r.json()).then((info) => {
      if (info && info.ip) {
        const p = info.port && info.port !== 80 ? `:${info.port}` : '';
        $('aboutLine').textContent = `${baseAbout} · Tablet address: http://${info.ip}${p}`;
      }
    }).catch(() => {});
    updatePcConnectionUI(false);
    refreshOtaUI();
    sdlg.showModal();
  });

  async function updatePcConnectionUI(test = false) {
    const ipInput = $('sPcIp');
    const statusEl = $('pcIpStatus');
    if (!ipInput || !statusEl) return;

    let pcBase = (localStorage.getItem('efb.pcBase') || '').trim();
    if (pcBase && !ipInput.value) {
      ipInput.value = pcBase.replace(/^https?:\/\//i, '').replace(/\/$/, '');
    }

    const pcRow = $('pcConnectRow') || (ipInput && ipInput.closest('.sb-id-row'));
    if (!NATIVE && location.protocol.startsWith('http')) {
      // Running on PC browser: hide unused IP input & CONNECT button
      if (pcRow) pcRow.hidden = true;
      try {
        const r = await fetch('api/info?t=' + Date.now(), { cache: 'no-store' });
        if (r.ok) {
          const info = await r.json();
          if (info && info.ip) {
            const addr = info.port && info.port !== 80 ? `${info.ip}:${info.port}` : info.ip;
            statusEl.innerHTML = `<span style="color:var(--green)">✓ PC Server Active · Local IP: <b>${addr}</b></span> (Enter this on your tablet to sync)`;
            if (!ipInput.value) ipInput.value = addr;
            return;
          }
        }
      } catch {}
    } else if (pcRow) {
      pcRow.hidden = false;
    }

    let currentVal = ipInput.value.trim().replace(/^https?:\/\//i, '').replace(/\/$/, '');
    if (!currentVal) {
      statusEl.textContent = 'Enter the IP:Port shown on your PC screen (e.g. 192.168.x.x:8088) so this tablet syncs.';
      return;
    }
    if (!/:\d+$/.test(currentVal)) {
      currentVal += ':8088';
      ipInput.value = currentVal;
    }

    if (test) {
      statusEl.style.color = 'var(--dim)';
      statusEl.textContent = `Testing connection to ${currentVal}...`;
      const target = `http://${currentVal}`;
      const ctl = new AbortController();
      const tm = setTimeout(() => ctl.abort(), 3500);
      try {
        const r = await fetch(`${target}/api/info?t=` + Date.now(), { signal: ctl.signal, cache: 'no-store' });
        clearTimeout(tm);
        if (r.ok) {
          const info = await r.json();
          if (info && info.ok && (!info.app || info.app === 'VirtualEFB')) {
            statusEl.style.color = '';
            const addr = info.ip ? `${info.ip}:${info.port || 8088}` : currentVal;
            statusEl.innerHTML = `<span style="color:var(--green)">✓ Connected to ${info.host || 'Sim PC'} (${addr})</span>`;
            toast(`Connected to ${info.host || 'Sim PC'}`);
            syncWithServer();
            return;
          }
        }
      } catch {}
      clearTimeout(tm);
      statusEl.style.color = '';
      statusEl.innerHTML = `<span style="color:var(--amber)">Saved ${currentVal} (PC not responding - verify Start-EFB.bat is running on PC)</span>`;
    } else {
      statusEl.innerHTML = `Configured: <b>${currentVal}</b> · Tap CONNECT to test`;
    }
  }

  if ($('btnConnectPc')) {
    $('btnConnectPc').addEventListener('click', () => {
      let val = $('sPcIp').value.trim().replace(/^https?:\/\//i, '').replace(/\/$/, '');
      if (!val) {
        localStorage.removeItem('efb.pcBase');
        $('pcIpStatus').textContent = 'Disconnected. Enter your Sim PC IP to reconnect.';
        toast('PC connection cleared');
        return;
      }
      if (!/:\d+$/.test(val)) {
        val += ':8088';
        $('sPcIp').value = val;
      }
      localStorage.setItem('efb.pcBase', 'http://' + val);
      updatePcConnectionUI(true);
    });
  }

  let discoveringPc = null;
  async function getWebRtcSubnetHint() {
    if (typeof RTCPeerConnection === 'undefined') return '';
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      setTimeout(() => finish(''), 500);
      try {
        const pc = new RTCPeerConnection({ iceServers: [] });
        pc.createDataChannel('d');
        pc.onicecandidate = (e) => {
          const cand = e?.candidate?.candidate || '';
          const m = cand.match(/\b((?:192\.168|10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3})\.\d{1,3}\b/);
          if (m) { try { pc.close(); } catch {} finish(m[1]); }
        };
        pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(() => finish(''));
      } catch { finish(''); }
    });
  }

  async function probePcCandidate(ip, timeoutMs = 650) {
    const ctl = new AbortController();
    const tm = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      // Check EFB companion server (:8088) or vPilot Dashboard (:8085)
      const p8088 = fetch(`http://${ip}:8088/api/info`, { signal: ctl.signal, cache: 'no-store' })
        .then((r) => (r.ok ? ip : Promise.reject()));
      const p8085 = fetch(`http://${ip}:8085/`, { mode: 'no-cors', signal: ctl.signal, cache: 'no-store' })
        .then(() => ip);
      const winner = await Promise.any([p8088, p8085]);
      clearTimeout(tm);
      return winner;
    } catch {
      clearTimeout(tm);
      return '';
    }
  }

  async function autoDiscoverPcIp(silent = false) {
    if (discoveringPc) return discoveringPc;
    discoveringPc = (async () => {
      const btn = $('btnAutoFindPc');
      const statusEl = $('pcIpStatus');
      if (btn) { btn.disabled = true; btn.textContent = '...'; }
      if (!silent && statusEl) { statusEl.style.color = 'var(--dim)'; statusEl.textContent = 'Scanning Wi-Fi for Simulator PC (EFB :8088 / vPilot :8085)...'; }

      let found = '';
      // 1. Fast native /24 subnet scanner if supported by installed APK
      if (NATIVE && typeof window.EFBNative.discoverSimPcAsync === 'function') {
        found = await new Promise((resolve) => {
          const t = setTimeout(() => resolve(''), 4500);
          window.__onPcDiscovered = (ip) => { clearTimeout(t); resolve(ip || ''); };
          try { window.EFBNative.discoverSimPcAsync(); } catch { clearTimeout(t); resolve(''); }
        });
      }

      // 2. Fallback pure-JS parallel subnet scan (works on OTA-updated v2.4 APKs)
      if (!found) {
        const hint = await getWebRtcSubnetHint();
        const subnets = [...new Set([hint, '192.168.1', '192.168.0', '192.168.50', '10.0.0'].filter(Boolean))];
        for (const sub of subnets) {
          if (found) break;
          const batchSize = 42;
          for (let start = 1; start <= 254 && !found; start += batchSize) {
            const ips = [];
            for (let h = start; h < start + batchSize && h <= 254; h++) ips.push(`${sub}.${h}`);
            const results = await Promise.all(ips.map((ip) => probePcCandidate(ip, 600)));
            found = results.find(Boolean) || '';
          }
        }
      }

      if (btn) { btn.disabled = false; btn.textContent = 'AUTO'; }

      if (found) {
        localStorage.setItem('efb.pcBase', `http://${found}:8088`);
        if ($('sPcIp')) $('sPcIp').value = `${found}:8088`;
        if (statusEl) statusEl.innerHTML = `<span style="color:var(--green)">✓ Auto-detected Simulator PC: <b>${found}</b></span>`;
        if (!silent) toast(`Found Simulator PC at ${found}`);
        syncWithServer();
        return found;
      }

      if (!silent && statusEl) {
        statusEl.style.color = 'var(--amber)';
        statusEl.textContent = 'Could not auto-detect PC on Wi-Fi. Make sure Start-EFB.bat or vPilot is running, or type your PC IP manually.';
      }
      return '';
    })().finally(() => { discoveringPc = null; });
    return discoveringPc;
  }

  if ($('btnAutoFindPc')) {
    $('btnAutoFindPc').addEventListener('click', () => autoDiscoverPcIp(false));
  }
  if ($('sPcIp')) {
    $('sPcIp').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        $('btnConnectPc').click();
      }
    });
  }

  /* ---------------- OTA APP UPDATES (Tablet + PC) ---------------- */
  let pendingOta = null;

  function compareSemver(a, b) {
    if (String(a || '').toLowerCase() === String(b || '').toLowerCase()) return 0;
    const pa = String(a || '').split('-')[0].split('.').map((x) => parseInt(x, 10) || 0);
    const pb = String(b || '').split('-')[0].split('.').map((x) => parseInt(x, 10) || 0);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
      const na = pa[i] || 0, nb = pb[i] || 0;
      if (na !== nb) return na > nb ? 1 : -1;
    }
    const aPre = String(a || '').includes('-');
    const bPre = String(b || '').includes('-');
    if (aPre && !bPre) return -1;
    if (!aPre && bPre) return 1;
    return String(a || '').localeCompare(String(b || ''));
  }

  function getNativeOtaInfo() {
    if (!NATIVE || typeof window.EFBNative.otaInfo !== 'function') return null;
    try { return JSON.parse(window.EFBNative.otaInfo()); } catch { return null; }
  }

  function getOtaUrl() {
    try { localStorage.removeItem('efb.otaUrl.v1'); } catch {}
    return DEFAULT_OTA_URL;
  }

  function refreshOtaUI() {
    const verLine = $('otaVersionLine');
    const btnRollback = $('btnOtaRollback');
    if (!verLine) return;

    const info = getNativeOtaInfo();
    if (NATIVE) {
      if (info) {
        const mode = info.isOtaActive ? `OTA (${info.activeSource || 'ota'})` : 'Built-in APK';
        verLine.textContent = `Installed: v${VERSION} · ${mode} · Native API v${info.nativeVersion}`;
        if (btnRollback) btnRollback.hidden = !info.isOtaActive;
      } else {
        verLine.textContent = `Installed: v${VERSION} · Legacy APK (update APK once to enable OTA)`;
        if (btnRollback) btnRollback.hidden = true;
      }
    } else {
      verLine.textContent = `Installed: v${VERSION} · PC Companion Server`;
      if (btnRollback) btnRollback.hidden = true;
    }
  }

  async function checkForOtaUpdate(silent = false) {
    const statusEl = $('otaStatus');
    const btnCheck = $('btnCheckOta');
    const btnInstall = $('btnInstallOta');
    const baseUrl = getOtaUrl();

    if (btnCheck && !silent) { btnCheck.disabled = true; btnCheck.textContent = 'CHECKING...'; }
    if (statusEl && !silent) { statusEl.style.color = 'var(--dim)'; statusEl.textContent = 'Checking GitHub for updates...'; }
    pendingOta = null;
    if (btnInstall) btnInstall.hidden = true;
    if ($('btnUpdatePill')) $('btnUpdatePill').hidden = true;

    try {
      let data;
      if (NATIVE) {
        const manifestUrl = /\.json$/i.test(baseUrl) ? baseUrl : `${baseUrl}/ota-manifest.json`;
        const sep = manifestUrl.includes('?') ? '&' : '?';
        const raw = window.EFBNative.fetchUrl(`${manifestUrl}${sep}t=${Date.now()}`);
        if (!raw) throw new Error('Could not reach update server');
        const m = JSON.parse(raw);
        const manifestBase = manifestUrl.slice(0, manifestUrl.lastIndexOf('/'));
        const bFile = m.bundleFile || 'efb-web-bundle.zip';
        const bundleUrl = /^https?:\/\//i.test(bFile) ? bFile : `${manifestBase}/${bFile.replace(/^\/+/, '')}`;
        data = {
          ok: true,
          currentVersion: VERSION,
          remoteVersion: m.version || '',
          updateAvailable: compareSemver(m.version, VERSION) > 0,
          minNativeVersion: +(m.minNativeVersion || 1),
          notes: m.notes || '',
          bundleUrl,
          bundleSize: +(m.bundleSize || 0),
          bundleSha256: (m.bundleSha256 || '').toLowerCase(),
        };
      } else {
        const r = await fetch(`api/ota/check?url=${encodeURIComponent(baseUrl)}&t=${Date.now()}`, { cache: 'no-store' });
        data = await r.json();
        if (!r.ok || !data.ok) throw new Error(data.error || `HTTP ${r.status}`);
      }

      const nativeVer = NATIVE ? (window.EFBNative.version ? window.EFBNative.version() : 1) : 99;
      if (NATIVE && data.minNativeVersion > nativeVer) {
        if (statusEl) {
          statusEl.style.color = 'var(--amber)';
          statusEl.textContent = `v${data.remoteVersion} requires a newer EFB.apk (native API v${data.minNativeVersion}).`;
        }
        if (!silent) toast(`v${data.remoteVersion} requires a new APK`);
        return;
      }

      if (data.updateAvailable) {
        pendingOta = data;
        const sizeKb = data.bundleSize ? ` (${Math.round(data.bundleSize / 1024)} KB)` : '';
        const firstNote = data.notes ? String(data.notes).split('\n')[0].replace(/^[•\-*]\s*/, '') : '';
        const notes = firstNote ? ` · ${firstNote}` : '';
        if (statusEl) {
          statusEl.style.color = 'var(--green)';
          statusEl.textContent = `Update available: v${data.remoteVersion}${sizeKb}${notes}`;
        }
        if (btnInstall) {
          btnInstall.textContent = `INSTALL v${data.remoteVersion}`;
          btnInstall.hidden = false;
        }
        if ($('btnUpdatePill')) {
          $('btnUpdatePill').textContent = `↑ UPDATE v${data.remoteVersion}`;
          $('btnUpdatePill').disabled = false;
          $('btnUpdatePill').hidden = false;
        }
        toast(`Update v${data.remoteVersion} available`, 3500);
      } else {
        if (!silent && statusEl) {
          statusEl.style.color = 'var(--green)';
          statusEl.textContent = `Up to date (v${VERSION}).`;
        }
      }
    } catch (err) {
      if (!silent && statusEl) {
        statusEl.style.color = 'var(--red)';
        statusEl.textContent = `Update check failed: ${err.message || err}`;
      }
    } finally {
      if (btnCheck) { btnCheck.disabled = false; btnCheck.textContent = 'CHECK FOR UPDATES'; }
      refreshOtaUI();
    }
  }

  async function installOtaUpdate() {
    if (!pendingOta) return;
    const statusEl = $('otaStatus');
    const btnInstall = $('btnInstallOta');
    if (btnInstall) { btnInstall.disabled = true; btnInstall.textContent = 'INSTALLING...'; }
    if ($('btnUpdatePill')) { $('btnUpdatePill').disabled = true; $('btnUpdatePill').textContent = 'UPDATING...'; }

    if (NATIVE) {
      if (typeof window.EFBNative.otaInstallZip !== 'function') {
        if (statusEl) {
          statusEl.style.color = 'var(--red)';
          statusEl.textContent = 'This APK does not support OTA yet. Install the v2.4 APK once.';
        }
        if (btnInstall) { btnInstall.disabled = false; btnInstall.textContent = 'INSTALL UPDATE'; }
        return;
      }
      const src = /github\.com/i.test(pendingOta.bundleUrl) ? 'github' : 'local';
      window.EFBNative.otaInstallZip(pendingOta.bundleUrl, pendingOta.bundleSha256, pendingOta.remoteVersion, src);
      return;
    }

    // PC Companion Server apply
    if (statusEl) { statusEl.style.color = 'var(--dim)'; statusEl.textContent = 'Downloading & verifying bundle on PC...'; }
    try {
      const r = await fetch('api/ota/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bundleUrl: pendingOta.bundleUrl, sha256: pendingOta.bundleSha256 }),
      });
      const res = await r.json();
      if (!r.ok || !res.ok) throw new Error(res.error || `HTTP ${r.status}`);
      if (statusEl) {
        statusEl.style.color = 'var(--green)';
        statusEl.textContent = `Updated to v${res.version} (${res.filesUpdated} files). Reloading...`;
      }
      toast(`Updated to v${res.version} — reloading...`);
      setTimeout(() => location.reload(), 900);
    } catch (err) {
      if (statusEl) {
        statusEl.style.color = 'var(--red)';
        statusEl.textContent = `Install failed: ${err.message || err}`;
      }
      if (btnInstall) { btnInstall.disabled = false; btnInstall.textContent = `INSTALL v${pendingOta.remoteVersion}`; }
      if ($('btnUpdatePill')) { $('btnUpdatePill').disabled = false; $('btnUpdatePill').textContent = `↑ UPDATE v${pendingOta.remoteVersion}`; }
    }
  }

  window.onOtaProgress = (ev) => {
    const statusEl = $('otaStatus');
    const btnInstall = $('btnInstallOta');
    if (!ev) return;
    if (ev.status === 'ready') {
      if (statusEl) { statusEl.style.color = 'var(--green)'; statusEl.textContent = `${ev.message} · Reloading...`; }
      toast(ev.message || 'Update installed — reloading...');
      setTimeout(() => {
        if (NATIVE && typeof window.EFBNative.reloadShell === 'function') window.EFBNative.reloadShell();
        else location.reload();
      }, 900);
    } else if (ev.status === 'error') {
      if (statusEl) { statusEl.style.color = 'var(--red)'; statusEl.textContent = `Install failed: ${ev.message}`; }
      if (btnInstall) { btnInstall.disabled = false; btnInstall.textContent = 'INSTALL UPDATE'; }
      if ($('btnUpdatePill') && pendingOta) { $('btnUpdatePill').disabled = false; $('btnUpdatePill').textContent = `↑ UPDATE v${pendingOta.remoteVersion}`; }
      toast(`Update failed: ${ev.message}`, 3500);
    } else {
      if (statusEl) { statusEl.style.color = 'var(--dim)'; statusEl.textContent = `${ev.message} (${ev.pct || 0}%)`; }
      if ($('btnUpdatePill') && !$('btnUpdatePill').hidden) $('btnUpdatePill').textContent = `UPDATING ${ev.pct || 0}%`;
    }
  };

  const clDlg = $('changelogDialog');

  function renderChangelogEntries(entries) {
    const list = $('clList');
    if (!list) return;
    list.textContent = '';
    entries.forEach((en) => {
      const box = document.createElement('div');
      box.className = 'cl-entry';
      const head = document.createElement('div');
      head.className = 'cl-head';
      const ver = document.createElement('span');
      ver.className = 'cl-ver';
      ver.textContent = 'v' + String(en.version || '').replace(/^v/i, '');
      if (String(en.version) === VERSION) ver.textContent += ' (INSTALLED)';
      const dt = document.createElement('span');
      dt.className = 'cl-date';
      dt.textContent = en.date || '';
      head.append(ver, dt);
      const ul = document.createElement('ul');
      ul.className = 'cl-items';
      (en.changes || []).forEach((line) => {
        const li = document.createElement('li');
        li.textContent = line;
        ul.appendChild(li);
      });
      box.append(head, ul);
      list.appendChild(box);
    });
  }

  async function openChangelogDialog() {
    if (!clDlg) return;
    if ($('clDialogTitle')) $('clDialogTitle').textContent = 'CHANGELOG';
    if ($('btnClInstall')) $('btnClInstall').hidden = true;
    const list = $('clList');
    if (list) list.innerHTML = '<p class="help">Loading changelog...</p>';
    clDlg.showModal();
    try {
      const r = await fetch('js/changelog.json?t=' + Date.now(), { cache: 'no-store' });
      const entries = await r.json();
      if (Array.isArray(entries) && entries.length) renderChangelogEntries(entries);
      else if (list) list.innerHTML = '<p class="help">No changelog entries found.</p>';
    } catch {
      if (list) list.innerHTML = '<p class="help">Could not load changelog.</p>';
    }
  }

  function openUpdatePromptDialog() {
    if (!pendingOta) return;
    if (!clDlg) {
      if (!confirm(`Update EFB to v${pendingOta.remoteVersion} now?\n\nYour apps, checklists, and settings will be kept.`)) return;
      installOtaUpdate();
      return;
    }
    if ($('clDialogTitle')) $('clDialogTitle').textContent = `UPDATE AVAILABLE · v${pendingOta.remoteVersion}`;
    const rawNotes = String(pendingOta.notes || '').trim();
    const lines = rawNotes
      ? rawNotes.split(/\r?\n/).map((s) => s.replace(/^[•\-*]\s*/, '').trim()).filter(Boolean)
      : [`EFB v${pendingOta.remoteVersion} is ready to install.`];
    const sizeKb = pendingOta.bundleSize ? `${Math.round(pendingOta.bundleSize / 1024)} KB` : '';
    renderChangelogEntries([{ version: pendingOta.remoteVersion, date: sizeKb, changes: lines }]);
    if ($('btnClInstall')) {
      $('btnClInstall').textContent = `INSTALL v${pendingOta.remoteVersion}`;
      $('btnClInstall').hidden = false;
    }
    clDlg.showModal();
  }

  if ($('btnCheckOta')) $('btnCheckOta').addEventListener('click', () => checkForOtaUpdate(false));
  if ($('btnChangelog')) $('btnChangelog').addEventListener('click', () => openChangelogDialog());
  if ($('btnInstallOta')) $('btnInstallOta').addEventListener('click', () => installOtaUpdate());
  if ($('btnClInstall')) {
    $('btnClInstall').addEventListener('click', () => {
      if (clDlg && clDlg.open) clDlg.close();
      installOtaUpdate();
    });
  }
  if ($('btnUpdatePill')) {
    $('btnUpdatePill').addEventListener('click', () => openUpdatePromptDialog());
  }
  if ($('btnOtaRollback')) {
    $('btnOtaRollback').addEventListener('click', () => {
      if (!confirm('Revert to the built-in APK version? Your apps, checklists, and settings will be kept.')) return;
      if (NATIVE && typeof window.EFBNative.otaRollback === 'function') window.EFBNative.otaRollback();
    });
  }
  if ($('sOtaUrl')) {
    $('sOtaUrl').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); $('btnCheckOta').click(); }
    });
  }

  async function fetchSimbriefCallsign(silent = false) {
    const inputVal = $('sSimbriefId') ? $('sSimbriefId').value.trim() : '';
    const id = sdlg.open ? inputVal : (inputVal || settings.simbriefId || '').trim();
    settings.simbriefId = id;
    saveSettings();
    if (!id) {
      settings.callsign = '';
      saveSettings();
      applySettings();
      if ($('simbriefStatus')) $('simbriefStatus').textContent = '';
      return;
    }
    const statusEl = $('simbriefStatus');
    const btn = $('btnFetchSimbrief');
    if (btn) { btn.disabled = true; btn.textContent = '...'; }
    if (statusEl && !silent) { statusEl.style.color = 'var(--dim)'; statusEl.textContent = 'Fetching SimBrief OFP...'; }

    try {
      const param = /^\d+$/.test(id) ? `userid=${encodeURIComponent(id)}` : `username=${encodeURIComponent(id)}`;
      const r = await fetch(`https://www.simbrief.com/api/xml.fetcher.php?${param}&json=1&t=${Date.now()}`, { cache: 'no-store' });
      const data = await r.json();
      if (!r.ok || data?.fetch?.status !== 'Success') {
        throw new Error(data?.fetch?.status || 'No active SimBrief OFP found for this ID');
      }
      const cs =
        (typeof data?.atc?.callsign === 'string' && data.atc.callsign.trim()) ||
        ((typeof data?.general?.icao_airline === 'string' ? data.general.icao_airline : '') +
         (typeof data?.general?.flight_number === 'string' ? data.general.flight_number : '')).trim() ||
        (typeof data?.aircraft?.reg === 'string' && data.aircraft.reg.trim()) ||
        '';
      settings.callsign = cs.toUpperCase();
      saveSettings();
      applySettings();
      const orig = typeof data?.origin?.icao_code === 'string' ? data.origin.icao_code : '';
      const origRwy = typeof data?.origin?.plan_rwy === 'string' ? data.origin.plan_rwy : '';
      const dest = typeof data?.destination?.icao_code === 'string' ? data.destination.icao_code : '';

      const destRwy = typeof data?.destination?.plan_rwy === 'string' ? data.destination.plan_rwy : '';

      // Extract Navigraph runway magnetic headings from SimBrief TLR
      const toList = (x) => (!x ? [] : Array.isArray(x) ? x : [x]);
      const runwaysFound = {};
      toList(data?.tlr?.takeoff?.runway).forEach((r) => {
        const id = (r.identifier || '').trim().toUpperCase();
        const mag = parseInt(r.magnetic_course || r.mag_course || r.heading_mag, 10);
        if (orig && id && !isNaN(mag) && mag >= 1 && mag <= 360) runwaysFound[`${orig}:${id}`] = mag;
      });
      toList(data?.tlr?.landing?.runway).forEach((r) => {
        const id = (r.identifier || '').trim().toUpperCase();
        const mag = parseInt(r.magnetic_course || r.mag_course || r.heading_mag, 10);
        if (dest && id && !isNaN(mag) && mag >= 1 && mag <= 360) runwaysFound[`${dest}:${id}`] = mag;
      });

      const flightInfo = {
        callsign: cs,
        orig,
        origRwy,
        dest,
        destRwy,
        runways: runwaysFound,
        updatedAt: Date.now()
      };
      try {
        localStorage.setItem('efb.simbrief.activeFlight', JSON.stringify(flightInfo));
        if (Object.keys(runwaysFound).length > 0) {
          const ov = JSON.parse(localStorage.getItem('efb.calc.rwyOverrides.v1') || '{}');
          Object.assign(ov, runwaysFound);
          localStorage.setItem('efb.calc.rwyOverrides.v1', JSON.stringify(ov));
        }
      } catch {}

      const routeInfo = orig && dest ? ` (${orig} → ${dest})` : '';
      if (statusEl) {
        statusEl.style.color = 'var(--green)';
        statusEl.textContent = cs ? `Active Callsign: ${settings.callsign}${routeInfo}` : 'OFP found, but no callsign set';
      }
      if (!silent && cs) toast(`Callsign set to ${settings.callsign}`);
    } catch (err) {
      if (statusEl && !silent) {
        statusEl.style.color = 'var(--red)';
        statusEl.textContent = err.message || 'Could not fetch SimBrief data';
      }
      if (!silent) toast('SimBrief fetch failed');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'FETCH'; }
    }
  }

  // Save SimBrief Pilot ID immediately as you type so it is always remembered
  $('sSimbriefId').addEventListener('input', () => {
    settings.simbriefId = $('sSimbriefId').value.trim();
    saveSettings();
  });
  $('btnFetchSimbrief').addEventListener('click', () => fetchSimbriefCallsign(false));
  $('sSimbriefId').addEventListener('change', () => fetchSimbriefCallsign(false));
  $('sbCallsign').addEventListener('click', () => {
    if (settings.simbriefId) fetchSimbriefCallsign(false);
  });
  $('sDim').addEventListener('input', () => { settings.dim = +$('sDim').value; saveSettings(); applySettings(); });
  if ($('sIconSize')) $('sIconSize').addEventListener('input', () => { settings.iconSize = +$('sIconSize').value; saveSettings(); applySettings(); });
  $('sWake').addEventListener('change', () => { settings.wake = $('sWake').checked; saveSettings(); applyWake(); });
  $('sSeconds').addEventListener('change', () => { settings.seconds = $('sSeconds').checked; saveSettings(); tick(); });

  const BG_PRESETS = ['default', 'oled', 'radar', 'slate', 'dusk'];
  const MAX_CUSTOM_BGS = 6;

  function compressBgImage(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Could not read image'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('Invalid image file'));
        img.onload = () => {
          const maxDim = 1024;
          let w = img.naturalWidth || img.width;
          let h = img.naturalHeight || img.height;
          if (w > maxDim || h > maxDim) {
            const scale = maxDim / Math.max(w, h);
            w = Math.round(w * scale);
            h = Math.round(h * scale);
          }
          const c = document.createElement('canvas');
          c.width = w; c.height = h;
          const ctx = c.getContext('2d');
          ctx.drawImage(img, 0, 0, w, h);
          resolve(c.toDataURL('image/jpeg', 0.72));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  function ensureCustomBgsMigrated() {
    if (!Array.isArray(settings.customBgs)) settings.customBgs = [];
    // Migrate v2.4.7 single bgImg into customBgs list
    if (settings.bgImg && !settings.customBgs.some((b) => b.dataUrl === settings.bgImg)) {
      const id = 'bg_' + uid();
      settings.customBgs.push({ id, name: 'PHOTO 1', dataUrl: settings.bgImg });
      if (settings.bg === 'custom') settings.bg = 'custom:' + id;
      settings.bgImg = '';
    }
  }

  function renderCustomBgSwatches() {
    const wrap = $('bgSwatches');
    if (!wrap) return;
    ensureCustomBgsMigrated();
    wrap.querySelectorAll('.bg-swatch[data-custom="1"]').forEach((el) => el.remove());

    settings.customBgs.forEach((item, idx) => {
      const key = 'custom:' + item.id;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'bg-swatch';
      btn.dataset.bg = key;
      btn.dataset.custom = '1';

      const chip = document.createElement('span');
      chip.className = 'bg-swatch-chip';
      chip.style.backgroundImage = `url("${item.dataUrl}")`;

      const lbl = document.createElement('span');
      lbl.textContent = item.name || `PHOTO ${idx + 1}`;

      const del = document.createElement('span');
      del.className = 'bg-swatch-del';
      del.textContent = '×';
      del.title = 'Remove photo';
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        settings.customBgs = settings.customBgs.filter((b) => b.id !== item.id);
        if (settings.bg === key) settings.bg = 'default';
        saveSettings();
        applyBackground();
        toast('Photo removed');
      });

      btn.append(chip, lbl, del);
      btn.addEventListener('click', () => {
        settings.bg = key;
        saveSettings();
        applyBackground();
        toast(`Background: ${lbl.textContent}`);
      });
      wrap.appendChild(btn);
    });
  }

  function applyBackground() {
    ensureCustomBgsMigrated();
    renderCustomBgSwatches();
    const cur = settings.bg || 'default';
    [...BG_PRESETS, 'custom'].forEach((p) => document.body.classList.remove('bg-' + p));

    if (cur.startsWith('custom:')) {
      const id = cur.slice('custom:'.length);
      const found = settings.customBgs.find((b) => b.id === id);
      if (found && found.dataUrl) {
        document.body.classList.add('bg-custom');
        document.body.style.backgroundImage = `linear-gradient(rgba(5,11,20,0.42), rgba(5,11,20,0.42)), url("${found.dataUrl}")`;
      } else {
        settings.bg = 'default';
        document.body.classList.add('bg-default');
        document.body.style.backgroundImage = '';
      }
    } else {
      const preset = BG_PRESETS.includes(cur) ? cur : 'default';
      document.body.classList.add('bg-' + preset);
      document.body.style.backgroundImage = '';
    }

    document.querySelectorAll('#bgSwatches .bg-swatch').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.bg === (settings.bg || 'default'));
    });
  }

  document.querySelectorAll('#bgSwatches .bg-swatch').forEach((btn) => {
    btn.addEventListener('click', () => {
      settings.bg = btn.dataset.bg || 'default';
      saveSettings();
      applyBackground();
      toast(settings.bg === 'default' ? 'Background: Cockpit Blue (Default)' : `Background: ${btn.textContent.trim()}`);
    });
  });
  if ($('btnBgUpload') && $('bgFile')) {
    $('btnBgUpload').addEventListener('click', () => $('bgFile').click());
    $('bgFile').addEventListener('change', async () => {
      const f = $('bgFile').files[0];
      $('bgFile').value = '';
      if (!f) return;
      try {
        ensureCustomBgsMigrated();
        if (settings.customBgs.length >= MAX_CUSTOM_BGS) {
          toast(`Max ${MAX_CUSTOM_BGS} saved photos — remove one with × first`, 3000);
          return;
        }
        toast('Processing background image...');
        const dataUrl = await compressBgImage(f);
        const id = 'bg_' + uid();
        const baseName = (f.name || '').replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9 ]+/g, ' ').trim().toUpperCase().slice(0, 10) || `PHOTO ${settings.customBgs.length + 1}`;
        settings.customBgs.push({ id, name: baseName, dataUrl });
        settings.bg = 'custom:' + id;
        settings.bgImg = '';
        saveSettings();
        applyBackground();
        toast('Photo saved & synced');
      } catch (err) {
        toast(err.message || 'Could not load image');
      }
    });
  }

  function applySettings() {
    if ($('sSimbriefId')) $('sSimbriefId').value = settings.simbriefId || '';
    $('sbCallsign').textContent = settings.callsign || '';
    $('dimmer').style.opacity = settings.dim / 100;
    const iconSz = Math.min(108, Math.max(44, +(settings.iconSize || 60)));
    document.documentElement.style.setProperty('--icon-size', iconSz + 'px');
    if ($('sIconSize')) $('sIconSize').value = iconSz;
    if ($('sIconSizeVal')) $('sIconSizeVal').textContent = iconSz + 'px';
    applyBackground();
  }

  // export / import / reset
  $('btnExport').addEventListener('click', async () => {
    const files = {};
    for (const a of apps) if (a.type === 'file') files[a.id] = await idb.get(a.id).catch(() => null);
    const data = { efbExport: 1, version: VERSION, exported: new Date().toISOString(), apps, files };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `efb-apps-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 5000);
    toast('Apps exported');
  });
  $('btnImport').addEventListener('click', () => $('importFile').click());
  $('importFile').addEventListener('change', async () => {
    const f = $('importFile').files[0];
    $('importFile').value = '';
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      if (!Array.isArray(data.apps)) throw new Error('no apps');
      if (!confirm(`Replace your current apps with ${data.apps.length} apps from this file?`)) return;
      closeAll();
      await idb.clear();
      for (const [id, file] of Object.entries(data.files || {})) if (file) await idb.set(id, file);
      apps = data.apps.filter((a) => a && a.id && a.name);
      saveApps(true); saveSettings(true); renderGrid(); applySettings();
      toast('Apps imported');
    } catch (err) { console.error(err); toast('That is not a valid EFB export file'); }
  });
  $('btnReset').addEventListener('click', async () => {
    if (!confirm('Reset to the default apps? Your own apps will be removed.')) return;
    closeAll();
    await idb.clear().catch(() => {});
    apps = clone(DEFAULT_APPS);
    settings = Object.assign({}, DEFAULT_SETTINGS);
    try {
      localStorage.removeItem('efb.simbrief.activeFlight');
      localStorage.removeItem('efb.calc.rwyOverrides.v1');
      localStorage.removeItem('efb.calc.lastIcao.v1');
    } catch {}
    saveApps(true); saveSettings(true); renderGrid(); applySettings();
    toast('Reset to defaults');
  });
  function closeAll() { [...running.keys()].forEach(closeApp); goHome(); }

  /* ================= STATUS BAR ================= */
  function tick() {
    const d = new Date();
    const hh = pad2(d.getUTCHours()), mm = pad2(d.getUTCMinutes()), ss = pad2(d.getUTCSeconds());
    $('utcClock').textContent = settings.seconds ? `${hh}:${mm}:${ss}Z` : `${hh}:${mm}Z`;
    $('utcDate').textContent = `${pad2(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  }
  function startClock() {
    tick();
    setTimeout(() => { tick(); setInterval(tick, 1000); }, 1000 - (Date.now() % 1000));
  }

  if (navigator.getBattery) {
    navigator.getBattery().then((b) => {
      const el = $('battStatus');
      const upd = () => {
        const pct = Math.round(b.level * 100);
        el.hidden = false;
        el.querySelector('.batt-fill').style.width = pct + '%';
        el.querySelector('.batt').classList.toggle('low', pct <= 30 && pct > 15);
        el.querySelector('.batt').classList.toggle('crit', pct <= 15);
        el.querySelector('.batt-label').textContent = pct + '%' + (b.charging ? '⚡' : '');
      };
      upd();
      b.addEventListener('levelchange', upd);
      b.addEventListener('chargingchange', upd);
    }).catch(() => {});
  }

  // keep screen awake (Wake Lock API, needs HTTPS)
  let wakeLock = null;
  async function applyWake() {
    if (NATIVE) { window.EFBNative.keepAwake(!!settings.wake); return; }
    try {
      if (settings.wake && 'wakeLock' in navigator && document.visibilityState === 'visible') {
        if (!wakeLock) {
          wakeLock = await navigator.wakeLock.request('screen');
          wakeLock.addEventListener('release', () => { wakeLock = null; });
        }
      } else if (!settings.wake && wakeLock) {
        await wakeLock.release(); wakeLock = null;
      }
    } catch (err) { console.warn('Wake lock failed', err); }
  }
  document.addEventListener('visibilitychange', applyWake);

  // full screen toggle
  const fsBtn = $('btnFullscreen');
  if (!document.fullscreenEnabled) fsBtn.hidden = true;
  fsBtn.addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
  });

  /* ================= START ================= */
  window.addEventListener('message', (e) => {
    if (e?.data?.type === 'simbrief-callsign-updated' && e.data.callsign) {
      settings.callsign = e.data.callsign;
      saveSettings();
      applySettings();
    }
  });
  if (NATIVE && typeof window.EFBNative.confirmOtaBoot === 'function') {
    try { window.EFBNative.confirmOtaBoot(); } catch {}
  }
  if (getOtaUrl()) {
    setTimeout(() => checkForOtaUpdate(true), 2500);
  }
  if (ensureBuiltinApps()) saveApps();
  applySettings();
  syncWithServer();
  if (NATIVE && !localStorage.getItem('efb.pcBase')) {
    setTimeout(() => autoDiscoverPcIp(true), 1200);
  }
  window.addEventListener('focus', syncWithServer);
  if (!NATIVE && location.protocol.startsWith('http')) {
    fetch('api/info?t=' + Date.now(), { cache: 'no-store' })
      .then((r) => r.json())
      .then((info) => {
        if (info && info.ip && $('btnServerIpPill')) {
          const addr = info.port && info.port !== 80 ? `${info.ip}:${info.port}` : info.ip;
          $('btnServerIpPill').textContent = 'SYNC IP: ' + addr;
          $('btnServerIpPill').hidden = false;
          $('btnServerIpPill').onclick = () => $('btnSettings').click();
        }
      })
      .catch(() => {});
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') syncWithServer();
  });
  setInterval(() => {
    if (activeId === null && document.visibilityState === 'visible') syncWithServer();
  }, 4000);
  if (settings.simbriefId) fetchSimbriefCallsign(true);
  startClock();
  applyWake();
  renderGrid();
  renderDock();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.getRegistrations().then((regs) => {
      for (const r of regs) r.unregister();
    }).catch(() => {});
    if (window.caches) {
      caches.keys().then((keys) => keys.forEach((k) => caches.delete(k))).catch(() => {});
    }
  }
})();
