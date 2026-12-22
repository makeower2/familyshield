/* FamilyShield Player – prototyp (E0/E4). Vanilla JS (ES2018, bez ?. a ??) kvůli starším TV prohlížečům.
 * Politika přehrávání běží v WASM jádře (fs-core) – stejná logika jako Hub a agenti.
 * OMEZENÍ PROTOTYPU: stav je v localStorage tohoto zařízení. Dítě s přístupem k prohlížeči ho může
 * upravit; skutečné vynucení přijde s Hubem (podepsaná politika). PIN chrání jen toto rozhraní. */
(function () {
  'use strict';
  var Q = new URLSearchParams(location.search);
  var MOCK = Q.get('mock') === '1';
  var STORE = 'fs_state_v1';
  var core = null;
  var state = null;

  // ---------- jádro (WASM) ----------
  function loadCore() {
    return fetch('fs_core.wasm').then(function (r) { return r.arrayBuffer(); })
      .then(function (b) { return WebAssembly.instantiate(b, {}); })
      .then(function (res) { core = res.instance.exports; });
  }
  function call(op, obj) {
    var bytes = new TextEncoder().encode(JSON.stringify(obj));
    var p = core.fs_alloc(bytes.length);
    new Uint8Array(core.memory.buffer, p, bytes.length).set(bytes);
    var rp = core.fs_call(op, p, bytes.length);
    var rl = core.fs_result_len();
    var out = new TextDecoder().decode(new Uint8Array(core.memory.buffer, rp, rl).slice());
    core.fs_free(rp, rl);
    core.fs_free(p, bytes.length);
    return JSON.parse(out);
  }
  function parseUrl(url) { return call(1, { url: url }); }
  function normName(n) { return call(3, { name: n }).normalized; }
  function localPolicy() {
    var s = state, ac = {};
    Object.keys(s.approved_channels).forEach(function (k) { ac[k] = !!s.approved_channels[k].shorts; });
    return {
      mode: s.settings.mode, shorts: s.settings.shorts, approved_channels: ac,
      blocked_channels: Object.keys(s.blocked_channels), approved_videos: Object.keys(s.approved_videos),
      blocked_videos: Object.keys(s.blocked_videos), blocked_channel_names: s.blocked_channel_names
    };
  }
  // Bez spojení s Hubem a bez uložené kopie pravidel platí nejpřísnější možnost: nic se automaticky nepřehraje.
  var STRICT_EMPTY = { mode: 'allowlist', shorts: 'block' };
  function currentPolicy() { return hubOn() ? (hubPolicy || STRICT_EMPTY) : localPolicy(); }
  function decide(video) { return call(2, { policy: currentPolicy(), video: video }); }

  // ---------- Hub ----------
  var hubPolicy = null, hubStatus = '';
  function hubCfg() { try { return JSON.parse(localStorage.getItem('fs_hub') || 'null'); } catch (e) { return null; } }
  function hubOn() { var c = hubCfg(); return !!(c && c.url); }
  var PARENT_IDLE = 10 * 60e3;
  function ptoken() {
    var t = sessionStorage.getItem('fs_ptoken') || '', at = +sessionStorage.getItem('fs_ptoken_at') || 0;
    if (t && Date.now() - at > PARENT_IDLE) { sessionStorage.removeItem('fs_ptoken'); return ''; }
    return t;
  }
  function setPtoken(t) { sessionStorage.setItem('fs_ptoken', t); sessionStorage.setItem('fs_ptoken_at', String(Date.now())); }
  function b64(u) { return btoa(String.fromCharCode.apply(null, new Uint8Array(u))); }
  function unb64(x) { return Uint8Array.from(atob(x), function (c) { return c.charCodeAt(0); }); }
  function pinKey(pin, salt) {
    return crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveKey'])
      .then(function (k) { return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: salt, iterations: 210000 }, k, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']); });
  }
  // Rodičovský token se ukládá jen zašifrovaný PINem (AES-GCM); bez PINu se z něj token nedá získat.
  function saveToken(token, pin) {
    var salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
    return pinKey(pin, salt).then(function (k) { return crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, k, new TextEncoder().encode(token)); })
      .then(function (c) { localStorage.setItem('fs_ptoken_enc', JSON.stringify({ s: b64(salt), i: b64(iv), c: b64(c) })); });
  }
  function loadToken(pin) {
    var e = JSON.parse(localStorage.getItem('fs_ptoken_enc') || 'null');
    if (!e) return Promise.reject(new Error('nic uloženo'));
    return pinKey(pin, unb64(e.s)).then(function (k) { return crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(e.i) }, k, unb64(e.c)); })
      .then(function (b) { return new TextDecoder().decode(b); });
  }
  var hubDownUntil = 0;
  function hubFetch(method, path, body, token) {
    var c = hubCfg();
    // Hub nedostupný (počítač spí, jsme venku): 20 s nečekat na každý dotaz zvlášť, jen /v1/policy zkouší spojení.
    if (Date.now() < hubDownUntil) { var de = new Error('Hub není dostupný'); de.status = 0; return Promise.reject(de); }
    var ctl = new AbortController();
    var timer = setTimeout(function () { ctl.abort(); }, 6000);
    return fetch(c.url.replace(/\/$/, '') + path, {
      method: method, signal: ctl.signal,
      headers: Object.assign({ Authorization: 'Bearer ' + token }, body ? { 'Content-Type': 'application/json' } : {}),
      body: body ? JSON.stringify(body) : undefined
    }).then(function (r) {
      clearTimeout(timer);
      return r.text().then(function (t) {
        var j = null; try { j = JSON.parse(t); } catch (e) { /* prázdné tělo */ }
        if (!r.ok) { var err = new Error('Hub: HTTP ' + r.status + (t && !j ? ' ' + t : '')); err.status = r.status; throw err; }
        return j;
      });
    }, function (e) { clearTimeout(timer); hubDownUntil = Date.now() + 20000; throw e; });
  }
  function dev(method, path, body) { var c = hubCfg(); return hubFetch(method, path, body, (c && c.deviceToken) || ''); }
  function par(method, path, body) { if (ptoken()) setPtoken(ptoken()); return hubFetch(method, path, body, ptoken()); }
  function refreshPolicy() {
    if (!hubOn()) return Promise.resolve();
    try { var cached = JSON.parse(localStorage.getItem('fs_policy_cache') || 'null'); if (cached) hubPolicy = cached.policy; } catch (e) { /* ignorováno */ }
    var c = hubCfg();
    if (!c.deviceToken) { hubStatus = 'Zařízení není spárováno s Hubem (Rodič → Nastavení).'; return Promise.resolve(); }
    return dev('GET', '/v1/policy').then(function (p) {
      hubPolicy = p; hubStatus = ''; hubDownUntil = 0;
      localStorage.setItem('fs_policy_cache', JSON.stringify({ at: Date.now(), policy: p }));
    }).catch(function (e) {
      var at = 0; try { at = JSON.parse(localStorage.getItem('fs_policy_cache') || 'null').at; } catch (x) { /* žádná kopie */ }
      hubStatus = e.status === 401 ? 'Hub odmítl token zařízení.' : (at ? 'Hub není dostupný, platí uložená pravidla z ' + new Date(at).toLocaleString('cs-CZ') + '.' : 'Hub není dostupný a nejsou uložená žádná pravidla – nic se nepřehraje automaticky.');
    });
  }

  // ---------- stav ----------
  function defaults() {
    return {
      pin: null, settings: { mode: 'allowlist', shorts: 'block', apiKey: '' },
      approved_channels: {}, blocked_channels: {}, approved_videos: {}, blocked_videos: {},
      blocked_channel_names: [], queue: [], history: [], meta: {}, seeded: false, kids: true, lists: { 'Oblíbené': [] }, watched: [], chanNames: {}
    };
  }
  function load() {
    try { state = Object.assign(defaults(), JSON.parse(localStorage.getItem(STORE) || '{}')); } catch (e) { state = defaults(); }
  }
  function save() { localStorage.setItem(STORE, JSON.stringify(state)); }
  function seed() {
    if (state.seeded) return Promise.resolve();
    return fetch('seed.json').then(function (r) { return r.json(); }).then(function (j) {
      j.blocked_videos.forEach(function (id) { state.blocked_videos[id] = { reason: 'seed' }; });
      state.blocked_channel_names = j.blocked_channel_names.slice();
      state.seeded = true; save();
    });
  }
  function log(entry) {
    if (hubOn()) { dev('POST', '/v1/history', { media_id: entry.id, title: entry.title, decision: entry.decision, reason: entry.reason }).catch(function () { /* historie je best-effort */ }); return; }
    entry.ts = Date.now();
    state.history.unshift(entry);
    state.history = state.history.slice(0, 200);
    save();
  }

  // ---------- metadata (YouTube Data API v3 nebo mock) ----------
  function isoToSec(d) {
    var m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(d || '');
    return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : null;
  }
  function toMeta(it, forceShort) {
    var sec = isoToSec(it.contentDetails && it.contentDetails.duration);
    var text = (it.snippet.title || '') + ' ' + (it.snippet.description || '');
    var short = !!forceShort || (sec !== null && (sec <= 60 || (sec <= 180 && /#shorts/i.test(text))));
    return {
      id: it.id, title: it.snippet.title, channel_id: it.snippet.channelId, channel_title: it.snippet.channelTitle,
      thumb: (it.snippet.thumbnails && it.snippet.thumbnails.medium && it.snippet.thumbnails.medium.url) || '',
      is_short: short, seconds: sec, made_for_kids: !!(it.status && it.status.madeForKids),
      tags: (it.snippet.tags || []).slice(0, 30), category_id: it.snippet.categoryId || null
    };
  }
  function api(path, params) {
    if (!state.settings.apiKey) return Promise.reject(new Error('Chybí klíč YouTube Data API (Rodič → Nastavení).'));
    var u = 'https://www.googleapis.com/youtube/v3/' + path + '?' + new URLSearchParams(Object.assign({ key: state.settings.apiKey }, params));
    return fetch(u).then(function (r) { if (!r.ok) throw new Error('YouTube API: HTTP ' + r.status); return r.json(); });
  }
  function getMeta(id, forceShort) {
    if (state.meta[id] && Date.now() - state.meta[id].at < 6 * 3600e3) return Promise.resolve(state.meta[id].m);
    var p;
    if (hubOn()) {
      // Klíč YouTube API zná jen Hub; zařízení se ptá Hubu.
      p = dev('GET', '/v1/youtube/videos?ids=' + encodeURIComponent(id)).then(function (j) {
        var m = j && j.items ? j.items[id] : null;
        if (m && forceShort) m.is_short = true;
        return m || null;
      });
    } else if (MOCK) {
      var it = (window.FS_MOCK_META || {})[id];
      p = Promise.resolve(it ? toMeta(it, forceShort) : null);
    } else {
      p = api('videos', { part: 'snippet,contentDetails,status', id: id }).then(function (j) { return j.items && j.items[0] ? toMeta(j.items[0], forceShort) : null; });
    }
    return p.then(function (m) {
      if (m) { state.meta[id] = { at: Date.now(), m: m }; save(); }   // cache metadat (podmínky API: max. 30 dní)
      return m;
    });
  }
  function uploads(channelId) {
    if (hubOn()) return dev('GET', '/v1/youtube/uploads?channel=' + encodeURIComponent(channelId)).then(function (j) { return j.ids || []; });
    if (MOCK) return Promise.resolve(((window.FS_MOCK_UPLOADS || {})[channelId] || []).slice());
    return api('channels', { part: 'contentDetails', id: channelId }).then(function (j) {
      var pl = j.items && j.items[0] && j.items[0].contentDetails.relatedPlaylists.uploads;
      if (!pl) return [];
      return api('playlistItems', { part: 'contentDetails', playlistId: pl, maxResults: 12 });
    }).then(function (j) { return Array.isArray(j) ? j : (j.items || []).map(function (i) { return i.contentDetails.videoId; }); });
  }

  // ---------- pomocné UI ----------
  function h(tag, attrs, kids) {
    var el = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (attrs[k] === null || attrs[k] === undefined) return;
      if (k === 'class') el.className = attrs[k];
      else if (k.indexOf('on') === 0) el.addEventListener(k.slice(2), attrs[k]);
      else el.setAttribute(k, attrs[k]);
    });
    (kids || []).forEach(function (c) { el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return el;
  }
  var app = function () { return document.getElementById('app'); };
  function mount(nodes) { var a = app(); a.textContent = ''; nodes.forEach(function (n) { a.appendChild(n); }); }
  function notice(kind, text) { return h('div', { class: 'notice ' + kind, role: 'status' }, [text]); }
  // Rodič a Ochrana zařízení jsou schované, dokud rodič nezadá PIN (nebo se nepřihlásí tokenem k Hubu).
  function isParent() { return hubOn() ? !!ptoken() : Date.now() < unlockedUntil; }
  function updateNav() {
    var p = isParent(), $ = function (id) { return document.getElementById(id); };
    if ($('navparent')) $('navparent').hidden = !p;
    if ($('lock')) $('lock').hidden = p;
    if ($('lockout')) $('lockout').hidden = !p;
    if ($('protect')) $('protect').hidden = !(p && window.FsApp);
  }
  function setNav(n) { updateNav(); Array.prototype.forEach.call(document.querySelectorAll('nav a'), function (a) { a.classList.toggle('on', a.getAttribute('data-nav') === n); }); }

  // ---------- rozhodnutí o videu ----------
  function evaluate(id, kind, noFetch) {
    var mp = noFetch ? Promise.resolve(state.meta[id] ? state.meta[id].m : null) : getMeta(id, kind === 'shorts');
    return mp.catch(function () { return null; }).then(function (m) {
      if (!m) {
        // bez metadat: jen seznamy rodiče rozhodnou; jinak se ptáme (neznámé = nikdy automaticky přehrát)
        var d0 = decide({ id: id, channel_id: '', is_short: kind === 'shorts', verdict: null });
        if (d0.decision === 'play') d0 = { decision: 'ask', reason: 'metadata nedostupná' };
        return { id: id, meta: null, d: d0 };
      }
      var d = decide({ id: id, channel_id: m.channel_id, channel_title: m.channel_title, is_short: m.is_short, verdict: null, title: m.title, tags: m.tags || [], category_id: m.category_id || null });
      return { id: id, meta: m, d: d };
    });
  }
  var REASON = {
    'video blocked by parent': 'Video zakázal rodič.', 'channel blocked by parent': 'Kanál zakázal rodič.',
    'channel name on parent\'s block list': 'Kanál je na seznamu zakázaných.', 'classified inappropriate': 'Obsah byl vyhodnocen jako nevhodný.',
    'shorts disabled': 'Krátká videa (Shorts) jsou vypnutá.', 'shorts only from channels approved for shorts': 'Shorts jsou povolené jen u vybraných kanálů.',
    'tag blocked by parent': 'Rodič zakázal videa s tímto štítkem.', 'keyword blocked by parent': 'Rodič zakázal videa s tímto slovem v názvu.',
    'category blocked by parent': 'Rodič zakázal tuto kategorii videí.', 'similar to videos blocked by parent': 'Video je podobné videím, která rodič zakázal.',
    'channel not approved': 'Kanál zatím nikdo neschválil.', 'not classified': 'Video zatím nikdo neposoudil.', 'suspicious': 'Video je podezřelé.',
    'suspicious video from approved channel': 'Video z schváleného kanálu je podezřelé.', 'metadata nedostupná': 'Nepodařilo se načíst údaje o videu.'
  };
  function why(d) { return REASON[d.reason] || d.reason || ''; }

  // ---------- katalog videí, doporučování ----------
  var gone = {};
  var VID = /^[A-Za-z0-9_-]{11}$/;
  function autoNext() { return state.autoNext !== false; }
  function kids() { return state.kids !== false; }
  // V dětském režimu se přehraje jen to, co politika výslovně pustí; rodič (dětský režim vypnutý) smí i „neznámé“, nikdy ale zakázané.
  function allowed(r) { return !!(r && r.meta && (r.d.decision === 'play' || (r.d.decision === 'ask' && !kids()))); }
  function fresh(id) { return state.meta[id] && Date.now() - state.meta[id].at < 6 * 3600e3; }
  function trimMeta() {
    var ks = Object.keys(state.meta);
    if (ks.length <= 400) return;
    ks.sort(function (a, b) { return state.meta[a].at - state.meta[b].at; }).slice(0, ks.length - 400).forEach(function (k) { delete state.meta[k]; });
  }
  // Metadata po dávkách (až 50 videí = 1 volání API), ne po jednom.
  function prefetch(ids) {
    var need = [], seen = {};
    ids.forEach(function (id) { if (VID.test(id) && !seen[id] && !gone[id] && !fresh(id)) { seen[id] = 1; need.push(id); } });
    if (!need.length || MOCK) return Promise.resolve();
    var chunks = [];
    for (var i = 0; i < need.length; i += 50) chunks.push(need.slice(i, i + 50));
    return Promise.all(chunks.map(function (c) {
      var p = hubOn()
        ? dev('GET', '/v1/youtube/videos?ids=' + encodeURIComponent(c.join(','))).then(function (j) { return (j && j.items) || {}; })
        : api('videos', { part: 'snippet,contentDetails,status', id: c.join(',') }).then(function (j) { var o = {}; (j.items || []).forEach(function (it) { o[it.id] = toMeta(it, false); }); return o; });
      return p.then(function (o) { c.forEach(function (id) { if (o[id]) state.meta[id] = { at: Date.now(), m: o[id] }; else gone[id] = 1; }); }, function () { /* jednotlivě to zkusí evaluate */ });
    })).then(function () { trimMeta(); save(); });
  }
  function evalMany(ids) {
    var u = [];
    ids.forEach(function (id) { if (VID.test(id) && u.indexOf(id) < 0) u.push(id); });
    return prefetch(u).then(function () { return Promise.all(u.map(function (id) { return evaluate(id, null, !MOCK); })); });
  }
  function popularIds() {
    if (hubOn()) return dev('GET', '/v1/youtube/popular').then(function (j) { return j.ids || []; });
    if (MOCK) return Promise.resolve((window.FS_MOCK_POPULAR || []).slice());
    return api('videos', { part: 'id', chart: 'mostPopular', regionCode: 'CZ', maxResults: 30 }).then(function (j) { return (j.items || []).map(function (i) { return i.id; }); });
  }
  function channelInfo(id, infoOnly) {
    if (hubOn()) return dev('GET', '/v1/youtube/channel?id=' + encodeURIComponent(id) + (infoOnly ? '&info=1' : ''));
    if (MOCK) { var c = (window.FS_MOCK_CHANNELS || {})[id]; return c ? Promise.resolve(c) : Promise.reject(new Error('kanál nenalezen')); }
    return Promise.all([api('channels', { part: 'snippet', id: id }), uploads(id)]).then(function (a) {
      var it = a[0].items && a[0].items[0]; if (!it) throw new Error('kanál nenalezen');
      return { channel: { id: id, title: it.snippet.title, thumb: it.snippet.thumbnails && it.snippet.thumbnails.default && it.snippet.thumbnails.default.url, description: (it.snippet.description || '').slice(0, 300) }, ids: a[1] };
    });
  }
  function noop() { return []; }
  function topTags(n) {
    var c = {};
    (state.watched || []).slice(0, 15).forEach(function (w) { (w.tags || []).forEach(function (t) { t = t.toLowerCase(); c[t] = (c[t] || 0) + 1; }); });
    return Object.keys(c).sort(function (a, b) { return c[b] - c[a]; }).slice(0, n);
  }
  function watchedIds() { var o = {}; (state.watched || []).forEach(function (w) { o[w.id] = 1; }); return o; }
  // Vlastní doporučovač (YouTube už „související videa“ nenabízí): schválené kanály + stejný kanál + štítky/název
  // sledovaného videa + oblíbená témata z historie + populární. Každý kandidát pak projde politikou FamilyShield.
  function chName(c) { return (state.chanNames && state.chanNames[c]) || 'Kanál ' + c.slice(2, 8); }
  function recommend(seed, limit) {
    var cand = {}, jobs = [], pol = currentPolicy();
    function add(ids, w) { (ids || []).forEach(function (id) { cand[id] = (cand[id] || 0) + w; }); }
    // Z velkého počtu povolených kanálů se při každém načtení vezme náhodných 6 (šetří kvótu YouTube), další příště.
    var chs = Object.keys(pol.approved_channels || {});
    for (var i = chs.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)), t = chs[i]; chs[i] = chs[j]; chs[j] = t; }
    var diag = {}; window.__fsRecDiag = diag;
    function track(c, p, w) { diag[c] = { fetched: 0, ok: 0, err: '' }; return p.then(function (ids) { diag[c].fetched = (ids || []).length; (ids || []).forEach(function (id) { chanOf[id] = c; }); add(ids, w); }, function (e) { diag[c].err = (e && e.message) || 'chyba'; }); }
    var chanOf = {};
    chs.slice(0, 6).forEach(function (c) { jobs.push(track(c, uploads(c), 2)); });
    add(Array.isArray(pol.approved_videos) ? pol.approved_videos : [], 2);
    var qs = [];
    if (seed) {
      jobs.push(uploads(seed.channel_id).then(function (ids) { add(ids, 4); }, noop));
      qs.push((seed.tags || []).slice(0, 2).join(' ') || (seed.title || '').split(/\s+/).slice(0, 3).join(' '));
    } else {
      var tg = topTags(2); if (tg.length) qs.push(tg.join(' '));
      jobs.push(popularIds().then(function (ids) { add(ids, 1); }, noop));
    }
    qs.forEach(function (q) { if (q.replace(/\s+/g, '').length >= 2) jobs.push(search(q).then(function (ids) { add(ids, 3); }, noop)); });
    var seen = watchedIds(), want = {};
    (seed ? seed.tags || [] : topTags(5)).forEach(function (t) { want[t.toLowerCase()] = 1; });
    return Promise.all(jobs).then(function () {
      var ids = Object.keys(cand).filter(function (id) { return !seed || id !== seed.id; });
      return evalMany(ids);
    }).then(function (rs) {
      rs.forEach(function (r) { var c = chanOf[r.id]; if (c && diag[c] && allowed(r)) diag[c].ok++; else if (c && diag[c] && r.d) (diag[c].why = diag[c].why || {})[r.d.reason || r.d.decision] = 1; });
      var out = rs.filter(allowed).map(function (r) {
        var m = r.meta, sc = cand[m.id] || 0;
        (m.tags || []).forEach(function (t) { if (want[t.toLowerCase()]) sc += 1; });
        if (seed && m.channel_id === seed.channel_id) sc += 2;
        if (seed && m.category_id && m.category_id === seed.category_id) sc += 1;
        if (seen[m.id]) sc -= 3;
        return { m: m, s: sc };
      });
      out.sort(function (a, b) { return b.s - a.s; });
      // Střídavě z různých kanálů (nejlépe hodnocené z každého), ať nevyhrává jen kanál právě sledovaného videa.
      var groups = {}, order = [];
      out.forEach(function (x) { var k = x.m.channel_id || '?'; if (!groups[k]) { groups[k] = []; order.push(k); } groups[k].push(x.m); });
      var mixed = [];
      for (var round = 0; mixed.length < out.length; round++) {
        order.forEach(function (k) { if (groups[k][round]) mixed.push(groups[k][round]); });
      }
      return mixed.slice(0, limit || 12);
    });
  }

  // ---------- seznamy, historie ----------
  function lists() { if (!state.lists) state.lists = { 'Oblíbené': [] }; return state.lists; }
  function inList(name, id) { return (lists()[name] || []).indexOf(id) >= 0; }
  function toggleList(name, id) {
    var l = lists()[name] = lists()[name] || [], i = l.indexOf(id);
    if (i >= 0) l.splice(i, 1); else l.unshift(id);
    save();
  }
  function pushWatched(m) {
    state.watched = (state.watched || []).filter(function (w) { return w.id !== m.id; });
    state.watched.unshift({ id: m.id, title: m.title, channel_id: m.channel_id, channel_title: m.channel_title, thumb: m.thumb, tags: (m.tags || []).slice(0, 8), at: Date.now() });
    state.watched = state.watched.slice(0, 100);
    save();
  }

  // ---------- obrazovky ----------
  function dur(s) { if (s === null || s === undefined) return ''; var m = Math.floor(s / 60), x = s % 60; return (m >= 60 ? Math.floor(m / 60) + ':' + ('0' + (m % 60)).slice(-2) : m) + ':' + ('0' + x).slice(-2); }
  function card(m, o) {
    o = o || {};
    var fav = h('button', { class: 'fav' + (inList('Oblíbené', m.id) ? ' on' : ''), title: 'Oblíbené', 'aria-label': 'Přidat do oblíbených', onclick: function (ev) { toggleList('Oblíbené', m.id); ev.currentTarget.classList.toggle('on'); } }, ['♥']);
    var thumb = h('div', { class: 'thumb' }, [m.thumb ? h('img', { src: m.thumb, alt: '', loading: 'lazy' }) : h('div', { class: 'nothumb muted' }, ['bez náhledu']), m.seconds ? h('span', { class: 'dur' }, [dur(m.seconds)]) : h('span')]);
    var link = o.noPlay ? thumb : h('a', { href: '#/watch/' + m.id + (m.is_short ? '?s=1' : ''), class: 'tl' }, [thumb]);
    var kids_ = [link,
      o.noPlay ? h('strong', {}, [m.title || m.id]) : h('a', { href: '#/watch/' + m.id + (m.is_short ? '?s=1' : ''), class: 'vt' }, [m.title || m.id]),
      h('div', { class: 'meta' }, [m.channel_id ? h('a', { href: '#/channel/' + m.channel_id, class: 'ch' }, [m.channel_title || 'Kanál']) : h('span'), fav])];
    if (o.noPlay) kids_.push(h('span', { class: 'badge' }, ['čeká na schválení']));
    if (o.onRemove) kids_.push(btn('Odebrat ze seznamu', '', o.onRemove));
    var c = h('div', { class: 'card vcard' }, kids_);
    if (!o.noPlay) c.addEventListener('click', function (ev) {
      if (ev.defaultPrevented || ev.target.closest('a,button')) return;   // odkazy a ♥ si klik řeší samy
      location.hash = '#/watch/' + m.id + (m.is_short ? '?s=1' : '');
    });
    return c;
  }
  function section(title, ids_or_promise, emptyText, opt, firstPaint) {
    var grid = h('div', { class: 'grid' }), out = h('div'), settled = false;
    var sec = h('section', {}, [h('h2', {}, [title]), out, grid]);
    out.appendChild(notice('', 'Načítám…'));
    // Uložená nabídka z minule se ukáže hned, čerstvá ji vzápětí nahradí.
    if (firstPaint) firstPaint.then(function (metas) { if (settled || !metas || !metas.length) return; out.textContent = ''; metas.forEach(function (m) { grid.appendChild(card(m, opt)); }); }, noop);
    ids_or_promise.then(function (metas) {
      settled = true; out.textContent = ''; grid.textContent = '';
      metas.forEach(function (m) { grid.appendChild(card(m, opt)); });
      if (!metas.length) out.appendChild(h('p', { class: 'muted' }, [emptyText]));
    }, function (e) { out.textContent = ''; out.appendChild(notice('block', 'Nepodařilo se načíst: ' + e.message)); });
    return sec;
  }
  function allowedMetas(ids) { return evalMany(ids).then(function (rs) { return rs.filter(allowed).map(function (r) { return r.meta; }); }); }

  function viewHome() {
    setNav('home');
    var pol = currentPolicy(), chans = Object.keys(pol.approved_channels || {});
    var secs = [];
    if (hubOn() && hubStatus) secs.push(notice('block', hubStatus));
    secs.push(h('div', { class: 'row' }, [btn('Aktualizovat ↻', '', function () { doRefresh(); })]));
    var homeIds = (state.home && Date.now() - state.home.at < 24 * 3600e3) ? state.home.ids : [];
    var homeFresh = recommend(null, 12).then(function (ms) {
      if (!ms.length && homeIds.length) return allowedMetas(homeIds);   // Hub nedostupný: zůstane nabídka z minule
      state.home = { at: Date.now(), ids: ms.map(function (m) { return m.id; }) }; save(); return ms; });
    secs.push(section('Doporučeno', homeFresh, 'Zatím nemám co doporučit. Rodič může schválit kanály v sekci Rodič.', null, homeIds.length ? allowedMetas(homeIds) : null));
    if (chans.length) {
      secs.push(h('h2', {}, [h('a', { href: '#/channels', class: 'ch' }, ['Tvoje kanály – zobrazit všechny ›'])]));
      var row = h('div', { class: 'chips' });
      chans.forEach(function (c) { row.appendChild(h('a', { href: '#/channel/' + c, class: 'chip' }, [(state.chanNames && state.chanNames[c]) || 'Kanál ' + c.slice(2, 8)])); });
      secs.push(row);
    }
    secs.push(section('Populární', popularIds().then(allowedMetas), kids() ? 'V dětském režimu se zobrazí jen videa, která rodič schválil.' : 'Nic k zobrazení.'));
    mount(secs);
  }

  function ask(meta, kind, slot) {
    var done = function () { slot.textContent = ''; slot.appendChild(notice('ok', 'Žádost odeslána rodiči.')); };
    var item = { id: meta.id, kind: kind || 'watch', title: meta.title, channel_id: meta.channel_id || '', channel_title: meta.channel_title || '', at: Date.now() };
    if (hubOn()) { dev('POST', '/v1/approvals', { media_id: item.id, kind: item.kind, title: item.title, channel_id: item.channel_id, channel_title: item.channel_title }).then(done, function (e) { slot.textContent = ''; slot.appendChild(notice('block', 'Žádost se nepodařilo odeslat: ' + e.message)); }); return; }
    if (!state.queue.some(function (q) { return q.id === item.id; })) state.queue.push(item);
    save(); done();
  }

  function search(q) {
    if (hubOn()) return dev('GET', '/v1/youtube/search?q=' + encodeURIComponent(q)).then(function (j) { return j.ids || []; });
    if (MOCK) return Promise.resolve(((window.FS_MOCK_SEARCH || {})[q.toLowerCase()] || (window.FS_MOCK_SEARCH || {})['*'] || []).slice());
    return api('search', { part: 'id', type: 'video', q: q, maxResults: 20, safeSearch: 'strict', videoEmbeddable: 'true' })
      .then(function (j) { return (j.items || []).map(function (i) { return i.id && i.id.videoId; }).filter(Boolean); });
  }
  // Výsledky hledání jsou jen kandidáti: každý projde stejným rozhodnutím jako přehrání.
  function viewSearch(q) {
    setNav('home');
    var out = h('div'), grid = h('div', { class: 'grid', id: 'results' });
    mount([h('h1', {}, ['Hledání: ' + q]), out, grid]);
    out.appendChild(notice('', 'Hledám…'));
    var found = 0, lastErr = '';
    search(q).then(function (ids) { found = ids.length; return evalMany(ids); }).then(function (rs) {
      // Výsledky bez metadat se nesmí tiše ztratit: zkusí se načíst jednotlivě a co se nepovede, to se řekne nahlas.
      return Promise.all(rs.map(function (r, i) {
        if (r.meta) return r;
        return evaluate(r.id || '', null, false).then(function (r2) { return r2; }, function (e) { lastErr = e.message; return r; });
      }));
    }).then(function (rs) {
      out.textContent = '';
      var shown = 0, hidden = 0, nometa = 0, why = {};
      rs.forEach(function (r) {
        if (!r.meta) { nometa++; return; }
        if (allowed(r)) { grid.appendChild(card(r.meta)); shown++; }
        else if (r.d.decision === 'ask') {
          shown++;
          var slot = h('div'), c = card(r.meta, { noPlay: true });
          c.appendChild(btn('Požádat o schválení', '', function () { slot.textContent = ''; ask(r.meta, 'watch', slot); }));
          c.appendChild(slot); grid.appendChild(c);
        } else { hidden++; var k = REASON[r.d.reason] || r.d.reason || 'pravidla'; why[k] = (why[k] || 0) + 1; }
      });
      var parts = [];
      if (hidden) parts.push(hidden + ' skryto pravidly (' + Object.keys(why).map(function (k) { return k + ' ×' + why[k]; }).join('; ') + ')');
      if (nometa) parts.push(nometa + ' se nepodařilo načíst' + (lastErr ? ' (' + lastErr + ')' : '') + ' – zkus hledání znovu');
      if (!found) out.appendChild(notice('', 'YouTube k „' + q + '“ nevrátil žádné přehratelné video.'));
      else if (!shown) out.appendChild(notice('', 'Nic vhodného jsem nenašel. ' + parts.join(' · ')));
      else if (parts.length) out.appendChild(h('p', { class: 'muted' }, [parts.join(' · ')]));
    }).catch(function (e) { out.textContent = ''; out.appendChild(notice('block', 'Hledání se nepovedlo: ' + e.message)); });
  }

  function viewChannel(id) {
    setNav('home');
    var head = h('div'), out = h('div'), grid = h('div', { class: 'grid', id: 'chanvideos' });
    mount([head, out, grid]);
    var pol = currentPolicy();
    var blocked = (pol.blocked_channels || []).indexOf(id) >= 0;
    var approved = !!(pol.approved_channels && pol.approved_channels[id] !== undefined);
    out.appendChild(notice('', 'Načítám…'));
    channelInfo(id).then(function (j) {
      var c = j.channel || {};
      state.chanNames = state.chanNames || {}; if (c.title) { state.chanNames[id] = c.title; save(); }
      head.appendChild(h('div', { class: 'chhead' }, [c.thumb ? h('img', { src: c.thumb, alt: '', class: 'chav' }) : h('span'),
        h('div', {}, [h('h1', {}, [c.title || 'Kanál']), blocked ? h('span', { class: 'badge no' }, ['zakázaný kanál']) : approved ? h('span', { class: 'badge ok' }, ['schválený rodičem']) : h('span', { class: 'badge' }, ['neschválený']),
          h('p', { class: 'muted' }, [c.description || ''])])]));
      if (blocked) { out.textContent = ''; out.appendChild(notice('block', 'Tento kanál zakázal rodič.')); return null; }
      return evalMany(j.ids || []).then(function (rs) {
        out.textContent = '';
        var n = 0, asks = 0;
        rs.forEach(function (r) {
          if (allowed(r)) { grid.appendChild(card(r.meta)); n++; }
          else if (r.meta && r.d.decision === 'ask') {
            asks++; var slot = h('div'), cc = card(r.meta, { noPlay: true });
            cc.appendChild(btn('Požádat o schválení', '', function () { slot.textContent = ''; ask(r.meta, 'watch', slot); })); cc.appendChild(slot); grid.appendChild(cc);
          }
        });
        if (!n && !asks) out.appendChild(notice('', 'Na tomto kanálu není nic, co by šlo přehrát.'));
      });
    }).catch(function (e) { out.textContent = ''; out.appendChild(notice('block', 'Kanál se nepodařilo načíst: ' + e.message)); });
  }

  // Všechny kanály, které rodič povolil – na jednom místě, s názvem a obrázkem.
  function viewChannels() {
    setNav('chan');
    var ids = Object.keys(currentPolicy().approved_channels || {}), grid = h('div', { class: 'chgrid', id: 'chlist' });
    mount([h('h1', {}, ['Povolené kanály']), ids.length ? grid : h('p', { class: 'muted' }, ['Rodič zatím žádný kanál nepovolil (Rodič → Žádosti / Pravidla).'])]);
    ids.forEach(function (id) {
      var a = h('a', { href: '#/channel/' + id, class: 'chcard' }, [h('span', { class: 'chav ph' }, ['▶']), h('strong', {}, [(state.chanNames && state.chanNames[id]) || 'Kanál ' + id.slice(2, 8)])]);
      grid.appendChild(a);
      channelInfo(id, true).then(function (j) {
        var c = j.channel || {}; state.chanNames = state.chanNames || {}; if (c.title) { state.chanNames[id] = c.title; save(); }
        a.textContent = ''; a.appendChild(c.thumb ? h('img', { src: c.thumb, alt: '', class: 'chav' }) : h('span', { class: 'chav ph' }, ['▶'])); a.appendChild(h('strong', {}, [c.title || id]));
      }, function () { /* zůstane zástupný název */ });
    });
  }
  function viewFavorites() {
    setNav('fav');
    var body = h('div'), name = h('input', { type: 'text', placeholder: 'Název nového seznamu', 'aria-label': 'Název seznamu', id: 'newlist' });
    function create() { var n = name.value.trim().slice(0, 40); if (!n || lists()[n]) return; lists()[n] = []; save(); viewFavorites(); }
    mount([h('h1', {}, ['Oblíbená videa']), h('div', { class: 'row' }, [name, btn('Vytvořit seznam', 'primary', create)]), body]);
    Object.keys(lists()).forEach(function (ln) {
      var ids = lists()[ln].slice();
      var sec = section(ln + ' (' + ids.length + ')', allowedMetas(ids), 'Seznam je prázdný. Videa přidáš tlačítkem ♥.');
      body.appendChild(sec);
      if (ln !== 'Oblíbené') body.appendChild(btn('Smazat seznam „' + ln + '“', 'bad', function () { delete lists()[ln]; save(); viewFavorites(); }));
    });
  }
  function viewHistory() {
    setNav('hist');
    var w = (state.watched || []).slice();
    var sec = section('Historie sledování', allowedMetas(w.map(function (x) { return x.id; })).then(function (ms) {
      var by = {}; ms.forEach(function (m) { by[m.id] = m; });
      return w.map(function (x) { return by[x.id]; }).filter(Boolean);
    }), 'Zatím jsi nic nesledoval.');
    mount([sec, h('p', {}, [btn('Smazat historii sledování', 'bad', function () { state.watched = []; save(); viewHistory(); })])]);
  }

  var ytReady = null;
  function loadYT() {
    if (ytReady) return ytReady;
    ytReady = new Promise(function (resolve, reject) {
      if (window.YT && window.YT.Player) return resolve();
      var t = setTimeout(function () { reject(new Error('timeout')); }, 10000);
      window.onYouTubeIframeAPIReady = function () { clearTimeout(t); resolve(); };
      var s = document.createElement('script'); s.src = 'https://www.youtube.com/iframe_api'; s.onerror = function () { clearTimeout(t); reject(new Error('load')); };
      document.head.appendChild(s);
    });
    return ytReady;
  }
  var nextTimer = null, foreignTimer = null;
  function viewWatch(id, isShort) {
    setNav('home');
    if (nextTimer) { clearInterval(nextTimer); nextTimer = null; }
    var box = h('div', { id: 'player' }), msg = h('div', { id: 'watchmsg' }), info = h('div'), side = h('div', { class: 'side' });
    mount([h('div', { class: 'watch' }, [h('div', { class: 'main' }, [box, info, msg]), side])]);
    var nextList = [], nextReady = false, waitEnd = false, foreignBusy = false;
    if (foreignTimer) clearInterval(foreignTimer);
    // Přehrávač YouTube má vlastní návrhy videí (jen ze stejného kanálu). Když se v něm pustí jiné video, projde politikou FamilyShield.
    function checkForeign() {
      try {
        var pl = window.__fsPlayer, d = pl && pl.getVideoData && pl.getVideoData();
        if (!d || !d.video_id || d.video_id === id || foreignBusy) return;
        foreignBusy = true; pl.pauseVideo();
        var fid = d.video_id;
        evaluate(fid, null).then(function (r) {
          if (allowed(r)) { location.hash = '#/watch/' + fid + (r.meta && r.meta.is_short ? '?s=1' : ''); return; }
          msg.appendChild(notice('block', 'Toto video nelze přehrát. ' + why(r.d)));
          try { pl.loadVideoById(id); } catch (e) { /* přehrávač zanikl */ }
          foreignBusy = false;
        });
      } catch (e) { /* přehrávač ještě není připravený */ }
    }
    function goNext() { if (nextList.length) location.hash = '#/watch/' + nextList[0].id + (nextList[0].is_short ? '?s=1' : ''); }
    function ended() {
      if (!autoNext()) { msg.appendChild(notice('ok', 'Konec videa. Automatické přehrání dalšího je vypnuté.')); return; }
      if (!nextList.length && !nextReady) { waitEnd = true; return; }
      if (!nextList.length) { msg.appendChild(notice('ok', 'Konec videa. Nemám další vhodné video.')); return; }
      var left = 5, cancel = null, n = notice('ok', '');
      n.id = 'nextnotice';
      function paint() { n.textContent = 'Další video za ' + left + ' s: ' + nextList[0].title + ' '; n.appendChild(btn('Zrušit', '', function () { clearInterval(nextTimer); nextTimer = null; n.textContent = 'Automatické přehrání zrušeno.'; })); n.appendChild(btn('Pustit hned', 'primary', goNext)); }
      paint(); msg.appendChild(n);
      nextTimer = setInterval(function () { left--; if (left <= 0) { clearInterval(nextTimer); nextTimer = null; goNext(); } else paint(); }, 1000);
    }
    window.__fsEnded = ended;
    evaluate(id, isShort ? 'shorts' : null).then(function (r) {
      if (!allowed(r) && r.d.decision === 'ask') {
        var am = r.meta || { id: id, title: id };
        box.remove(); msg.appendChild(notice('', 'Tohle video musí schválit rodič. ' + why(r.d)));
        var slot0 = h('div'); msg.appendChild(btn('Požádat o schválení', 'primary', function () { slot0.textContent = ''; ask(am, isShort ? 'shorts' : 'watch', slot0); })); msg.appendChild(slot0); return;
      }
      if (!allowed(r)) { box.remove(); msg.appendChild(notice('block', 'Toto video nelze přehrát. ' + why(r.d))); log({ id: id, title: r.meta ? r.meta.title : id, decision: r.d.decision, reason: r.d.reason }); return; }
      var m = r.meta;
      var sel = h('select', { id: 'addlist', 'aria-label': 'Přidat do seznamu' }, Object.keys(lists()).map(function (n) { return h('option', { value: n }, [n]); }));
      var favb = h('button', { class: 'fav big' + (inList('Oblíbené', id) ? ' on' : ''), id: 'favbtn', onclick: function (ev) { toggleList('Oblíbené', id); ev.currentTarget.classList.toggle('on'); } }, ['♥ Oblíbené']);
      info.appendChild(h('h1', { id: 'vtitle' }, [m.title]));
      info.appendChild(h('div', { class: 'row' }, [h('a', { href: '#/channel/' + m.channel_id, class: 'ch' }, [m.channel_title || 'Kanál']), favb, sel,
        btn('Přidat do seznamu', '', function () { if (!inList(sel.value, id)) toggleList(sel.value, id); msg.appendChild(notice('ok', 'Přidáno do seznamu „' + sel.value + '“.')); }),
        btn('Další video ▶', 'primary', goNext),
        h('label', { class: 'muted' }, [(function () { var c = h('input', { type: 'checkbox', id: 'autonext' }); c.checked = autoNext(); c.onchange = function () { state.autoNext = c.checked; save(); }; return c; })(), ' Automaticky pustit další'])]));
      if (m.made_for_kids) info.appendChild(h('p', {}, [h('span', { class: 'badge', title: 'Štítek nastavuje autor videa; není zárukou bezpečí.' }, ['štítek „pro děti“ od autora – není záruka'])]));
      pushWatched(m);
      log({ id: id, title: m.title, decision: 'play', reason: '' });
      side.appendChild(h('h2', {}, ['Další videa']));
      var sl = h('div', { id: 'sidelist' }, [notice('', 'Načítám…')]); side.appendChild(sl);
      function loadSide() {
        return recommend(m, 10).then(function (ms) {
          sl.textContent = ''; nextList = ms.filter(function (x) { return x.id !== id; }); nextReady = true; if (waitEnd) { waitEnd = false; ended(); }
          if (!ms.length) sl.appendChild(h('p', { class: 'muted' }, ['Žádná další vhodná videa.']));
          var dg = window.__fsRecDiag || {}, bad = Object.keys(dg).filter(function (c) { return c !== m.channel_id && dg[c].ok === 0; });
          if (bad.length) sl.appendChild(h('p', { class: 'muted', id: 'recdiag' }, ['Z ' + bad.length + ' jiných schválených kanálů nepřišlo nic: ' + bad.slice(0, 4).map(function (c) { var d = dg[c]; return chName(c) + ' – ' + (d.err ? 'nepodařilo se načíst (' + d.err + ')' : !d.fetched ? 'kanál nemá videa' : 'všech ' + d.fetched + ' videí je skryto (' + Object.keys(d.why || {}).map(function (k) { return REASON[k] || k; }).join('; ') + ')'); }).join(' · ')]));
          ms.forEach(function (x) { sl.appendChild(card(x)); });
        }, function () { nextReady = true; sl.textContent = ''; if (waitEnd) { waitEnd = false; ended(); } });
      }
      window.__fsRefreshSide = function () { sl.textContent = ''; sl.appendChild(notice('', 'Načítám…')); return loadSide(); };   // zatažení dolů přehrávané video nepřeruší
      side.insertBefore(btn('Aktualizovat ↻', '', function () { window.__fsRefreshSide(); }), sl);
      loadSide();
      if (window.FsVideo && window.FsVideo.canPip()) info.appendChild(h('p', {}, [btn('Minimalizovat do okna ⧉', '', function () { window.FsVideo.enterPip(); })]));
      if (MOCK) { box.setAttribute('data-mock-player', id); return; }
      loadYT().then(function () {
        window.__fsPlayer = new window.YT.Player('player', {
          videoId: id, width: '100%', height: '100%',
          playerVars: { autoplay: 1, rel: 0, playsinline: 1, modestbranding: 1, origin: location.origin },
          events: {
            onReady: function () { foreignTimer = setInterval(checkForeign, 1200); },
            onStateChange: function (e) { checkForeign(); if (window.FsVideo) window.FsVideo.setPlaying(e.data === 1 || e.data === 3); if (e.data === 0) ended(); },
            onError: function (e) { msg.appendChild(notice('block', 'Video nelze přehrát (autor zakázal vložení nebo je nedostupné). Kód ' + e.data + '.')); if (nextList.length) { msg.appendChild(btn('Zkusit další video', 'primary', goNext)); if (autoNext()) setTimeout(goNext, 4000); } }
          }
        });
      }).catch(function () { box.remove(); msg.appendChild(notice('block', 'Přehrávač YouTube se nepodařilo načíst. Zkontroluj připojení.')); });
    });
  }

  // ---------- rodič ----------
  function hashPin(pin, saltB64) {
    var salt = Uint8Array.from(atob(saltB64), function (c) { return c.charCodeAt(0); });
    return crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits'])
      .then(function (k) { return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: salt, iterations: 210000 }, k, 256); })
      .then(function (b) { return btoa(String.fromCharCode.apply(null, new Uint8Array(b))); });
  }
  var unlockedUntil = 0, fails = 0, lockUntil = 0;
  function viewParent(tab) {
    setNav('parent');
    if (hubOn()) return viewParentHub(tab);
    if (!state.pin) return setPinView();
    if (Date.now() > unlockedUntil) return unlockView();
    unlockedUntil = Date.now() + 5 * 60e3;
    tab = tab || 'queue';
    var tabs = [['queue', 'Žádosti (' + state.queue.length + ')'], ['lists', 'Seznamy'], ['history', 'Historie'], ['settings', 'Nastavení']];
    var body = h('div');
    mount([h('h1', {}, ['Rodič']),
      h('div', { class: 'tabs' }, tabs.map(function (t) { return h('button', { class: tab === t[0] ? 'on' : '', onclick: function () { viewParent(t[0]); } }, [t[1]]); })), body]);
    ({ queue: tabQueue, lists: tabLists, history: tabHistory, settings: tabSettings }[tab])(body);
  }
  function setPinView() {
    var a = h('input', { type: 'password', inputmode: 'numeric', placeholder: 'Nový PIN (min. 6 číslic)', 'aria-label': 'Nový PIN', id: 'newpin' });
    var msg = h('div');
    mount([h('h1', {}, ['Nastavení rodičovského PINu']), h('div', { class: 'row' }, [a, h('button', { class: 'primary', id: 'setpin', onclick: function () {
      if (!/^\d{6,12}$/.test(a.value)) { msg.textContent = ''; msg.appendChild(notice('block', 'PIN musí mít 6–12 číslic.')); return; }
      var salt = btoa(String.fromCharCode.apply(null, crypto.getRandomValues(new Uint8Array(16))));
      hashPin(a.value, salt).then(function (hh) { state.pin = { salt: salt, hash: hh }; save(); unlockedUntil = Date.now() + 5 * 60e3; viewParent(); });
    } }, ['Uložit'])]), msg, h('p', {}, [h('a', { href: '#/hub' }, ['Místo PINu použít Hub (doporučeno)'])])]);
  }
  function unlockView() {
    var a = h('input', { type: 'password', inputmode: 'numeric', placeholder: 'PIN', 'aria-label': 'PIN', id: 'pin' });
    var msg = h('div');
    mount([h('h1', {}, ['Zadej PIN']), h('div', { class: 'row' }, [a, h('button', { class: 'primary', id: 'unlock', onclick: function () {
      if (Date.now() < lockUntil) { msg.textContent = ''; msg.appendChild(notice('block', 'Příliš mnoho pokusů. Zkus to za ' + Math.ceil((lockUntil - Date.now()) / 1000) + ' s.')); return; }
      hashPin(a.value, state.pin.salt).then(function (hh) {
        if (hh === state.pin.hash) { fails = 0; unlockedUntil = Date.now() + 5 * 60e3; viewParent(); }
        else { fails++; lockUntil = Date.now() + Math.min(300, Math.pow(2, fails)) * 1000; msg.textContent = ''; msg.appendChild(notice('block', 'Špatný PIN.')); }
      });
    } }, ['Odemknout'])]), msg]);
  }
  function row(cells) { return h('tr', {}, cells.map(function (c) { return h('td', {}, [c]); })); }
  function btn(t, cls, fn) { return h('button', { class: cls, onclick: fn }, [t]); }
  function tabQueue(body) {
    if (!state.queue.length) { body.appendChild(h('p', { class: 'muted' }, ['Žádné čekající žádosti.'])); return; }
    var t = h('table');
    state.queue.forEach(function (q, i) {
      function done(fn) { return function () { fn(); state.queue.splice(i, 1); save(); viewParent('queue'); }; }
      t.appendChild(row([
        h('div', {}, [h('strong', {}, [q.title || q.id]), h('div', { class: 'muted' }, [(q.channel_title || 'neznámý kanál') + ' · ' + q.id])]),
        h('div', { class: 'row' }, [
          btn('Schválit video', 'good', done(function () { state.approved_videos[q.id] = { at: Date.now() }; })),
          q.channel_id ? btn('Schválit kanál', 'good', done(function () { state.approved_channels[q.channel_id] = { title: q.channel_title, shorts: false }; })) : '',
          btn('Zamítnout', '', done(function () { })),
          btn('Zakázat video', 'bad', done(function () { state.blocked_videos[q.id] = { at: Date.now() }; })),
          q.channel_id ? btn('Zakázat kanál', 'bad', done(function () { state.blocked_channels[q.channel_id] = { title: q.channel_title }; })) : ''
        ])]));
    });
    body.appendChild(t);
  }
  function tabLists(body) {
    function section(title, obj, fmt, removeFn) {
      var keys = Object.keys(obj);
      body.appendChild(h('h2', {}, [title + ' (' + keys.length + ')']));
      var t = h('table');
      keys.forEach(function (k) { t.appendChild(row([fmt(k, obj[k]), btn('Odebrat', '', function () { removeFn(k); save(); viewParent('lists'); })])); });
      body.appendChild(t);
    }
    var url = h('input', { placeholder: 'Odkaz na video – schválit / zakázat', id: 'adminurl' });
    var msg = h('div');
    function act(kind) {
      var p = parseUrl(url.value); msg.textContent = '';
      if (p.error) { msg.appendChild(notice('block', 'Neplatný odkaz.')); return; }
      if (kind === 'approve') state.approved_videos[p.id] = { at: Date.now() }; else state.blocked_videos[p.id] = { at: Date.now() };
      save(); viewParent('lists');
    }
    var chan = h('input', { placeholder: 'Název kanálu k zákazu (záloha, než se zjistí ID)', id: 'adminchan' });
    body.appendChild(h('div', { class: 'row' }, [url, btn('Schválit video', 'good', function () { act('approve'); }), btn('Zakázat video', 'bad', function () { act('block'); })]));
    body.appendChild(h('div', { class: 'row' }, [chan, btn('Zakázat název', 'bad', function () { if (chan.value.trim()) { state.blocked_channel_names.push(chan.value.trim()); save(); viewParent('lists'); } })]));
    body.appendChild(msg);
    section('Schválené kanály', state.approved_channels, function (k, v) { return h('div', {}, [(v.title || k) + ' ', h('label', { class: 'muted' }, [h('input', { type: 'checkbox', checked: v.shorts ? 'checked' : null, onchange: function (e) { v.shorts = e.target.checked; save(); }, style: 'min-width:0;flex:none' }), ' Shorts povoleny'])]); }, function (k) { delete state.approved_channels[k]; });
    section('Zakázané kanály (ID)', state.blocked_channels, function (k, v) { return (v.title || '') + ' ' + k; }, function (k) { delete state.blocked_channels[k]; });
    section('Schválená videa', state.approved_videos, function (k) { return k; }, function (k) { delete state.approved_videos[k]; });
    section('Zakázaná videa', state.blocked_videos, function (k) { return k; }, function (k) { delete state.blocked_videos[k]; });
    var names = {}; state.blocked_channel_names.forEach(function (n, i) { names[i] = n; });
    section('Zakázané názvy kanálů', names, function (k, v) { return v; }, function (k) { state.blocked_channel_names.splice(+k, 1); });
  }
  function tabHistory(body) {
    if (!state.history.length) { body.appendChild(h('p', { class: 'muted' }, ['Zatím žádné záznamy.'])); return; }
    var t = h('table');
    state.history.slice(0, 100).forEach(function (e) {
      t.appendChild(row([new Date(e.ts).toLocaleString('cs-CZ'), (e.title || e.id), h('span', { class: 'badge ' + (e.decision === 'play' ? 'ok' : 'no') }, [e.decision === 'play' ? 'přehráno' : e.decision === 'block' ? 'zablokováno' : 'čeká']), why({ reason: e.reason })]));
    });
    body.appendChild(t);
  }
