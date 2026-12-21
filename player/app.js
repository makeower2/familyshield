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
  function ptoken() { return sessionStorage.getItem('fs_ptoken') || ''; }
  function hubFetch(method, path, body, token) {
    var c = hubCfg();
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
    }, function (e) { clearTimeout(timer); throw e; });
  }
  function dev(method, path, body) { var c = hubCfg(); return hubFetch(method, path, body, (c && c.deviceToken) || ''); }
  function par(method, path, body) { return hubFetch(method, path, body, ptoken()); }
  function refreshPolicy() {
    if (!hubOn()) return Promise.resolve();
    try { var cached = JSON.parse(localStorage.getItem('fs_policy_cache') || 'null'); if (cached) hubPolicy = cached.policy; } catch (e) { /* ignorováno */ }
    var c = hubCfg();
    if (!c.deviceToken) { hubStatus = 'Zařízení není spárováno s Hubem (Rodič → Nastavení).'; return Promise.resolve(); }
    return dev('GET', '/v1/policy').then(function (p) {
      hubPolicy = p; hubStatus = '';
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
      blocked_channel_names: [], queue: [], history: [], meta: {}, seeded: false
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
  function setNav(n) { Array.prototype.forEach.call(document.querySelectorAll('nav a'), function (a) { a.classList.toggle('on', a.getAttribute('data-nav') === n); }); }

  // ---------- rozhodnutí o videu ----------
  function evaluate(id, kind) {
    return getMeta(id, kind === 'shorts').catch(function () { return null; }).then(function (m) {
      if (!m) {
        // bez metadat: jen seznamy rodiče rozhodnou; jinak se ptáme (neznámé = nikdy automaticky přehrát)
        var d0 = decide({ id: id, channel_id: '', is_short: kind === 'shorts', verdict: null });
        if (d0.decision === 'play') d0 = { decision: 'ask', reason: 'metadata nedostupná' };
        return { meta: null, d: d0 };
      }
      var d = decide({ id: id, channel_id: m.channel_id, channel_title: m.channel_title, is_short: m.is_short, verdict: null, title: m.title, tags: m.tags || [], category_id: m.category_id || null });
      return { meta: m, d: d };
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

  // ---------- obrazovky ----------
  function viewHome() {
    setNav('home');
    var input = h('input', { type: 'url', placeholder: 'Vlož odkaz na video z YouTube', 'aria-label': 'Odkaz na video', id: 'urlbox' });
    var out = h('div', { id: 'result' });
    var grid = h('div', { class: 'grid', id: 'feed' });
    function go() {
      out.textContent = '';
      var p = parseUrl(input.value);
      if (p.error) { out.appendChild(notice('block', 'Tohle není platný odkaz na video z YouTube.')); return; }
      evaluate(p.id, p.kind).then(function (r) { handleResult(p, r, out); });
    }
    var sbox = h('input', { type: 'search', placeholder: 'Hledat videa', 'aria-label': 'Hledat videa', id: 'searchbox' });
    var sout = h('div', { id: 'searchout' }), sgrid = h('div', { class: 'grid', id: 'results' });
    var sform = h('form', { class: 'row', id: 'searchform' }, [sbox, h('button', { class: 'primary', type: 'submit', id: 'searchbtn' }, ['Hledat'])]);
    sform.addEventListener('submit', function (ev) { ev.preventDefault(); runSearch(sbox.value.trim(), sgrid, sout); });
    mount([
      h('h1', {}, ['Videa']),
      hubOn() && hubStatus ? notice('block', hubStatus) : h('span'),
      sform, sout, sgrid,
      h('h2', {}, ['Vložit odkaz']),
      h('div', { class: 'row' }, [input, h('button', { class: 'primary', onclick: go, id: 'gobtn' }, ['Zkontrolovat'])]),
      out,
      h('h2', {}, ['Schválená videa']),
      grid
    ]);
    renderFeed(grid);
  }
  function handleResult(p, r, out) {
    var d = r.d, title = r.meta ? r.meta.title : p.id;
    if (d.decision === 'play') { location.hash = '#/watch/' + p.id + (p.kind === 'shorts' ? '?s=1' : ''); return; }
    if (d.decision === 'block') {
      log({ id: p.id, title: title, decision: 'block', reason: d.reason });
      out.appendChild(notice('block', 'Zablokováno. ' + why(d)));
      return;
    }
    out.appendChild(notice('', 'Tohle video musí schválit rodič. ' + why(d)));
    out.appendChild(h('button', { class: 'primary', onclick: function () {
      var item = { id: p.id, kind: p.kind, title: title, channel_id: r.meta ? r.meta.channel_id : '', channel_title: r.meta ? r.meta.channel_title : '', at: Date.now() };
      var done = function () { out.textContent = ''; out.appendChild(notice('ok', 'Žádost odeslána rodiči.')); };
      if (hubOn()) {
        dev('POST', '/v1/approvals', { media_id: item.id, kind: item.kind, title: item.title, channel_id: item.channel_id, channel_title: item.channel_title })
          .then(done, function (e) { out.textContent = ''; out.appendChild(notice('block', 'Žádost se nepodařilo odeslat: ' + e.message)); });
        return;
      }
      if (!state.queue.some(function (q) { return q.id === p.id; })) state.queue.push(item);
      save(); done();
    } }, ['Požádat o schválení']));
  }
  function search(q) {
    if (hubOn()) return dev('GET', '/v1/youtube/search?q=' + encodeURIComponent(q)).then(function (j) { return j.ids || []; });
    if (MOCK) return Promise.resolve(((window.FS_MOCK_SEARCH || {})[q.toLowerCase()] || []).slice());
    return api('search', { part: 'id', type: 'video', q: q, maxResults: 20, safeSearch: 'strict', videoEmbeddable: 'true' })
      .then(function (j) { return (j.items || []).map(function (i) { return i.id && i.id.videoId; }).filter(Boolean); });
  }
  // Výsledky hledání jsou jen kandidáti: každý projde stejným rozhodnutím jako odkaz. Zablokovaná a podobná se nezobrazí.
  function runSearch(q, grid, out) {
    grid.textContent = ''; out.textContent = '';
    if (q.replace(/\s+/g, '').length < 2) { out.appendChild(notice('', 'Napiš aspoň dva znaky.')); return; }
    out.appendChild(notice('', 'Hledám…'));
    search(q).then(function (ids) {
      return Promise.all(ids.map(function (id) { return evaluate(id, null); }));
    }).then(function (rs) {
      out.textContent = '';
      var shown = 0, hidden = 0;
      rs.forEach(function (r) {
        if (!r.meta) return;
        if (r.d.decision === 'play') { grid.appendChild(card(r.meta)); shown++; }
        else if (r.d.decision === 'block') { hidden++; }
        else {
          shown++;
          var slot = h('div');
          var c = card(r.meta, true);
          c.appendChild(h('button', { onclick: function () { slot.textContent = ''; handleResult({ id: r.meta.id, kind: 'watch' }, r, slot); } }, ['Požádat o schválení']));
          c.appendChild(slot); grid.appendChild(c);
        }
      });
      if (!shown) out.appendChild(notice('', 'Nic vhodného jsem nenašel.' + (hidden ? ' (' + hidden + ' výsledků skrytých pravidly rodiče)' : '')));
      else if (hidden) out.appendChild(h('p', { class: 'muted' }, [hidden + ' výsledků je skrytých pravidly rodiče.']));
    }).catch(function (e) { out.textContent = ''; out.appendChild(notice('block', 'Hledání se nepovedlo: ' + e.message)); });
  }
  function card(m, noPlay) {
    return h('div', { class: 'card' }, [
      m.thumb ? h('img', { src: m.thumb, alt: '', loading: 'lazy' }) : h('div', { class: 'muted' }, ['(bez náhledu)']),
      h('strong', {}, [m.title || m.id]), h('span', { class: 'muted' }, [m.channel_title || '']),
      noPlay ? h('span', { class: 'badge' }, ['čeká na schválení']) : h('a', { href: '#/watch/' + m.id + (m.is_short ? '?s=1' : ''), class: 'badge ok' }, ['Pustit'])
    ]);
  }
  function renderFeed(grid) {
    var pol = currentPolicy();
    var ids = Array.isArray(pol.approved_videos) ? pol.approved_videos.slice() : [];
    var chans = Object.keys(pol.approved_channels || {});
    var all = ids.slice();
    Promise.all(chans.map(function (c) { return uploads(c).catch(function () { return []; }); })).then(function (lists) {
      lists.forEach(function (l) { l.forEach(function (id) { if (all.indexOf(id) < 0) all.push(id); }); });
      return Promise.all(all.map(function (id) { return evaluate(id, null).then(function (r) { return r; }); }));
    }).then(function (rs) {
      var shown = 0;
      rs.forEach(function (r) { if (r.d.decision === 'play' && r.meta) { grid.appendChild(card(r.meta)); shown++; } });
      if (!shown) grid.appendChild(h('p', { class: 'muted' }, ['Zatím tu nic není. Rodič může schválit kanály a videa v sekci Rodič.']));
    });
  }

  var ytReady = null;
  function loadYT() {
    if (ytReady) return ytReady;
    ytReady = new Promise(function (resolve, reject) {
      if (window.YT && window.YT.Player) return resolve();
      var t = setTimeout(function () { reject(new Error('timeout')); }, 8000);
      window.onYouTubeIframeAPIReady = function () { clearTimeout(t); resolve(); };
      var s = document.createElement('script'); s.src = 'https://www.youtube.com/iframe_api'; s.onerror = function () { clearTimeout(t); reject(new Error('load')); };
      document.head.appendChild(s);
    });
    return ytReady;
  }
  function viewWatch(id, isShort) {
    setNav('home');
    var box = h('div', { id: 'player' });
    var msg = h('div');
    mount([h('h1', {}, ['Přehrávání']), msg, box, h('p', {}, [h('a', { href: '#/' }, ['← Zpět na seznam'])])]);
    evaluate(id, isShort ? 'shorts' : null).then(function (r) {
      if (r.d.decision !== 'play') { box.remove(); msg.appendChild(notice('block', 'Toto video nelze přehrát. ' + why(r.d))); log({ id: id, title: r.meta ? r.meta.title : id, decision: r.d.decision, reason: r.d.reason }); return; }
      if (r.meta) msg.appendChild(h('p', {}, [h('strong', {}, [r.meta.title]), ' ', h('span', { class: 'muted' }, [r.meta.channel_title || '']),
        r.meta.made_for_kids ? h('span', { class: 'badge', title: 'Štítek nastavuje autor videa; není zárukou bezpečí.' }, ['štítek „pro děti“ od autora – není záruka']) : '']));
      log({ id: id, title: r.meta ? r.meta.title : id, decision: 'play', reason: '' });
      if (MOCK) { box.setAttribute('data-mock-player', id); return; }
      loadYT().then(function () {
        new window.YT.Player('player', {
          videoId: id, width: '100%', height: '100%',
          playerVars: { autoplay: 1, rel: 0, playsinline: 1, modestbranding: 1, origin: location.origin },
          events: {
            onStateChange: function (e) { if (e.data === 0) msg.appendChild(notice('ok', 'Konec videa. Další se samo nepustí.')); },
            onError: function (e) { msg.appendChild(notice('block', 'Video nelze přehrát (autor zakázal vložení nebo je nedostupné). Kód ' + e.data + '.')); }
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
  function tabSettings(body) {
    var mode = h('select', { id: 'mode' }, [h('option', { value: 'allowlist' }, ['Jen schválené (doporučeno pro mladší děti)']), h('option', { value: 'filtered' }, ['Filtrováno (neznámé se ptá rodiče)'])]);
    var shorts = h('select', { id: 'shorts' }, [h('option', { value: 'block' }, ['Shorts vypnuté']), h('option', { value: 'approved_only' }, ['Shorts jen u schválených kanálů']), h('option', { value: 'allow' }, ['Shorts povolené (filtrované)'])]);
    mode.value = state.settings.mode; shorts.value = state.settings.shorts;
    var key = h('input', { type: 'password', placeholder: 'Klíč YouTube Data API v3', id: 'apikey', value: state.settings.apiKey });
    body.appendChild(h('div', {}, [
      h('p', {}, ['Režim: ']), mode, h('p', {}, ['Shorts: ']), shorts,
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
    var msg = h('div'); if (msgText) msg.appendChild(notice('block', msgText));
    mount([h('h1', {}, ['Přihlášení rodiče k Hubu']), h('p', { class: 'muted' }, ['Token se drží jen v této záložce a po zavření zmizí.']),
      h('div', { class: 'row' }, [url]), h('div', { class: 'row' }, [tok, h('button', { class: 'primary', id: 'hublogin', onclick: function () {
        var cfg = hubCfg() || {}; cfg.url = url.value.trim(); localStorage.setItem('fs_hub', JSON.stringify(cfg));
        sessionStorage.setItem('fs_ptoken', tok.value.trim());
        par('GET', '/v1/rules').then(function () { viewParentHub('queue'); }, function (e) {
          sessionStorage.removeItem('fs_ptoken'); msg.textContent = '';
          msg.appendChild(notice('block', e.status === 401 || e.status === 403 ? 'Token není platný.' : 'Hub se nepodařilo zastihnout: ' + e.message));
          if (!cfg.deviceToken) localStorage.removeItem('fs_hub');
        });
      } }, ['Přihlásit'])]), msg, h('p', {}, [h('a', { href: '#/' }, ['← Zpět'])])]);
  }
  function viewParentHub(tab) {
    setNav('parent');
    if (!ptoken()) return hubLoginView();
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
      var t = h('table');
      rules.forEach(function (r) {
        t.appendChild(row([RULE_KIND[r.kind] || r.kind, (r.kind === 'category' ? (CATS[r.value] || r.value) : r.value) + (r.kind === 'channel' && r.action === 'allow' ? (r.shorts ? ' (Shorts povoleny)' : '') : ''),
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
    body.appendChild(h('div', {}, [h('p', {}, ['Režim:']), mode, h('p', {}, ['Shorts:']), shorts,
      h('p', {}, ['Podobná videa (automaticky): zablokovat video, které sdílí tolik štítků s již zablokovanými:']), simMin,
      h('p', {}, [btn('Uložit pravidla', 'primary', function () { par('PUT', '/v1/settings', { mode: mode.value, shorts: shorts.value, similar_min: parseInt(simMin.value, 10) }).then(function () { viewParentHub('settings'); }, fail); })]),
      h('h2', {}, ['Toto zařízení']),
      h('p', { class: 'muted' }, [c.deviceToken ? 'Zařízení je spárované s Hubem.' : 'Zařízení zatím není spárované – bez toho se nic automaticky nepřehraje.']),
      h('p', {}, [btn(c.deviceToken ? 'Spárovat znovu' : 'Spárovat toto zařízení', 'primary', function () {
        var name = (window.prompt && window.prompt('Název zařízení', 'Televize')) || 'Zařízení';
        par('POST', '/v1/devices', { name: name }).then(function (j) { var cfg = hubCfg(); cfg.deviceToken = j.token; localStorage.setItem('fs_hub', JSON.stringify(cfg)); viewParentHub('settings'); }, fail);
      }), ' ', btn('Odpojit od Hubu', 'bad', function () { localStorage.removeItem('fs_hub'); localStorage.removeItem('fs_policy_cache'); sessionStorage.removeItem('fs_ptoken'); hubPolicy = null; location.hash = '#/'; location.reload(); })]),
      h('h2', {}, ['Klíč YouTube API']),
      h('p', { class: 'notice ok' }, ['Klíč je uložen jen na Hubu (proměnná prostředí FS_YOUTUBE_API_KEY), zařízení ho nikdy nedostane.']), out,
      h('p', {}, [btn('Odhlásit rodiče', '', function () { sessionStorage.removeItem('fs_ptoken'); location.hash = '#/'; })])]));
  }

  // ---------- router ----------
  function route() {
    var hash = location.hash || '#/';
    if (hubOn() && !window.__fsFresh) { return refreshPolicy().then(function () { window.__fsFresh = true; try { route(); } finally { window.__fsFresh = false; } }); }
    if (hash === '#/hub') return hubLoginView();
    var m = /^#\/watch\/([A-Za-z0-9_-]{11})(\?s=1)?$/.exec(hash);
    if (m) return viewWatch(m[1], !!m[2]);
    if (hash.indexOf('#/parent') === 0) return viewParent();
    viewHome();
  }
  window.addEventListener('hashchange', route);
  window.__fs = { decide: function (v) { return decide(v); }, state: function () { return state; } }; // pro testy
  load();
  loadCore().then(function () { return hubOn() ? null : seed(); }).then(route).catch(function (e) { mount([notice('block', 'Nepodařilo se spustit: ' + e.message)]); });
})();
