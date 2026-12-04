/*
 * NoBroker Meeting Notes - cloud notetaker (runs on GitHub Actions, free).
 * Joins one Google Meet as a guest, waits to be admitted, listens until the last person leaves, and sends the audio
 * in parts to the Meeting Notes web app, which writes and mails the minutes. Logs show no meeting content.
 */
const fs = require('fs'), path = require('path');
let puppeteer = require('puppeteer-core');
try { const extra = require('puppeteer-extra').addExtra(puppeteer); extra.use(require('puppeteer-extra-plugin-stealth')()); puppeteer = extra; } catch (e) { console.log('stealth not installed, plain mode'); }
const G_EMAIL = process.env.MOM_GOOGLE_EMAIL || '', G_PASS = process.env.MOM_GOOGLE_PASSWORD || '', G_COOKIES = process.env.MOM_GOOGLE_COOKIES || '';
const URL_ = process.env.MOM_WEBAPP_URL, KEY = process.env.MOM_BOT_SECRET, ID = process.env.MEETING_ID;
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function api(action, data, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(URL_, { method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ ext: 1, bot: 1, key: KEY, action, data }) });
      const t = await r.text(); try { return JSON.parse(t); } catch (e) { log('web app answered non-JSON (is the "Anyone" deployment link in MOM_WEBAPP_URL?)'); }
    } catch (e) { log('network', e.message); }
    await sleep(5000 * (i + 1));
  }
  return { ok: false, err: 'unreachable' };
}

