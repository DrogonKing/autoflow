#!/usr/bin/env node
/**
 * WHY DOES firefox-pick-test FAIL AT ITS FIRST CHECK?
 *
 * The failing check is «the page to pick from is open and in front», which reports `pageState.url` — so readTabState FOUND the tab
 * by URL but its `ok` was false. Three candidates, and this probe distinguishes them rather than guessing:
 *
 *   A. the tab exists but contentWindow is null  -> the load never happened (URL never commits)
 *   B. contentWindow exists but readyState stays 'loading' -> 12s timeout (unlikely for a local page)
 *   C. the tab was never created at all          -> "no tab matching"
 *
 * It also takes a screenshot and dumps the listener count, so the answer is visible rather than inferred.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const extPath = path.join(root, 'dist-firefox');
const FIREFOX_BIN = process.env.AUTOFLOW_FIREFOX ?? '/opt/firefox/firefox/firefox';
const GECKODRIVER = process.env.AUTOFLOW_GECKODRIVER ?? '/usr/local/bin/geckodriver';

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>pick target</title></head>
<body style="font:16px sans-serif"><h1>A page to pick from</h1><button id="buy">Buy</button></body></html>`;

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
      method,
      headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const t = await res.text();
    let j = null;
    try { j = JSON.parse(t); } catch { /* non-JSON */ }
    if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${t.slice(0, 300)}`);
    return j?.value ?? j;
  }
  async createSession(caps) {
    const r = await this.request('POST', '/session', { capabilities: caps });
    this.sessionId = r.sessionId ?? r['sessionId'];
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
  async inChrome(script, args = []) {
    await this.setContext('chrome');
    try { return await this.execute(script, args); } finally { await this.setContext('content'); }
  }
  async navigate(url) { return this.request('POST', `${this.s}/url`, { url }); }
}

const main = async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAGE);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const pageUrl = `http://127.0.0.1:${server.address().port}/`;
  console.log('page server      :', pageUrl);

  const profile = await mkdtemp(path.join(os.tmpdir(), 'autoflow-probe-'));
  const port = await freePort();
  const drv = spawn(GECKODRIVER, ['--port', String(port), '--log', 'error'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
  });
  let derr = '';
  drv.stderr.on('data', (d) => { derr += d.toString(); });
  console.log('geckodriver      : port', port);
  console.log('AUTOFLOW_FIREFOX :', FIREFOX_BIN);

  let wd = null;
  try {
    if (!(await waitForPort(port, 15_000))) throw new Error(`geckodriver did not start: ${derr.slice(0, 300)}`);
    wd = new WD(`http://127.0.0.1:${port}`);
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
    console.log('\n1. session started');

    // what Firefox is this, really?
    console.log('   browser version:', await wd.execute('return navigator.userAgent;'));

    const extId = await wd.installAddon(extPath);
    console.log('2. addon installed:', extId);
    await new Promise((r) => setTimeout(r, 3000));

    const origin = await wd.inChrome(`
      const id = arguments[0];
      const p = WebExtensionPolicy.getByID(id);
      return p ? { ok: true, url: p.getURL('panel.html') } : { ok: false, error: 'no policy' };
    `, [extId]);
    console.log('3. extension page:', origin?.url ?? origin?.error);

    // ==== THE FAILING STEP, but instrumented ====
    console.log('\n4. creating the foreground tab...');
    let addErr = null;
    try {
      const r = await wd.inChrome(`
        const url = arguments[0];
        const tab = gBrowser.addTab(url, {
          triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
          inBackground: false,
        });
        gBrowser.selectedTab = tab;
        return { ok: true, browserId: tab.linkedBrowser.outerWindowID, uri: String(tab.linkedBrowser.currentURI.spec) };
      `, [pageUrl]);
      console.log('   addTab result:', JSON.stringify(r));
    } catch (e) {
      addErr = String(e);
      console.log('   addTab THREW:', addErr);
    }

    // watch the tab for 15s, reporting what actually happens
    console.log('\n5. watching the tab for 15s:');
    for (let i = 0; i < 15; i++) {
      const st = await wd.inChrome(`
        const n = arguments[0];
        const tabs = gBrowser.tabs.map((t) => {
          let uri = 'n/a'; try { uri = String(t.linkedBrowser.currentURI.spec); } catch {}
          return { uri, win: Boolean(t.linkedBrowser.contentWindow), sel: t.selected };
        });
        const tab = gBrowser.tabs.find((t) => {
          try { return String(t.linkedBrowser.currentURI.spec).includes(n); } catch { return false; }
        });
        const b = tab ? tab.linkedBrowser : null;
        const w = b ? (b.contentWindow ?? (b.browsingContext && b.browsingContext.window) ?? null) : null;
        return { tabCount: gBrowser.tabs.length, tabs,
                 found: Boolean(tab),
                 hasWin: Boolean(w),
                 ready: w && w.document ? w.document.readyState : null,
                 bodyLen: w && w.document && w.document.body ? w.document.body.innerHTML.length : null,
                 docTitle: w && w.document ? String(w.document.title) : null };
      `, ['127.0.0.1']);
      console.log(`   t=${i}s found=${st.found} hasWin=${st.hasWin} ready=${st.ready} bodyLen=${st.bodyLen} title=${JSON.stringify(st.docTitle)}`);
      if (i === 0) console.log('      all tabs:', JSON.stringify(st.tabs));
      if (st.found && st.hasWin && st.ready !== 'loading') { console.log('   -> LOADED at t=' + i + 's'); break; }
      await new Promise((r) => setTimeout(r, 1000));
    }

    // screenshot for the eye
    try {
      const shot = await wd.request('GET', `${wd.s}/screenshot`);
      const p = '/root/ff-probe.png';
      await writeFile(p, Buffer.from(shot, 'base64'));
      console.log('\n   screenshot:', p);
    } catch (e) { console.log('   screenshot failed:', String(e).slice(0, 120)); }

  } finally {
    if (wd) await wd.quit();
    drv.kill('SIGKILL');
    server.close();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
};

main().then(() => process.exit(0)).catch((e) => { console.error('PROBE FAILED:', e); process.exit(1); });