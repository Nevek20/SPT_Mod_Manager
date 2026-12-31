# SPT Mod Manager

[![Latest release](https://img.shields.io/github/v/release/Nevek20/SPT_Mod_Manager?label=release)](https://github.com/Nevek20/SPT_Mod_Manager/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/Nevek20/SPT_Mod_Manager/total?label=GitHub%20downloads)](https://github.com/Nevek20/SPT_Mod_Manager/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

🇧🇷 Leia em Português: [README_pt-BR.md](README_pt-BR.md)

A mod manager in the spirit of **Vortex** and **Mod Organizer 2**, built specifically for **SPT**.

Install, update, enable, disable and remove mods without digging through folders. Browse the mod catalogue and install in one click, with dependencies pulled in automatically. Mods you already installed by hand keep working and show up in the list like any other.

> ⚠️ Personal project, not affiliated with the SPT team or Battlestate Games. Tarkov and Escape from Tarkov are trademarks of their respective owners.

![Main window](docs/screenshot.png)

---

## Download

**[Get the latest installer from Releases](https://github.com/Nevek20/SPT_Mod_Manager/releases/latest)** (`SPT-Mod-Manager-x.x.x-win-x64.exe`), or from the [mod page on sp-mod.com](https://sp-mod.com/mod/2851/spt-mod-manager).

1. Run the installer.
2. Windows SmartScreen may warn about an unrecognized app, because the installer isn't code-signed. Click **More info → Run anyway**.
3. Open the app and point it at your SPT folder. It finds the instance on its own, including setups where the client and the server live in different folders.

The app can also check for new versions of itself, so you don't have to come back here.

**Linux:** grab `SPT-Mod-Manager-x.x.x-linux-x86_64.AppImage` (make it executable and run it) or the `.tar.gz` from the same release. The app works with the native Linux build of SPT (`SPT.Server.Linux` / `SPT.Launcher.Linux`, the server opens in a terminal) and with SPT running entirely through Proton/Wine (point it at the folder inside the prefix; `.exe` files are started with `wine`).

**Requirements:** Windows 10 or 11 (x64) or Linux (x64), and an existing SPT install, up to SPT 5.0. macOS isn't supported.

---

## Features

### Browse and install
- Search the catalogue from inside the app, by name or category, sorted by downloads, recently updated, recently added or name.
- Filter to mods compatible with your SPT version, and pick which version of a mod to install.
- One click downloads and installs. Big downloads stream straight to disk, with progress, percentage and speed in the download queue.
- Install your own `.zip`, `.7z` or `.rar` files with the file picker or by dragging them onto the window.
- Archives with odd layouts (extra wrapper folders, loose files next to `user/`) are handled. If the app can't tell what an archive is, it shows you its contents and asks, instead of guessing.

![Browse tab](docs/screenshot2.png)

### Dependencies
- Before installing, the app asks the source which mods this one needs and compares that with what you have.
- Missing or outdated dependencies are listed with their size, and **Install all** gets them first, then the mod.
- Search results show a badge on mods that need something you don't have.
- Mods that are made of several parts (server + client) are treated as one package: enabling, disabling or removing one part takes the others along.

### Updates
- **Check for updates** compares every installed mod against the source, with a status chip on each row: update available, blocked, incompatible with your SPT version.
- Mods built for another SPT version are marked with what they actually cause, and listed in a warning at the top: one server mod like that keeps the SPT server from loading any server mod, and a client mod either stops the game from opening ("Outdated Mods", since SPT 4.1.3) or is skipped without a word (SPT 4 client mods on SPT 5, and the other way round).
- **Update all** installs everything in dependency order. When mod A needs the new version of mod B, B goes first.
- Updating keeps what you had: a disabled mod stays disabled, and if the new version renamed its folder, the old one is removed instead of left behind to load twice.
- **Link to mod page** (in a mod's ⋮ menu) tells the app which catalogue mod a folder is, for mods it can't find by name. You can also type the installed version, for mods that don't declare one, so the update check can compare it.

### Addons
- The Browse window has an **Addons** tab next to Mods, laid out like the Mods tab: search every addon on sp-mod.com (presets, extra maps, translations) or only the ones for your mods, hide the ones you have or the ones that don't fit, and pick the version in each card. Mods with addons get a **+N addons** chip on their row that opens that tab filtered to them. An addon whose mod isn't installed offers to open the mod's page instead.
- Each addon version says which versions of its mod it works with; the app picks the one that fits yours and warns when none does.
- Addons install inside their mod's folder (into the disabled folder if the mod is disabled) without touching the mod's own entry. Removing an addon puts back any mod file it had replaced.
- Addons that are just a loose file with no folder layout open their page, since the instructions there say where the file goes.

### Organize
- Enable and disable without deleting anything.
- The header buttons, search and filters stay at the top while you scroll a long list.
- A tree view groups multi-part mods under one row, with filters by type, status, origin and Fika compatibility, and sorting by name, type, status, origin or install date.
- **⟳** (or F5) re-reads the SPT folder, so mods added or removed by hand show up without restarting the app.
- Start the SPT server and launcher from the header.
- Rename how a mod shows up without touching any real file.
- Select several mods (Shift+Click for a range) and enable, disable or remove them at once.
- Open a mod's folder (either half, for server + client mods) or its page on the source.

### Mod profiles
- Keep several setups in the same SPT install (solo, Fika with friends, testing...), MO2-style. Each profile remembers which mods belong to it and which are active, plus your display names, custom categories and manual mod page links.
- The active profile saves itself: whatever you do in the app is part of it. Switching to another profile disables the mods that aren't in it (nothing is deleted) and offers to download the ones it has that aren't installed.
- Switching is blocked while the game or the SPT server is running, since their files are locked.
- Export a profile to a file and import it on another PC, a fresh install or a friend's game: it carries each mod's version and catalogue ID, so the exact versions are downloaded. Mod lists exported by older versions still import, as a new profile.

### Transfer between SPT installs
- **Import list from another SPT folder** brings the *active* mod profile from a second install into this one. You pick the source with the system folder dialog; the current instance is always the target. It is the list of that profile, not every mod folder sitting on disk.
- Same SPT line (`major.minor`, e.g. 3.11.4 → 3.11.5): packages are copied from the source disk. A folder that already exists is skipped, not overwritten.
- Different SPT line (e.g. 3.11 → 4.0): files are not copied. The catalogue is searched for a compatible release; otherwise the mod goes on the **Waiting** list for this profile.
- Waiting does not poll on its own. **Check now** looks up the catalogue; **Link to mod page** sets which catalogue page that row is; **Pick another port** lists other pages that share a maintainer and have a release for this SPT (reuploads / ports by another author).
- **Copy** is separate from the list: **configs** and **SPT saves** overwrite from the other folder (same SPT line only); **keybinds** merge `Control.ini` by action name and work across lines. Copying is blocked while the game or the SPT server is running. Switching profiles is blocked while transfer installs are still downloading.

### Safety
- SPT's own files (like `spt-core.dll`, or the `sptushonka` folder on SPT 5) are never listed or touched as if they were mods, and a mod that ships its own copy can't overwrite yours.
- Archive entries are checked before extraction, so nothing can write outside the SPT folder.
- Every install is verified file by file before reporting success.
- Conflict check: flags duplicate DLLs across client mods and server mods declaring the same name.
- Disabling or removing a mod that others need (a library like WTT-ContentBackport) asks first and names who needs it.

### Check installation
- A quick check runs every time the app opens and lights a small chip in the summary bar only when something is actually wrong.
- **Check installation** runs the full check: server mods in a folder SPT doesn't read, mods packed one folder too deep, client mods in the server folder (and the other way round), the same mod active and disabled at once, the same mod ID installed twice with different versions, SPT client and server on different versions, client mods built for another SPT version (the same check the game does when it opens), prepatcher folders left empty by a removed mod (they stop the SPT server from starting), and leftovers from interrupted installs.
- Problems the app can solve have a **Fix** button (or **Fix all**). Nothing is changed until you click it, and nothing is deleted: whatever gets moved aside goes to a quarantine folder (`user/spt-mod-manager/quarantine/`) and can be restored from the same panel.

### Languages
English, Português, 中文, Русский, Français, 日本語 and Deutsch, picked from your system language on first launch.

### Appearance
- Themes: System, Dark, Light, Sand, Black (OLED), Olive and High contrast.
- Pick your own accent color for buttons and headings. If it would be hard to read on the theme, the app darkens or lightens it by itself.
- Colorblind mode, separate from the theme: swaps the green and red of statuses for blue and orange, which the common kinds of color blindness can tell apart.

---

## Found a bug?

When something fails, the error has a **Details** button. It opens a box with:

- **Copy error**: the error plus the app version, SPT version and Windows version, which is exactly what's needed to look into it. Your Windows username is removed from any path.
- **Open a GitHub issue**: opens a new issue with all of that already filled in.

If downloads fail with a network error, **Settings → Test connection** tries every host the app downloads from (sp-mod.com and GitHub) and shows the real error for each one (DNS, connection reset, certificate, timeout), with what usually causes it. **Copy result** puts it in a format ready to paste in a report.

You can also post it in the comments on the [sp-mod.com page](https://sp-mod.com/mod/2851/spt-mod-manager).

---

## How it works

### Where mods live
| What | Where |
|---|---|
| Active server mods | `<SPT>/user/mods/` |
| Disabled server mods | `<SPT>/user/mods.disabled/` |
| Active client mods | `<SPT>/BepInEx/plugins/` |
| Disabled client mods | `<SPT>/BepInEx/plugins.disabled/` |

### Mod sources
The catalogue comes from [sp-mod.com](https://sp-mod.com). The app is read-only toward it and needs no account or API key. Forge Alt was a second option until 0.8.x; it went offline, so it was removed, and mods installed through it stay linked to sp-mod.com (both used the same mod IDs).

### Recognizing installed mods
SPT 4.x and 5.x mods declare an ID (`com.author.mod`), a version and their dependencies inside their DLL, and the app reads them from there. That ID is what links a mod on disk to the catalogue, and most mods are resolved in a single batched request. Mods without one fall back to name matching, and every hit is double-checked, because a wrong match is worse than none. Once found, the catalogue ID is cached, so later checks take seconds.

For mods installed through the app, the version the source reported at install time wins over the one in the DLL: some authors forget to bump the number inside the DLL, which would otherwise show an update forever.

### Load order
SPT 4.x and 5.x mods handle their own load order, so the app doesn't rename folders or force any order. Older folders with a numeric prefix (`01_modname`) are still read and sorted correctly.

### Files the app keeps in your SPT folder
All of them live in `<SPT server folder>/user/spt-mod-manager/` (on SPT 4.1 and later, that's `SPT_Runtime/user/spt-mod-manager/`), so the root of your SPT folder stays clean. Versions up to 0.7.0 kept them in the root as `.spt-mod-manager-*.json`; they're moved automatically the first time 0.7.1 opens the instance.
- `registry.json`: which mods the app installed, and what the source said about them
- `aliases.json`: your custom display names
- `manifest.json`: loose files a mod brought along outside its own folder, so they're removed with it
- `forge-match.json`: cached catalogue IDs for faster update checks, plus your manual links
- `categories.json`: your custom categories and the cached catalogue categories
- `profiles.json`: your mod profiles
- `pending-transfer.json`: the waiting queue from a transfer, per mod profile
- `addons.json` and `addon-backups/`: installed addons, their files, and the mod files they replaced
- `quarantine/`: whatever **Check installation** moved aside, until you restore or delete it

---

## Known limitations

- **Conflict detection is file-level.** It catches duplicate DLLs and duplicate server mod names, but can't tell whether two mods change the same thing in-game.
- **Two mods can pin different versions of the same library.** Only one copy fits on disk, so the last one installed wins. The dependency dialog shows which other mods use a library before you update it.
- **Reinstall asks for the file again.** Keeping every archive would double the disk space of your mods (a 3 GB mod would take 6 GB).
- **Mods that aren't on the catalogue** can be installed and managed, but can't be checked for updates.
- **Transfer does not copy packages across SPT lines.** A 3.11 mod on a 4.0 install is a catalogue download or a waiting row, not a file copy.
- **Waiting is not checked on launch.** You press **Check now** when you want another look.
- **No macOS build.** Windows and Linux only.
- **Linux is newer and less tested** than Windows. If something misbehaves there, the error report includes the system, so please send it.

---

## Development

Requires [Node.js](https://nodejs.org/) 18 or later.

```bash
git clone https://github.com/Nevek20/SPT_Mod_Manager.git
cd SPT_Mod_Manager
npm install
npm run electron:dev     # build and open the app
npm test                 # run the test suite
npm run electron:build   # build for the current OS into release/ (installer on Windows)
npm run electron:build:linux   # AppImage + tar.gz (needs Linux or macOS; releases get them from .github/workflows/linux-build.yml)
```

`npm run dev` opens only the UI in a browser, which is handy for CSS work, but nothing that needs the backend will work there.

### Project structure
```
electron/
  main.ts          window, IPC handlers, settings
  preload.ts       exposes window.modManagerAPI to the UI
  modManager.ts    everything that touches disk or the network
  sources.ts       mod sources (sp-mod.com)
  http.ts          network requests (Chromium network stack, with Node fallback)
  launch.ts        starts the SPT server and launcher (cmd start on Windows, terminal/wine on Linux)
  health.ts        installation check, fixes and quarantine
  addons.ts        addon install/removal inside the parent mod's folder
  connection.ts    the "Test connection" diagnostics
  profiles.ts      mod profiles (switch, export, import)
  transfer.ts      transfer the active mod list between SPT installs
  modStem.ts       name stem and port matching for waiting items
  peVersion.ts     reads the SPT version from SPT.Server.exe
  dotnet.ts        reads a mod's ID, version, dependencies and SPT version out of its DLL
src/
  App.tsx          the UI
  modTree.ts       groups mod parts into the tree view
  dependents.ts    who still needs a mod you're about to disable or remove
  theme.ts         themes, accent color and colorblind mode
  i18n.ts          the 7 dictionaries
  reportError.ts   builds the error report
tests/             one file per area (npm test runs all of them)
scripts/           one-off investigation scripts
```

### Tests
Each file in `tests/` covers one area and most of them work on real temporary folders. The small mod DLLs in `tests/fixtures/` are compiled from the `.cs` files next to them (`gera.sh`). `npm version` runs the whole suite first and refuses to bump if anything fails.

---

## Contributing

Issues and PRs are welcome. For anything big, open an issue first so we can agree on the approach.

**Translations are especially welcome.** Copy an existing dictionary in `src/i18n.ts`, add the code to the `Lang` type and to `LANG_LABELS`, and run:

```bash
npx tsx tests/checkTranslations.ts
```

It compares every key against English and catches what a manual review usually misses, like a placeholder such as `{name}` renamed or dropped, which would make the app show the literal `{name}` instead of the mod's name.

---

## Credits

The Chinese, Russian, French, Japanese and German translations were contributed by **[GΛVRIEL](https://github.com/GAVRIEL-911)**, who built a multilingual edition of the Manager on his own and offered it back to the project. Portuguese and English are maintained here.

Thanks to everyone who reports bugs and suggests features in the comments. Most of what's in this README exists because someone asked for it.

## License

[MIT](LICENSE)

`.rar` extraction uses [node-unrar-js](https://github.com/YuJianrong/node-unrar.js), a WASM build of the official UnRAR source, which has its own license (not MIT). See the package's `LICENSE.md`.