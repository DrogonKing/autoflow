#!/usr/bin/env node
/** A REAL http page, selected, then a real pointer sequence dispatched into it. */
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

  const profile = await mkdtemp(path.join(os.tmpdir(), 'af-probe3-'));
  const port = await freePort();
  const proc = spawn('/usr/local/bin/geckodriver', ['--port', String(port), '--log', 'error'], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' } });
  try {
    if (!(await waitForPort(port, 15000))) throw new Error('no geckodriver');
    const base = `http://127.0.0.1:${port}`;
    const sess = await req(base, 'POST', '/session', { capabilities: { alwaysMatch: { browserName: 'firefox', 'moz:firefoxOptions': { binary: '/opt/firefox/firefox/firefox', args: ['-headless', '--no-remote', '-profile', profile], prefs: { 'remote.active-protocols': 1, 'remote.system-access-check.enabled': false } } } } });
    const S = `/session/${sess.sessionId}`;
    const run = async (script, args = []) => {
      await req(base, 'POST', `${S}/moz/context`, { context: 'chrome' });
      try { return await req(base, 'POST', `${S}/execute/sync`, { script, args }); }
      finally { await req(base, 'POST', `${S}/moz/context`, { context: 'content' }); }
    };

    await run(`window.__t = gBrowser.addTab(arguments[0], { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(), inBackground: false }); gBrowser.selectedTab = window.__t; return 1;`, [pageUrl]);
    await new Promise((r) => setTimeout(r, 4000));

    const state = await run(`
      const t = window.__t, b = t.linkedBrowser, bc = b.browsingContext;
      return { url: String(b.currentURI.spec),
               contentWindow: Boolean(b.contentWindow), bcWindow: Boolean(bc && bc.window),
               docReady: (function(){ const w = b.contentWindow ?? (bc && bc.window); try { return w?.document?.readyState ?? null; } catch(e){ return 'err'; } })(),
               hasButton: (function(){ const w = b.contentWindow ?? (bc && bc.window); try { return Boolean(w?.document?.querySelector('#b')); } catch(e){ return false; } })() };`);
    console.log('tab state:', JSON.stringify(state));

    const clicked = await run(`
      const t = window.__t, b = t.linkedBrowser;
      const w = b.contentWindow ?? (b.browsingContext && b.browsingContext.window) ?? null;
      if (!w || !w.document) return { ok: false, why: 'no window' };
      const el = w.document.querySelector('#b');
      if (!el) return { ok: false, why: 'no element' };
      let seen = 0;
      w.document.addEventListener('click', () => { seen += 1; }, true);
      const r = el.getBoundingClientRect();
      const init = { bubbles: true, cancelable: true, composed: true, clientX: r.left + 10, clientY: r.top + 10, button: 0, buttons: 1, view: w };
      el.dispatchEvent(new w.PointerEvent('pointerdown', init));
      el.dispatchEvent(new w.PointerEvent('pointerup', { ...init, buttons: 0 }));
      el.dispatchEvent(new w.MouseEvent('click', { ...init, buttons: 0 }));
      return { ok: true, seen, rect: { x: Math.round(r.left), y: Math.round(r.top) } };`);
    console.log('dispatch:', JSON.stringify(clicked));
    await req(base, 'DELETE', S).catch(() => {});
  } finally {
    proc.kill('SIGKILL'); server.close();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
};
main().catch((e) => { console.error(e.message); process.exit(1); });
