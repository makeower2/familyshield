// Real YouTube IFrame Player inside the app (needs internet access to youtube.com). Metadata comes from a mock
// behind the Hub; only the player is the real thing. Run: NODE_PATH=$(npm root -g) node tests/e2e-real-youtube.js
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const http = require('http'), assert = require('assert'), path = require('path'), fs = require('fs'), os = require('os');
const A = 'UCaaaaaaaaaaaaaaaaaaaaaa', ID = process.env.VIDEO || 'aqz-KE-bpKQ'; // Big Buck Bunny (Blender Foundation), embeddable
const item = { id: ID, snippet: { title: 'Big Buck Bunny', channelId: A, channelTitle: 'Blender', tags: [], categoryId: '1' }, contentDetails: { duration: 'PT10M' }, status: {} };
const ID2 = 'jNQXAC9IVRw'; // second video of the same fake channel
const item2 = { id: ID2, snippet: { title: 'Me at the zoo', channelId: A, channelTitle: 'Blender', tags: [], categoryId: '1' }, contentDetails: { duration: 'PT5M' }, status: {} };
const yt = http.createServer((q, r) => { const u = new URL(q.url, 'http://x'); r.setHeader('content-type', 'application/json');
  if (u.pathname === '/videos') return r.end(JSON.stringify({ items: u.searchParams.get('chart') ? [{ id: ID }] : u.searchParams.get('id').split(',').map((i) => (i === ID ? item : i === ID2 ? item2 : null)).filter(Boolean) }));
  if (u.pathname === '/channels') return r.end(JSON.stringify({ items: [{ contentDetails: { relatedPlaylists: { uploads: 'UU' } } }] }));
  if (u.pathname === '/playlistItems') return r.end(JSON.stringify({ items: [{ contentDetails: { videoId: ID } }, { contentDetails: { videoId: ID2 } }] }));
  r.end('{}'); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const db = path.join(os.tmpdir(), `fs-real-${process.pid}.db`); fs.rmSync(db, { force: true });
  await new Promise((r) => yt.listen(8793, '127.0.0.1', r));
  const PLAYER = 'http://127.0.0.1:8768', HUB = 'http://127.0.0.1:8794';
  const web = spawn('python3', ['-m', 'http.server', '8768', '--bind', '127.0.0.1'], { cwd: path.join(__dirname, '..'), stdio: 'ignore' });
  const hub = spawn(path.join(__dirname, '../../hub/target/debug/fs-hub'), ['--db', db, '--addr', '127.0.0.1:8794', '--cors-origin', PLAYER], { env: { ...process.env, FS_YOUTUBE_API_KEY: 'k', FS_YOUTUBE_BASE: 'http://127.0.0.1:8793' } });
  let out = ''; hub.stdout.on('data', (d) => (out += d)); await sleep(1200);
  const P = /TOKEN[^:]*: ([0-9a-f]{64})/.exec(out)[1];
  const api = async (m, p, b) => (await fetch(HUB + p, { method: m, headers: { authorization: 'Bearer ' + P, 'content-type': 'application/json' }, body: b && JSON.stringify(b) })).json();
  const dev = (await api('POST', '/v1/devices', { name: 'T' })).token;
  await api('POST', '/v1/rules', { kind: 'channel', value: A, action: 'allow' });
  const px = process.env.HTTPS_PROXY ? new URL(process.env.HTTPS_PROXY) : null;
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'], proxy: px ? { server: `${px.protocol}//${px.host}`, username: decodeURIComponent(px.username), password: decodeURIComponent(px.password), bypass: '127.0.0.1,localhost' } : undefined });
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((u) => localStorage.setItem('fs_hub', JSON.stringify(u)), { url: HUB, deviceToken: dev });
  const pg = await ctx.newPage();
  const errs = []; let failed = false;
  pg.on('requestfailed', (r) => errs.push(r.url().slice(0, 70) + ' ' + r.failure().errorText));
  try {
    await pg.goto(PLAYER + '/index.html#/'); await pg.waitForSelector('.vcard');
    await pg.click('main a.vt'); // open the detail from the catalogue
    await pg.waitForSelector('#vtitle:has-text("Big Buck Bunny")');
    await pg.waitForSelector('iframe[src*="youtube.com/embed"]', { timeout: 20000 });
    // a click on a suggested video next to the real player opens it
    await sleep(4000); console.log('SIDE:', (await pg.locator('#sidelist').innerText()).slice(0, 200));
    await pg.waitForSelector('#sidelist .vcard', { timeout: 5000 });
    await pg.locator('#sidelist .tl').first().scrollIntoViewIfNeeded();
    const b = await pg.locator('#sidelist .tl').first().boundingBox();
    const hit = await pg.evaluate(([x, y]) => { const e = document.elementFromPoint(x, y); return e ? e.tagName + ':' + ((e.closest('a') || {}).href || 'nolink') : 'null'; }, [b.x + b.width / 2, b.y + b.height / 2]);
    console.log('element at the thumbnail:', hit);
    await pg.locator('#sidelist .tl').first().click();
    await pg.waitForFunction(() => document.getElementById('vtitle') && /zoo/.test(document.getElementById('vtitle').innerText), null, { timeout: 8000 });
    console.log('side click opened the next video while the real YouTube iframe was on the page');
    await pg.goBack(); await pg.waitForSelector('iframe[src*="youtube.com/embed"]', { timeout: 20000 });
    let last = '';
    for (let i = 0; i < 40; i++) {
      const st = await pg.evaluate(() => { const p = window.__fsPlayer; try { return { state: p.getPlayerState(), t: p.getCurrentTime(), d: p.getDuration() }; } catch (e) { return { err: String(e) }; } });
      last = JSON.stringify(st) + ' msg=' + (await pg.locator('#watchmsg').innerText());
      if (st.state === 1 && st.t > 0.5) { console.log('PLAYING', last); await pg.screenshot({ path: process.env.SHOT || '/tmp/real-play.png' }); break; }
      if (/Kód/.test(last)) break;
      await sleep(1000);
    }
    console.log('last status:', last);
    assert.ok(/"state":1/.test(last) && !/Kód/.test(last), 'video did not start playing: ' + last);
    console.log('E2E-REAL-YOUTUBE OK (the real IFrame player plays inside the app)');
  } catch (e) { console.error('FAIL', e.message); console.error('failed requests:', errs.slice(0, 8)); await pg.screenshot({ path: '/tmp/real-fail.png' }).catch(() => {}); failed = true; }
  await browser.close(); web.kill(); hub.kill(); yt.close(); fs.rmSync(db, { force: true }); process.exit(failed ? 1 : 0);
})();
