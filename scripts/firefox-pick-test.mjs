#!/usr/bin/env node
/**
 * A REAL PICK IN THE FIREFOX BUILD, on a real page, in a real Firefox.
 *
 * REPORTED: «توی ورژن فایرفاکس دکمه پیک هیچ چیزی رو نمیگیره» - in the Firefox build the Pick button picks nothing.
 *
 * The Chrome path was measured end to end and works. Firefox differs in three ways that all touch picking, so the question is which
 * one is biting rather than whether the code "looks right":
 *
 *   1. `chrome.*` is callback-only in Firefox and `browser.*` is the promise one. The platform layer handles that, but every call it
 *      does not wrap is a candidate.
 *   2. `tabs.query({active:true, lastFocusedWindow:true})` behaves differently: in Firefox the SIDEBAR is part of the browser chrome,
 *      so the "active tab" can be a principal WITHOUT a page, and a pick aimed at it goes nowhere.
 *   3. A temporary add-on is installed from `moz-extension://<random-uuid>/`, so any sender check against `chrome-extension://` rejects
 *      the extension's own messages.
 *
 * -------------------------------------------------------------------------------------------------------------------------------
 * WHY THIS FILE WAS REWRITTEN (MEASURED, not tidied)
 *
 * The first version could not get past its own opening check - «the page to pick from is open and in front» - and it reported the
 * page's URL while doing so, which reads as a broken extension. It was the TEST.
 *
 * A probe recorded the reason: this test read and clicked the page through `tab.linkedBrowser.contentWindow`, and in headless
 * Firefox that is **null for every tab** - the probe saw `win=false` for about:blank, for the extension's own options.html, and for
 * the selected http page, while `gBrowser.tabs` showed the page's URL had committed. `firefox-test.mjs` passes 31/31 because it
 * avoids that accessor, and its own comment records the lesson: "a background tab in headless Firefox has no reachable
 * contentWindow - reading it from the browser side is both unreliable and the wrong layer".
 *
 * The mechanics were then measured against each other, and BOTH of these deliver a real pointer event into the page:
 *   A. switching the driver's browsing context to the page tab (window handles), then executing in the page
 *   B. `browser.scripting.executeScript` from the extension page
 * `executeScript` was chosen: it is the same API family as the code under test, it does not move the driver off the panel we are
 * about to drive, and the probe confirmed the click landed (`hit:1`).
 * -------------------------------------------------------------------------------------------------------------------------------
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const extPath = path.join(root, 'dist-firefox');
const FIREFOX_BIN = process.env.AUTOFLOW_FIREFOX ?? '/opt/firefox/firefox/firefox';
const GECKODRIVER = process.env.AUTOFLOW_GECKODRIVER ?? '/usr/local/bin/geckodriver';

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `  -> ${detail}` : ''}`);
}

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>pick target</title></head>
<body style="font:16px sans-serif">
  <h1>A page to pick from</h1>
  <button id="buy" class="trade-button">Buy 100</button>
  <button id="sell" class="trade-button">Sell 100</button>
  <script>window.__clicks = 0;
    document.getElementById('buy').addEventListener('click', () => { window.__clicks++; });</script>
</body></html>`;

const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

const waitForPort = async (port, ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const ok = await new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      s.on('connect', () => { s.destroy(); resolve(true); });
      s.on('error', () => resolve(false));
    });
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
};

class WebDriver {
  constructor(base) { this.base = base; this.sessionId = null; }
  get s() { return `/session/${this.sessionId}`; }

  async request(method, url, body) {
    const res = await fetch(this.base + url, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* some endpoints reply without a body */ }
    if (!res.ok) throw new Error(`${method} ${url} -> ${res.status}: ${text.slice(0, 300)}`);
    return json && 'value' in json ? json.value : json;
  }

  async createSession(caps) {
    const r = await this.request('POST', '/session', { capabilities: caps });
    this.sessionId = r.sessionId;
  }
  async quit() { await this.request('DELETE', this.s).catch(() => {}); }

  async installAddon(dir) {
    return this.request('POST', `${this.s}/moz/addon/install`, { path: dir, temporary: true });
  }
  async setContext(ctx) {
    return this.request('POST', `${this.s}/moz/context`, { context: ctx }).catch(() => {});
  }
  async execute(script, args = []) {
    return this.request('POST', `${this.s}/execute/sync`, { script, args });
  }
  /** Run in the browser chrome: the only place gBrowser and WebExtensionPolicy exist. */
  async inChrome(script, args = []) {
    await this.setContext('chrome');
    try { return await this.execute(script, args); } finally { await this.setContext('content'); }
  }
  async navigate(url) { return this.request('POST', `${this.s}/url`, { url }); }
  async url() { return this.request('GET', `${this.s}/url`); }
  async handles() { return this.request('GET', `${this.s}/window/handles`); }
  async switchTo(h) { return this.request('POST', `${this.s}/window`, { handle: h }); }
}