function kidsToggle() {
    var cb = h('input', { type: 'checkbox', id: 'kidsmode' }); cb.checked = kids();
    cb.onchange = function () { state.kids = cb.checked; save(); setKidsBadge(); };
    return h('p', {}, [h('label', {}, [cb, ' Dětský režim (přehrají se jen schválená videa; vypnutím rodič smí i neposouzená, zakázaná zůstanou zakázaná)'])]);
  }
  function setKidsBadge() { var b = document.getElementById('kidsbadge'); if (b) { b.textContent = kids() ? 'Dětský režim' : 'Režim rodiče'; b.className = 'badge ' + (kids() ? 'ok' : 'no'); } }
  function tabSettings(body) {
    var mode = h('select', { id: 'mode' }, [h('option', { value: 'allowlist' }, ['Jen schválené (doporučeno pro mladší děti)']), h('option', { value: 'filtered' }, ['Filtrováno (neznámé se ptá rodiče)'])]);
    var shorts = h('select', { id: 'shorts' }, [h('option', { value: 'block' }, ['Shorts vypnuté']), h('option', { value: 'approved_only' }, ['Shorts jen u schválených kanálů']), h('option', { value: 'allow' }, ['Shorts povolené (filtrované)'])]);
    mode.value = state.settings.mode; shorts.value = state.settings.shorts;
    var key = h('input', { type: 'password', placeholder: 'Klíč YouTube Data API v3', id: 'apikey', value: state.settings.apiKey });
    body.appendChild(h('div', {}, [
      kidsToggle(), h('p', {}, ['Režim: ']), mode, h('p', {}, ['Shorts: ']), shorts,
      h('p', { class: 'notice' }, ['Klíč API je v prototypu uložen v tomto prohlížeči. V hotovém systému bude uložen jen na Hubu.']), key,
      h('p', {}, [btn('Uložit', 'primary', function () { state.settings.mode = mode.value; state.settings.shorts = shorts.value; state.settings.apiKey = key.value.trim(); save(); viewParent('settings'); })]),
      h('p', { class: 'muted' }, ['Označení „pro děti“ od autora videa se nikdy nepočítá jako záruka bezpečí.']),
      h('h2', {}, ['Hub']),
      h('p', { class: 'muted' }, ['Hub drží pravidla mimo toto zařízení, takže je dítě nemůže změnit.']),
      h('p', {}, [btn('Připojit k Hubu…', '', function () { hubLoginView(); })])
    ]));
  }


  // ---------- rodič přes Hub ----------
  function hubLoginView(msgText) {
    var c = hubCfg() || {};
    var url = h('input', { type: 'url', placeholder: 'Adresa Hubu, např. http://192.168.1.10:8787', id: 'huburl', value: c.url || '' });
    var tok = h('input', { type: 'password', placeholder: 'Rodičovský token', id: 'ptoken', 'aria-label': 'Rodičovský token' });
    var remember = h('input', { type: 'checkbox', id: 'remember' }), rpin = h('input', { type: 'password', inputmode: 'numeric', placeholder: 'PIN (6–12 číslic)', id: 'rpin', 'aria-label': 'PIN pro uložení tokenu' });
    var msg = h('div'); if (msgText) msg.appendChild(notice('block', msgText));
    mount([h('h1', {}, ['Přihlášení rodiče k Hubu']), h('p', { class: 'muted' }, ['Token se drží jen dočasně. Chceš-li ho mít uložený, zaškrtni to a zvol PIN: token se uloží zašifrovaný PINem a příště stačí PIN.']),
      h('div', { class: 'row' }, [url]), h('div', { class: 'row' }, [tok]),
      h('div', { class: 'row' }, [h('label', {}, [remember, ' Uložit token v zařízení (chráněno PINem)']), rpin]),
      h('div', { class: 'row' }, [h('button', { class: 'primary', id: 'hublogin', onclick: function () {
        if (remember.checked && !/^\d{6,12}$/.test(rpin.value)) { msg.textContent = ''; msg.appendChild(notice('block', 'PIN musí mít 6–12 číslic.')); return; }
        var cfg = hubCfg() || {}; cfg.url = url.value.trim(); localStorage.setItem('fs_hub', JSON.stringify(cfg));
        setPtoken(tok.value.trim());
        par('GET', '/v1/rules').then(function () { return remember.checked ? saveToken(tok.value.trim(), rpin.value) : null; }).then(function () { viewParentHub('queue'); }, function (e) {
          sessionStorage.removeItem('fs_ptoken'); msg.textContent = '';
          msg.appendChild(notice('block', e.status === 401 || e.status === 403 ? 'Token není platný.' : 'Hub se nepodařilo zastihnout: ' + e.message));
          if (!cfg.deviceToken) localStorage.removeItem('fs_hub');
        });
      } }, ['Přihlásit'])]), msg, h('p', {}, [h('a', { href: '#/' }, ['← Zpět'])])]);
  }
  function pinUnlockView(msgText) {
    var pin = h('input', { type: 'password', inputmode: 'numeric', placeholder: 'PIN', 'aria-label': 'PIN', id: 'unlockpin' }), msg = h('div');
    if (msgText) msg.appendChild(notice('block', msgText));
    function go() {
      if (Date.now() < lockUntil) { msg.textContent = ''; msg.appendChild(notice('block', 'Zkus to za chvíli.')); return; }
      loadToken(pin.value).then(function (t) { fails = 0; setPtoken(t); return par('GET', '/v1/rules'); })
        .then(function () { viewParentHub('queue'); }, function () { fails++; lockUntil = Date.now() + Math.min(300, Math.pow(2, fails)) * 1000; sessionStorage.removeItem('fs_ptoken'); msg.textContent = ''; msg.appendChild(notice('block', 'Špatný PIN.')); });
    }
    mount([h('h1', {}, ['Zadej PIN']), h('div', { class: 'row' }, [pin, h('button', { class: 'primary', id: 'unlockbtn', onclick: go }, ['Odemknout'])]), msg,
      h('p', {}, [h('a', { href: '#', onclick: function (ev) { ev.preventDefault(); hubLoginView(); } }, ['Zadat token ručně']), ' · ', h('a', { href: '#/' }, ['← Zpět'])])]);
  }
  function viewParentHub(tab) {
    setNav('parent');
    if (!ptoken()) return localStorage.getItem('fs_ptoken_enc') ? pinUnlockView() : hubLoginView();
    tab = tab || 'queue';
    var tabs = [['queue', 'Žádosti'], ['lists', 'Pravidla'], ['history', 'Historie'], ['settings', 'Nastavení']];
    var body = h('div');
    mount([h('h1', {}, ['Rodič (Hub)']), h('div', { class: 'tabs' }, tabs.map(function (t) { return h('button', { class: tab === t[0] ? 'on' : '', onclick: function () { viewParentHub(t[0]); } }, [t[1]]); })), body]);
    var fail = function (e) { if (e.status === 401 || e.status === 403) { sessionStorage.removeItem('fs_ptoken'); return hubLoginView('Přihlášení vypršelo.'); } body.appendChild(notice('block', e.message)); };
    ({ queue: hQueue, lists: hLists, history: hHistory, settings: hSettings }[tab])(body, fail);
  }
  // ---------- „zablokovat i podobná videa“ (rodič, Hub) ----------
  var CATS = { '1': 'Film a animace', '2': 'Auta', '10': 'Hudba', '15': 'Zvířata', '17': 'Sport', '19': 'Cestování', '20': 'Hry', '22': 'Lidé a blogy', '23': 'Komedie', '24': 'Zábava', '25': 'Zprávy', '26': 'Návody', '27': 'Vzdělávání', '28': 'Věda a technika' };
  var RULE_KIND = { video: 'Video', channel: 'Kanál', channel_name: 'Název kanálu', tag: 'Štítek', tag_soft: 'Štítek (automaticky)', keyword: 'Slovo v názvu', category: 'Kategorie' };
  function foldJs(x) { x = String(x || '').toLowerCase(); try { x = x.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch (e) { /* starý prohlížeč */ } return x; }
  function titleWords(t) {
    var seen = {}, out = [];
    String(t || '').split(/[^A-Za-z0-9\u00C0-\u024F]+/).forEach(function (w) { var k = foldJs(w); if (k.length >= 4 && !seen[k]) { seen[k] = 1; out.push(w.toLowerCase()); } });
    return out.slice(0, 8);
  }
  // Vrací blok s volbami; onDone dostane objekt `similar` pro Hub, onCancel zavře blok.
  function similarPicker(id, chan, onDone, onCancel) {
    var box = h('div', { class: 'notice', 'data-picker': id }, ['Načítám údaje o videu…']);
    function cb(label) { var i = h('input', { type: 'checkbox', style: 'min-width:0;flex:none' }); return { input: i, node: h('label', { style: 'display:block' }, [i, ' ' + label]) }; }
    function build(m) {
      box.textContent = '';
      var chanId = (chan && chan.id) || (m && m.channel_id) || '', tagCbs = [], kwCbs = [], channelCb = null, softCb = null, catCb = null;
      box.appendChild(h('p', {}, [h('strong', {}, ['Zablokovat toto video a navíc:'])]));
      if (chanId) { channelCb = cb('celý kanál ' + ((chan && chan.title) || (m && m.channel_title) || chanId)); box.appendChild(channelCb.node); }
      if (m && m.tags && m.tags.length) {
        box.appendChild(h('p', { class: 'muted' }, ['Štítky videa (zablokuje se každé video s některým zaškrtnutým):']));
        m.tags.slice(0, 15).forEach(function (t) { var c = cb(t); c.v = t; tagCbs.push(c); box.appendChild(c.node); });
      }
      var words = m ? titleWords(m.title) : [];
      if (words.length) {
        box.appendChild(h('p', { class: 'muted' }, ['Slova v názvu (celé slovo, ne část slova):']));
        words.forEach(function (w) { var c = cb(w); c.v = w; kwCbs.push(c); box.appendChild(c.node); });
      }
      if (m && m.tags && m.tags.length) { softCb = cb('automaticky: blokovat videa, která sdílejí několik štítků s tímto (počet v Nastavení)'); box.appendChild(softCb.node); }
      if (m && m.category_id) { catCb = cb('celou kategorii „' + (CATS[m.category_id] || m.category_id) + '“ (hrubé, zablokuje hodně videí)'); box.appendChild(catCb.node); }
      if (!m) box.appendChild(h('p', { class: 'muted' }, ['Podrobnosti o videu nejsou dostupné (Hub nemá klíč YouTube API nebo překročil limit), lze zablokovat jen video' + (chanId ? ' a kanál.' : '.')]));
      function picked(list) { return list.filter(function (c) { return c.input.checked; }).map(function (c) { return c.v; }); }
      box.appendChild(h('p', { class: 'row' }, [btn('Zablokovat', 'bad', function () {
        onDone({ channel: !!(channelCb && channelCb.input.checked), tags: picked(tagCbs), keywords: picked(kwCbs), soft_from_video: !!(softCb && softCb.input.checked), category: !!(catCb && catCb.input.checked) });
      }), btn('Zrušit', '', onCancel)]));
    }
    par('GET', '/v1/youtube/videos?ids=' + encodeURIComponent(id)).then(function (j) { build(j && j.items ? j.items[id] : null); }, function () { build(null); });
    return box;
  }
  function hQueue(body, fail) {
    par('GET', '/v1/approvals').then(function (list) {
      if (!list.length) { body.appendChild(h('p', { class: 'muted' }, ['Žádné čekající žádosti.'])); return; }
      var t = h('table');
      list.forEach(function (q) {
        function d(x, extra) { return function () { par('POST', '/v1/approvals/' + q.id + '/decision', extra ? { decision: x, similar: extra } : { decision: x }).then(function () { viewParentHub('queue'); }, fail); }; }
        var pickRow = null;
        function togglePicker() {
          if (pickRow) { pickRow.parentNode.removeChild(pickRow); pickRow = null; return; }
          var box = similarPicker(q.media_id, { id: q.channel_id, title: q.channel_title }, function (sim) { d('block_video', sim)(); }, togglePicker);
          pickRow = h('tr', {}, [h('td', { colspan: '2' }, [box])]);
          tr.parentNode.insertBefore(pickRow, tr.nextSibling);
        }
        var tr = row([
          h('div', {}, [h('strong', {}, [q.title || q.media_id]), h('div', { class: 'muted' }, [(q.channel_title || 'neznámý kanál') + ' · ' + q.media_id])]),
          h('div', { class: 'row' }, [btn('Schválit video', 'good', d('approve_video')), q.channel_id ? btn('Schválit kanál', 'good', d('approve_channel')) : '',
            btn('Zamítnout', '', d('deny')), btn('Zakázat video…', 'bad', togglePicker), q.channel_id ? btn('Zakázat kanál', 'bad', d('block_channel')) : ''])]);
        t.appendChild(tr);
      });
      body.appendChild(t);
    }, fail);
  }
  function hLists(body, fail) {
    var url = h('input', { placeholder: 'Odkaz na video', id: 'adminurl' }), chan = h('input', { placeholder: 'Název kanálu k zákazu', id: 'adminchan' }), msg = h('div');
    function addRule(rule) { par('POST', '/v1/rules', rule).then(function () { viewParentHub('lists'); }, fail); }
    function act(action) { var p = parseUrl(url.value); if (p.error) { msg.textContent = ''; msg.appendChild(notice('block', 'Neplatný odkaz.')); return; } addRule({ kind: 'video', value: p.id, action: action }); }
    var pick = h('div');
    function actSimilar() {
      var p = parseUrl(url.value); msg.textContent = '';
      if (p.error) { msg.appendChild(notice('block', 'Neplatný odkaz.')); return; }
      pick.textContent = '';
      pick.appendChild(similarPicker(p.id, null, function (sim) { par('POST', '/v1/rules/similar', { video_id: p.id, similar: sim }).then(function () { viewParentHub('lists'); }, fail); }, function () { pick.textContent = ''; }));
    }
    body.appendChild(h('div', { class: 'row' }, [url, btn('Schválit video', 'good', function () { act('allow'); }), btn('Zakázat video', 'bad', function () { act('block'); }), btn('Zakázat video a podobná…', 'bad', actSimilar)]));
    body.appendChild(pick);
    body.appendChild(h('div', { class: 'row' }, [chan, btn('Zakázat název', 'bad', function () { if (chan.value.trim()) addRule({ kind: 'channel_name', value: chan.value.trim(), action: 'block' }); })]));
    body.appendChild(h('p', {}, [btn('Nahrát počáteční seznam zakázaných', '', function () {
      fetch('seed.json').then(function (r) { return r.json(); }).then(function (j) {
        return Promise.all(j.blocked_videos.map(function (v) { return par('POST', '/v1/rules', { kind: 'video', value: v, action: 'block' }); })
          .concat(j.blocked_channel_names.map(function (n) { return par('POST', '/v1/rules', { kind: 'channel_name', value: n, action: 'block' }); })));
      }).then(function () { viewParentHub('lists'); }, fail);
    })]));
    body.appendChild(msg);
    par('GET', '/v1/rules').then(function (rules) {
      var chnames = {};
      return Promise.all(rules.filter(function (r) { return r.kind === 'channel'; }).slice(0, 40).map(function (r) {
        return par('GET', '/v1/youtube/channel?id=' + encodeURIComponent(r.value) + '&info=1').then(function (j) { if (j && j.channel && j.channel.title) chnames[r.value] = j.channel.title; }, function () { /* zůstane kód */ });
      })).then(function () { return [rules, chnames]; });
    }).then(function (rc) {
      var rules = rc[0], chnames = rc[1];
      var t = h('table');
      rules.forEach(function (r) {
        t.appendChild(row([RULE_KIND[r.kind] || r.kind, (r.kind === 'category' ? (CATS[r.value] || r.value) : (r.kind === 'channel' && chnames[r.value] ? chnames[r.value] + ' (' + r.value + ')' : r.value)) + (r.kind === 'channel' && r.action === 'allow' ? (r.shorts ? ' (Shorts povoleny)' : '') : ''),
          h('span', { class: 'badge ' + (r.action === 'allow' ? 'ok' : 'no') }, [r.action === 'allow' ? 'schváleno' : 'zakázáno']),
          btn('Odebrat', '', function () { par('DELETE', '/v1/rules/' + r.id).then(function () { viewParentHub('lists'); }, fail); })]));
      });
      body.appendChild(t);
    }, fail);
  }
  function hHistory(body, fail) {
    par('GET', '/v1/history').then(function (list) {
      if (!list.length) { body.appendChild(h('p', { class: 'muted' }, ['Zatím žádné záznamy.'])); return; }
      var t = h('table');
      list.forEach(function (e) { t.appendChild(row([new Date(e.ts * 1000).toLocaleString('cs-CZ'), e.title || e.media_id || '', h('span', { class: 'badge ' + (e.decision === 'play' ? 'ok' : 'no') }, [e.decision === 'play' ? 'přehráno' : e.decision === 'block' ? 'zablokováno' : 'čeká']), why({ reason: e.reason })])); });
      body.appendChild(t);
    }, fail);
  }
  function hSettings(body, fail) {
    var mode = h('select', { id: 'hmode' }, [h('option', { value: 'allowlist' }, ['Jen schválené (doporučeno pro mladší děti)']), h('option', { value: 'filtered' }, ['Filtrováno (neznámé se ptá rodiče)'])]);
    var shorts = h('select', { id: 'hshorts' }, [h('option', { value: 'block' }, ['Shorts vypnuté']), h('option', { value: 'approved_only' }, ['Shorts jen u schválených kanálů']), h('option', { value: 'allow' }, ['Shorts povolené (filtrované)'])]);
    var simMin = h('select', { id: 'hsimmin' }, [['0', 'Vypnuto'], ['2', '2 shodné štítky'], ['3', '3 shodné štítky (výchozí)'], ['4', '4 shodné štítky'], ['5', '5 shodných štítků']].map(function (o) { return h('option', { value: o[0] }, [o[1]]); }));
    var c = hubCfg(), out = h('div');
    par('GET', '/v1/policy').then(function (p) { mode.value = p.mode; shorts.value = p.shorts; simMin.value = String(p.soft_min === undefined ? 3 : p.soft_min); }, fail);
    body.appendChild(h('div', {}, [kidsToggle(), h('p', {}, ['Režim:']), mode, h('p', {}, ['Shorts:']), shorts,
      h('p', {}, ['Podobná videa (automaticky): zablokovat video, které sdílí tolik štítků s již zablokovanými:']), simMin,
      h('p', {}, [btn('Uložit pravidla', 'primary', function () { par('PUT', '/v1/settings', { mode: mode.value, shorts: shorts.value, similar_min: parseInt(simMin.value, 10) }).then(function () { viewParentHub('settings'); }, fail); })]),
      h('h2', {}, ['Toto zařízení']),
      h('p', { class: 'muted' }, [c.deviceToken ? 'Zařízení je spárované s Hubem.' : 'Zařízení zatím není spárované – bez toho se nic automaticky nepřehraje.']),
      h('p', {}, [btn(c.deviceToken ? 'Spárovat znovu' : 'Spárovat toto zařízení', 'primary', function () {
        var name = (window.prompt && window.prompt('Název zařízení', 'Televize')) || 'Zařízení';
        par('POST', '/v1/devices', { name: name }).then(function (j) { var cfg = hubCfg(); cfg.deviceToken = j.token; localStorage.setItem('fs_hub', JSON.stringify(cfg)); viewParentHub('settings'); }, fail);
      }), ' ', btn('Odpojit od Hubu', 'bad', function () { localStorage.removeItem('fs_hub'); localStorage.removeItem('fs_policy_cache'); localStorage.removeItem('fs_ptoken_enc'); sessionStorage.removeItem('fs_ptoken'); hubPolicy = null; location.hash = '#/'; location.reload(); })]),
      h('h2', {}, ['Klíč YouTube API']),
      h('p', { class: 'notice ok' }, ['Klíč je uložen jen na Hubu (proměnná prostředí FS_YOUTUBE_API_KEY), zařízení ho nikdy nedostane.']), out,
      h('p', {}, [btn('Odhlásit rodiče', '', function () { sessionStorage.removeItem('fs_ptoken'); location.hash = '#/'; }), ' ', localStorage.getItem('fs_ptoken_enc') ? btn('Zapomenout uložený token', 'bad', function () { localStorage.removeItem('fs_ptoken_enc'); viewParentHub('settings'); }) : ''])]));
  }

  // ---------- aktualizace (zatažení dolů, tlačítko) ----------
  // Znovu načte pravidla rodiče z Hubu a nabídku (jiný náhodný výběr kanálů). Na stránce videa se obnoví jen „Další videa“, video hraje dál.
  var refreshing = false;
  function doRefresh() {
    if (refreshing) return Promise.resolve();
    refreshing = true; gone = {};
    var ptr = document.getElementById('ptr'); if (ptr) { ptr.textContent = 'Aktualizuji…'; ptr.className = 'ptr show'; ptr.style.transform = 'translateX(-50%)'; }
    var done = function () { refreshing = false; if (ptr) { ptr.className = 'ptr'; } };
    if (/^#\/watch\//.test(location.hash || '')) {
      return (hubOn() ? refreshPolicy() : Promise.resolve()).then(function () { return window.__fsRefreshSide && window.__fsRefreshSide(); }).then(done, done);
    }
    var r = hubOn() ? ensurePolicy(true).then(renderRoute) : renderRoute(); Promise.resolve(r).then(function () { setTimeout(done, 600); }, done);
    return Promise.resolve();
  }
  (function pullToRefresh() {
    var ptr = document.createElement('div'); ptr.id = 'ptr'; ptr.className = 'ptr'; ptr.textContent = '↓ Potáhni pro aktualizaci'; document.body.appendChild(ptr);
    var y0 = null, dy = 0;
    function top() { return (window.pageYOffset || document.documentElement.scrollTop || 0) <= 0; }
    document.addEventListener('touchstart', function (ev) { y0 = ev.touches.length === 1 && top() && !refreshing ? ev.touches[0].clientY : null; dy = 0; }, { passive: true });
    document.addEventListener('touchmove', function (ev) {
      if (y0 === null) return;
      dy = ev.touches[0].clientY - y0;
      if (dy > 8 && top()) { ptr.className = 'ptr show'; ptr.textContent = dy > 90 ? 'Pusť pro aktualizaci' : '↓ Potáhni pro aktualizaci'; ptr.style.transform = 'translate(-50%,' + Math.min(dy, 110) / 2 + 'px)'; }
      else if (dy <= 8) ptr.className = 'ptr';
    }, { passive: true });
    document.addEventListener('touchend', function () {
      var go = y0 !== null && dy > 90; y0 = null;
      if (go) doRefresh(); else if (!refreshing) ptr.className = 'ptr';
    }, { passive: true });
  })();

  // ---------- router ----------
  var lastPolicyFetch = 0, policyBusy = null;
  // Pravidla z Hubu se načtou na pozadí; stránka se vykreslí hned z uložené kopie (bez kopie se počká jednou).
  function ensurePolicy(force) {
    if (!hubOn()) return Promise.resolve(false);
    if (!hubPolicy) { try { var c = JSON.parse(localStorage.getItem('fs_policy_cache') || 'null'); if (c) hubPolicy = c.policy; } catch (e) { /* bez kopie */ } }
    if (hubPolicy && !force && Date.now() - lastPolicyFetch < 20000) return Promise.resolve(false);
    if (!policyBusy) {
      lastPolicyFetch = Date.now();
      var oldRev = hubPolicy && hubPolicy.rev, oldSt = hubStatus;
      policyBusy = refreshPolicy().then(function () { policyBusy = null; return (hubPolicy && hubPolicy.rev) !== oldRev || hubStatus !== oldSt; }, function () { policyBusy = null; return false; });
    }
    return policyBusy;
  }
  function route() {
    var hash = location.hash || '#/';
    if (foreignTimer && !/^#\/watch\//.test(hash)) { clearInterval(foreignTimer); foreignTimer = null; }
    if (hubOn()) {
      if (!hubPolicy) { try { var c0 = JSON.parse(localStorage.getItem('fs_policy_cache') || 'null'); if (c0) hubPolicy = c0.policy; } catch (e) { /* bez kopie */ } }
      // Přehrávání a hledání se nikdy neřídí zastaralými pravidly: tam se před vykreslením ověří čerstvost (u dostupného Hubu pár milisekund).
      if (!hubPolicy || /^#\/(watch|search)\//.test(hash)) return ensurePolicy(true).then(renderRoute);
      renderRoute();
      return ensurePolicy(false).then(function (changed) { if (changed && !/^#\/watch\//.test(location.hash || '')) renderRoute(); });
    }
    return renderRoute();
  }
  function renderRoute() {
    var hash = location.hash || '#/';
    if (hash === '#/hub') return hubLoginView();
    var m = /^#\/watch\/([A-Za-z0-9_-]{11})(\?s=1)?$/.exec(hash);
    if (m) return viewWatch(m[1], !!m[2]);
    var c = /^#\/channel\/(UC[A-Za-z0-9_-]{22})$/.exec(hash);
    if (c) return viewChannel(c[1]);
    var q = /^#\/search\/(.+)$/.exec(hash);
    if (q) { var qq = ''; try { qq = decodeURIComponent(q[1]); } catch (e) { qq = q[1]; } return viewSearch(qq); }
    if (hash === '#/channels') return viewChannels();
    if (hash === '#/favorites') return viewFavorites();
    if (hash === '#/history') return viewHistory();
    if (hash.indexOf('#/parent') === 0) return viewParent();
    viewHome();
  }
  window.addEventListener('hashchange', route);
  var sf = document.getElementById('hsearch');
  if (sf) sf.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var v = document.getElementById('hq').value.trim();
    if (!v) return;
    var p = /youtu/i.test(v) ? parseUrl(v) : { error: 1 };
    location.hash = p.error ? '#/search/' + encodeURIComponent(v) : '#/watch/' + p.id + (p.kind === 'shorts' ? '?s=1' : '');
  });
  fetch('version.txt').then(function (r) { return r.ok ? r.text() : ''; }).then(function (t) { var v = document.getElementById('ver'); if (v && t && t.length < 60) v.textContent = 'Verze aplikace: ' + t; }, function () { /* webová verze nemá číslo */ });
  window.addEventListener('hashchange', setKidsBadge);
  // diagnostika (vidět v `adb logcat -s FsPlayer` v debug sestavení)
  function desc(e) { return e ? (e.tagName || '?') + (e.className && e.className.baseVal === undefined ? '.' + String(e.className).split(' ')[0] : '') : 'null'; }
  window.addEventListener('error', function (e) { console.error('JS error: ' + e.message); });
  window.addEventListener('unhandledrejection', function (e) { console.error('Promise rejected: ' + (e.reason && e.reason.message || e.reason)); });
  window.addEventListener('hashchange', function () { console.log('hashchange -> ' + location.hash); });
  ['touchstart', 'click'].forEach(function (t) {
    document.addEventListener(t, function (ev) {
      var x = ev.touches && ev.touches[0] ? ev.touches[0] : ev, top = document.elementFromPoint(x.clientX, x.clientY);
      console.log(t + ' target=' + desc(ev.target) + ' top=' + desc(top) + ' link=' + ((ev.target.closest && ev.target.closest('a') || {}).href || '-'));
    }, true);
  });
  // volá aplikace (Android): obraz v okně nad plochou / pauza, když aplikace není vidět (YouTube zakazuje přehrávání na pozadí)
  // volá aplikace, když se v přehrávači YouTube klepne na odkaz na jiné video: otevře se v naší stránce a projde pravidly
  window.__fsOpenVideo = function (id) { if (VID.test(id)) location.hash = '#/watch/' + id; };
  window.__fsPip = function (on) { document.body.classList.toggle('pip', !!on); };
  window.__fsBackground = function () { try { if (window.__fsPlayer && window.__fsPlayer.pauseVideo) window.__fsPlayer.pauseVideo(); } catch (e) { /* přehrávač není načten */ } };
  var lo = document.getElementById('lockout');
  if (lo) lo.addEventListener('click', function (ev) { ev.preventDefault(); sessionStorage.removeItem('fs_ptoken'); unlockedUntil = 0; location.hash = '#/'; updateNav(); });
  var pb = document.getElementById('protect');
  if (pb && window.FsApp) { pb.addEventListener('click', function (ev) { ev.preventDefault(); if (isParent()) window.FsApp.openProtection(); }); }
  window.__fs = { decide: function (v) { return decide(v); }, state: function () { return state; } }; // pro testy
  load();
  setKidsBadge();
  loadCore().then(function () { return hubOn() ? null : seed(); }).then(route).catch(function (e) { mount([notice('block', 'Nepodařilo se spustit: ' + e.message)]); });
})();
