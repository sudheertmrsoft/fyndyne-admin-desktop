# FYNDYNE Admin — Desktop (Electron)

Wraps the existing `fyndyne-admin` production build in a native window — Windows (`.exe`) and macOS (`.dmg`). This folder is a **sibling** of `fyndyne-admin` (not nested inside it) — it reads `../fyndyne-admin`, builds it, and bundles the output. No changes to the web app itself — it's served locally and talks to the real backend API exactly as the browser version does.

## Prerequisites

- **Windows build**: a Windows machine with Node.js 18+. electron-builder must run on Windows to produce a `.exe`/NSIS installer — it cannot be cross-built from Mac/Linux.
- **macOS build**: a Mac with Node.js 18+ and Xcode Command Line Tools (`xcode-select --install`). electron-builder must run on macOS to produce a `.dmg` — it cannot be cross-built from Windows/Linux. Each platform's build has to run on that platform.
- Run everything from inside this `fyndyne-admin-desktop/` folder on whichever machine you're building on.
- App icons live in `build/` and are generated from the gold "F" emblem in `fyndyne-admin/public/images/f_logo.png`:
  - `build/icon.png` (1024x1024 master)
  - `build/icon.ico` (Windows, 16–256px multi-size)
  - `build/icon.icns` (macOS)

## First-time setup

```
cd fyndyne-admin-desktop
npm install
```

## Changing the UAT / production URLs

This folder keeps its own copies of the environment files — `.env.uat` and `.env.production` — as the single place to edit URLs for the desktop app: `VITE_API_BASE_URL`, `VITE_SOCKET_BRIDGE_URL`, `VITE_S3_BASE_URL`, `VITE_WEB_BASE_URL`, Firebase keys, etc.

Edit the values in `.env.uat` or `.env.production` directly, then build. You don't need to touch `../fyndyne-admin/.env.dev` or `.env.production` by hand — the build scripts sync these files over automatically via `sync-env.js` before every build:

- `npm run build:renderer` / `npm run dist:win` → syncs `.env.uat` → `../fyndyne-admin/.env.dev`, then builds
- `npm run build:renderer:prod` / `npm run dist:win:prod` → syncs `.env.production` → `../fyndyne-admin/.env.production`, then builds

Vite bakes these values into the JS bundle at build time (same as the web app), so there's no in-app runtime switch — each build/`.exe` is locked to whichever URLs were in the synced `.env` file at build time. To point at a different backend, edit the file here and rebuild.

`.env.uat` and `.env.production` contain real API tokens and Firebase keys, so they're gitignored — treat them the same as any other `.env` file (don't commit, don't share outside the team).

## Run in dev (opens an Electron window against a fresh UAT build of fyndyne-admin)

```
npm run build:renderer   # syncs .env.uat, builds ../fyndyne-admin, copies dist/ here
npm start                 # opens the Electron window
```

## Build the Windows installer / portable .exe

Run on Windows:

```
npm run dist:win          # UAT backend (.env.uat)
npm run dist:win:prod     # production backend (.env.production)
```

Output: the NSIS installer `FYNDYNE-Admin-Setup-<version>.exe` and the portable `FYNDYNE-Admin-Portable-<version>.exe`, both x64 (names from `nsis.artifactName` / `portable.artifactName` in `package.json`).

- UAT build (`dist:win`) → `release/uat/exe/v<version>/` (e.g. `release/uat/exe/v1.0.3/`, one folder per package.json version)
- Production build (`dist:win:prod`) → `release/production/exe/v<version>/` (the `*:prod` scripts override `directories.output`), so a production build never overwrites the UAT one.

The Setup `.exe` flow is customized in `build/installer.nsh` (electron-builder NSIS hooks) with the terms text in `build/installer-terms.txt`:

1. Welcome page: lists what will be installed, and says whether this is a new install or an update from the installed version (read from the Windows uninstall entry).
2. Installation terms with an "I accept" checkbox.
3. Install mode / folder (electron-builder defaults).
4. Progress page with the details list open, showing each step as it runs (app closed check, previous version removal, copying files, registering, shortcuts). Offline orders and settings live in the user profile and survive updates.
5. Finish page with next steps (open, sign in, load the POS menu once online, select the printer).