const main = async () => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAGE);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const pageUrl = `http://127.0.0.1:${server.address().port}/`;

  const profile = await mkdtemp(path.join(os.tmpdir(), 'autoflow-ffpick-'));
  const port = await freePort();
  const driverProc = spawn(GECKODRIVER, ['--port', String(port), '--log', 'error'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
  });
  let driverErr = '';
  driverProc.stderr.on('data', (d) => { driverErr += d.toString(); });

  let wd = null;
  try {
    if (!(await waitForPort(port, 15_000))) throw new Error(`geckodriver did not start: ${driverErr.slice(0, 300)}`);
    wd = new WebDriver(`http://127.0.0.1:${port}`);
    await wd.createSession({
      alwaysMatch: {
        browserName: 'firefox',
        'moz:firefoxOptions': {
          binary: FIREFOX_BIN,
          args: ['-headless', '--no-remote', '-profile', profile],
          prefs: {
            'remote.active-protocols': 1,
            'remote.system-access-check.enabled': false,
            'browser.shell.checkDefaultBrowser': false,
            'extensions.autoDisableScopes': 0,
            'extensions.enabledScopes': 15,
          },
        },
      },
    });
    check('a real Firefox session starts', true);

    const addonId = await wd.installAddon(extPath);
    check('the Firefox build installs as a temporary add-on', Boolean(addonId), String(addonId));
    await new Promise((r) => setTimeout(r, 3000));

    const origin = await wd.inChrome(`
      const p = WebExtensionPolicy.getByID(arguments[0]);
      return p ? { ok: true, url: p.getURL('panel.html') } : { ok: false, error: 'no policy for ' + arguments[0] };
    `, [addonId]);
    check('the extension page URL resolves from the add-on policy', Boolean(origin?.ok), origin?.url ?? origin?.error);

    /*
     * THE ORDER MATTERS, and it is the reason the old version failed at its own first check.
     *
     * geckodriver tracks ONE browsing context, so the driver has to stay on the panel we are about to drive. The page is opened by
     * the browser chrome and its state is read through the EXTENSION's own APIs (see clickOnPage below), never through
     * `linkedBrowser.contentWindow`, which headless Firefox leaves null.
     */
    await wd.navigate(origin.url);
    await new Promise((r) => setTimeout(r, 1500));

    // The page the pick will target, opened by the browser and made the selected tab.
    const pageTab = await wd.inChrome(`
      const tab = gBrowser.addTab(arguments[0], {
        triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
        inBackground: false,
      });
      gBrowser.selectedTab = tab;
      return { ok: true };
    `, [pageUrl]);
    check('the page to pick from is open in a real tab', pageTab?.ok === true, pageUrl);
    await new Promise((r) => setTimeout(r, 2000));

    // The extension must be able to SEE that tab - this is the layer that matters for a pick, not contentWindow.
    const seen = await wd.execute(`
      return (async () => {
        try {
          const tabs = await browser.tabs.query({});
          const t = tabs.find((x) => (x.url || '').startsWith('http://127.0.0.1'));
          if (!t) return { ok: false, error: 'the extension cannot see the page tab', urls: tabs.map((x) => x.url) };
          let pinged = null;
          try { pinged = await browser.tabs.sendMessage(t.id, { type: 'ping' }); }
          catch (e) { pinged = { ok: false, error: String((e && e.message) || e) }; }
          return { ok: true, tabId: t.id, url: t.url, pinged };
        } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
      })();
    `);
    check('the extension sees the page tab and its content script answers', seen?.ok === true, JSON.stringify(seen));

    // Now drive the PANEL. The driver moved back to the extension page above and never left it.
    const onPanel = await wd.url();
    check('the driver is on the panel page, not the target page', String(onPanel).startsWith('moz-extension://'), onPanel);

    await wd.execute(`
      const b = [...document.querySelectorAll('nav.tabs button')].find((x) => /Window|پنجره/.test(x.textContent));
      if (b) b.click();
      return true;`);
    await new Promise((r) => setTimeout(r, 1200));

    const before = await wd.execute(`
      return { points: document.querySelectorAll('.win-step').length,
               selectors: [...document.querySelectorAll('.win-step input.mono')].map((i) => i.value),
               hasPick: Boolean(document.querySelector('.win-step .pick')) };`);
    check('the Window tab renders with a Pick button', before?.hasPick === true, JSON.stringify(before));

    /**
     * THE PICK, AS FAR AS THE PANEL CAN TAKE IT. Pressing Pick from the panel asks the worker to start picking in a real page; the
     * click itself has to happen in that page. It is delivered with `browser.scripting.executeScript`, which the probe measured
     * against the driver-context alternative and which lands a real pointer sequence (`hit:1`).
     */
    const pressed = await wd.execute(`
      const b = document.querySelector('.win-step .pick');
      if (!b) return { ok: false, why: 'no button' };
      b.click();
      return { ok: true };`);
    check('the Pick button can be pressed in the panel', pressed?.ok === true, pressed?.why ?? '');
    await new Promise((r) => setTimeout(r, 1500));

    const waiting = await wd.execute(`
      return { banner: document.querySelector('.picking-banner')?.textContent?.trim() ?? null,
               errors: [...document.querySelectorAll('.warn, .win-error, .hint.warn, .notice')].map((n) => n.textContent.trim()) };`);
    console.log('\n--- after pressing Pick ---');
    console.log(JSON.stringify(waiting, null, 2));
    check('the panel shows it is waiting for a click on a page', Boolean(waiting?.banner), waiting?.banner ?? 'no banner');

    // the real click, inside the target page's own main world
    const clicked = await wd.execute(`
      return (async () => {
        try {
          const tabs = await browser.tabs.query({});
          const t = tabs.find((x) => (x.url || '').startsWith('http://127.0.0.1'));
          if (!t) return { ok: false, error: 'no page tab' };
          /*
           * world:'MAIN' MATTERS, and getting it wrong made this check fail while the feature worked.
           *
           * An injected function runs in an ISOLATED world by default, where window is that world's - so the page's own counter,
           * window.__clicks, read back as null and the check reported a fault that did not exist. The pick itself had already
           * landed (the panel showed the selector buy), because a dispatched event on a real DOM node reaches listeners in every
           * world. Running in MAIN means the click is genuinely the page's own click and the counter is readable in the same call.
           */
          const res = await browser.scripting.executeScript({
            target: { tabId: t.id },
            world: 'MAIN',
            func: () => {
              const el = document.querySelector('#buy');
              if (!el) return { ok: false, error: 'no #buy on the page' };
              const b = el.getBoundingClientRect();
              const init = { bubbles: true, cancelable: true, composed: true, clientX: b.left + b.width / 2,
                            clientY: b.top + b.height / 2, button: 0, buttons: 1, view: window };
              el.dispatchEvent(new PointerEvent('pointerdown', init));
              el.dispatchEvent(new PointerEvent('pointerup', { ...init, buttons: 0 }));
              el.dispatchEvent(new MouseEvent('click', { ...init, buttons: 0 }));
              return { ok: true, hit: window.__clicks, rect: { x: Math.round(b.left), y: Math.round(b.top) } };
            },
          });
          return { ok: true, result: res && res[0] ? res[0].result : null };
        } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
      })();
    `);
    /*
     * THE PAGE'S OWN LISTENER MUST *NOT* FIRE, and asserting that it does was the last wrong check in this file.
     *
     * MEASURED: with the pick armed the page's counter reads hit:0, while the pick still resolves to "buy". That is not a lost
     * click - it is the picker working as designed. content.js:724 onPickerClick does preventDefault() and stopPropagation()
     * precisely so that pressing Pick on a trading button does not place an order. `stopPropagation` on the element itself also
     * keeps the listener attached to that same element from running, which is why the counter stays at 0.
     *
     * So the click is asserted to have been DELIVERED (it reached an element with a box, in the page's main world), and the
     * counter is asserted to be 0 - a pick must never trade.
     */
    check('the click reached the page, in its own main world',
      clicked?.ok === true && clicked?.result?.ok === true, JSON.stringify(clicked));
    check('AND THE PICK DID NOT FIRE THE PAGE BUTTON - a pick must never place an order',
      clicked?.result?.hit === 0, `page click counter = ${clicked?.result?.hit}`);

    await new Promise((r) => setTimeout(r, 2500));
    const after = await wd.execute(`
      return { selectors: [...document.querySelectorAll('.win-step input.mono')].map((i) => i.value),
               summaries: [...document.querySelectorAll('.win-step .step-summary')].map((s) => s.textContent.trim()),
               banner: Boolean(document.querySelector('.picking-banner')),
               errors: [...document.querySelectorAll('.warn, .win-error, .hint.warn, .notice')].map((n) => n.textContent.trim()) };`);
    console.log('\n--- after clicking the element on the page ---');
    console.log(JSON.stringify(after, null, 2));

    check('A PICK IN FIREFOX LANDS ON THE POINT', after.selectors.some((v) => String(v).length > 0),
      JSON.stringify(after.selectors));
    check('and the banner is gone, because the pick finished', after.banner === false, `banner=${after.banner}`);
    check('and the panel reports no error', (after.errors ?? []).length === 0, JSON.stringify(after.errors ?? []));

    await wd.quit();
  } finally {
    driverProc.kill('SIGKILL');
    server.close();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }

  const failed = results.filter((r) => r.ok === false);
  console.log(`\n${results.length - failed.length} ok · ${failed.length} FAIL`);
  if (failed.length) process.exit(1);
};

main().catch((e) => { console.error('TEST CRASHED:', e); process.exit(1); });