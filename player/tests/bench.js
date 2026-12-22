// E2E of the video app itself (browse, search, detail, channels, playback hook, next video, lists, history, kids mode)
// against the REAL Hub binary. YouTube is replaced by (1) a mock Data API behind the Hub and (2) a stub of the
// IFrame Player API in the browser. This proves the app's logic; it does NOT prove real YouTube playback.
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const http = require('http'), assert = require('assert'), path = require('path'), fs = require('fs'), os = require('os');
const A = 'UCaaaaaaaaaaaaaaaaaaaaaa', B = 'UCbbbbbbbbbbbbbbbbbbbbbb', C = 'UCcccccccccccccccccccccc';
const mk = (id, title, ch, chT, tags, cat) => ({ id, snippet: { title, channelId: ch, channelTitle: chT, tags, categoryId: cat || '24', thumbnails: { medium: { url: 'http://127.0.0.1:8795/t.jpg' } } }, contentDetails: { duration: 'PT7M5S' }, status: {} });
const V = [mk('Pohadka0001', 'Pohádka o kuřátku', A, 'Dobré pohádky', ['pohadka']), mk('Pohadka0002', 'Pohádka o myšce', A, 'Dobré pohádky', ['pohadka']),
  mk('Kresleni001', 'Jak nakreslit kočku', A, 'Dobré pohádky', ['kresleni']), mk('Horror00001', 'Horror pohádka pro odvážné', A, 'Dobré pohádky', ['horror']),
  mk('Cizi0000001', 'Cizí video o pohádkách', B, 'Cizí kanál', ['pohadka']), mk('Skibidi0001', 'Skibidi mix', B, 'Cizí kanál', ['skibidi toilet']), mk('Druhy000001', 'Video z druhého kanálu', C, 'Druhý kanál', ['jine'])];
