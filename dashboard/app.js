// FamilyShield parent panel: talks only to the Hub with the PARENT token. No YouTube key, no device data in the browser.
// The token lives in sessionStorage (cleared when the tab closes). All Hub data is rendered with textContent, never innerHTML.
(function () {
  'use strict';
  var app = document.getElementById('app'), nav = document.getElementById('nav');
  var cfg = { url: sessionStorage.getItem('fs_hub') || '', token: sessionStorage.getItem('fs_ptoken') || '' };
  var TABS = [['home', 'Přehled'], ['queue', 'Žádosti'], ['rules', 'Pravidla'], ['devices', 'Zařízení'], ['history', 'Historie']];

  function h(tag, attrs, kids) {
    var e = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] !== null && attrs[k] !== undefined) e.setAttribute(k, attrs[k]);
    });
    [].concat(kids === undefined ? [] : kids).forEach(function (c) { e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return e;
  }
  function mount(nodes) { app.textContent = ''; [].concat(nodes).forEach(function (n) { app.appendChild(typeof n === 'string' ? document.createTextNode(n) : n); }); }
  function btn(t, cls, fn, id) { return h('button', { class: cls || '', onclick: fn, id: id || null }, [t]); }
  function when(ts) { return ts ? new Date(ts * 1000).toLocaleString('cs-CZ') : 'nikdy'; }
  function dur(s) { return s >= 3600 ? Math.round(s / 3600) + ' h' : Math.max(1, Math.round(s / 60)) + ' min'; }

  function api(method, path, body) {
    var opt = { method: method, headers: { Authorization: 'Bearer ' + cfg.token } };
    if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
    return fetch(cfg.url.replace(/\/+$/, '') + path, opt).then(function (r) {
      if (r.status === 401) { var e = new Error('Token není platný'); e.auth = true; throw e; }
      if (r.status === 429) throw new Error('Příliš mnoho požadavků, zkus to za chvíli');
      return r.text().then(function (t) {
        if (!r.ok) throw new Error(t || ('HTTP ' + r.status));
        return t ? JSON.parse(t) : {};
      });
    });
  }
  function fail(e) {
    if (e && e.auth) { logout(); return; }
    var n = document.getElementById('msg');
    if (!n) { n = h('div', { id: 'msg', class: 'notice block', role: 'alert' }); app.insertBefore(n, app.firstChild); }
    n.textContent = (e && e.message) || String(e);
  }

  function setNav(cur) {
    nav.textContent = '';
    if (!cfg.token) return;
    TABS.forEach(function (t) { nav.appendChild(h('a', { href: '#/' + t[0], class: cur === t[0] ? 'on' : '' }, [t[1]])); });
    nav.appendChild(h('a', { href: '#/logout', onclick: function (e) { e.preventDefault(); logout(); } }, ['Odhlásit']));
  }
  function logout() { cfg.token = ''; sessionStorage.removeItem('fs_ptoken'); location.hash = '#/'; render(); }

  function viewLogin(msg) {
    setNav('');
    var u = h('input', { id: 'huburl', placeholder: 'Adresa Hubu, např. http://192.168.1.10:8787', 'aria-label': 'Adresa Hubu', value: cfg.url });
    var t = h('input', { id: 'ptoken', type: 'password', placeholder: 'Rodičovský token', 'aria-label': 'Rodičovský token', autocomplete: 'off' });
    mount([h('h1', {}, ['Přihlášení rodiče']),
      msg ? h('div', { class: 'notice block', role: 'alert' }, [msg]) : '',
      h('p', { class: 'muted' }, ['Rodičovský token se vypíše při prvním spuštění Hubu. Token zůstane jen v této záložce.']),
      h('div', { class: 'row' }, [u, t, btn('Přihlásit', 'primary', function () {
        cfg.url = u.value.trim(); cfg.token = t.value.trim();
        api('GET', '/v1/status').then(function () {
          sessionStorage.setItem('fs_hub', cfg.url); sessionStorage.setItem('fs_ptoken', cfg.token);
          location.hash = '#/home'; render();
        }, function (e) { cfg.token = ''; viewLogin(e.auth ? 'Token není platný' : 'Hub nedostupný: ' + (e.message || e)); });
      }, 'login')])]);
  }

  // ---- Zablokovat i podobná videa
  var CATS = { '1': 'Film a animace', '2': 'Auta', '10': 'Hudba', '15': 'Zvířata', '17': 'Sport', '19': 'Cestování', '20': 'Hry', '22': 'Lidé a blogy', '23': 'Komedie', '24': 'Zábava', '25': 'Zprávy', '26': 'Návody', '27': 'Vzdělávání', '28': 'Věda a technika' };
  function fold(x) { x = String(x || '').toLowerCase(); try { x = x.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch (e) { /* old browser */ } return x; }
  function titleWords(t) {
    var seen = {}, out = [];
    String(t || '').split(/[^A-Za-z0-9\u00C0-\u024F]+/).forEach(function (w) { var k = fold(w); if (k.length >= 4 && !seen[k]) { seen[k] = 1; out.push(w.toLowerCase()); } });
    return out.slice(0, 8);
  }
  // Returns a block with choices; onDone gets the `similar` object for the hub, onCancel closes the block.
  function similarPicker(id, chan, onDone, onCancel) {
    var box = h('div', { class: 'notice', 'data-picker': id }, ['Načítám údaje o videu…']);
    function cb(label) { var i = h('input', { type: 'checkbox', style: 'min-width:0;flex:none' }); return { input: i, node: h('label', { style: 'display:block' }, [i, ' ' + label]) }; }
    function build(m) {
      box.textContent = '';
      var chanId = (chan && chan.id) || (m && m.channel_id) || '', tagCbs = [], kwCbs = [], channelCb = null, softCb = null, catCb = null;
      box.appendChild(h('p', {}, [h('b', {}, ['Zablokovat toto video a navíc:'])]));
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
      if (m && m.tags && m.tags.length) { softCb = cb('automaticky: blokovat videa, která sdílejí několik štítků s tímto (počet v Přehledu)'); box.appendChild(softCb.node); }
      if (m && m.category_id) { catCb = cb('celou kategorii „' + (CATS[m.category_id] || m.category_id) + '“ (hrubé, zablokuje hodně videí)'); box.appendChild(catCb.node); }
      if (!m) box.appendChild(h('p', { class: 'muted' }, ['Podrobnosti o videu nejsou dostupné (Hub nemá klíč YouTube API nebo překročil limit), lze zablokovat jen video' + (chanId ? ' a kanál.' : '.')]));
      function picked(list) { return list.filter(function (c) { return c.input.checked; }).map(function (c) { return c.v; }); }
      box.appendChild(h('div', { class: 'row' }, [btn('Zablokovat', 'bad', function () {
        onDone({ channel: !!(channelCb && channelCb.input.checked), tags: picked(tagCbs), keywords: picked(kwCbs), soft_from_video: !!(softCb && softCb.input.checked), category: !!(catCb && catCb.input.checked) });
      }, 'doblock'), btn('Zrušit', '', onCancel)]));
    }
    api('GET', '/v1/youtube/videos?ids=' + encodeURIComponent(id)).then(function (j) { build(j && j.items ? j.items[id] : null); }, function () { build(null); });
    return box;
  }

  // ---- Přehled
  function viewHome() {
    var body = h('div'); mount([h('h1', {}, ['Přehled']), body]);
    Promise.all([api('GET', '/v1/status'), api('GET', '/v1/policy')]).then(function (r) {
      var s = r[0], p = r[1], d = s.youtube_daily;
      var pct = d.limit ? Math.round(100 * d.used / d.limit) : 0;
      var mode = h('select', { id: 'mode', 'aria-label': 'Režim' }, [h('option', { value: 'allowlist' }, ['Jen schválené (doporučeno pro mladší děti)']), h('option', { value: 'filtered' }, ['Filtrováno (neznámé se ptá rodiče)'])]);
      var shorts = h('select', { id: 'shorts', 'aria-label': 'Shorts' }, [h('option', { value: 'block' }, ['Shorts vypnuté']), h('option', { value: 'approved_only' }, ['Shorts jen u schválených kanálů']), h('option', { value: 'allow' }, ['Shorts povolené (filtrované)'])]);
      mode.value = p.mode; shorts.value = p.shorts;
      var simMin = h('select', { id: 'simmin', 'aria-label': 'Podobná videa' }, [['0', 'Vypnuto'], ['2', '2 shodné štítky'], ['3', '3 shodné štítky (výchozí)'], ['4', '4 shodné štítky'], ['5', '5 shodných štítků']].map(function (o) { return h('option', { value: o[0] }, [o[1]]); }));
      simMin.value = String(p.soft_min === undefined ? 3 : p.soft_min);
      body.appendChild(h('div', {}, [
        s.pending_approvals ? h('div', { class: 'notice', id: 'pending' }, [s.pending_approvals + ' čekajících žádostí – ', h('a', { href: '#/queue' }, ['otevřít'])]) : h('div', { class: 'notice ok' }, ['Žádné čekající žádosti.']),
        h('p', {}, ['Zařízení: ', h('b', {}, [String(s.devices)]), ' · Verze pravidel: ', h('b', {}, [String(s.rev)])]),
        h('h2', {}, ['YouTube API']),
        s.youtube_key_configured ? h('p', {}, ['Klíč je nastaven na Hubu (zařízení ho nikdy nedostanou).']) : h('div', { class: 'notice block' }, ['Hub nemá nastavený klíč YouTube API (FS_YOUTUBE_API_KEY): názvy videí a nahrávky kanálů nejsou dostupné.']),
        h('p', { id: 'quota' }, ['Denní rozpočet Hubu: ' + d.used + ' / ' + d.limit + ' volání (' + pct + ' %), obnoví se za ' + dur(d.resets_in_s) + '. Limity: ' + s.limits.req_per_min + ' požadavků/min a ' + s.limits.yt_per_token_hour + ' volání YouTube/hod na zařízení.']),
        h('progress', { max: String(d.limit || 1), value: String(d.used), 'aria-label': 'Využití denního rozpočtu' }),
        h('h2', {}, ['Pravidla ochrany']),
        h('p', {}, ['Režim:']), mode, h('p', {}, ['Shorts:']), shorts,
        h('p', {}, ['Podobná videa (automaticky): zablokovat video, které sdílí tolik štítků s již zablokovanými:']), simMin,
        h('p', {}, [btn('Uložit', 'primary', function () { api('PUT', '/v1/settings', { mode: mode.value, shorts: shorts.value, similar_min: parseInt(simMin.value, 10) }).then(viewHome, fail); }, 'savesettings')]),
      ]));
    }, fail);
  }

  // ---- Žádosti
  function viewQueue() {
    var body = h('div'); mount([h('h1', {}, ['Žádosti dětí']), body]);
    api('GET', '/v1/approvals').then(function (list) {
      if (!list.length) { body.appendChild(h('p', { class: 'notice ok' }, ['Žádné čekající žádosti.'])); return; }
      list.forEach(function (q) {
        var done = function (d, extra) { return function () { api('POST', '/v1/approvals/' + q.id + '/decision', extra ? { decision: d, similar: extra } : { decision: d }).then(viewQueue, fail); }; };
        var slot = h('div');
        function togglePicker() {
          if (slot.firstChild) { slot.textContent = ''; return; }
          slot.appendChild(similarPicker(q.media_id, { id: q.channel_id, title: q.channel_title }, function (sim) { done('block_video', sim)(); }, togglePicker));
        }
        body.appendChild(h('div', { class: 'card', 'data-approval': String(q.id) }, [
          h('b', {}, [q.title || q.media_id]),
          h('span', { class: 'muted' }, [(q.channel_title || 'neznámý kanál') + ' · ' + when(q.requested_at)]),
          h('div', { class: 'row' }, [
            btn('Schválit video', 'good', done('approve_video')),
            q.channel_id ? btn('Schválit kanál', 'good', done('approve_channel')) : '',
            btn('Zamítnout', '', done('deny')),
            btn('Zablokovat video…', 'bad', togglePicker),
            q.channel_id ? btn('Zablokovat kanál', 'bad', done('block_channel')) : '',
          ]), slot]));
      });
    }, fail);
  }

  // ---- Pravidla (názvy videí z Hubu; cache-miss stojí rozpočet, proto jen prvních 50)
  var KIND = { video: 'Video', channel: 'Kanál', channel_name: 'Název kanálu', tag: 'Štítek', tag_soft: 'Štítek (automaticky)', keyword: 'Slovo v názvu', category: 'Kategorie' };
  function videoId(x) { x = String(x || '').trim(); var m = /^[A-Za-z0-9_-]{11}$/.test(x) ? [0, x] : /(?:[?&]v=|youtu\.be\/|shorts\/|embed\/)([A-Za-z0-9_-]{11})/.exec(x); return m ? m[1] : null; }
  function viewRules() {
    var body = h('div'); mount([h('h1', {}, ['Pravidla']), body]);
    api('GET', '/v1/rules').then(function (rules) {
      var vids = rules.filter(function (r) { return r.kind === 'video'; }).slice(0, 50).map(function (r) { return r.value; });
      var titles = vids.length ? api('GET', '/v1/youtube/videos?ids=' + encodeURIComponent(vids.join(','))).then(function (j) { return j.items; }, function () { return {}; }) : Promise.resolve({});
      var chids = rules.filter(function (r) { return r.kind === 'channel'; }).slice(0, 40).map(function (r) { return r.value; });
      var chnames = {};
      var names = Promise.all(chids.map(function (id) { return api('GET', '/v1/youtube/channel?id=' + encodeURIComponent(id) + '&info=1').then(function (j) { if (j && j.channel && j.channel.title) chnames[id] = j.channel.title; }, function () { /* zůstane kód */ }); }));
      return Promise.all([titles, names]).then(function (res) {
        var meta = res[0];
        var kind = h('select', { id: 'rkind', 'aria-label': 'Typ' }, [h('option', { value: 'video' }, ['Video (ID)']), h('option', { value: 'channel' }, ['Kanál (ID UC…)']), h('option', { value: 'channel_name' }, ['Název kanálu (jen blokace)']), h('option', { value: 'tag' }, ['Štítek (jen blokace)']), h('option', { value: 'keyword' }, ['Slovo v názvu (jen blokace)'])]);
        var val = h('input', { id: 'rvalue', placeholder: 'Hodnota', 'aria-label': 'Hodnota' });
        var act = h('select', { id: 'raction', 'aria-label': 'Akce' }, [h('option', { value: 'allow' }, ['Povolit']), h('option', { value: 'block' }, ['Zablokovat'])]);
        var tbody = h('tbody');
        rules.forEach(function (r) {
          var m = r.kind === 'video' && meta[r.value];
          tbody.appendChild(h('tr', { 'data-rule': String(r.id) }, [
            h('td', {}, [KIND[r.kind] || r.kind]),
            h('td', {}, [m ? m.title + ' (' + r.value + ')' : (r.kind === 'category' ? (CATS[r.value] || r.value) : (r.kind === 'channel' && chnames[r.value] ? chnames[r.value] + ' (' + r.value + ')' : r.value)), r.kind === 'channel' && r.action === 'allow' && r.shorts ? ' – Shorts povoleny' : '']),
            h('td', {}, [h('span', { class: 'badge ' + (r.action === 'allow' ? 'ok' : 'no') }, [r.action === 'allow' ? 'povoleno' : 'blokováno'])]),
            h('td', {}, [btn('Smazat', 'bad', function () { api('DELETE', '/v1/rules/' + r.id).then(viewRules, fail); })]),
          ]));
        });
        var pick = h('div');
        body.appendChild(h('div', {}, [
          h('div', { class: 'row' }, [kind, val, act, btn('Přidat', 'primary', function () {
            api('POST', '/v1/rules', { kind: kind.value, value: val.value.trim(), action: act.value }).then(viewRules, fail);
          }, 'addrule'), btn('Zablokovat video a podobná…', 'bad', function () {
            var id = videoId(val.value); pick.textContent = '';
            if (!id) { fail(new Error('Do pole Hodnota zadej odkaz nebo ID videa.')); return; }
            pick.appendChild(similarPicker(id, null, function (sim) { api('POST', '/v1/rules/similar', { video_id: id, similar: sim }).then(viewRules, fail); }, function () { pick.textContent = ''; }));
          }, 'similarbtn')]), pick,
          rules.length ? h('table', {}, [h('tbody', {}, [].slice.call(tbody.children))]) : h('p', { class: 'muted' }, ['Zatím žádná pravidla.']),
        ]));
      });
    }).catch(fail);
  }

  // ---- Zařízení
  function viewDevices(newToken) {
    var body = h('div'); mount([h('h1', {}, ['Zařízení']), body]);
    api('GET', '/v1/devices').then(function (list) {
      var name = h('input', { id: 'devname', placeholder: 'Název zařízení, např. Televize', 'aria-label': 'Název zařízení' });
      body.appendChild(h('div', {}, [
        newToken ? h('div', { class: 'notice', id: 'newtoken' }, ['Token zařízení „' + newToken.name + '“ (zobrazí se jen jednou, uložte ho do zařízení): ', h('code', {}, [newToken.token])]) : '',
        h('div', { class: 'row' }, [name, btn('Přidat zařízení', 'primary', function () {
          var n = name.value.trim();
          api('POST', '/v1/devices', { name: n }).then(function (j) { viewDevices({ name: n, token: j.token }); }, fail);
        }, 'adddev')]),
        list.length ? h('table', {}, [h('tbody', {}, list.map(function (d) {
          return h('tr', { 'data-device': String(d.id) }, [h('td', {}, [d.name]), h('td', { class: 'muted' }, ['přidáno ' + when(d.created_at)]), h('td', { class: 'muted' }, ['naposledy aktivní: ' + when(d.last_seen)]),
            h('td', {}, [btn('Zrušit přístup', 'bad', function () {
              if (confirm('Zrušit přístup zařízení „' + d.name + '“? Jeho token přestane okamžitě fungovat.')) api('DELETE', '/v1/devices/' + d.id).then(function () { viewDevices(); }, fail);
            })])]);
        }))]) : h('p', { class: 'muted' }, ['Žádná zařízení.']),
      ]));
    }, fail);
  }

  // ---- Historie
  var DEC = { play: 'přehráno', block: 'zablokováno', ask: 'dotaz rodiči' };
  function viewHistory() {
    var body = h('div'); mount([h('h1', {}, ['Historie']), body]);
    api('GET', '/v1/history').then(function (list) {
      body.appendChild(list.length ? h('table', {}, [h('tbody', {}, list.map(function (x) {
        return h('tr', {}, [h('td', { class: 'muted' }, [when(x.ts)]), h('td', {}, [x.title || x.media_id || '']), h('td', {}, [DEC[x.decision] || x.decision]), h('td', { class: 'muted' }, [x.reason || ''])]);
      }))]) : h('p', { class: 'muted' }, ['Zatím nic.']));
    }, fail);
  }

  var VIEWS = { home: viewHome, queue: viewQueue, rules: viewRules, devices: function () { viewDevices(); }, history: viewHistory };
  function render() {
    if (!cfg.token) { viewLogin(); return; }
    var k = (location.hash.replace(/^#\//, '') || 'home');
    if (!VIEWS[k]) k = 'home';
    setNav(k); VIEWS[k]();
  }
  window.addEventListener('hashchange', render);
  render();
})();
