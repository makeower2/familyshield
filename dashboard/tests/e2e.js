// E2E: parent panel in a real browser against the REAL Hub binary (mock YouTube API upstream).
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const assert = require('assert');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');

const PANEL = 'http://127.0.0.1:8766', HUB = 'http://127.0.0.1:8788';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const upstream = { hits: 0 };
const yt = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  upstream.hits++;
  res.setHeader('content-type', 'application/json');
  if (u.searchParams.get('key') !== 'e2e-key') { res.writeHead(403); return res.end('{}'); }
  if (u.pathname === '/videos') {
    const T = { BADVIDEO001: ['skibidi toilet', 'meme'], SIMILARVID1: ['Skibidi Toilet', 'fun'], UNRELATED01: ['pohádka'] };
    return res.end(JSON.stringify({ items: u.searchParams.get('id').split(',').map((id) => ({ id, snippet: { title: id === 'BADVIDEO001' ? 'Skibidi Toilet díl 1' : 'Pohádka ' + id, channelId: 'UCgoodgoodgoodgoodgoodgo', channelTitle: 'Dobré pohádky', tags: T[id] || [], categoryId: '24' }, contentDetails: { duration: 'PT8M' }, status: {} })) }));
  }
  res.end('{}');
});

(async () => {
  const db = path.join(os.tmpdir(), `fs-dash-${process.pid}.db`);
  const cleanup = () => { for (const f of [db, db + '-wal', db + '-shm']) fs.rmSync(f, { force: true }); };
  cleanup();
  await new Promise((r) => yt.listen(8791, '127.0.0.1', r));
  const web = spawn('python3', ['-m', 'http.server', '8766', '--bind', '127.0.0.1'], { cwd: path.join(__dirname, '..'), stdio: 'ignore' });
  const hub = spawn(path.join(__dirname, '../../hub/target/debug/fs-hub'), ['--db', db, '--addr', '127.0.0.1:8788', '--cors-origin', PANEL],
    { env: { ...process.env, FS_YOUTUBE_API_KEY: 'e2e-key', FS_YOUTUBE_BASE: 'http://127.0.0.1:8791' } });
  let out = '';
  hub.stdout.on('data', (d) => (out += d));
  await sleep(1200);
  const parentToken = (/TOKEN[^:]*: ([0-9a-f]{64})/.exec(out) || [])[1];
  assert.ok(parentToken, 'hub printed parent token');
  const browser = await chromium.launch();
  const errors = [], outside = [];
  let failed = false;
  const finish = async () => { await browser.close(); web.kill(); hub.kill(); yt.close(); cleanup(); process.exit(failed ? 1 : 0); };
  const call = (tok, method, p, body) => fetch(HUB + p, { method, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  try {
    const page = await (await browser.newContext()).newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('request', (r) => { const u = r.url(); if (!u.startsWith(PANEL) && !u.startsWith(HUB) && !u.startsWith('data:')) outside.push(u); if (u.includes('e2e-key')) outside.push('KEY LEAK ' + u); });
    page.on('dialog', (d) => d.accept());
    await page.goto(PANEL + '/index.html');

    // login: wrong token, then the right one
    await page.fill('#huburl', HUB);
    await page.fill('#ptoken', 'x'.repeat(64));
    await page.click('#login');
    await page.waitForSelector('text=Token není platný');
    await page.fill('#ptoken', parentToken);
    await page.click('#login');
    await page.waitForSelector('text=Denní rozpočet Hubu: 0 / 3000');
    assert.ok(await page.locator('text=Klíč je nastaven na Hubu').count(), 'key presence shown, not the key');
    assert.strictEqual(await page.evaluate(() => sessionStorage.getItem('fs_ptoken')), parentToken);
    assert.strictEqual(await page.evaluate(() => localStorage.length), 0, 'token is never persisted beyond the tab');

    // settings
    await page.selectOption('#mode', 'filtered');
    await page.selectOption('#shorts', 'allow');
    await page.click('#savesettings');
    await page.waitForSelector('#savesettings');
    const pol = await (await call(parentToken, 'GET', '/v1/policy')).json();
    assert.strictEqual(pol.mode, 'filtered'); assert.strictEqual(pol.shorts, 'allow');

    // add a device in the UI -> token shown once; the device can use it, then ask for approval
    await page.click('a:has-text("Zařízení")');
    await page.fill('#devname', 'Televize');
    await page.click('#adddev');
    await page.waitForSelector('#newtoken');
    const devToken = (await page.locator('#newtoken code').textContent()).trim();
    assert.match(devToken, /^[0-9a-f]{64}$/);
    assert.strictEqual((await call(devToken, 'GET', '/v1/policy')).status, 200);
    assert.strictEqual((await call(devToken, 'GET', '/v1/devices')).status, 403, 'device cannot list devices');
    await call(devToken, 'POST', '/v1/approvals', { media_id: 'GOODVIDEO01', title: '<img src=x onerror=alert(1)>', channel_id: 'UCgoodgoodgoodgoodgoodgo', channel_title: 'Dobré pohádky' });

    // approvals: hostile title is rendered as text; approve the video
    await page.click('a:has-text("Žádosti")');
    await page.waitForSelector('[data-approval]');
    assert.strictEqual(await page.locator('[data-approval] img').count(), 0, 'titles are text, not HTML');
    await page.click('button:has-text("Schválit video")');
    await page.waitForSelector('text=Žádné čekající žádosti');

    // rules: the video rule shows the title resolved by the hub (YouTube data came via hub, key stayed there)
    await page.click('a:has-text("Pravidla")');
    await page.waitForSelector('text=Pohádka GOODVIDEO01');
    await page.selectOption('#rkind', 'channel_name');
    await page.fill('#rvalue', 'Zlý kanál');
    await page.selectOption('#raction', 'block');
    await page.click('#addrule');
    await page.waitForSelector('text=Zlý kanál');
    await page.locator('tr:has-text("Zlý kanál") button:has-text("Smazat")').click();
    await page.waitForFunction(() => !document.body.textContent.includes('Zlý kanál'));
    // invalid rule is reported, not swallowed
    await page.selectOption('#rkind', 'video');
    await page.fill('#rvalue', 'bad');
    await page.click('#addrule');
    await page.waitForSelector('#msg');

    // "block similar": child asks about a video, the parent blocks it with the video's tag + title word
    await call(devToken, 'POST', '/v1/approvals', { media_id: 'BADVIDEO001', title: 'Skibidi Toilet díl 1', channel_id: 'UCgoodgoodgoodgoodgoodgo', channel_title: 'Dobré pohádky' });
    await page.click('a:has-text("Žádosti")');
    await page.waitForSelector('[data-approval]');
    await page.click('button:has-text("Zablokovat video…")');
    await page.waitForSelector('[data-picker] >> text=Štítky videa');
    await page.locator('[data-picker] label:has-text("skibidi toilet")').locator('input').check();
    await page.locator('[data-picker] label:has-text("skibidi")').last().locator('input').check();
    await page.click('#doblock');
    await page.waitForSelector('text=Žádné čekající žádosti');
    const dec = async (id) => (await (await call(devToken, 'POST', '/v1/decide', { video: { id, channel_id: 'UCgoodgoodgoodgoodgoodgo', is_short: false } })).json());
    assert.strictEqual((await dec('SIMILARVID1')).decision, 'block', 'related video (same tag) is blocked');
    assert.notStrictEqual((await dec('UNRELATED01')).decision, 'block', 'unrelated video is not blocked');
    await page.click('a:has-text("Pravidla")');
    await page.waitForSelector('tr:has-text("Štítek"):has-text("skibidi toilet")');
    await page.waitForSelector('tr:has-text("Slovo v názvu"):has-text("skibidi")');

    // devices: last seen shown; revoke kills the token immediately
    await page.click('a:has-text("Zařízení")');
    await page.waitForSelector('[data-device]');
    assert.ok(!(await page.locator('[data-device]').textContent()).includes('nikdy'), 'last_seen recorded');
    await page.click('button:has-text("Zrušit přístup")');
    await page.waitForSelector('text=Žádná zařízení');
    assert.strictEqual((await call(devToken, 'GET', '/v1/policy')).status, 401, 'revoked token is dead');

    // quota meter counted the single upstream lookup
    await page.click('a:has-text("Přehled")');
    await page.waitForSelector('text=/Denní rozpočet Hubu: [1-9]\\d* \\/ 3000/');

    // history page renders and logout clears the session token
    await page.click('a:has-text("Historie")');
    await page.waitForSelector('text=Zatím nic');
    await page.click('a:has-text("Odhlásit")');
    await page.waitForSelector('#login');
    assert.strictEqual(await page.evaluate(() => sessionStorage.getItem('fs_ptoken')), null);

    assert.deepStrictEqual(outside, [], 'panel contacted something other than the hub: ' + outside.join(', '));
    assert.deepStrictEqual(errors, [], 'page errors: ' + errors.join('; '));
    console.log('E2E-DASHBOARD OK (real Hub over HTTP+CORS; mock YouTube API)');
  } catch (e) { console.error('FAIL', e); failed = true; }
  await finish();
})();
