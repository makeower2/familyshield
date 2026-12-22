// E2E: player (mock YouTube metadata) against the REAL Hub binary over HTTP.
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const GOODCH = 'UCgoodgoodgoodgoodgoodgo';
const MOCK = {
  GOODVIDEO01: { id: 'GOODVIDEO01', snippet: { title: 'Pohádka o kuřátku', channelId: GOODCH, channelTitle: 'Dobré pohádky' }, contentDetails: { duration: 'PT8M' }, status: { madeForKids: true } },
  ybLEIWIoNn0: { id: 'ybLEIWIoNn0', snippet: { title: 'seed', channelId: 'UCseed', channelTitle: 'Seed' }, contentDetails: { duration: 'PT5M' }, status: {} },
  OTHERVIDEO1: { id: 'OTHERVIDEO1', snippet: { title: 'Jiné', channelId: 'UCother', channelTitle: 'Jiný', tags: ['skibidi toilet', 'meme'], categoryId: '24' }, contentDetails: { duration: 'PT5M' }, status: {} },
  SIMILARVID1: { id: 'SIMILARVID1', snippet: { title: 'Podobné video', channelId: GOODCH, channelTitle: 'Dobré pohádky', tags: ['Skibidi Toilet', 'fun'], categoryId: '24' }, contentDetails: { duration: 'PT6M' }, status: {} },
};
const UPLOADS = { [GOODCH]: ['GOODVIDEO01'] };
const PLAYER = 'http://127.0.0.1:8765', HUB = 'http://127.0.0.1:8787';
const http = require('http');
const upstream = { hits: 0, badKey: 0 };
// Mock of the YouTube Data API v3 (what the Hub talks to). Requires the hub's API key.
const yt = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  upstream.hits++;
  if (u.searchParams.get('key') !== 'e2e-key') { upstream.badKey++; res.writeHead(403); return res.end('{}'); }
  res.setHeader('content-type', 'application/json');
  if (u.pathname === '/videos' && u.searchParams.get('chart')) return res.end(JSON.stringify({ items: [{ id: 'GOODVIDEO01' }] }));
  if (u.pathname === '/videos') {
    const items = u.searchParams.get('id').split(',').map((i) => MOCK[i]).filter(Boolean);
    return res.end(JSON.stringify({ items }));
  }
  if (u.pathname === '/search') return res.end(JSON.stringify({ items: ['GOODVIDEO01', 'SIMILARVID1', 'OTHERVIDEO1'].map((v) => ({ id: { videoId: v } })) }));
  if (u.pathname === '/channels' && u.searchParams.get('part') === 'snippet') return res.end(JSON.stringify({ items: [{ snippet: { title: 'Dobré pohádky', description: '', thumbnails: {} } }] }));
  if (u.pathname === '/channels') return res.end(JSON.stringify({ items: [{ contentDetails: { relatedPlaylists: { uploads: 'UU-' + u.searchParams.get('id') } } }] }));
  if (u.pathname === '/playlistItems') {
    const ch = 'UC' + u.searchParams.get('playlistId').slice(2);
    return res.end(JSON.stringify({ items: (UPLOADS[ch] || []).map((v) => ({ contentDetails: { videoId: v } })) }));
  }
  res.writeHead(404); res.end('{}');
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const db = path.join(os.tmpdir(), `fs-e2e-${process.pid}.db`);
  const cleanup = () => { for (const f of [db, db + '-wal', db + '-shm']) fs.rmSync(f, { force: true }); };
  cleanup();
  await new Promise((r) => yt.listen(8790, '127.0.0.1', r));
  const web = spawn('python3', ['-m', 'http.server', '8765', '--bind', '127.0.0.1'], { cwd: path.join(__dirname, '..'), stdio: 'ignore' });
  const hubBin = path.join(__dirname, '../../hub/target/debug/fs-hub');
  const hub = spawn(hubBin, ['--db', db, '--addr', '127.0.0.1:8787', '--cors-origin', PLAYER], { env: { ...process.env, FS_YOUTUBE_API_KEY: 'e2e-key', FS_YOUTUBE_BASE: 'http://127.0.0.1:8790' } });
  let out = '';
  hub.stdout.on('data', (d) => (out += d));
  await sleep(1200);
  const parentToken = (/TOKEN[^:]*: ([0-9a-f]{64})/.exec(out) || [])[1];
  assert.ok(parentToken, 'hub printed parent token');
  const browser = await chromium.launch();
  const init = () => {}; // hub mode: the player gets all YouTube data from the hub
  const outside = [];
  const watch = (pg) => pg.on('request', (r) => { const u = r.url(); if (!u.startsWith(PLAYER) && !u.startsWith(HUB) && !u.startsWith('data:')) outside.push(u); if (u.includes('e2e-key')) outside.push('KEY LEAK ' + u); });
  const errors = [];
  let failed = false;
  const finish = async () => { await browser.close(); web.kill(); hub.kill(); yt.close(); cleanup(); process.exit(failed ? 1 : 0); };
  try {
    // ---- parent: login (wrong token first), pair a device, load seed list
    const pctx = await browser.newContext();
    await pctx.addInitScript(init, [MOCK, UPLOADS]);
    const parent = await pctx.newPage();
    parent.on('pageerror', (e) => errors.push(e.message));
    watch(parent);
    parent.on('dialog', (d) => d.accept('Televize'));
    await parent.goto(`${PLAYER}/index.html?mock=1#/hub`);
    await parent.fill('#huburl', HUB);
    await parent.fill('#ptoken', 'x'.repeat(64));
    await parent.click('#hublogin');
    await parent.waitForSelector('text=Token není platný');
    await parent.fill('#ptoken', parentToken);
    await parent.click('#hublogin');
    await parent.waitForSelector('text=Žádné čekající žádosti');
    await parent.click('button:has-text("Pravidla")');
    await parent.click('text=Nahrát počáteční seznam');
    await parent.waitForSelector('td:has-text("ybLEIWIoNn0")');
    await parent.click('button:has-text("Nastavení")');
    await parent.click('text=Spárovat toto zařízení');
    await parent.waitForSelector('text=Zařízení je spárované');
    const cfg = await parent.evaluate(() => localStorage.getItem('fs_hub'));
    assert.ok(JSON.parse(cfg).deviceToken, 'device token stored');

    // ---- child device: only the device token
    const cctx = await browser.newContext();
    await cctx.addInitScript(init, [MOCK, UPLOADS]);
    await cctx.addInitScript((c) => { if (!localStorage.getItem('fs_hub')) localStorage.setItem('fs_hub', c); }, cfg);
    const child = await cctx.newPage();
    child.on('pageerror', (e) => errors.push(e.message));
    watch(child);
    const check = async (id) => { await child.fill('#hq', `https://www.youtube.com/watch?v=${id}`); await child.click('#hgo'); };
    await child.goto(`${PLAYER}/index.html?mock=1`);
    await child.waitForSelector('#hq');
    await check('ybLEIWIoNn0'); // seed loaded via hub -> blocked
    await child.waitForSelector('.notice.block >> text=nelze přehrát');
    await check('GOODVIDEO01'); // unknown -> ask hub
    await child.waitForSelector('text=musí schválit rodič');
    await child.click('text=Požádat o schválení');
    await child.waitForSelector('text=Žádost odeslána');

    // device token cannot change protection (from the browser, through CORS)
    const st = await child.evaluate(async ([hubUrl, tok]) => {
      const r = await fetch(hubUrl + '/v1/rules', { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'channel', value: 'UCx', action: 'allow' }) });
      return r.status;
    }, [HUB, JSON.parse(cfg).deviceToken]);
    assert.strictEqual(st, 403);

    // ---- parent approves the channel on the hub
    await parent.click('button:has-text("Žádosti")');
    await parent.waitForSelector('tr:has-text("GOODVIDEO01")');
    await parent.click('tr:has-text("GOODVIDEO01") >> text=Schválit kanál');
    await parent.waitForSelector('text=Žádné čekající žádosti');

    // rules show the channel NAME (with the code in brackets), not just the code
    await parent.click('button:has-text("Pravidla")');
    await parent.waitForSelector(`td:has-text("Dobré pohádky (${GOODCH})")`);
    await parent.click('button:has-text("Žádosti")');

    // ---- child picks it up after policy refresh (feed + play)
    await child.goto(`${PLAYER}/index.html?mock=1#/`);
    await child.reload();
    await child.waitForSelector('.grid .card');
    await child.waitForSelector('#hq');
    await check('GOODVIDEO01');
    await child.waitForSelector('[data-mock-player=GOODVIDEO01]', { state: 'attached' });

    // ---- "block similar": the child asks about OTHERVIDEO1; the parent blocks it AND its tag in the player UI
    await child.goto(`${PLAYER}/index.html?mock=1#/`);
    await child.waitForSelector('#hq');
    await check('SIMILARVID1'); // approved channel, nothing blocked yet -> plays
    await child.waitForSelector('[data-mock-player=SIMILARVID1]', { state: 'attached' });
    await child.goto(`${PLAYER}/index.html?mock=1#/`);
    await child.waitForSelector('#hq');
    await check('OTHERVIDEO1');
    await child.waitForSelector('text=musí schválit rodič');
    await child.click('text=Požádat o schválení');
    await child.waitForSelector('text=Žádost odeslána');
    await parent.click('button:has-text("Žádosti")');
    await parent.waitForSelector('tr:has-text("OTHERVIDEO1")');
    await parent.click('tr:has-text("OTHERVIDEO1") >> text=Zakázat video…');
    await parent.waitForSelector('[data-picker] >> text=Štítky videa');
    await parent.locator('[data-picker] label:has-text("skibidi toilet")').locator('input').check();
    await parent.click('[data-picker] button:has-text("Zablokovat")');
    await parent.waitForSelector('text=Žádné čekající žádosti');
    await child.goto(`${PLAYER}/index.html?mock=1#/`);
    await child.reload();
    await child.waitForSelector('#hq');
    await check('SIMILARVID1'); // same tag, even on an approved channel -> blocked by the shared WASM policy
    await child.waitForSelector('.notice.block >> text=Rodič zakázal videa s tímto štítkem');
    await check('GOODVIDEO01'); // unrelated video of the approved channel still plays
    await child.waitForSelector('[data-mock-player=GOODVIDEO01]', { state: 'attached' });

    // ---- search: results are only candidates; the blocked video and its relative are hidden, the rest is offered
    await child.goto(`${PLAYER}/index.html#/`);
    await child.waitForSelector('#hq');
    await child.fill('#hq', 'pohádky');
    await child.click('#hgo');
    await child.waitForSelector('#results .card');
    const found = await child.locator('#results .card a.vt').allTextContents();
    assert.deepStrictEqual(found, ['Pohádka o kuřátku'], 'only the allowed result is shown, blocked ones are hidden');
    await child.waitForSelector('text=skrytých pravidly rodiče');

    // ---- parent token saved on the device, protected by a PIN: survives closing the app, needs the PIN to reopen
    const pw = await pctx.newPage();
    await pw.goto(`${PLAYER}/index.html?mock=1#/hub`);
    await pw.fill('#ptoken', parentToken);
    await pw.check('#remember'); await pw.fill('#rpin', '12');
    await pw.click('#hublogin'); await pw.waitForSelector('text=PIN musí mít 6–12 číslic');
    await pw.fill('#rpin', '123456'); await pw.click('#hublogin');
    await pw.waitForSelector('text=Žádné čekající žádosti');
    const stored = await pw.evaluate(() => localStorage.getItem('fs_ptoken_enc'));
    assert.ok(stored && !stored.includes(parentToken), 'token is stored encrypted, never in clear');
    const pw2 = await pctx.newPage(); // new page = new sessionStorage, like reopening the app
    await pw2.goto(`${PLAYER}/index.html?mock=1#/parent`);
    await pw2.waitForSelector('#unlockpin');
    assert.strictEqual(await pw2.evaluate(() => sessionStorage.getItem('fs_ptoken')), null);
    await pw2.fill('#unlockpin', '000000'); await pw2.click('#unlockbtn'); await pw2.waitForSelector('text=Špatný PIN');
    await sleep(2300);
    await pw2.fill('#unlockpin', '123456'); await pw2.click('#unlockbtn');
    await pw2.waitForSelector('text=Žádné čekající žádosti');

    // ---- parent sees the child's blocked history on the hub
    await parent.click('button:has-text("Historie")');
    await parent.waitForSelector('td:has-text("zablokováno")');

    // ---- hub offline: cached rules still apply, unknown stays non-autoplay
    hub.kill();
    await sleep(500);
    await child.goto(`${PLAYER}/index.html?mock=1#/`);
    await child.reload();
    await child.waitForSelector('text=Hub není dostupný, platí uložená pravidla');
    await child.waitForSelector('#hq');
    await check('ybLEIWIoNn0');
    await child.waitForSelector('.notice.block >> text=nelze přehrát');
    await check('OTHERVIDEO1'); // blocked by parent: still blocked offline (cached rules)
    await child.waitForSelector('.notice.block >> text=nelze přehrát');
    await check('SIMILARVID1'); // cached metadata + cached similarity rules: blocked offline too
    await child.waitForSelector('.notice.block >> text=Rodič zakázal videa s tímto štítkem');
    await check('UNKNOWNVID1'); // never seen: no metadata -> never auto-plays
    await child.waitForSelector('text=musí schválit rodič');

    // ---- unpaired device (url but no token) plays nothing automatically
    const uctx = await browser.newContext();
    await uctx.addInitScript(init, [MOCK, UPLOADS]);
    await uctx.addInitScript((u) => localStorage.setItem('fs_hub', JSON.stringify({ url: u })), HUB);
    const un = await uctx.newPage();
    await un.goto(`${PLAYER}/index.html?mock=1`);
    await un.waitForSelector('text=není spárováno');
    await un.fill('#hq', 'https://www.youtube.com/watch?v=GOODVIDEO01');
    await un.click('#hgo');
    await un.waitForSelector('text=musí schválit rodič');

    // the API key stays on the hub: devices never contact YouTube or see the key; the hub did use it
    assert.deepStrictEqual(outside, [], 'player contacted something other than the hub: ' + outside.join(', '));
    assert.ok(upstream.hits > 0 && upstream.badKey === 0, 'hub queried upstream with its key: ' + JSON.stringify(upstream));
    await parent.click('button:has-text("Nastavení")').catch(() => {});
    assert.strictEqual(await parent.locator('#apikey').count(), 0, 'no API key field on devices in hub mode');
    assert.deepStrictEqual(errors, [], 'page errors: ' + errors.join('; '));
    console.log('E2E-HUB OK (real Hub over HTTP+CORS; mock YouTube metadata)');
  } catch (e) { console.error('FAIL', e); failed = true; }
  await finish();
})();