(async () => {
  if (!URL_ || !KEY || !ID) { log('missing MOM_WEBAPP_URL / MOM_BOT_SECRET / MEETING_ID'); process.exit(1); }
  const job = await api('botjob', { id: ID });
  if (!job.ok) { log('no job:', job.err); process.exit(0); }
  log('meeting', job.id, 'join window', job.lobby_min, 'min');

  const browser = await puppeteer.launch({ executablePath: CHROME, headless: false, defaultViewport: { width: 1280, height: 760 },
    args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--disable-blink-features=AutomationControlled', '--window-size=1280,800', '--lang=en-US', '--disable-features=Translate', ...(process.env.EXTRA_ARGS || '').split('|').filter(Boolean)],
    ignoreDefaultArgs: ['--enable-automation', '--mute-audio'] });
  log('browser', await browser.version());
  /* optional: sign in as the notetaker's own Google account (Google lets a signed-in guest knock more reliably) */
  let signedIn = false;
  /* best: the notetaker Gmail's sign-in cookies (exported once from a normal browser), so Google sees a signed-in person */
  if (G_COOKIES) {
    try {
      let list = JSON.parse(G_COOKIES); if (!Array.isArray(list)) list = list.cookies || [];
      const ck = list.filter(c => c && c.name && /google\.com$/.test(String(c.domain || '').replace(/^\./, ''))).map(c => {
        const o = { name: c.name, value: String(c.value), domain: c.domain, path: c.path || '/', secure: c.secure !== false, httpOnly: !!c.httpOnly };
        const exp = c.expirationDate || c.expires; if (exp && exp > 0) o.expires = Math.round(exp);
        const ss = String(c.sameSite || '').toLowerCase(); if (/^(strict|lax|none)$/.test(ss)) o.sameSite = ss[0].toUpperCase() + ss.slice(1); else if (/no_restriction|unspecified/.test(ss)) o.sameSite = 'None';
        return o;
      });
      const cp = await browser.newPage(); await cp.setCookie(...ck);
      await cp.goto('https://myaccount.google.com/?hl=en', { waitUntil: 'networkidle2', timeout: 60000 }).catch(() => {});
      signedIn = /myaccount\.google\.com/.test(cp.url()) && !/signin|ServiceLogin/i.test(cp.url());
      log(signedIn ? 'signed in with saved cookies (' + ck.length + ')' : 'saved cookies did not sign in (expired? export them again)');
      await cp.close().catch(() => {});
    } catch (e) { log('MOM_GOOGLE_COOKIES could not be read: ' + e.message.slice(0, 80)); }
  }
  if (!signedIn && G_EMAIL && G_PASS) {
    const lp = await browser.newPage();
    try {
      await lp.goto('https://accounts.google.com/ServiceLogin?hl=en&continue=https://meet.google.com/', { waitUntil: 'networkidle2', timeout: 60000 });
      await lp.waitForSelector('input[type="email"]', { visible: true, timeout: 20000 }); await lp.type('input[type="email"]', G_EMAIL, { delay: 60 }); await lp.keyboard.press('Enter');
      await lp.waitForSelector('input[type="password"]', { visible: true, timeout: 25000 }); await sleep(1200); await lp.type('input[type="password"]', G_PASS, { delay: 60 }); await lp.keyboard.press('Enter');
      await sleep(8000);
      const u = lp.url(); signedIn = /meet\.google\.com|myaccount/.test(u);
      log(signedIn ? 'signed in as the notetaker account' : 'Google sign-in not finished (' + (/challenge/.test(u) ? 'asks for verification' : /speedbump|rejected|disabled/.test(u) ? 'blocked' : 'unknown step') + '), joining as guest');
    } catch (e) { log('Google sign-in failed (' + (await lp.evaluate(() => /not be secure|couldn.t sign you in/i.test(document.body.innerText) ? 'Google blocked this browser' : /verify|2-step|phone/i.test(document.body.innerText) ? 'asks for verification' : 'unknown step').catch(() => 'unknown step')) + '), joining as guest'); }
    await lp.close().catch(() => {});
  }


  // a failed sign-in leaves Google half signed in, which hides the guest option: the guest then joins from a clean window
  const ctx = signedIn || !(G_EMAIL && G_PASS) && !G_COOKIES ? browser.defaultBrowserContext() : await browser.createBrowserContext();
  await ctx.overridePermissions('https://meet.google.com', []);            // never a microphone or camera: the notetaker cannot be heard or seen
  const page = await ctx.newPage();
  await page.setUserAgent((await browser.userAgent()).replace('HeadlessChrome', 'Chrome'));

  /* audio parts coming out of the page */
  const parts = {}, queue = []; let mid = '', uploading = false, sentParts = 0;
  await page.exposeFunction('momOut', d => {
    if (d.type === 'chunk') { (parts[d.part] = parts[d.part] || { bufs: [] }).bufs[d.seq] = Buffer.from(d.b64 || '', 'base64'); }
    else if (d.type === 'partEnd') { const p = parts[d.part] = parts[d.part] || { bufs: [] }; Object.assign(p, { no: d.part, start: d.start, end: d.end, mic: d.mic || [], done: true }); queue.push(p); }
  });
  await page.evaluateOnNewDocument(fs.readFileSync(path.join(__dirname, 'inject.js'), 'utf8'));
  await page.evaluateOnNewDocument(fs.readFileSync(path.join(__dirname, 'page.js'), 'utf8'));
  async function upload() {
    if (uploading) return; uploading = true;
    try {
      while (queue.length) {
        const p = queue[0]; await sleep(800);                                           // let the last chunk arrive
        const buf = Buffer.concat(p.bufs.filter(Boolean));
        let lines = '', names = []; try { lines = await page.evaluate((a, b) => window.__mom.capLines(a, b), p.start, p.end); names = await page.evaluate(n => window.__mom.names(n), job.name); } catch (e) { lines = p.lines || ''; names = p.names || []; }
        p.lines = lines; p.names = names;
        if (buf.length > 2000 && p.end - p.start > 3000) {
          const r = await api('part', { id: mid, pk: 'bot_' + p.no, ago0: (Date.now() - p.start) / 1000, ago1: (Date.now() - p.end) / 1000, t0abs: p.start, t1abs: p.end, b64: buf.toString('base64'), mime: 'audio/webm', mic: [], lines, names });
          log('part', p.no, Math.round(buf.length / 1024) + ' KB', r.ok ? 'sent' : 'FAILED ' + r.err);
          if (r.ok) sentParts++;
        }
        queue.shift(); delete parts[p.no];
      }
    } finally { uploading = false; }
  }

  /* join */
  // public log: only report which known Meet messages are on screen, never names or titles
  const KNOWN = ['continue as guest', 'ask to join', 'join now', 'asking to be let in', 'please wait until a meeting host', 'you can\'t join this video call', 'denied your request', 'removed', 'sign in', 'camera not found', 'mic not found', 'speaker not found', 'meeting has ended', 'return to home screen', 'check your meeting code', 'invalid video call name', 'not allowed to join'];
  const says = async () => { const t = (await page.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '')).toLowerCase().replace(/[’`]/g, '\''); return KNOWN.filter(k => t.includes(k)).join(' / ') || 'unknown page'; };
  let ready = false;
  for (let attempt = 0; attempt < 2 && !ready; attempt++) {
    if (attempt) { log('reloading the page'); }
    await page.goto(job.url, { waitUntil: 'networkidle2', timeout: 90000 }).catch(() => {});
    for (let i = 0; i < 30 && !ready; i++) {                                                       // up to 60 s for the lobby to appear
      for (const t of ['continue as guest', 'continue without microphone', 'continue without', 'got it', 'dismiss']) await page.evaluate(s => window.__mom && window.__mom.click(s), t).catch(() => {});
      ready = await page.evaluate(() => !!document.querySelector('input[type="text"]') || /ask to join|join now/i.test(document.body.innerText)).catch(() => false);
      if (!ready) await sleep(2000);
    }
    if (!ready) log('lobby not shown. Page says:', await says());
  }
  if (!ready && /sign in/.test(await says()) && !/continue as guest/.test(await says())) {
    log('STOP: Google shows only "Sign in" to this cloud guest (no guest option). Add the MOM_GOOGLE_COOKIES secret (see the guide) so the notetaker joins signed in.');
    await api('done', { id: job.id }); await browser.close(); process.exit(0);
  }
  try { const inp = await page.waitForSelector('input[type="text"]', { timeout: 5000 }); await inp.click({ clickCount: 3 }); await inp.type(job.name, { delay: 40 }); } catch (e) { log('no name box'); }
  await sleep(1500);
  const asked = await page.evaluate(() => window.__mom.click('^\\s*ask to join\\s*$') || window.__mom.click('^\\s*join now\\s*$') || window.__mom.click('ask to join|join now'));
  log(asked ? 'asked to join' : 'join button not found');

  const lobbyUntil = Date.now() + job.lobby_min * 60000; let st = '', tries = 1;
  while (Date.now() < lobbyUntil) {
    st = await page.evaluate(() => window.__mom.state()).catch(() => 'other');
    if (st === 'call' || st === 'alone') break;
    if (st === 'out') {
      if (tries >= 4) break;
      tries++; log('refused (' + (await says()) + '), trying again', tries);
      await sleep(15000 * tries);
      await page.goto(job.url, { waitUntil: 'networkidle2', timeout: 90000 }).catch(() => {}); await sleep(5000);
      for (const t of ['continue as guest', 'continue without microphone', 'continue without', 'got it', 'dismiss']) await page.evaluate(s => window.__mom && window.__mom.click(s), t).catch(() => {});
      const box = await page.$('input[type="text"]'); if (box) { await box.click({ clickCount: 3 }); await box.type(job.name, { delay: 40 }); }
      await page.evaluate(() => window.__mom.click('^\\s*ask to join\\s*$') || window.__mom.click('ask to join|join now')).catch(() => {});
      continue;
    }
    await sleep(3000);
  }
  if (st !== 'call' && st !== 'alone') { log('not admitted:', st, '| page says:', await says()); await api('done', { id: job.id }); await browser.close(); process.exit(0); }
  log('admitted');

  const j = await api('join', { code: job.code, title: job.title, names: await page.evaluate(n => window.__mom.names(n), job.name) });
  if (!j.ok || j.role === 'off') { log('server says no minutes:', j.why || j.err); await page.evaluate(() => window.__mom.click('leave call')); await browser.close(); process.exit(0); }
  mid = j.id; const cfg = j.cfg || job.cfg || {};
  await page.evaluate(sec => window.postMessage({ __momNotes: 'ext', type: 'start', part_sec: sec }, location.origin), cfg.part_sec || 600);
  await sleep(2000);
  if (cfg.captions !== false) { await page.evaluate(() => window.__mom.captionsOn()); }
  if (cfg.notice !== false && cfg.notice_text) {
    try {
      await page.evaluate(() => window.__mom.click('chat with everyone|open chat'));
      const ta = await page.waitForSelector('textarea', { timeout: 8000 }); await ta.type(cfg.notice_text, { delay: 10 }); await page.keyboard.press('Enter');
      await sleep(800); await page.evaluate(() => window.__mom.click('chat with everyone|close'));
    } catch (e) { log('chat notice skipped'); }
  }

  /* listen until the last person leaves */
  const hardStop = Date.now() + Math.max(30, job.max_min) * 60000; let aloneSince = 0, lastBeat = 0, outSince = 0;
  while (Date.now() < hardStop) {
    st = await page.evaluate(() => window.__mom.state()).catch(() => 'other');
    if (st === 'alone') { aloneSince = aloneSince || Date.now(); if (Date.now() - aloneSince > (Number(process.env.ALONE_MS) || 120000)) { log('everyone left'); break; } } else aloneSince = 0;
    if (st === 'out' || st === 'other') { outSince = outSince || Date.now(); if (Date.now() - outSince > 30000) { log('call over / removed'); break; } } else outSince = 0;
    if (Date.now() - lastBeat > 60000) { lastBeat = Date.now(); const b = await api('beat', { id: mid, names: await page.evaluate(n => window.__mom.names(n), job.name).catch(() => []) }, 1); if (b && b.role === 'off') { log('minutes stopped by a participant'); break; } }
    if (queue.length) upload();
    if (st === 'call' || st === 'alone') await page.evaluate(() => window.__mom.captionsOn()).catch(() => {});
    await sleep(5000);
  }

  /* wrap up: last part, upload, done */
  await page.evaluate(() => window.postMessage({ __momNotes: 'ext', type: 'stop' }, location.origin)).catch(() => {});
  await sleep(3000);
  await page.evaluate(() => window.__mom.click('leave call')).catch(() => {});
  while (uploading) await sleep(1000);
  await upload();
  const d = await api('done', { id: mid });
  log('finished:', sentParts, 'part(s); minutes', d.status || 'queued');
  await browser.close(); process.exit(0);
})().catch(async e => { log('crash', e.message); try { if (ID) await api('done', { id: ID }, 1); } catch (x) { } process.exit(1); });
