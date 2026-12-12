#!/usr/bin/env node
// Installs herdr-command-center into the Herdr desktop app (~/.config/herdr-app).
//
//   node install.mjs              copy the mods and the layout, merge the keys, check each mod
//   node install.mjs --dry-run    only print what it would do
//
// Needs Command Center (https://github.com/digitaltracer/herdr-plugins) installed first: the layout uses its
// cc-status and cc-usage mods. Everything this replaces is copied to ~/.config/herdr-app/backup-hcc-<time>/ first.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = path.join(os.homedir(), ".config", "herdr-app");
const DRY = process.argv.includes("--dry-run");
const MODS = fs.readdirSync(path.join(HERE, "mods")).filter((m) => fs.statSync(path.join(HERE, "mods", m)).isDirectory());

// Keys this setup uses. Command Center's Inbox / Linear / Tasks keys go away with their panels.
const KEYS = {
  global: {
    "ctrl-tab": "work-tabs.spaces",
    "ctrl-shift-tab": "work-tabs.spaces-back",
    "cmd-p": "work-tabs.find",
    "cmd-shift-f": "work-tabs.search",
    "cmd-alt-1": "work-tabs.terminals",
    "cmd-alt-2": "work-tabs.board",
    "cmd-alt-f": "work-tabs.files",
    "cmd-alt-m": "work-tabs.mode",
    "cmd-alt-p": "work-tabs.ports",
    "cmd-alt-s": "work-tabs.servers",
  },
  terminal: { "cmd-k": "send:\f" },
  "mod:space-switch": { "ctrl-tab": "space-switch.next", "ctrl-shift-tab": "space-switch.prev" },
};
const DROP_GLOBAL = ["cmd-alt-i", "cmd-alt-l", "cmd-alt-t"];

const log = (s) => console.log(s);
const fail = (s) => { console.error(`\n✗ ${s}`); process.exit(1); };

if (!fs.existsSync(HOME)) fail(`${HOME} not found. Install and open the Herdr app once first (https://herdr.dev).`);
if (!fs.existsSync(path.join(HOME, "mods", "cc-status")) || !fs.existsSync(path.join(HOME, "mods", "cc-usage")))
  fail("Command Center isn't installed. First run:\n  git clone https://github.com/digitaltracer/herdr-plugins\n  cd herdr-plugins && node install.mjs\nthen run this installer again.");

const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
const BACKUP = path.join(HOME, `backup-hcc-${stamp}`);
const backup = (rel) => {
  const from = path.join(HOME, rel);
  if (!fs.existsSync(from)) return;
  const to = path.join(BACKUP, rel);
  if (!DRY) { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.cpSync(from, to, { recursive: true }); }
};

// 1. Mods. Herdr's own typing helpers (gpui-kit.d.ts, jsconfig.json) in an existing folder are kept.
for (const m of MODS) {
  const dest = path.join(HOME, "mods", m);
  backup(path.join("mods", m));
  log(`${fs.existsSync(dest) ? "update" : "add   "} mods/${m}`);
  if (DRY) continue;
  const keep = {};
  for (const f of ["gpui-kit.d.ts", "jsconfig.json"]) if (fs.existsSync(path.join(dest, f))) keep[f] = fs.readFileSync(path.join(dest, f));
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(path.join(HERE, "mods", m), dest, { recursive: true });
  for (const [f, data] of Object.entries(keep)) fs.writeFileSync(path.join(dest, f), data);
}

// 2. Layout (replaces Command Center's own command-center layout).
for (const f of fs.readdirSync(path.join(HERE, "layouts"))) {
  backup(path.join("layouts", f));
  log(`write  layouts/${f}`);
  if (!DRY) { fs.mkdirSync(path.join(HOME, "layouts"), { recursive: true }); fs.copyFileSync(path.join(HERE, "layouts", f), path.join(HOME, "layouts", f)); }
}

// 3. keys.json: set ours, drop the removed panels' keys (only when they still point at Command Center's mods).
{
  const file = path.join(HOME, "keys.json");
  const keys = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  backup("keys.json");
  for (const [section, map] of Object.entries(KEYS)) {
    keys[section] = keys[section] ?? {};
    for (const [k, v] of Object.entries(map)) {
      if (keys[section][k] !== v) log(`key    ${section} ${k} → ${v}${keys[section][k] ? ` (was ${keys[section][k]})` : ""}`);
      keys[section][k] = v;
    }
  }
  for (const k of DROP_GLOBAL) if (/^cc-/.test(keys.global?.[k] ?? "")) { log(`key    global ${k} removed (was ${keys.global[k]})`); delete keys.global[k]; }
  if (!DRY) fs.writeFileSync(file, JSON.stringify(keys, null, 2) + "\n");
}

// 4. Command Center settings: the Inbox and Linear panels aren't in this layout, so stop their background checks.
{
  const file = path.join(HOME, "command-center.json");
  if (fs.existsSync(file)) {
    const cc = JSON.parse(fs.readFileSync(file, "utf8"));
    backup("command-center.json");
    let changed = false;
    for (const k of ["github", "linear"]) if (cc[k] && cc[k].enabled !== false) { cc[k].enabled = false; changed = true; log(`set    command-center.json ${k}.enabled = false`); }
    if (changed && !DRY) fs.writeFileSync(file, JSON.stringify(cc, null, 2) + "\n");
  }
}

// 5. Check each mod with Herdr, when its CLI is on PATH.
if (!DRY) {
  let bad = 0;
  for (const m of MODS) {
    try { execFileSync("herdr-app", ["check", path.join(HOME, "mods", m)], { stdio: "pipe" }); log(`check  ${m}: ok`); }
    catch (e) {
      if (e.code === "ENOENT") { log("check  skipped (herdr-app isn't on PATH)"); break; }
      bad++; log(`check  ${m}: FAILED\n${String(e.stderr ?? e.stdout ?? e.message).trim()}`);
    }
  }
  if (fs.existsSync(BACKUP)) log(`\nBackup of what was replaced: ${BACKUP}`);
  log(bad ? `\n${bad} mod(s) failed the check.` : "\nDone. In Herdr, press ⌘⇧L until the Command Center layout shows.");
} else log("\n(dry run: nothing changed)");
