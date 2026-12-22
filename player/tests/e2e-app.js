// E2E of the video app itself (browse, search, detail, channels, playback hook, next video, lists, history, kids mode)
// against the REAL Hub binary. YouTube is replaced by (1) a mock Data API behind the Hub and (2) a stub of the
// IFrame Player API in the browser. This proves the app's logic; it does NOT prove real YouTube playback.
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const http = require('http'), assert = require('assert'), path = require('path'), fs = require('fs'), os = require('os');
const A = 'UCaaaaaaaaaaaaaaaaaaaaaa', B = 'UCbbbbbbbbbbbbbbbbbbbbbb', C = 'UCcccccccccccccccccccccc';
const mk = (id, title, ch, chT, tags, cat) => ({ id, snippet: { title, channelId: ch, channelTitle: chT, tags, categoryId: cat || '24', thumbnails: { medium: { url: 'http://127.0.0.1:8792/t.jpg' } } }, contentDetails: { duration: 'PT7M5S' }, status: {} });
const V = [mk('Pohadka0001', 'Pohádka o kuřátku', A, 'Dobré pohádky', ['pohadka']), mk('Pohadka0002', 'Pohádka o myšce', A, 'Dobré pohádky', ['pohadka']),
  mk('Kresleni001', 'Jak nakreslit kočku', A, 'Dobré pohádky', ['kresleni']), mk('Horror00001', 'Horror pohádka pro odvážné', A, 'Dobré pohádky', ['horror']),
  mk('Cizi0000001', 'Cizí video o pohádkách', B, 'Cizí kanál', ['pohadka']), mk('Skibidi0001', 'Skibidi mix', B, 'Cizí kanál', ['skibidi toilet']), mk('Druhy000001', 'Video z druhého kanálu', C, 'Druhý kanál', ['jine'])];
