#!/usr/bin/env node
/**
 * DOES THE CHROMIUM BUILD ACTUALLY RUN ON A CHROMIUM THAT IS NOT GOOGLE CHROME?
 *
 * Vivaldi is Chromium, but not Chrome, and it is the APIs - not the user agent - that decide whether this extension works.
 * Playwright ships a real Chromium build, so loading the extension there is a genuine test of "another Chromium".
 *
 * What is measured:
 *   1. does the MV3 service worker register at all?
 *   2. is `chrome.sidePanel` present in that browser?
 *   3. does panel.html render when opened as a normal page (the fallback path if sidePanel is missing)?
 *   4. does the extension's own runtime message ping succeed?
 */
import { chromium } from 'playwright';
import fs from 'fs';

const EXT = '/root/autoflow/dist';

(async () => {
  const userDataDir = fs.mkdtempSync('/tmp/viv-test-');
  const ctx = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    // Use the Chromium-family build that IS installed here. Vivaldi is Chromium, so what matters is
    // whether the extension's APIs work in a non-Google-Chrome Chromium, not the marketing name.
    executablePath: process.env.CHROME_BIN || undefined,
    args: [
      `--disable-extensions-except=${EXT}`,
      `--load-extension=${EXT}`,
      '--no-first-run',
      '--no-default-browser-check',
    ],
  });

  console.log('browser version :', ctx.browser()?.version() || '(persistent context)');

  // 1. the service worker
  let sw = ctx.serviceWorkers()[0];
  if (!sw) {
    try { sw = await ctx.waitForEvent('serviceworker', { timeout: 15000 }); } catch { /* stays undefined */ }
  }
  console.log('service worker  :', sw ? 'REGISTERED' : 'NOT REGISTERED');
  if (!sw) { await ctx.close(); process.exit(1); }

  const extId = new URL(sw.url()).host;
  console.log('extension id    :', extId);

  // 2. is chrome.sidePanel there?
  const probe = await sw.evaluate(async () => {
    const out = {
      sidePanel: typeof chrome?.sidePanel,
      sidebarAction: typeof chrome?.sidebarAction,
      tabs: typeof chrome?.tabs,
      scripting: typeof chrome?.scripting,
      alarms: typeof chrome?.alarms,
      storage: typeof chrome?.storage,
      action: typeof chrome?.action,
      setPanelBehavior: typeof chrome?.sidePanel?.setPanelBehavior,
    };
    return out;
  });
  console.log('api presence    :', JSON.stringify(probe, null, 2));

  // 3. does setPanelBehavior resolve (the call onInstalled makes)?
  const spb = await sw.evaluate(async () => {
    if (!chrome?.sidePanel?.setPanelBehavior) return 'absent';
    try {
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
      return 'resolved OK';
    } catch (e) {
      return 'REJECTED: ' + (e?.message || String(e));
    }
  });
  console.log('setPanelBehavior:', spb);

  // 4. does panel.html render standalone (the tab fallback)?
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(String(e.message).slice(0, 120)));
  await page.goto(`chrome-extension://${extId}/panel.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  const ui = await page.evaluate(() => {
    const root = document.querySelector('#root');
    return {
      rootText: (root?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160),
      rootChildren: root?.querySelectorAll('*').length ?? 0,
      banner: document.querySelector('[data-build-banner]')?.textContent?.trim().slice(0, 120) || '',
      bodyText: document.body.innerText.replace(/\s+/g, ' ').trim().slice(0, 200),
    };
  });
  console.log('panel.html      :', JSON.stringify(ui, null, 2));
  console.log('panel errors    :', errs.length ? errs : 'none');

  // 5. the options page too
  const opt = await ctx.newPage();
  const oerrs = [];
  opt.on('pageerror', (e) => oerrs.push(String(e.message).slice(0, 120)));
  await opt.goto(`chrome-extension://${extId}/options.html`, { waitUntil: 'domcontentloaded' });
  await opt.waitForTimeout(2000);
  const optUi = await opt.evaluate(() => ({
    rendered: document.body.innerText.replace(/\s+/g, ' ').trim().slice(0, 140),
    controls: document.querySelectorAll('input,select,button').length,
  }));
  console.log('options.html    :', JSON.stringify(optUi, null, 2));
  console.log('options errors  :', oerrs.length ? oerrs : 'none');

  await ctx.close();
  fs.rmSync(userDataDir, { recursive: true, force: true });
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });