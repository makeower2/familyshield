// E2E: player (mock YouTube metadata) against the REAL Hub binary over HTTP.
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const MOCK = {
  GOODVIDEO01: { id: 'GOODVIDEO01', snippet: { title: 'Pohádka o kuřátku', channelId: 'UCgood', channelTitle: 'Dobré pohádky' }, contentDetails: { duration: 'PT8M' }, status: { madeForKids: true } },
  ybLEIWIoNn0: { id: 'ybLEIWIoNn0', snippet: { title: 'seed', channelId: 'UCseed', channelTitle: 'Seed' }, contentDetails: { duration: 'PT5M' }, status: {} },
  OTHERVIDEO1: { id: 'OTHERVIDEO1', snippet: { title: 'Jiné', channelId: 'UCother', channelTitle: 'Jiný' }, contentDetails: { duration: 'PT5M' }, status: {} },
};
const UPLOADS = { UCgood: ['GOODVIDEO01'] };
const PLAYER = 'http://127.0.0.1:8765', HUB = 'http://127.0.0.1:8787';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const db = path.join(os.tmpdir(), `fs-e2e-${process.pid}.db`);
  const cleanup = () => { for (const f of [db, db + '-wal', db + '-shm']) fs.rmSync(f, { force: true }); };
  cleanup();
  const web = spawn('python3', ['-m', 'http.server', '8765', '--bind', '127.0.0.1'], { cwd: path.join(__dirname, '..'), stdio: 'ignore' });
  const hubBin = path.join(__dirname, '../../hub/target/debug/fs-hub');
  const hub = spawn(hubBin, ['--db', db, '--addr', '127.0.0.1:8787', '--cors-origin', PLAYER]);
  let out = '';
  hub.stdout.on('data', (d) => (out += d));
  await sleep(1200);
  const parentToken = (/TOKEN[^:]*: ([0-9a-f]{64})/.exec(out) || [])[1];
  assert.ok(parentToken, 'hub printed parent token');
  const browser = await chromium.launch();
  const init = ([m, u]) => { window.FS_MOCK_META = m; window.FS_MOCK_UPLOADS = u; };
  const errors = [];
  let failed = false;
  const finish = async () => { await browser.close(); web.kill(); hub.kill(); cleanup(); process.exit(failed ? 1 : 0); };
  try {
    // ---- parent: login (wrong token first), pair a device, load seed list
    const pctx = await browser.newContext();
    await pctx.addInitScript(init, [MOCK, UPLOADS]);
    const parent = await pctx.newPage();
    parent.on('pageerror', (e) => errors.push(e.message));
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
    const check = async (id) => { await child.fill('#urlbox', `https://www.youtube.com/watch?v=${id}`); await child.click('#gobtn'); };
    await child.goto(`${PLAYER}/index.html?mock=1`);
    await child.waitForSelector('#urlbox');
    await check('ybLEIWIoNn0'); // seed loaded via hub -> blocked
    await child.waitForSelector('.notice.block >> text=Zablokováno');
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

    // ---- child picks it up after policy refresh (feed + play)
    await child.reload();
    await child.waitForSelector('#feed .card');
    await child.waitForSelector('#urlbox');
    await check('GOODVIDEO01');
    await child.waitForSelector('[data-mock-player=GOODVIDEO01]', { state: 'attached' });

    // ---- parent sees the child's blocked history on the hub
    await parent.click('button:has-text("Historie")');
    await parent.waitForSelector('td:has-text("zablokováno")');

    // ---- hub offline: cached rules still apply, unknown stays non-autoplay
    hub.kill();
    await sleep(500);
    await child.goto(`${PLAYER}/index.html?mock=1#/`);
    await child.reload();
    await child.waitForSelector('text=Hub není dostupný, platí uložená pravidla');
    await child.waitForSelector('#urlbox');
    await check('ybLEIWIoNn0');
    await child.waitForSelector('.notice.block >> text=Zablokováno');
    await check('OTHERVIDEO1');
    await child.waitForSelector('text=musí schválit rodič');

    // ---- unpaired device (url but no token) plays nothing automatically
    const uctx = await browser.newContext();
    await uctx.addInitScript(init, [MOCK, UPLOADS]);
    await uctx.addInitScript((u) => localStorage.setItem('fs_hub', JSON.stringify({ url: u })), HUB);
    const un = await uctx.newPage();
    await un.goto(`${PLAYER}/index.html?mock=1`);
    await un.waitForSelector('text=není spárováno');
    await un.fill('#urlbox', 'https://www.youtube.com/watch?v=GOODVIDEO01');
    await un.click('#gobtn');
    await un.waitForSelector('text=musí schválit rodič');

    assert.deepStrictEqual(errors, [], 'page errors: ' + errors.join('; '));
    console.log('E2E-HUB OK (real Hub over HTTP+CORS; mock YouTube metadata)');
  } catch (e) { console.error('FAIL', e); failed = true; }
  await finish();
})();
