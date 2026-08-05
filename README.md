# FB Cleaner

A desktop application for bulk-deleting **your own** Facebook posts, using browser
automation that behaves like a person rather than a script.

Facebook provides no API for deleting personal posts. FB Cleaner therefore drives a
real Chromium window through Playwright, doing exactly what you would do by hand —
open the Activity Log, find matching posts, open each menu, click Delete, confirm.

---

## Read this first

**This violates Facebook's Terms of Service.** Their terms prohibit automated access
regardless of whose data is involved. Deleting your own posts from your own account
is a legitimate goal, and this tool is built to pursue it as carefully as possible,
but the account risk is real and it is yours. Facebook may present a checkpoint,
temporarily restrict the account, or in principle disable it.

Things the application will **never** do:

- See, type, store, or transmit your password. Login is entirely manual, in a browser
  window you control.
- Bypass authentication, 2FA, or any security control.
- Solve or work around a CAPTCHA. When one appears, the run **stops**.
- Touch anyone else's content.

Deleted posts go to Facebook's Recycle Bin and are recoverable there for roughly
30 days. After that they are gone permanently.

**Always do a dry run first.**

---

## Requirements

- Node.js 20.19+ (22 LTS recommended)
- A Facebook account you own

## Setup

```bash
npm install    # installs deps, then downloads Chromium for Playwright
npm run dev    # Vite dev server + Electron
```

If `npm install` could not fetch the browser, run `npm run playwright:install`.

### Native module note

`better-sqlite3` v13 is built against **Node-API**, which is ABI-stable across both
Node and Electron. The same prebuilt binary shipped in the npm package serves the
test suite and the packaged app, so **no `electron-rebuild` step is required**.

If you pin an older `better-sqlite3` (v11 or earlier, which used NAN), you will need
to rebuild per runtime — `npx electron-rebuild -f -w better-sqlite3` for the app,
`npm rebuild better-sqlite3` for tests — and that path needs Python plus MSVC build
tools on Windows.

## Build a distributable

```bash
npm run build      # renderer bundle
npm run package    # platform installer into ./release
```

## Tests

```bash
npm test               # 298 tests
npm run test:coverage
```

---

## How a run works

```
launch → authenticate → discover → filter → preview → [confirm] → delete
```

1. **Launch** — Chromium opens with a saved session restored if one exists.
2. **Authenticate** — you log in manually if needed. The app only watches for the
   page to become logged-in; it never participates.
3. **Discover** — the Activity Log is scrolled with randomised, human-shaped motion.
   Every post found is written to SQLite as it is seen.
4. **Filter** — each post is matched against your criteria. Nothing is deleted yet.
5. **Preview** — the run parks and shows you exactly what matched.
6. **Delete** — only after you confirm.

Pause, resume and Emergency Stop are available throughout. An interrupted run resumes
from where it stopped.

## Filters

Date range · specific years · specific months · keyword (contains / whole word /
any word / regex) · has-text or no-text · post type (status, photo, video, shared,
check-in, life event, link) · type exclusions · a hard maximum count.

All criteria combine with AND. An untouched section imposes no restriction — with no
filters at all, **everything** matches.

## Deletion modes

| Mode | Speed | Resume granularity |
| --- | --- | --- |
| **Sequential** (default) | ~4-9 s/post | one post |
| **Bulk** | ~20-40× faster | one batch (≤50) |

Bulk uses Facebook's own "Manage Activity" checkboxes and falls back to sequential
automatically if that interface is unavailable or a batch fails.

---

## Architecture