Bump `version` in `package.json` for every build you hand out — the welcome/finish pages and Windows "Installed apps" show it, and that is how an install is shown as an update.

## Updating installed apps (one click)

Every change ships as a new exe. The app updates itself: **Settings → Device & Printer Setup → App & Updates** shows one **Update** button when a newer version exists. Clicking it downloads the newest installer from S3, checks its checksum, runs it silently (the old version is removed and the new one installed in the same place), and the app opens again on its own. Offline orders stay on the PC and sync afterwards.

1. Bump `version` in `package.json` and run `npm run dist:win:prod` (UAT: `npm run dist:win`).
2. In the admin app (super admin → **Desktop Releases**, "App installers (exe)") upload `FYNDYNE-Admin-Setup-<version>.exe`. The backend stores it under `v<version>/` in the S3 folder set by `DESKTOP_RELEASES_PATH` and rewrites `manifest.json` (`exe` = newest installer).
3. Installed apps read `manifest.json` from `DESKTOP_UPDATE_URL` (`.env.uat` / `.env.production`; empty = updates off) at start and every 6 hours.

Only the installed (Setup) build can update itself. The Portable exe and a dev run show no Update button. Exes built before this change have no update button: install the new one by hand once. The old screens-only updates (`publish:renderer`, `renderer-updater.js`) are no longer used by the app.

## Release log (every version, permanently)

Every release is saved in its own version folder inside the project, plus one row in `RELEASES.md`:

```
releases/<env>/screens/v1.0.3/   renderer-<build>.zip, release.json
releases/<env>/exe/1.0.2/        FYNDYNE-Admin-Setup-1.0.2.exe, release.json
RELEASES.md                      date, env, type, version, build, needed exe, notes, folder (newest first)
```

`release.json` holds the version, build stamp, notes, the exe version a screens update needs, and each file's size and sha256. `npm run publish:renderer[:prod]` saves a screens release; `npm run dist:win[:prod]` saves an exe build at the end. Running the same version again (a rebuild) replaces that version's folder and row. Unlike `release/` (build output, git-ignored), `releases/` is meant to be committed: the `.zip` and `.exe` files are git-ignored so the history stays small, but `release.json` and `RELEASES.md` are tracked. The app's own "Previous versions" list only holds the latest 20 releases; `RELEASES.md` is the full record. Put the project under git and tag each release (`desktop-v1.0.3`) so the exact code of any version can be rebuilt.

## Build the macOS app (.dmg)

Run on a Mac:

```
npm install                # node_modules must be installed fresh on the Mac — don't copy over the Windows node_modules
npm run dist:mac           # UAT backend (.env.uat)
npm run dist:mac:prod      # production backend (.env.production)
```

Output lands in `release/` — a `.dmg` installer and a `.zip`, both for Intel (x64) and Apple Silicon (arm64).

The build is unsigned/unnotarized by default (`hardenedRuntime`/`gatekeeperAssess` are set so it still opens, but Gatekeeper will warn on first launch). To open it: right-click the app in Finder → **Open** → confirm in the dialog (only needed once). Same story as Windows SmartScreen — proper Apple code signing + notarization (needs a paid Apple Developer account) removes the warning for end users; worth doing before handing this to non-technical staff.

## Notes