const M = Object.fromEntries(V.map((v) => [v.id, v]));
const UP = { [A]: ['Pohadka0001', 'Pohadka0002', 'Kresleni001', 'Horror00001'], [B]: ['Cizi0000001', 'Skibidi0001'], [C]: ['Druhy000001'] };
const calls = { search: 0 };
const yt = http.createServer((q, r) => {
  const u = new URL(q.url, 'http://x'); r.setHeader('content-type', 'application/json');
  if (u.searchParams.get('key') !== 'k' && u.pathname !== '/t.jpg') { r.writeHead(403); return r.end('{}'); }
  const p = u.searchParams;
  if (u.pathname === '/search') { calls.search++; return r.end(JSON.stringify({ items: ['Cizi0000001', 'Pohadka0001', 'Skibidi0001', 'Pohadka0002'].map((v) => ({ id: { videoId: v } })) })); }
  if (u.pathname === '/videos' && p.get('chart')) return r.end(JSON.stringify({ items: [{ id: 'Cizi0000001' }, { id: 'Pohadka0001' }] }));
  if (u.pathname === '/videos') return r.end(JSON.stringify({ items: p.get('id').split(',').map((i) => M[i]).filter(Boolean) }));
  if (u.pathname === '/channels' && p.get('part') === 'snippet') { const t = p.get('id') === A ? 'Dobré pohádky' : 'Cizí kanál'; return r.end(JSON.stringify({ items: [{ snippet: { title: t, description: 'Popis ' + t, thumbnails: { default: { url: 'http://127.0.0.1:8792/t.jpg' } } } }] })); }
  if (u.pathname === '/channels') return r.end(JSON.stringify({ items: [{ contentDetails: { relatedPlaylists: { uploads: 'UU-' + p.get('id') } } }] }));
  if (u.pathname === '/playlistItems') return r.end(JSON.stringify({ items: (UP['UC' + p.get('playlistId').slice(2)] || []).map((v) => ({ contentDetails: { videoId: v } })) }));
  r.writeHead(404); r.end('{}');
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FAKE_IFRAME_API = `window.__yt = []; window.YT = { Player: function (el, o) { window.__yt.push({ el: el, videoId: o.videoId, vars: o.playerVars }); window.__ytEvents = o.events;
    this.getVideoData = function () { return { video_id: window.__curVid || o.videoId }; }; this.pauseVideo = function () {}; this.loadVideoById = function (v) { window.__loaded = v; window.__curVid = v; };
    setTimeout(function () { o.events && o.events.onReady && o.events.onReady(); }, 20); } };
  setTimeout(function () { window.onYouTubeIframeAPIReady && window.onYouTubeIframeAPIReady(); }, 10);`;
(async () => {
  const db = path.join(os.tmpdir(), `fs-app-${process.pid}.db`); for (const f of [db, db + '-wal', db + '-shm']) fs.rmSync(f, { force: true });
  await new Promise((r) => yt.listen(8792, '127.0.0.1', r));
  const PLAYER = 'http://127.0.0.1:8767', HUB = 'http://127.0.0.1:8789';
  const web = spawn('python3', ['-m', 'http.server', '8767', '--bind', '127.0.0.1'], { cwd: path.join(__dirname, '..'), stdio: 'ignore' });
  const hub = spawn(path.join(__dirname, '../../hub/target/debug/fs-hub'), ['--db', db, '--addr', '127.0.0.1:8789', '--cors-origin', PLAYER], { env: { ...process.env, FS_YOUTUBE_API_KEY: 'k', FS_YOUTUBE_BASE: 'http://127.0.0.1:8792' } });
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
  await ctx.route('http://127.0.0.1:8792/t.jpg', (r) => r.fulfill({ contentType: 'image/gif', body: Buffer.from('R0lGODlhAQABAAAAACw=', 'base64') }));
  const pg = await ctx.newPage(); pg.on('pageerror', (e) => errors.push(e.message));
  const titles = (sel) => pg.locator(sel + ' a.vt').allTextContents();
  let failed = false;
  const shot = async (n) => { if (process.env.SHOTS) { await sleep(300); await pg.screenshot({ path: path.join(process.env.SHOTS, n + '.png') }); } };
  try {
    // 1 + 2 + 11: open the app, browse a catalogue with recommendations (kids mode: approved channel only, Horror hidden)
    await pg.goto(PLAYER + '/index.html#/');
    await pg.waitForSelector('.vcard');
    await pg.waitForSelector('text=Dětský režim');
    let t = await titles('main'); t = [...new Set(t)].sort();
    assert.deepStrictEqual(t, ['Jak nakreslit kočku', 'Pohádka o kuřátku', 'Pohádka o myšce', 'Video z druhého kanálu'], 'kids mode: approved videos only; foreign/popular and horror hidden: ' + t);
    assert.ok(await pg.locator('#navparent').isHidden() && await pg.locator('#protect').isHidden(), 'child sees no Rodič / Ochrana zařízení');
    assert.ok(await pg.locator('#lock').isVisible(), 'only the lock is visible');
    await pg.goto(PLAYER + '/index.html#/parent'); await pg.reload();
    await pg.waitForSelector('#ptoken'); assert.ok(await pg.locator('#navparent').isHidden(), 'parent area asks for the token, nav stays hidden');
    await pg.goto(PLAYER + '/index.html#/');
    // pull down to refresh: a rule the parent just added on the hub shows up without restarting the app
    await api('POST', '/v1/rules', { kind: 'video', value: 'Kresleni001', action: 'block' });
    await pg.evaluate(() => { const mk = (t, y) => { const tc = new Touch({ identifier: 1, target: document.body, clientX: 100, clientY: y }); document.dispatchEvent(new TouchEvent(t, { touches: t === 'touchend' ? [] : [tc], changedTouches: [tc], bubbles: true })); }; mk('touchstart', 100); mk('touchmove', 140); mk('touchmove', 260); mk('touchend', 260); });
    await pg.waitForFunction(() => !document.body.innerText.includes('Jak nakreslit kočku') && document.querySelectorAll('.vcard').length > 0);
    const rid = (await api('GET', '/v1/rules')).find((r) => r.value === 'Kresleni001').id; await api('DELETE', '/v1/rules/' + rid);
    await pg.waitForFunction(() => !document.getElementById('ptr').classList.contains('show')); await pg.click('button:has-text("Aktualizovat")'); await pg.waitForFunction(() => document.body.innerText.includes('Jak nakreslit kočku'));
    await shot('1-domu');
    // 3: search; blocked relatives hidden, unknown offers an approval request
    await api('POST', '/v1/rules/similar', { video_id: 'Skibidi0001', similar: { tags: ['skibidi toilet'] } });
    await pg.fill('#hq', 'pohádky'); await pg.click('#hgo');
    await pg.waitForSelector('#results .vcard');
    await pg.waitForSelector('text=skrytých pravidly rodiče');
    assert.deepStrictEqual((await titles('#results')).sort(), ['Pohádka o kuřátku', 'Pohádka o myšce']);
    assert.ok(await pg.locator('#results >> text=Cizí video o pohádkách').count() === 1, 'unknown video is listed as waiting for approval');
    await pg.click('#results button:has-text("Požádat o schválení")'); await pg.waitForSelector('text=Žádost odeslána rodiči');
    const pend = JSON.stringify(await api('GET', '/v1/approvals')); assert.ok(pend.includes('Cizi0000001'), 'approval request reached the hub: ' + pend);
    await shot('2-hledani');
    // 4 + 7: detail + playback inside the app
    await pg.click('#results a.vt:has-text("Pohádka o kuřátku")');
    await pg.waitForSelector('#vtitle:has-text("Pohádka o kuřátku")');
    await pg.waitForFunction(() => window.__yt && window.__yt.length === 1);
    assert.strictEqual(await pg.evaluate(() => window.__yt[0].videoId), 'Pohadka0001');
    assert.strictEqual(await pg.evaluate(() => window.__yt[0].vars.autoplay), 1);
    await pg.waitForSelector('#sidelist .vcard'); // 8: next videos
    const side = await titles('#sidelist'); assert.ok(side.includes('Video z druhého kanálu'), 'suggestions also come from the other approved channel: ' + side);
    assert.ok(side.includes('Pohádka o myšce') && !side.includes('Horror pohádka pro odvážné') && !side.includes('Skibidi mix'), 'side: ' + side);
    await pg.fill('#hq', 'pohádky'); await pg.click('#hgo');
    await pg.waitForSelector('#results .vcard');
    assert.ok(!(await titles('#results')).includes('Skibidi mix'), 'search from the video page hides blocked relatives');
    await pg.goBack(); await pg.waitForSelector('#vtitle'); await pg.waitForFunction(() => window.__yt && window.__yt.length >= 1);
    assert.strictEqual(await pg.locator('#vtitle').innerText(), 'Pohádka o kuřátku', 'back on the same video');
    await shot('3-detail');
    // YouTube's own in-player suggestions: a blocked one is refused and the original video restored; an allowed one opens in the app
    await pg.evaluate(() => { window.__curVid = 'Skibidi0001'; });
    await pg.waitForSelector('#watchmsg >> text=Toto video nelze přehrát');
    assert.strictEqual(await pg.evaluate(() => window.__loaded), 'Pohadka0001', 'original video restored after a blocked suggestion');
    await pg.evaluate(() => { window.__curVid = 'Pohadka0002'; });
    await pg.waitForFunction(() => /#\/watch\/Pohadka0002/.test(location.hash));
    await pg.waitForSelector('#vtitle:has-text("Pohádka o myšce")');
    await pg.evaluate(() => { window.__curVid = undefined; }); await pg.goBack();
    await pg.waitForSelector('#vtitle:has-text("Pohádka o kuřátku")'); await pg.waitForSelector('#sidelist .vcard');
    // a YouTube link caught by the app (tile in the player) opens through the policy in our page
    await pg.evaluate(() => window.__fsOpenVideo('Skibidi0001'));
    await pg.waitForSelector('text=Toto video nelze přehrát');
    await pg.goBack(); await pg.waitForSelector('#vtitle:has-text("Pohádka o kuřátku")'); await pg.waitForSelector('#sidelist .vcard');
    // the side list is clickable (thumbnail and title) and opens that video
    const sideFirst = await pg.locator('#sidelist a.vt').first().innerText();
    await pg.locator('#sidelist .tl').first().scrollIntoViewIfNeeded();
    const box = await pg.locator('#sidelist .tl').first().boundingBox();
    assert.ok(box && box.width > 50 && box.height > 30, 'thumbnail link has a real clickable area: ' + JSON.stringify(box));
    const hit = await pg.evaluate(([x, y]) => { const e = document.elementFromPoint(x, y); return e && (e.closest('a') || {}).href || ('NO LINK: ' + (e && e.tagName)); }, [box.x + box.width / 2, box.y + box.height / 2]);
    assert.ok(/#\/watch\//.test(hit), 'click lands on the video link, got ' + hit);
    await pg.locator('#sidelist .vcard').first().click({ position: { x: 10, y: 10 } }); // anywhere on the card
    await pg.waitForFunction((t) => document.getElementById('vtitle') && document.getElementById('vtitle').innerText === t, sideFirst);
    await pg.goBack(); await pg.waitForSelector('#sidelist .vcard');
    // 9: favourites + new list
    await pg.click('#favbtn');
    // 5 + 6: channel page
    await pg.click('a.ch:has-text("Dobré pohádky")');
    await pg.waitForSelector('h1:has-text("Dobré pohádky")'); await pg.waitForSelector('#chanvideos .vcard');
    await pg.waitForSelector('.badge.ok:has-text("schválený")');
    assert.deepStrictEqual((await titles('#chanvideos')).sort(), ['Jak nakreslit kočku', 'Pohádka o kuřátku', 'Pohádka o myšce']);
    await shot('4-kanal');
    // 8: next video: end of the video starts a countdown, "Pustit hned" opens the next one
    await pg.click('#chanvideos a.vt:has-text("Pohádka o kuřátku")');
    await pg.waitForFunction(() => window.__yt && window.__yt.length >= 1);
    await pg.waitForSelector('#sidelist .vcard');
    await pg.evaluate(() => window.__ytEvents.onStateChange({ data: 0 }));
    await pg.waitForSelector('#nextnotice');
    await pg.click('#nextnotice button:has-text("Pustit hned")');
    await pg.waitForFunction(() => !/Pohadka0001/.test(location.hash) && /#\/watch\//.test(location.hash));
    await pg.waitForSelector('#vtitle');
    // all allowed channels on one page; autoplay switch persists and disables the countdown
    await pg.click('nav a:has-text("Kanály")'); await pg.waitForSelector('#chlist .chcard');
    await pg.waitForSelector('#chlist >> text=Dobré pohádky');
    assert.strictEqual(await pg.locator('#chlist .chcard').count(), 2);
    await pg.click('#chlist .chcard:has-text("Dobré pohádky")'); await pg.waitForSelector('#chanvideos .vcard');
    await pg.click('#chanvideos a.vt:has-text("Pohádka o kuřátku")'); await pg.waitForSelector('#autonext');
    await pg.uncheck('#autonext'); await pg.waitForFunction(() => window.__ytEvents);
    await pg.evaluate(() => window.__ytEvents.onStateChange({ data: 0 }));
    await pg.waitForSelector('text=Automatické přehrání dalšího je vypnuté');
    await pg.check('#autonext');
    // lists + history
    await pg.click('a:has-text("Oblíbené")'); await pg.waitForSelector('h1:has-text("Oblíbená videa")');
    await pg.waitForSelector('main a.vt:has-text("Pohádka o kuřátku")');
    await pg.fill('#newlist', 'Na cestu'); await pg.click('button:has-text("Vytvořit seznam")'); await pg.waitForSelector('h2:has-text("Na cestu")');
    await pg.click('nav a:has-text("Historie")'); await pg.waitForSelector('h2:has-text("Historie sledování")');
    await pg.waitForSelector('main .vcard');
    const hist = await titles('main'); assert.ok(hist.length >= 2 && hist.includes('Pohádka o kuřátku'), 'history: ' + hist);
    await pg.click('button:has-text("Smazat historii")'); await pg.waitForSelector('text=Zatím jsi nic nesledoval');
    // FamilyShield: blocked channel -> page refuses, nothing playable
    await api('POST', '/v1/rules', { kind: 'channel', value: A, action: 'block' });
    await pg.goto(PLAYER + '/index.html#/channel/' + A); await pg.reload();
    await pg.waitForSelector('text=Tento kanál zakázal rodič');
    await pg.goto(PLAYER + '/index.html#/watch/Pohadka0002'); await pg.reload();
    await pg.waitForSelector('text=Toto video nelze přehrát');
    assert.strictEqual(await pg.locator('#player').count(), 0, 'no player for a blocked channel');
    // kids mode off (parent browsing): unknown videos play, blocked ones never; auto-screen still asks for "horror"
    await api('POST', '/v1/rules', { kind: 'channel', value: A, action: 'allow' });
    await pg.evaluate(() => { const s = JSON.parse(localStorage.getItem('fs_state_v1')); s.kids = false; localStorage.setItem('fs_state_v1', JSON.stringify(s)); });
    await pg.goto(PLAYER + '/index.html#/watch/Cizi0000001'); await pg.reload();
    await pg.waitForSelector('#vtitle:has-text("Cizí video")');
    await pg.goto(PLAYER + '/index.html#/watch/Skibidi0001'); await pg.reload();
    await pg.waitForSelector('text=Toto video nelze přehrát');
    assert.deepStrictEqual(errors, [], errors.join('; '));
    console.log('E2E-APP OK (browse, search, detail, channel, player hook, next video, lists, history, kids mode; real Hub, stubbed YouTube)');
  } catch (e) { console.error('FAIL', e); failed = true; await pg.screenshot({ path: '/tmp/e2e-app-fail.png' }).catch(() => {}); }
  await browser.close(); web.kill(); hub.kill(); yt.close(); for (const f of [db, db + '-wal', db + '-shm']) fs.rmSync(f, { force: true }); process.exit(failed ? 1 : 0);
})();