```
core/                        Business logic — never imports electron
├─ automation/               Playwright layer
│  ├─ browser-manager.js       Browser/context/page lifecycle
│  ├─ session-manager.js       Manual login, session persistence
│  ├─ facebook-navigator.js    Navigation + recovery
│  ├─ activity-log-scanner.js  Infinite-scroll discovery
│  ├─ post-classifier.js       Post type heuristics (pure)
│  ├─ delete-engine.js         Sequential + bulk deletion
│  ├─ confirmation-handler.js  Dialog handling
│  ├─ selector-resolver.js     Self-healing selector chains
│  ├─ checkpoint-detector.js   CAPTCHA / verification detection
│  ├─ human-behavior.js        Timing, motion, scrolling
│  ├─ retry-manager.js         Backoff + recovery hooks
│  ├─ screenshot-service.js    Failure captures
│  └─ error-reporter.js        Central failure triage
├─ services/                 Orchestration
│  ├─ run-controller.js        State machine, pause/stop/resume
│  ├─ filter-service.js        Matching (pure)
│  ├─ stats-service.js         Progress + EWMA-based ETA
│  ├─ export-service.js        Streaming CSV
│  └─ logger.js                Console + SQLite + event bus
├─ db/                       SQLite + migrations + repositories
├─ config/                   Constants, Joi schemas, selector pack
├─ ipc/                      Channel names + validated handlers
├─ utils/                    Errors, async, randomness, time, CSV
└─ container.js              Dependency injection composition root

electron/                    main.js · preload.mjs · window-manager.js
src/                         React renderer (Vite + Tailwind)
tests/                       unit/ + integration/
```

The boundary that matters: **`core/` never imports `electron`**. The main process
resolves Electron-specific values (the userData path, the settings store) and injects
them. That is what lets the entire engine run and be tested under plain Node.

### Design decisions worth knowing

**Selectors are data, not code.** Facebook serves obfuscated class names that rotate
constantly. Each logical target owns an ordered chain of strategies — ARIA role first,
visible text next, structural CSS last — stored as a validated JSON pack in your
userData directory. When Facebook changes, you edit that file; no rebuild. The
resolver records which strategy actually wins and promotes it after three consecutive
wins, so the chain self-corrects.

**Humanisation targets timing and motion, not user-agent strings.** Delays are drawn
from a Gaussian, not a uniform distribution (uniform histograms are a well-known
automation signature). The cursor travels along Bézier curves with variable step
rates. Scrolling overshoots and corrects. Clicks land at a random point inside the
element, never dead-centre. Occasional multi-second idle breaks model attention drift.

**Deletion is verified, not assumed.** A click that appears to succeed is not a
deletion. Both modes confirm the row actually left the DOM before recording success —
otherwise a silently-failing click would report 100% while deleting nothing.

**Memory stays flat.** The scanner streams batches straight to SQLite rather than
accumulating post objects; the delete loop pulls work back out one row at a time;
exports stream. Peak memory at 10,000 posts is a set of id strings.

**Checkpoints are terminal.** Retrying a CAPTCHA is both futile and the behaviour most
likely to escalate a soft prompt into a locked account. `RetryManager` refuses to
retry a `CheckpointError` even when a caller explicitly asks it to.

---

## Data locations

Everything lives under Electron's `userData` directory (Settings → About → Reveal):

| File | Contents |
| --- | --- |
| `fbcleaner.db` | Runs, posts, logs, selector telemetry |
| `session/storage-state.json` | Facebook cookies (mode `0600`) |
| `selector-pack.json` | Editable selectors |
| `screenshots/` | Failure and checkpoint captures |
| `exports/` | Generated CSVs |

To remove every trace: log out in-app (deletes the session file), then delete the
directory.

---

## When it breaks

**"No delete option in the post menu" / selector errors.** Facebook changed its DOM.
Open `selector-pack.json`, adjust the failing target's strategies, restart. Settings →
selector stats shows which strategies are actually winning.

**Facebook asks for verification.** Expected on large runs. Complete it yourself in
the browser window, then start a new run — it resumes where it stopped. Consider
raising the humanisation level and delay range.

**Discovery finds nothing.** Usually a locale mismatch: the shipped pack matches
English UI text. Set your Facebook language to English or adapt the pack.

**Posts fail repeatedly.** Some content (memories, certain shares, group posts) cannot
be deleted from the Activity Log. Check the Preview tab's Failed view and the
screenshot for each.

## Licence

MIT. Provided as-is. You are responsible for how you use it and for any consequences
to your Facebook account.