- The app is served from an embedded local HTTP server (`http://127.0.0.1:47821`) inside the Electron process, not loaded as a raw file — this is required for React Router (`BrowserRouter`) and the Firebase messaging service worker in `fyndyne-admin` to work correctly. See `main.js`.
- External links (maps, payment pages, etc.) open in the OS default browser, not inside the app window.
- Native APIs exposed to the web app (only pages served from `127.0.0.1:47821` may call them):
  - `window.fyndyneOffline.call(name, args)` runs one of the named operations in `offline-store.js` on a local SQLite database (`better-sqlite3`, file `fyndyne-offline.db` in the app's userData folder).
  - `window.fyndyneDesktop.printText({ jobId, printerName, text, paperSize, paper, columns })` (Windows, from 1.0.6) prints KOTs and bills exactly like the website: `receipt-printer.js` uses the printer service's own files, copied from `../fyndyne-printer` into `resources/printer` at build time (that folder must be next to this one when building).
  - `window.fyndyneDesktop.printHtml(html, { deviceName, paperWidthMm })` prints with no dialog (`silent-print.js`; Linux / macOS, and the fallback on Windows) and `listPrinters()` lists the installed printers. Used for the KOT of offline orders.
  - `window.fyndyneDesktop.printerCapabilities(name)`, `listBluetooth()`, `printBluetooth(job)` (`printer-host.js` + `printer-host.ps1`, shipped via `extraResources`): driver paper sizes and Bluetooth printers paired with this PC, so Setup > Printers works with only this app installed (no `fyndyne-printer` service, no internet). The same file shows a native chooser for the web app's USB / Bluetooth LE printers (`select-usb-device` / `select-bluetooth-device`). A PC set up with a USB/Bluetooth printer prints receipts as raw ESC/POS (`desktopUsesWindowsPrinter()` in the admin app); otherwise through its Windows queue. KOT tickets still use the Windows queue only.
- **Offline mode (TAKEAWAY only):** when the backend's `/app/health` stops answering, the POS (`fyndyne-admin/src/routes/POSNew.tsx`) switches to takeaway-only, reads the menu from the local copy, saves each order on the PC with a temporary number (`OFF-<terminal>-<yymmdd>-<seq>`, shown in a toast — no receipt popup) and prints its KOT straight to the printer chosen in the badge dialog (default: Windows default printer). `fyndyne-admin/src/offline/syncEngine.ts` sends them to `POST /v1/api/restaurant/orders/offline-sync` when the connection is back (idempotent on the order uuid). The top-bar badge shows the state and lets staff retry orders the server refused. Menu photos are downloaded by the main process into the same DB (`cache_images`) and shown from there when the URL can not load. The menu must have been loaded online at least once on the PC. Full flow: `../docs/OFFLINE_POS_FLOW.md`.
- Only one copy of the app can run at a time (single-instance lock); opening it again focuses the existing window.
- `better-sqlite3` is a native module, rebuilt for Electron by `npm install` (`electron-builder install-app-deps`). If that fails, install Visual Studio Build Tools (C++) and Python 3.
- Because `VITE_*` env vars are baked into the JS bundle at build time, the `*:prod` scripts vs. the plain ones produce genuinely different builds (UAT vs. production backend) — there's no runtime env switch inside the packaged app, on either platform.
- `node_modules` is platform-specific (native binaries for Electron/electron-builder differ per OS) — never copy `node_modules` between the Windows and Mac machines; run `npm install` fresh on each.

## Printers on Windows, Ubuntu/Linux and macOS

`printer-host.js` is the built-in printer service of the app. Windows uses `printer-host.ps1`; Linux and macOS use `printer-host-posix.js`:

| Feature | Windows | Ubuntu / Linux | macOS |
| --- | --- | --- | --- |
| Printer list, silent print | Electron (spooler) | Electron (CUPS) | Electron (CUPS) |
| Driver paper sizes | `PrinterSettings` | `lpoptions -p NAME -l` (CUPS) | same as Linux |
| Paired Bluetooth printers | PnP + COM port | `bluetoothctl` + Python RFCOMM socket | `system_profiler` + `/dev/cu.*` |
| USB / BLE pickers | WebUSB / Web Bluetooth | same | same |

Build on Ubuntu: `npm install && npm run dist:linux` (AppImage + .deb; must run on Linux). Needs `cups-client` (installed by the .deb), `bluez` and `python3` for Bluetooth. USB printers on Linux need a udev rule giving the user access to the device (or membership of `lp`/`plugdev`). Tests: `npm run test:printer`.