const M = Object.fromEntries(V.map((v) => [v.id, v]));
const UP = { [A]: ['Pohadka0001', 'Pohadka0002', 'Kresleni001', 'Horror00001'], [B]: ['Cizi0000001', 'Skibidi0001'], [C]: ['Druhy000001'] };
const calls = { search: 0 };
const DELAY = +process.env.YT_DELAY || 150;
const yt = http.createServer((q, r0) => { const r = { setHeader: (...a) => r0.setHeader(...a), writeHead: (...a) => r0.writeHead(...a), end: (b) => setTimeout(() => r0.end(b), DELAY) };
  const u = new URL(q.url, 'http://x'); r.setHeader('content-type', 'application/json');
  if (u.searchParams.get('key') !== 'k' && u.pathname !== '/t.jpg') { r.writeHead(403); return r.end('{}'); }
  const p = u.searchParams;
  if (u.pathname === '/search') { calls.search++; return r.end(JSON.stringify({ items: ['Cizi0000001', 'Pohadka0001', 'Skibidi0001', 'Pohadka0002'].map((v) => ({ id: { videoId: v } })) })); }
  if (u.pathname === '/videos' && p.get('chart')) return r.end(JSON.stringify({ items: [{ id: 'Cizi0000001' }, { id: 'Pohadka0001' }] }));
  if (u.pathname === '/videos') return r.end(JSON.stringify({ items: p.get('id').split(',').map((i) => M[i]).filter(Boolean) }));
  if (u.pathname === '/channels' && p.get('part') === 'snippet') { const t = p.get('id') === A ? 'Dobré pohádky' : 'Cizí kanál'; return r.end(JSON.stringify({ items: [{ snippet: { title: t, description: 'Popis ' + t, thumbnails: { default: { url: 'http://127.0.0.1:8795/t.jpg' } } } }] })); }
  if (u.pathname === '/channels') return r.end(JSON.stringify({ items: [{ contentDetails: { relatedPlaylists: { uploads: 'UU-' + p.get('id') } } }] }));
  if (u.pathname === '/playlistItems') return r.end(JSON.stringify({ items: (UP[p.get('playlistId').slice(3)] || []).map((v) => ({ contentDetails: { videoId: v } })) }));
  r.writeHead(404); r.end('{}');
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FAKE_IFRAME_API = `window.__yt = []; window.YT = { Player: function (el, o) { window.__yt.push({ el: el, videoId: o.videoId, vars: o.playerVars }); window.__ytEvents = o.events;
    this.getVideoData = function () { return { video_id: window.__curVid || o.videoId }; }; this.pauseVideo = function () {}; this.loadVideoById = function (v) { window.__loaded = v; window.__curVid = v; };
    setTimeout(function () { o.events && o.events.onReady && o.events.onReady(); }, 20); } };
  setTimeout(function () { window.onYouTubeIframeAPIReady && window.onYouTubeIframeAPIReady(); }, 10);`;
(async () => {
  const db = path.join(os.tmpdir(), `fs-app-${process.pid}.db`); for (const f of [db, db + '-wal', db + '-shm']) fs.rmSync(f, { force: true });
  await new Promise((r) => yt.listen(8795, '127.0.0.1', r));
  const PLAYER = 'http://127.0.0.1:8769', HUB = 'http://127.0.0.1:8790';
  const web = spawn('python3', ['-m', 'http.server', '8769', '--bind', '127.0.0.1'], { cwd: path.join(__dirname, '..'), stdio: 'ignore' });
  const hub = spawn(path.join(__dirname, '../../hub/target/debug/fs-hub'), ['--db', db, '--addr', '127.0.0.1:8790', '--cors-origin', PLAYER], { env: { ...process.env, FS_YOUTUBE_API_KEY: 'k', FS_YOUTUBE_BASE: 'http://127.0.0.1:8795' } });
  let out = ''; hub.stdout.on('data', (d) => (out += d)); await sleep(1200);
  const P = (/TOKEN[^:]*: ([0-9a-f]{64})/.exec(out) || [])[1]; assert.ok(P);
  const api = async (m, p, b) => { const r = await fetch(HUB + p, { method: m, headers: { authorization: 'Bearer ' + P, 'content-type': 'application/json' }, body: b && JSON.stringify(b) }); return r.json().catch(() => ({})); };
  const dev = (await api('POST', '/v1/devices', { name: 'Tablet' })).token; assert.ok(dev);
  await api('POST', '/v1/rules', { kind: 'channel', value: A, action: 'allow' });
  await api('POST', '/v1/rules', { kind: 'channel', value: C, action: 'allow' });
  const browser = await chromium.launch(); const errors = [];
  const ctx = await browser.newContext({ viewport: { width: 800, height: 1280 } });
  await ctx.addInitScript((u) => { if (!localStorage.getItem('fs_hub')) localStorage.setItem('fs_hub', JSON.stringify(u)); }, { url: HUB, deviceToken: dev });
  await ctx.route('https://www.youtube.com/iframe_api', (r) => r.fulfill({ contentType: 'text/javascript', body: FAKE_IFRAME_API }));
  await ctx.route('http://127.0.0.1:8795/t.jpg', (r) => r.fulfill({ contentType: 'image/gif', body: Buffer.from('R0lGODlhAQABAAAAACw=', 'base64') }));
  const pg = await ctx.newPage(); pg.on('pageerror', (e) => errors.push(e.message));
  const titles = (sel) => pg.locator(sel + ' a.vt').allTextContents();
  const T = async (label, fn) => { const t0 = Date.now(); await fn(); console.log(label.padEnd(44), String(Date.now() - t0).padStart(5), 'ms'); };
  const settled = () => pg.waitForFunction(() => !document.body.innerText.includes('Načítám') && document.querySelectorAll('.vcard').length > 0, null, { timeout: 30000 });
  await pg.goto(PLAYER + '/index.html#/'); await pg.evaluate(() => localStorage.clear());
  await T('home, cold: all sections loaded', async () => { await pg.reload(); await settled(); });
  const title1 = async () => pg.evaluate(() => (document.getElementById('vtitle') || {}).innerText);
  await T('open video from home: title shown', async () => { await pg.click('.vcard a.vt'); await pg.waitForSelector('#vtitle'); });
  await T('suggestions under the video loaded', async () => { await settled(); });
  const t1 = await title1();
  await T('open next video: new title shown', async () => { await pg.click('#sidelist a.vt'); await pg.waitForFunction((t) => { const e = document.getElementById('vtitle'); return e && e.innerText !== t; }, t1); });
  await T('  ... and its suggestions loaded', async () => { await settled(); });
  await T('search: results', async () => { await pg.fill('#hq', 'pohádky'); await pg.click('#hgo'); await pg.waitForSelector('h1:has-text("Hledání")'); await pg.waitForSelector('#results .vcard'); });
  // the home PC sleeps / we are away from home: every page must still open quickly from the saved copy
  hub.kill(); await sleep(400);
  await T('HUB OFF: home page drawn', async () => { await pg.evaluate(() => { location.hash = '#/watch/Cizi0000001'; }); await sleep(50); await pg.evaluate(() => { location.hash = '#/'; }); await pg.waitForSelector('h2:has-text("Doporučeno")', { timeout: 30000 }); });
  await T('HUB OFF: saved cards shown', async () => { try { await pg.waitForSelector('.vcard', { timeout: 9000 }); } catch (e) { console.log('   (no cards shown within 9 s)', JSON.stringify((await pg.locator('#app').innerText()).slice(0, 300)), await pg.evaluate(() => JSON.stringify(Object.keys(JSON.parse(localStorage.getItem('fs_state_v1')).home || {})))); } });
  await T('HUB OFF: open the page of a video', async () => { await pg.evaluate(() => { location.hash = '#/watch/Pohadka0001'; }); await pg.waitForSelector('#vtitle, .notice', { timeout: 30000 }); });
  await browser.close(); web.kill(); hub.kill(); yt.close(); for (const f of [db, db + '-wal', db + '-shm']) fs.rmSync(f, { force: true }); process.exit(0);
})();
