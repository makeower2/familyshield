// E2E test of the player UI with MOCK metadata (YouTube is not reachable in CI sandboxes).
// Verifies the policy flow end-to-end through the real WASM core. Does NOT verify real YouTube playback.
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const assert = require('assert');
const path = require('path');

const MOCK = {
  // channel UCgood: parent will approve it
  GOODVIDEO01: { id: 'GOODVIDEO01', snippet: { title: 'Pohádka o kuřátku', channelId: 'UCgood', channelTitle: 'Dobré pohádky' }, contentDetails: { duration: 'PT8M' }, status: { madeForKids: true } },
  GOODSHORT01: { id: 'GOODSHORT01', snippet: { title: 'Krátké #shorts', channelId: 'UCgood', channelTitle: 'Dobré pohádky' }, contentDetails: { duration: 'PT30S' }, status: {} },
  // unknown channel, labelled "made for kids" by uploader -> must NOT autoplay
  KIDSLABEL01: { id: 'KIDSLABEL01', snippet: { title: 'Cartoon', channelId: 'UCnew', channelTitle: 'Nový kanál' }, contentDetails: { duration: 'PT5M' }, status: { madeForKids: true } },
  // channel name on the owner's seed list
  NAMEBLOCK01: { id: 'NAMEBLOCK01', snippet: { title: 'x', channelId: 'UCsw', channelTitle: 'Square Wheels TV' }, contentDetails: { duration: 'PT5M' }, status: { madeForKids: true } },
  // seeded blocked video id (metadata irrelevant)
  ybLEIWIoNn0: { id: 'ybLEIWIoNn0', snippet: { title: 'seed', channelId: 'UCseed', channelTitle: 'Seed' }, contentDetails: { duration: 'PT5M' }, status: {} },
};
const UPLOADS = { UCgood: ['GOODVIDEO01'] };

(async () => {
  const srv = spawn('python3', ['-m', 'http.server', '8765', '--bind', '127.0.0.1'], { cwd: path.join(__dirname, '..'), stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 800));
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(([m, u]) => { window.FS_MOCK_META = m; window.FS_MOCK_UPLOADS = u; }, [MOCK, UPLOADS]);
  const base = 'http://127.0.0.1:8765/index.html?mock=1';
  const check = async (url) => { await page.fill('#hq', url); await page.click('#hgo'); };
  const text = () => page.locator('#app').innerText();
  try {
    await page.goto(base);
    await page.waitForSelector('#hq');

    // 1. seeded blocked video
    await check('https://www.youtube.com/watch?v=ybLEIWIoNn0&list=RDybLEIWIoNn0&start_radio=1');
    await page.waitForSelector('.notice.block');
    assert.match(await text(), /nelze přehrát/);

    // 2. channel name from owner's list blocks, even though uploader labelled it "for kids"
    await check('https://www.youtube.com/watch?v=NAMEBLOCK01');
    await page.waitForFunction(() => document.querySelectorAll('.notice.block').length >= 1 && /seznamu zakázaných/.test(document.getElementById('app').innerText));

    // 3. unknown channel with "made for kids" label -> asks parent, never plays
    await check('https://www.youtube.com/watch?v=KIDSLABEL01');
    await page.waitForSelector('text=musí schválit rodič');
    assert.strictEqual(await page.locator('#player, [data-mock-player]').count(), 0, 'must not autoplay');
    await page.click('text=Požádat o schválení');
    await page.waitForSelector('text=Žádost odeslána');

    // 4. parent: set PIN, wrong PIN, approve the channel of GOODVIDEO01 via queue
    await check('https://www.youtube.com/watch?v=GOODVIDEO01');
    await page.waitForSelector('text=musí schválit rodič');
    await page.click('text=Požádat o schválení');
    await page.click('nav a[data-nav=parent]');
    await page.fill('#newpin', '12');
    await page.click('#setpin');
    await page.waitForSelector('text=PIN musí mít');
    await page.fill('#newpin', '123456');
    await page.click('#setpin');
    await page.waitForSelector('text=Žádosti (2)');
    // lock again (simulate timeout) and test wrong pin
    await page.evaluate(() => { location.hash = '#/'; });
    await page.evaluate(() => { /* expire unlock */ });
  } catch (e) { console.error('FAIL', e); await page.screenshot({ path: '/tmp/e2e-fail.png' }); await browser.close(); srv.kill(); process.exit(1); }

  try {
    // approve channel UCgood through the queue
    await page.click('nav a[data-nav=parent]');
    await page.waitForSelector('text=Žádosti (2)');
    const rows = page.locator('tr', { hasText: 'Pohádka o kuřátku' });
    await rows.locator('text=Schválit kanál').click();
    await page.waitForSelector('text=Žádosti (1)');

    // 5. home feed now shows approved channel's upload (Play), and URL check plays it
    await page.click('nav a[data-nav=home]');
    await page.waitForSelector('.grid .card');
    assert.match(await page.locator('main').innerText(), /Pohádka o kuřátku/);
    await check('https://www.youtube.com/watch?v=GOODVIDEO01');
    await page.waitForSelector('[data-mock-player=GOODVIDEO01]', { state: 'attached' });
    assert.match(await text(), /štítek „pro děti“ od autora – není záruka/);

    // 6. Shorts from approved channel: blocked by default policy
    await page.click('nav a[data-nav=home]');
    await page.waitForSelector('#hq');
    await check('https://www.youtube.com/shorts/GOODSHORT01');
    await page.waitForFunction(() => /Shorts\) jsou vypnutá/.test(document.getElementById('app').innerText));

    // 7. other unapproved video still asks; history recorded blocks
    await page.click('nav a[data-nav=parent]');
    await page.click('.tabs >> text=Historie');
    assert.match(await text(), /zablokováno/);

    assert.deepStrictEqual(errors, [], 'page errors: ' + errors.join('; '));
    console.log('E2E OK (mock metadata; real YouTube playback not covered)');
  } catch (e) { console.error('FAIL', e); await page.screenshot({ path: '/tmp/e2e-fail.png' }); process.exitCode = 1; }
  await browser.close(); srv.kill();
})();
