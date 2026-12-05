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
 * So this test does what a person does - press Pick, then click an element on a page - and reports where it stopped.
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

  async request(method, urlPath, body) {
    const res = await fetch(`${this.base}${urlPath}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    if (!res.ok) throw new Error(`${method} ${urlPath} -> ${res.status} ${text.slice(0, 300)}`);
    return json?.value ?? json;
  }

  async createSession(capabilities) {
    const out = await this.request('POST', '/session', { capabilities });
    this.sessionId = out?.sessionId ?? out?.['sessionId'] ?? null;
    if (!this.sessionId) throw new Error(`no sessionId in ${JSON.stringify(out).slice(0, 200)}`);
    return out;
  }

  get s() { return `/session/${this.sessionId}`; }

  async quit() { await this.request('DELETE', this.s).catch(() => {}); }
  async installAddon(dir) {
    return this.request('POST', `${this.s}/moz/addon/install`,
      { path: dir, temporary: true });
  }
  async setContext(context) { return this.request('POST', `${this.s}/moz/context`, { context }); }
  async execute(script, args = []) {
    return this.request('POST', `${this.s}/execute/sync`, { script, args });
  }
  async executeAsync(script, args = []) {
    return this.request('POST', `${this.s}/execute/async`, { script, args });
  }
  async navigate(url) { return this.request('POST', `${this.s}/url`, { url }); }
  async inChrome(script, args = []) {
    await this.setContext('chrome');
    try { return await this.execute(script, args); } finally { await this.setContext('content'); }
  }
  async resolveAddonUrl(addonId, page) {
    const out = await this.inChrome(`
      const id = arguments[0], page = arguments[1];
      try {
        const policy = WebExtensionPolicy.getByID(id);
        if (!policy) return { ok: false, error: 'no policy for ' + id };
        return { ok: true, base: policy.getURL(''), url: policy.getURL(page) };
      } catch (e) { return { ok: false, error: String(e) }; }
    `, [addonId, page]);
    if (!out?.ok) throw new Error(`could not resolve the extension URL: ${out?.error}`);
    return out;
  }
  async openExtensionPage(url) {
    await this.inChrome(`
      gBrowser.addTab(arguments[0], {
        triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
        inBackground: false,
      });
      return { ok: true };
    `, [url]);
    await new Promise((r) => setTimeout(r, 2500));
    await this.navigate(url);
  }
  /** Open a page in the FOREGROUND, through chrome, so the extension sees it as the active tab. */
  async openForegroundTab(url) {
    await this.inChrome(`
      const tab = gBrowser.addTab(arguments[0], {
        triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
        inBackground: false,
      });
      gBrowser.selectedTab = tab;
      return { ok: true };
    `, [url]);
    await new Promise((r) => setTimeout(r, 2000));
  }
  /**
   * Wait until a tab's content window exists, then read it.
   *
   * `contentWindow` is null until the page has loaded - MEASURED here: reading it straight after `addTab` returned "no contentWindow",
   * which reads as a broken page rather than a fast test. The same lesson is already recorded in firefox-test.mjs.
   */
  async readTabState(needle) {
    const end = Date.now() + 12_000;
    let last = null;
    while (Date.now() < end) {
      last = await this.inChrome(`
        const n = arguments[0];
        const tab = gBrowser.tabs.find((t) => {
          try { return String(t.linkedBrowser.currentURI.spec).includes(n); } catch { return false; }
        });
        if (!tab) return { ok: false, error: 'no tab matching ' + n };
        const b = tab.linkedBrowser;
        const w = b.contentWindow ?? (b.browsingContext && b.browsingContext.window) ?? null;
        if (!w || !w.document) return { ok: false, ready: false, url: String(b.currentURI.spec) };
        return { ok: true, ready: w.document.readyState, url: String(b.currentURI.spec),
                 text: w.document.body ? w.document.body.innerText.slice(0, 400) : null };
      `, [needle]);
      if (last?.ok && last.ready !== 'loading') return last;
      await new Promise((r) => setTimeout(r, 300));
    }
    return last ?? { ok: false, error: 'timeout' };
  }

  /**
   * Click an element on a background tab by DISPATCHING A REAL POINTER EVENT in that page's own main world.
   *
   * `el.click()` was not enough: it is a synthetic DOM call that skips hit testing, and this project has already been bitten by that
   * class of shortcut (`element.click()` skipped hit-testing and hid a real fault). A pointerdown/pointerup/click sequence is what a
   * mouse produces, and the picker listens for a click.
   */
  async clickOnTab(needle, selector) {
    const end = Date.now() + 12_000;
    while (Date.now() < end) {
      const out = await this.inChrome(`
        const n = arguments[0], sel = arguments[1];
        const tab = gBrowser.tabs.find((t) => {
          try { return String(t.linkedBrowser.currentURI.spec).includes(n); } catch { return false; }
        });
        if (!tab) return { ok: false, error: 'no tab matching ' + n };
        const b = tab.linkedBrowser;
        const w = b.contentWindow ?? (b.browsingContext && b.browsingContext.window) ?? null;
        if (!w || !w.document) return { ok: false, ready: false };
        const el = w.document.querySelector(sel);
        if (!el) return { ok: false, ready: true, error: 'no element for ' + sel };
        const r = el.getBoundingClientRect();
        const init = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2,
                       clientY: r.top + r.height / 2, button: 0, buttons: 1, view: w };
        try {
          el.dispatchEvent(new w.PointerEvent('pointerdown', init));
          el.dispatchEvent(new w.PointerEvent('pointerup', { ...init, buttons: 0 }));
          el.dispatchEvent(new w.MouseEvent('click', { ...init, buttons: 0 }));
        } catch (e) { return { ok: false, ready: true, error: String(e) }; }
        return { ok: true, rect: { x: Math.round(r.left), y: Math.round(r.top) } };
      `, [needle, selector]);
      if (out?.ok || (out?.ready === true && out?.error)) return out;
      await new Promise((r) => setTimeout(r, 300));
    }
    return { ok: false, error: 'timeout waiting for the page' };
  }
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

    const addonId = await wd.installAddon(extPath);
    await new Promise((r) => setTimeout(r, 2500));
    const origin = await wd.resolveAddonUrl(addonId, 'panel.html');
    await wd.openExtensionPage(origin.url);
    await new Promise((r) => setTimeout(r, 1500));

    // the page to pick from, in front
    await wd.openForegroundTab(pageUrl);
    const pageState = await wd.readTabState('127.0.0.1');
    check('the page to pick from is open and in front', pageState?.ok === true, pageState?.url ?? pageState?.error);

    // the panel, in a background tab we can drive
    await wd.navigate(origin.url);
    await new Promise((r) => setTimeout(r, 1200));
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
     * click itself has to happen in that page, so the page is clicked through the chrome context - which is what a person's click
     * does, minus the mouse.
     */
    const pressed = await wd.execute(`
      const b = document.querySelector('.win-step .pick');
      if (!b) return { ok: false, why: 'no button' };
      b.click();
      return { ok: true };`);
    await new Promise((r) => setTimeout(r, 1500));

    const waiting = await wd.execute(`
      return { banner: document.querySelector('.picking-banner')?.textContent?.trim() ?? null,
               errors: [...document.querySelectorAll('.warn, .win-error, .hint.warn, .notice')].map((n) => n.textContent.trim()) };`);
    console.log('\n--- after pressing Pick ---');
    console.log(JSON.stringify(waiting, null, 2));

    // click the button on the page, with a real pointer sequence, in the page's own main world
    const clicked = await wd.clickOnTab('127.0.0.1', '#buy');
    check('the element could be clicked on the page', clicked?.ok === true, clicked?.error ?? JSON.stringify(clicked?.rect ?? {}));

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

main().catch((e) => { console.error('the test itself threw:', e.message); process.exit(1); });