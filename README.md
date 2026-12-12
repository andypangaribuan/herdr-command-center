# herdr-command-center

A set of mods for the [Herdr](https://herdr.dev) desktop app, built on top of
[Command Center](https://github.com/digitaltracer/herdr-plugins). It turns Herdr into a flat, quiet workspace for
running terminals and coding agents across many servers: a kanban board, a file editor, quick open, search in
files, a server health page, open ports with SSH port forwarding, and alerts when an agent needs you.

Needs macOS, the Herdr app, and Node. Remote servers are the machines you added to Herdr (reached over `ssh` with
the same name). Some server info needs passwordless `sudo` there; without it you just see less.

## Install with a coding agent

Copy this prompt into Claude Code (or another coding agent that can run shell commands) on your Mac:

```text
Install herdr-command-center into my Herdr desktop app (config in ~/.config/herdr-app). Steps:

1. Check that ~/.config/herdr-app exists. If it doesn't, stop and tell me to install and open Herdr
   (https://herdr.dev) once first.
2. If ~/.config/herdr-app/mods/cc-status does not exist, install Command Center first:
   clone https://github.com/digitaltracer/herdr-plugins into a temporary folder and run `node install.mjs`
   there (without --hooks). Read its README first and tell me what it installs.
3. Clone https://github.com/andypangaribuan/herdr-command-center into a temporary folder.
4. In that folder run `node install.mjs --dry-run`, show me what it will change, then run `node install.mjs`.
   It backs up everything it replaces into ~/.config/herdr-app/backup-hcc-<time>/.
5. Report the result of each mod check. If one failed, show me the error and do not try to fix the mods.
6. Tell me to switch Herdr to the layout with ⌘⇧L until "Command Center" shows.
```

## Install by hand

```sh
# 1. Command Center (skip if already installed)
git clone https://github.com/digitaltracer/herdr-plugins
cd herdr-plugins && node install.mjs && cd ..

# 2. This
git clone https://github.com/andypangaribuan/herdr-command-center
cd herdr-command-center
node install.mjs --dry-run   # see what it changes
node install.mjs
```

Then press ⌘⇧L in Herdr until the Command Center layout shows. To update, `git pull` and run `node install.mjs`
again: Herdr reloads the mods in place.

## What the installer changes

- Copies the mods in `mods/` into `~/.config/herdr-app/mods/` (replacing folders with the same name).
- Replaces `~/.config/herdr-app/layouts/command-center.json` (Command Center's own layout) with the one here.
- Sets the shortcuts below in `keys.json`, and removes Command Center's ⌘⌥I / ⌘⌥L / ⌘⌥T (their panels aren't in
  this layout). Other keys are left alone.
- Turns off Command Center's GitHub and Linear background checks in `command-center.json` (they feed the Inbox and
  Linear panels, which this layout drops).
- Backs up everything it replaces to `~/.config/herdr-app/backup-hcc-<time>/`. To undo, copy those files back.

## Features

| | What it does |
|---|---|
| **Top bar** (`work-tabs`) | Terminals · Board · Servers toggle, a sidebar **Mode** button (simple sidebar: only spaces) and a **Files** button. The tab chip hides when a space has one tab. Dock badge with the number of agents that need you, and a macOS notification when an agent is blocked or done while Herdr is in the background. |
| **Board** (`task-board`) | A simple kanban board per machine, stored as Markdown files in `/files/.task-board` or `~/.task-board`. |
| **Files** (`files-edit`, `files-menu`) | Herdr's file tree with a Read / Write toggle (⌘E), save in place (⌘S) on local and remote machines, drafts for unsaved edits, language picker, upload and download, right-click menu (Download, Rename, Delete, New file, New directory), and expand / shrink. |
| **Quick open** (`find-files`) | ⌘P: fuzzy find a file in the current space's folder (`git ls-files`, else `find`), opens it in Files. |
| **Search in files** (`find-files`) | ⌘⇧F: search file contents (`rg`, else `grep`), opens the file at the matching line. |
| **Servers page** (`server-health`) | A card per machine: CPU and load, memory and swap, every disk, network, uptime, OS, containers, processes, and warnings (reboot needed, failed services, stopped or unhealthy containers, disk full). Last-hour CPU and memory graphs on each card. Click a card for details: CPU, memory and network graphs with the hour's peak, top processes, disks with "Biggest folders", and containers with their published ports. Text can be selected and copied. |
| **Containers** (Servers page) | Per container: **Logs** (`docker logs -f` in a new terminal tab on that server), **Shell** (`docker exec -it … bash/sh` in a new tab), **Restart**, **Stop** and **Start**. Restart and Stop ask "Sure?" first (click again within 5 s). |
| **Reboot helper** (Servers page) | When a server needs a reboot: why (the new kernel against the running one, updated packages), how long it's been waiting, and what it interrupts. **Reboot…** asks for a second click, reboots the server (needs root or passwordless `sudo`), and waits until it answers again, with a toast when it's back. |
| **Port forwarding** (Servers page, `ports`) | Every SSH forward in one place, both ways: **Server → this Mac** (`ssh -L`) and **This Mac → server** (`ssh -R`). Add one for any machine, open it in the browser, or stop it. **☆ Save** a forward to keep it: saved forwards reopen when Herdr starts and reconnect after the Mac sleeps or the connection drops; **Stop** pauses a saved one (Start resumes it). |
| **Open ports** (`ports`) | ⌘⌥P: every listening port on the current machine, explained (Docker container and inside port, systemd service, program, pid, user, uptime, who can reach it). Search, Forward, Open, Copy, and a row to forward any port by hand. |
| **Space switcher** (`space-switch`) | Ctrl+Tab: a list of spaces with a search box (regex), showing which ones need you, are working, or are done. |
| **Look** (`layouts/command-center.json`, `chrome-lite`, `pane-lite`, `spaces-lite`) | A flat, near-black theme with thin dividers. The sidebar button hides the whole sidebar. |

The palette (⌘⇧P) also lists all of these.

## Shortcuts

| Key | Action |
|---|---|
| ⌘P | Quick open a file |
| ⌘⇧F | Search in files |
| ⌘⌥P | Open ports |
| ⌘⌥S | Servers page (again: back to terminals) |
| ⌘⌥1 / ⌘⌥2 | Terminals / Board |
| ⌘⌥F | Files panel |
| ⌘⌥M | Sidebar mode (full / simple) |
| Ctrl+Tab / Ctrl+⇧Tab | Space switcher |
| ⌘K (in a terminal) | Clear the screen (sends Ctrl+L) |

## How port forwards work

Forwards are plain `ssh -f -N` processes on your Mac, marked with `-o ServerAliveCountMax=7` so these mods can
find them (`pgrep`) and stop only their own. They keep running after you close Herdr, and stop if the Mac sleeps or
loses the network for long enough. Saved (★) ones are started again by the Servers page: within about 10 seconds of
dropping, and right after the Mac wakes. A forward from the Mac to a server listens on the server's `localhost` only.
A forward that stops without a Stop button and isn't saved shows a red line and a toast.

## Notes

- `chrome-lite`, `pane-lite`, `spaces-lite` and `files-edit` are modified copies of Herdr's own `workspace-chrome`,
  `pane`, `spaces` and `files` mods (version 0.1.21), so they won't pick up Herdr's later changes to those mods.
- Re-running Command Center's own installer overwrites `layouts/command-center.json`; run this installer again
  afterwards.
- `mods/ports/forward.js` and `mods/server-health/forward.js` are the same file (a mod can't import from another
  mod's folder). Keep them identical.

## License

MIT, see [LICENSE](LICENSE). Includes modified parts of Herdr (Apache 2.0) and Command Center (MIT); see
[NOTICE.md](NOTICE.md).
