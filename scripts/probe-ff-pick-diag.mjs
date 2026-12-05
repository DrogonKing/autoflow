#!/usr/bin/env node
/**
 * IN FIREFOX: ask the WORKER what it replies to pick-element, and ask the CONTENT SCRIPT in the target tab whether it is alive.
 *
 * This separates the two candidates with evidence: "the worker refused" versus "the content script never got it".
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const waitForPort = async (port, ms) => { const end = Date.now() + ms; while (Date.now() < end) { const ok = await new Promise((res) => { const s = net.connect(port, '127.0.0.1'); s.on('connect', () => { s.destroy(); res(true); }); s.on('error', () => res(false)); }); if (ok) return true; await new Promise((r) => setTimeout(r, 200)); } return false; };
const req = async (base, method, p, body) => {
  const res = await fetch(base + p, { method, headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  const t = await res.text(); let j = null; try { j = t ? JSON.parse(t) : null; } catch {}
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status} ${t.slice(0, 300)}`);
  return j && j.value !== undefined ? j.value : j;
};

const main = async () => {
  const server = createServer((rq, rs) => { rs.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); rs.end('<button id=b style="width:200px;height:60px">Buy 100</button>'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const pageUrl = `http://127.0.0.1:${server.address().port}/`;

  const profile = await mkdtemp(path.join(os.tmpdir(), 'af-ffdiag-'));
  const port = await freePort();
  const proc = spawn('/usr/local/bin/geckodriver', ['--port', String(port), '--log', 'error'], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' } });
  try {
    if (!(await waitForPort(port, 15000))) throw new Error('no geckodriver');
    const base = `http://127.0.0.1:${port}`;
    const sess = await req(base, 'POST', '/session', { capabilities: { alwaysMatch: { browserName: 'firefox', 'moz:firefoxOptions': { binary: '/opt/firefox/firefox/firefox', args: ['-headless', '--no-remote', '-profile', profile], prefs: { 'remote.active-protocols': 1, 'remote.system-access-check.enabled': false, 'extensions.autoDisableScopes': 0, 'extensions.enabledScopes': 15 } } } } });
    const S = `/session/${sess.sessionId}`;
    const run = async (script, args = []) => {
      await req(base, 'POST', `${S}/moz/context`, { context: 'chrome' });
      try { return await req(base, 'POST', `${S}/execute/sync`, { script, args }); }
      finally { await req(base, 'POST', `${S}/moz/context`, { context: 'content' }); }
    };
    /**
     * THE CALLBACK PATTERN NEEDS `/execute/async`.
     *
     * MEASURED here: every one of these three calls returned `null`, which reads as "the worker refused" and "the content script is
     * dead" - both alarming and both false. `arguments[arguments.length - 1]` is the WebDriver ASYNC idiom; against `/execute/sync` the
     * function returns undefined immediately and the callback is never awaited. A probe that reports two product faults because it used
     * the wrong endpoint is worse than no probe.
     */
    const js = async (script, args = []) => req(base, 'POST', `${S}/execute/async`, { script, args });

    // install the extension
    const addonId = await req(base, 'POST', `${S}/moz/addon/install`, { path: path.join(process.cwd(), 'dist-firefox'), temporary: true });
    await new Promise((r) => setTimeout(r, 3000));
    const origin = await run(`
      const p = WebExtensionPolicy.getByID(arguments[0]);
      return p ? { url: p.getURL('panel.html') } : { url: null };`, [addonId]);

    // a page to pick from
    await run(`window.__t = gBrowser.addTab(arguments[0], { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(), inBackground: false }); gBrowser.selectedTab = window.__t; return 1;`, [pageUrl]);
    await new Promise((r) => setTimeout(r, 3000));

    // the panel
    await run(`gBrowser.addTab(arguments[0], { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(), inBackground: false }); return 1;`, [origin.url]);
    await new Promise((r) => setTimeout(r, 3000));
    await req(base, 'POST', `${S}/url`, { url: origin.url });
    await new Promise((r) => setTimeout(r, 1500));

    // 1. is the CONTENT SCRIPT alive in the page tab?
    const ping = await js(`
      const done = arguments[arguments.length - 1];
      (async () => {
        try {
          const tabs = await browser.tabs.query({});
          const t = tabs.find((x) => String(x.url).includes('127.0.0.1'));
          if (!t) return done({ error: 'no page tab', tabs: tabs.map((x) => x.url) });
          let reply = null, err = null;
          try { reply = await browser.tabs.sendMessage(t.id, { type: 'ping' }); }
          catch (e) { err = String(e && e.message ? e.message : e); }
          return done({ tabId: t.id, url: t.url, reply: reply ?? null, err });
        } catch (e) { return done({ error: String(e) }); }
      })();`);
    console.log('1. content script ping :', JSON.stringify(ping));

    // 2. what does the WORKER reply to pick-element?
    const pickReply = await js(`
      const done = arguments[arguments.length - 1];
      (async () => {
        try {
          const r = await browser.runtime.sendMessage({ type: 'pick-element', automationId: 'window' });
          return done({ ok: true, reply: r ?? null });
        } catch (e) { return done({ ok: false, error: String(e && e.message ? e.message : e) }); }
      })();`);
    console.log('2. worker pick-element  :', JSON.stringify(pickReply));

    /**
     * 3. DID THE PICKER ACTUALLY START IN THE PAGE?
     *
     * `start-picking` sets `document.documentElement.style.cursor = 'crosshair'` and attaches a capture-phase click listener. The
     * cursor is observable from the page's own world, so it answers "is the picker running" without needing to see the listener.
     *
     * The page is read through the tab's CONTENT SCRIPT (a message to the tab), not through the chrome context: chrome-context tab
     * access returned no window at all in this environment, which is a limit of the probe rather than a fact about the product.
     */
    const pageState = await js(`
      const done = arguments[arguments.length - 1];
      (async () => {
        try {
          const tabs = await browser.tabs.query({});
          const t = tabs.find((x) => String(x.url).includes('127.0.0.1'));
          if (!t) return done({ error: 'no page tab' });
          // ask the page to report its own cursor, which startPicking sets
          const r = await browser.scripting.executeScript({
            target: { tabId: t.id },
            func: () => ({ cursor: document.documentElement.style.cursor,
                           overlay: Boolean(document.querySelector('[data-autoflow-ui]')) }),
          }).catch((e) => ({ error: String(e && e.message ? e.message : e) }));
          return done({ tabId: t.id, result: r ?? null });
        } catch (e) { return done({ error: String(e) }); }
      })();`);
    console.log('3. is the picker running in the page?', JSON.stringify(pageState));

    /**
     * 4. AND DOES A CLICK IN THE PAGE REACH A CAPTURE LISTENER? Dispatched through `scripting.executeScript` in the page's own world,
     * which is where the content script lives. This is the same event shape a mouse produces.
     */
    const clickTest = await js(`
      const done = arguments[arguments.length - 1];
      (async () => {
        try {
          const tabs = await browser.tabs.query({});
          const t = tabs.find((x) => String(x.url).includes('127.0.0.1'));
          if (!t) return done({ error: 'no page tab' });
          const r = await browser.scripting.executeScript({
            target: { tabId: t.id },
            func: () => {
              const el = document.querySelector('#b');
              if (!el) return { ok: false, why: 'no element' };
              let seen = 0;
              const spy = () => { seen += 1; };
              document.addEventListener('click', spy, true);
              const rect = el.getBoundingClientRect();
              const init = { bubbles: true, cancelable: true, composed: true,
                             clientX: rect.left + 5, clientY: rect.top + 5, button: 0, buttons: 1, view: window };
              el.dispatchEvent(new PointerEvent('pointerdown', init));
              el.dispatchEvent(new PointerEvent('pointerup', { ...init, buttons: 0 }));
              el.dispatchEvent(new MouseEvent('click', { ...init, buttons: 0 }));
              document.removeEventListener('click', spy, true);
              return { ok: true, seen, cursorAfter: document.documentElement.style.cursor,
                       overlayAfter: Boolean(document.querySelector('[data-autoflow-ui]')) };
            },
          }).catch((e) => ({ error: String(e && e.message ? e.message : e) }));
          return done({ result: r ?? null });
        } catch (e) { return done({ error: String(e) }); }
      })();`);
    console.log('4. a click dispatched in the page:', JSON.stringify(clickTest));

    await req(base, 'DELETE', S).catch(() => {});
  } finally {
    proc.kill('SIGKILL'); server.close();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
};
main().catch((e) => { console.error('probe threw:', e.message); process.exit(1); });
