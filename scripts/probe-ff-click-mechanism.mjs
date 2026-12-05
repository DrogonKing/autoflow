#!/usr/bin/env node
/**
 * WHICH MECHANISM CAN CLICK ON A PAGE IN HEADLESS FIREFOX?
 *
 * MEASURED ROOT CAUSE of firefox-pick-test's failure: it reads and clicks the page through
 * `tab.linkedBrowser.contentWindow`, and in headless Firefox that is null for EVERY tab - the probe recorded
 * win=false for about:blank, the extension's own options.html, and the selected http page, while the tabs list
 * showed the page's URL committed. firefox-test.mjs passes 31/31 because it deliberately avoids that accessor;
 * its own comment says so: "a background tab in headless Firefox has no reachable contentWindow".
 *
 * So the click has to happen another way. This probe tests the two candidates and reports which one actually
 * delivers a real pointer event into the page:
 *
 *   A. switch the DRIVER's browsing context to the page tab (window handles), then execute in the page
 *   B. run an injected function from the EXTENSION page via browser.scripting.executeScript
 *
 * Only one of them needs to work; the test will be rebuilt on whichever does.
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

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>pick target</title></head>
<body style="font:16px sans-serif"><h1>A page to pick from</h1>
<button id="buy">Buy</button>
<script>
  window.__hit = 0;
  document.getElementById('buy').addEventListener('click', () => { window.__hit++; });
</script>
</body></html>`;

const freePort = () => new Promise((res) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});

async function waitForPort(port, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const ok = await new Promise((res) => {
      const s = net.connect(port, '127.0.0.1');
      s.on('connect', () => { s.destroy(); res(true); });
      s.on('error', () => { s.destroy(); res(false); });
    });
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

class WD {
  constructor(base) { this.base = base; this.sessionId = null; }
  get s() { return `/session/${this.sessionId}`; }
  async request(method, url, body) {
    const res = await fetch(this.base + url, {
      method, headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const t = await res.text();
    let j = null; try { j = JSON.parse(t); } catch {}
    if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${t.slice(0, 300)}`);
    return j && 'value' in j ? j.value : j;
  }
  async createSession(caps) {
    const r = await this.request('POST', '/session', { capabilities: caps });
    this.sessionId = r.sessionId;
  }
  quit() { return this.request('DELETE', this.s).catch(() => {}); }
  installAddon(dir) { return this.request('POST', `${this.s}/moz/addon/install`, { path: dir, temporary: true }); }
  setContext(c) { return this.request('POST', `${this.s}/moz/context`, { context: c }).catch(() => {}); }
  execute(script, args = []) { return this.request('POST', `${this.s}/execute/sync`, { script, args }); }
  async inChrome(script, args = []) {
    await this.setContext('chrome');
    try { return await this.execute(script, args); } finally { await this.setContext('content'); }
  }
  navigate(url) { return this.request('POST', `${this.s}/url`, { url }); }
  handles() { return this.request('GET', `${this.s}/window/handles`); }
  switchTo(h) { return this.request('POST', `${this.s}/window`, { handle: h }); }
  url() { return this.request('GET', `${this.s}/url`); }
}

const main = async () => {
  const server = createServer((_q, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAGE);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const pageUrl = `http://127.0.0.1:${server.address().port}/`;

  const profile = await mkdtemp(path.join(os.tmpdir(), 'autoflow-probe2-'));
  const port = await freePort();
  const drv = spawn(GECKODRIVER, ['--port', String(port), '--log', 'error'], {
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
  });
  const wd = new WD(`http://127.0.0.1:${port}`);

  try {
    if (!(await waitForPort(port, 15_000))) throw new Error('geckodriver did not start');
    await wd.createSession({
      alwaysMatch: {
        browserName: 'firefox',
        'moz:firefoxOptions': {
          binary: FIREFOX_BIN,
          args: ['-headless', '--no-remote', '-profile', profile],
          prefs: { 'remote.active-protocols': 1, 'remote.system-access-check.enabled': false,
                   'extensions.autoDisableScopes': 0, 'extensions.enabledScopes': 15 },
        },
      },
    });
    const extId = await wd.installAddon(extPath);
    await new Promise((r) => setTimeout(r, 3000));
    const origin = await wd.inChrome(`
      const p = WebExtensionPolicy.getByID(arguments[0]);
      return p ? p.getURL('panel.html') : null;`, [extId]);

    await wd.navigate(origin);
    console.log('1. driver on the extension page');

    // open the page tab through chrome
    await wd.inChrome(`
      const tab = gBrowser.addTab(arguments[0], {
        triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(), inBackground: false });
      gBrowser.selectedTab = tab;
      return true;`, [pageUrl]);
    await new Promise((r) => setTimeout(r, 3000));

    // ===== A. window handles + switch to the page tab =====
    console.log('\n===== A. DRIVER CONTEXT SWITCH =====');
    let aOk = false;
    try {
      const hs = await wd.handles();
      console.log('   handles:', hs.length);
      for (const h of hs) {
        await wd.switchTo(h);
        const u = await wd.url();
        console.log(`   handle ${String(h).slice(0, 8)}… -> ${u}`);
        if (String(u).startsWith('http://127.0.0.1')) {
          const r = await wd.execute(`
            const el = document.querySelector('#buy');
            if (!el) return { ok: false, error: 'no #buy' };
            const b = el.getBoundingClientRect();
            const init = { bubbles: true, cancelable: true, composed: true, clientX: b.left + b.width / 2,
                           clientY: b.top + b.height / 2, button: 0, buttons: 1, view: window };
            el.dispatchEvent(new PointerEvent('pointerdown', init));
            el.dispatchEvent(new PointerEvent('pointerup', { ...init, buttons: 0 }));
            el.dispatchEvent(new MouseEvent('click', { ...init, buttons: 0 }));
            return { ok: true, hit: window.__hit, rect: { x: Math.round(b.left), y: Math.round(b.top) } };
          `);
          console.log('   dispatched:', JSON.stringify(r));
          aOk = r?.ok === true && r?.hit === 1;
        }
      }
    } catch (e) { console.log('   A THREW:', String(e).slice(0, 160)); }
    console.log('   => APPROACH A ' + (aOk ? 'WORKS' : 'does not work'));

    // back to the extension page
    for (const h of await wd.handles()) {
      await wd.switchTo(h);
      if (String(await wd.url()).startsWith('moz-extension://')) break;
    }

    // ===== B. scripting.executeScript from the extension page =====
    console.log('\n===== B. browser.scripting FROM THE EXTENSION PAGE =====');
    let bOk = false;
    try {
      const r = await wd.execute(`
        return (async () => {
          try {
            const tabs = await browser.tabs.query({});
            const t = tabs.find((x) => (x.url || '').startsWith('http://127.0.0.1'));
            if (!t) return { ok: false, error: 'no page tab', urls: tabs.map((x) => x.url) };
            const res = await browser.scripting.executeScript({
              target: { tabId: t.id },
              func: () => {
                const el = document.querySelector('#buy');
                if (!el) return { ok: false, error: 'no #buy' };
                const b = el.getBoundingClientRect();
                const init = { bubbles: true, cancelable: true, composed: true, clientX: b.left + b.width / 2,
                               clientY: b.top + b.height / 2, button: 0, buttons: 1, view: window };
                el.dispatchEvent(new PointerEvent('pointerdown', init));
                el.dispatchEvent(new PointerEvent('pointerup', { ...init, buttons: 0 }));
                el.dispatchEvent(new MouseEvent('click', { ...init, buttons: 0 }));
                return { ok: true, hit: window.__hit };
              },
            });
            return { ok: true, result: res && res[0] ? res[0].result : null };
          } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
        })();
      `);
      console.log('   result:', JSON.stringify(r));
      bOk = r?.ok === true && r?.result?.ok === true;
    } catch (e) { console.log('   B THREW:', String(e).slice(0, 200)); }
    console.log('   => APPROACH B ' + (bOk ? 'WORKS' : 'does not work'));

    console.log('\n===== VERDICT =====');
    console.log('   A (driver context switch) :', aOk ? 'WORKS' : 'NO');
    console.log('   B (scripting from panel)  :', bOk ? 'WORKS' : 'NO');
  } finally {
    await wd.quit();
    drv.kill('SIGKILL');
    server.close();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
};

main().then(() => process.exit(0)).catch((e) => { console.error('PROBE FAILED:', e); process.exit(1); });