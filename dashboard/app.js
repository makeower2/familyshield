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

  // ---- Přehled
  function viewHome() {
    var body = h('div'); mount([h('h1', {}, ['Přehled']), body]);
    Promise.all([api('GET', '/v1/status'), api('GET', '/v1/policy')]).then(function (r) {
      var s = r[0], p = r[1], d = s.youtube_daily;
      var pct = d.limit ? Math.round(100 * d.used / d.limit) : 0;
      var mode = h('select', { id: 'mode', 'aria-label': 'Režim' }, [h('option', { value: 'allowlist' }, ['Jen schválené (doporučeno pro mladší děti)']), h('option', { value: 'filtered' }, ['Filtrováno (neznámé se ptá rodiče)'])]);
      var shorts = h('select', { id: 'shorts', 'aria-label': 'Shorts' }, [h('option', { value: 'block' }, ['Shorts vypnuté']), h('option', { value: 'approved_only' }, ['Shorts jen u schválených kanálů']), h('option', { value: 'allow' }, ['Shorts povolené (filtrované)'])]);
      mode.value = p.mode; shorts.value = p.shorts;
      body.appendChild(h('div', {}, [
        s.pending_approvals ? h('div', { class: 'notice', id: 'pending' }, [s.pending_approvals + ' čekajících žádostí – ', h('a', { href: '#/queue' }, ['otevřít'])]) : h('div', { class: 'notice ok' }, ['Žádné čekající žádosti.']),
        h('p', {}, ['Zařízení: ', h('b', {}, [String(s.devices)]), ' · Verze pravidel: ', h('b', {}, [String(s.rev)])]),
        h('h2', {}, ['YouTube API']),
        s.youtube_key_configured ? h('p', {}, ['Klíč je nastaven na Hubu (zařízení ho nikdy nedostanou).']) : h('div', { class: 'notice block' }, ['Hub nemá nastavený klíč YouTube API (FS_YOUTUBE_API_KEY): názvy videí a nahrávky kanálů nejsou dostupné.']),
        h('p', { id: 'quota' }, ['Denní rozpočet Hubu: ' + d.used + ' / ' + d.limit + ' volání (' + pct + ' %), obnoví se za ' + dur(d.resets_in_s) + '. Limity: ' + s.limits.req_per_min + ' požadavků/min a ' + s.limits.yt_per_token_hour + ' volání YouTube/hod na zařízení.']),
        h('progress', { max: String(d.limit || 1), value: String(d.used), 'aria-label': 'Využití denního rozpočtu' }),
        h('h2', {}, ['Pravidla ochrany']),
        h('p', {}, ['Režim:']), mode, h('p', {}, ['Shorts:']), shorts,
        h('p', {}, [btn('Uložit', 'primary', function () { api('PUT', '/v1/settings', { mode: mode.value, shorts: shorts.value }).then(viewHome, fail); }, 'savesettings')]),
      ]));
    }, fail);
  }

  // ---- Žádosti
  function viewQueue() {
    var body = h('div'); mount([h('h1', {}, ['Žádosti dětí']), body]);
    api('GET', '/v1/approvals').then(function (list) {
      if (!list.length) { body.appendChild(h('p', { class: 'notice ok' }, ['Žádné čekající žádosti.'])); return; }
      list.forEach(function (q) {
        var done = function (d) { return function () { api('POST', '/v1/approvals/' + q.id + '/decision', { decision: d }).then(viewQueue, fail); }; };
        body.appendChild(h('div', { class: 'card', 'data-approval': String(q.id) }, [
          h('b', {}, [q.title || q.media_id]),
          h('span', { class: 'muted' }, [(q.channel_title || 'neznámý kanál') + ' · ' + when(q.requested_at)]),
          h('div', { class: 'row' }, [
            btn('Schválit video', 'good', done('approve_video')),
            q.channel_id ? btn('Schválit kanál', 'good', done('approve_channel')) : '',
            btn('Zamítnout', '', done('deny')),
            btn('Zablokovat video', 'bad', done('block_video')),
            q.channel_id ? btn('Zablokovat kanál', 'bad', done('block_channel')) : '',
          ])]));
      });
    }, fail);
  }

  // ---- Pravidla (názvy videí z Hubu; cache-miss stojí rozpočet, proto jen prvních 50)
  var KIND = { video: 'Video', channel: 'Kanál', channel_name: 'Název kanálu' };
  function viewRules() {
    var body = h('div'); mount([h('h1', {}, ['Pravidla']), body]);
    api('GET', '/v1/rules').then(function (rules) {
      var vids = rules.filter(function (r) { return r.kind === 'video'; }).slice(0, 50).map(function (r) { return r.value; });
      var titles = vids.length ? api('GET', '/v1/youtube/videos?ids=' + encodeURIComponent(vids.join(','))).then(function (j) { return j.items; }, function () { return {}; }) : Promise.resolve({});
      return titles.then(function (meta) {
        var kind = h('select', { id: 'rkind', 'aria-label': 'Typ' }, [h('option', { value: 'video' }, ['Video (ID)']), h('option', { value: 'channel' }, ['Kanál (ID UC…)']), h('option', { value: 'channel_name' }, ['Název kanálu (jen blokace)'])]);
        var val = h('input', { id: 'rvalue', placeholder: 'Hodnota', 'aria-label': 'Hodnota' });
        var act = h('select', { id: 'raction', 'aria-label': 'Akce' }, [h('option', { value: 'allow' }, ['Povolit']), h('option', { value: 'block' }, ['Zablokovat'])]);
        var tbody = h('tbody');
        rules.forEach(function (r) {
          var m = r.kind === 'video' && meta[r.value];
          tbody.appendChild(h('tr', { 'data-rule': String(r.id) }, [
            h('td', {}, [KIND[r.kind] || r.kind]),
            h('td', {}, [m ? m.title + ' (' + r.value + ')' : r.value, r.kind === 'channel' && r.action === 'allow' && r.shorts ? ' – Shorts povoleny' : '']),
            h('td', {}, [h('span', { class: 'badge ' + (r.action === 'allow' ? 'ok' : 'no') }, [r.action === 'allow' ? 'povoleno' : 'blokováno'])]),
            h('td', {}, [btn('Smazat', 'bad', function () { api('DELETE', '/v1/rules/' + r.id).then(viewRules, fail); })]),
          ]));
        });
        body.appendChild(h('div', {}, [
          h('div', { class: 'row' }, [kind, val, act, btn('Přidat', 'primary', function () {
            api('POST', '/v1/rules', { kind: kind.value, value: val.value.trim(), action: act.value }).then(viewRules, fail);
          }, 'addrule')]),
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
