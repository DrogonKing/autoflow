> ## ⚠️ BETA — the Window tab's Pick button, and the Cancel beside it, now write to the tab you are looking at
>
> Measured in a controlled browser with real clicks, **not against a real trading site yet**.

## What was wrong

A **critical** fault in the Window tab, found by auditing the tab's reuse of Basic's pick logic — the same audit that fixed the pick
slot in the previous beta found the two places that were still writing to the wrong one.

**Pressing Pick in the Window tab did nothing**, and the mistake was filed against the *Basic* list. `pickControl` decided where to
write by reading a mutable global **at click time**, while the tab set that global only during the build. So the pick was written to
`state.pickTarget` — Basic's slot — where the window's step id does not exist, and the finder was dropped without a word. A point *is*
a pick, so the tab was unusable. The slot is now an explicit parameter, with Basic's value as the default, and the staging global is
gone.

**The Cancel beside a running pick cleared the wrong slot.** The banner names the tab it belongs to, so it now clears *that* tab's
slot. Before, a Cancel pressed inside the Window tab left the window's target set and its banner on screen — and filed the **next**
pick against a step the panel had stopped watching.

## Why this class of bug kept appearing

A shared control that writes shared state must take the slot as an **explicit parameter**, never read a global at click time. Two
tabs share one pick control; the control cannot know which tab called it from a global that the *tab* set earlier.

## Verified

```
unit suite          895 ok · 0 FAIL
window-tab-test      27 ok · 0 FAIL   the fields, the digits-only time, the pick-only row, the gap box
window-run-test      15 ok · 0 FAIL   real clicks counted by the page, endless + Stop, a scheduled run
window-pick-test      5 ok · 0 FAIL   a real page, a real pick, the page remembered for the record
lite-build-test       4 ok · 0 FAIL   full build lists every tab; lite build lists Basic only
all four bundles build: chrome, chrome-lite, firefox, firefox-lite
```

## Security review

A static review of the extension's real attack surface — not generic linting:

- **No `innerHTML`, no `eval`, no `new Function`, no remote script.** Page-derived text is written with `textContent`.
- **A page cannot reach a privileged action.** The content script's message channel is gated by an allowlist; `runScript`,
  `save-automation` and `clear-runs` are not on it, so an attacker-controlled page cannot start one.
- **No exfiltration.** The single `fetch` is a `HEAD` with `credentials: 'omit'` that reads only the `Date` header for clock offset.
- **Import is fail-closed.** A file's script steps are rejected unless `allowScripts` is explicitly confirmed, and imported records
  arrive **disabled** so nothing can be armed or scheduled before a person has read it.
- **No secrets in the repo** — 276 tracked files, no token-shaped strings.

## The trade-off, stated rather than hidden

`runScript` executes JavaScript in the page. That is a **deliberate feature**, not an accident, and it is why the extension asks for
`<all_urls>`. It runs in the page's own world, so the extension's privileged APIs are out of reach from it. The extension's own audit
flags any `runScript` step as **high** severity, and import requires explicit confirmation. If you never use `runScript`, you can
ignore it; if you import someone else's automation, read the warning you are shown.

## Known limits

- **Not tested against a real trading site.** Every measurement is against a local test page.
- Absolute millisecond precision for the Window's start instant is stored exactly and handed to the alarm's precise path, but the
  observed offset has not been quantified.
