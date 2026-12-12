// A lazy file browser for the focused pane's folder. Files open read-only; the Write toggle makes them editable,
// ⌘S saves (here or on the space's machine). The language is picked from the extension, a known file name or the
// shebang, and can be changed per file (remembered).
// Cloned from Herdr's `files` (0.1.21).
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, InputState, Input } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, window, props, layout, run, shared, setShared, pickFiles, home, openOverlay } from "herdr";
import * as transfer from "./transfer.js";

// Expand: hide the layout's "center" (terminals / board) so the panel takes the space; Shrink puts the width back.
function node(root, id) {
  if (root?.id === id) return root;
  for (const child of root?.children ?? []) { const f = node(child, id); if (f) return f; }
  return null;
}
const isExpanded = () => node(layout(), "center")?.hidden === true;
function expandPanel() {
  const px = node(layout(), "panel")?.size?.px;
  if (px) setShared("files.restorePx", px);
  run("layout.hide", { id: "center" });
  run("layout.resize", { id: "panel", weight: 1 });
}
function shrinkPanel() {
  run("layout.show", { id: "center" });
  run("layout.resize", { id: "panel", px: shared("files.restorePx") ?? 392 });
}

// The panels share data in one VM, but their host tasks belong to separate copies.
const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    return scan;
  }
  return null;
}

function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const key = () => JSON.stringify(location());
const under = (root, path) => `${root.endsWith("/") ? root : root + "/"}${path}`;
// Languages the built-in editor highlights (checked in this version), as the picker shows them.
const LANGUAGES = [
  ["text", "Plain text"], ["bash", "Shell"], ["rust", "Rust"], ["go", "Go"], ["python", "Python"], ["js", "JavaScript / TS"],
  ["json", "JSON"], ["yaml", "YAML / TOML"], ["markdown", "Markdown"], ["html", "HTML"], ["css", "CSS"], ["sql", "SQL"],
  ["c", "C"], ["cpp", "C++"], ["java", "Java / Kotlin"], ["ruby", "Ruby"], ["php", "PHP"], ["elixir", "Elixir"], ["lua", "Lua"],
  ["scala", "Scala"], ["xml", "XML"], ["make", "Makefile"],
];
const LANG_NAME = Object.fromEntries(LANGUAGES);
const BY_EXT = {
  rs: "rust", go: "go", sh: "bash", bash: "bash", zsh: "bash", ksh: "bash", env: "bash", envrc: "bash", py: "python", pyi: "python",
  js: "js", mjs: "js", cjs: "js", jsx: "js", ts: "js", tsx: "js", mts: "js", cts: "js", json: "json", jsonc: "json",
  yml: "yaml", yaml: "yaml", toml: "yaml", md: "markdown", markdown: "markdown", html: "html", htm: "html", vue: "html", svelte: "html",
  css: "css", scss: "css", sql: "sql", c: "c", h: "c", cpp: "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", java: "java",
  kt: "java", kts: "java", rb: "ruby", php: "php", ex: "elixir", exs: "elixir", lua: "lua", scala: "scala", sc: "scala",
  xml: "xml", svg: "xml", plist: "xml", mk: "make", txt: "text", log: "text",
};
const BY_NAME = {
  makefile: "make", gnumakefile: "make", dockerfile: "bash", ".bashrc": "bash", ".zshrc": "bash", ".profile": "bash",
  ".bash_profile": "bash", ".zprofile": "bash", ".envrc": "bash", gemfile: "ruby", rakefile: "ruby",
};
function detectLanguage(path, text) {
  const name = path.split("/").pop().toLowerCase();
  if (BY_NAME[name]) return BY_NAME[name];
  if (name === ".env" || name.startsWith(".env.")) return "bash";
  const ext = name.includes(".") ? name.split(".").pop() : "";
  if (ext && BY_EXT[ext]) return BY_EXT[ext];
  const first = text.slice(0, 200).split("\n")[0];
  if (first.startsWith("#!")) {
    if (/\b(bash|zsh|sh|ksh|dash)\b/.test(first)) return "bash";
    if (/python/.test(first)) return "python";
    if (/\b(node|deno|bun)\b/.test(first)) return "js";
    if (/ruby/.test(first)) return "ruby";
    if (/php/.test(first)) return "php";
    if (/lua/.test(first)) return "lua";
  }
  return "text";
}
const MAX_EDIT = 400000;
const CHUNK = 60000; // bytes per exec argument: Linux allows 128 KiB per argument
// Writes in place, so the file keeps its permissions (an executable script stays executable).
const WRITE_PART = 'if [ "$3" = first ]; then printf %s "$2" > "$1"; else printf %s "$2" >> "$1"; fi';
const WRITE_DONE = 'cat "$1" > "$2" && rm -f "$1"';
const PER_FOLDER = 500, TOTAL = 5000;

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows" && !settings()?.wsl) return windowsDirectory();
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

export default class Files extends View {
  init(_props, cx) {
    this.mode = localStorage.getItem("mode") === "write" ? "write" : "read";
    try { this.langs = JSON.parse(localStorage.getItem("langs") ?? "{}"); } catch { this.langs = {}; }
    this.drafts = new Map();
    this.target = "";      // the folder uploads go to, relative to the root ("" = the root)
    this.hover = null;     // the row under the pointer, for its download button
    this.job = null;       // { verb, i, n, name } while a transfer runs
    this.ask = null;       // { items, dir, on, existing } when uploads would replace something
    this.note = null;      // { text, error, reveal } after a transfer
    this.menu = null;      // { key, rel, isDir, root } for the open right-click menu
    this.menuHandled = shared("files-edit.menu")?.at ?? 0;
    this.openHandled = shared("files-edit.open")?.at ?? 0;   // quick open / search (find-files) asks to show a file
    this.wantOpen = null;  // { root, on, rel, line } until this panel is on that folder
    this.jump = null;      // { rel, line } to select once the file loads
    this.edit = null;      // { kind: "rename" | "file" | "dir", rel, parent } while the name box is shown
    this.confirm = null;   // { rel, isDir } before a delete
    this.nameInput = InputState.new({ placeholder: "Name" });
    this.nameInput.on("submit", (_e, cx) => this.commitEdit(cx));
    this.nameInput.on("blur", (_e, cx) => { if (this.edit && !this.committing) { this.edit = null; cx.notify(); } });
    this.saved = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    this.refresh(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async cx => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? under(root, path) : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    const { cwd, on } = location(), next = key();
    const visiting = next !== this.context?.key;
    if (visiting) {
      if (this.context) {
        this.saved.set(this.context.key, { folders: this.folders, file: this.file });
        this.context.watch?.pending?.cancel();
      }
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on, dirtyAt: 0 }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.marks = {}; this.show(null); this.error = null; this.limited = false; this.target = ""; this.ask = null; this.edit = null; this.confirm = null;
      this.loading = false;
      if (saved?.file) this.show(saved.file, cx);
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading) return;
    if (context.catchUp && !context.dirtyAt) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: visiting || context.catchUp,
      allowInactive: visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        this.watch(cwd, context, cx);
        const dirtyAtListing = context.dirtyAt;
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          await this.loadFolder(path, context);
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        if (!this.current(context)) return;
        const marks = {};
        let covered = dirtyAtListing;
        if (top?.code === 0) {
          const root = top.stdout.trim();
          const scan = await repoStatus(root, on, request, cx, () => this.context === context);
          if (!scan || !this.current(context)) return;
          const { status, started, pollAt, watchAt } = scan;
          context.lastStatus = started;
          context.pollAt = pollAt;
          context.watchAt = watchAt;
          covered = Math.min(dirtyAtListing, started);
          if (request.urgent && request.after > started) context.catchUp = true;
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[under(root, entry.slice(3))] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        } else {
          context.watchAt = Date.now();
        }
        if (!this.current(context)) return;
        if (context.dirtyAt <= covered) context.dirtyAt = 0;
        this.marks = marks; this.error = null;
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  toggle(path, cx) {
    // Uploads go to the folder you opened last (or the parent of one you closed).
    if (this.folders.has(path)) { if (this.target === path || this.target.startsWith(path + "/")) this.target = path.includes("/") ? path.replace(/\/[^/]*$/, "") : ""; }
    else this.target = path;
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  // The open file's identity, for drafts and the remembered language.
  fileKey(path = this.file) { return path ? JSON.stringify([this.on ?? null, under(this.root, path)]) : null; }

  // Leaving a file with unsaved edits keeps them as a draft; opening it again brings them back.
  stash() {
    const d = this.doc;
    if (d && this.code) {
      const value = this.code.value();
      if (value !== d.original) this.drafts.set(d.key, { value, original: d.original });
      else this.drafts.delete(d.key);
    }
  }

  show(path, cx) {
    this.stash();
    this.code?.release(); this.code = null; this.doc = null; this.file = path; this.fileError = null; this.saveError = null; this.picking = false;
    if (!path || !cx) return;
    const context = this.context, root = this.root, on = this.on;
    // Recently opened files per folder, newest first, for quick open (find-files).
    const recentKey = JSON.stringify([on ?? null, root]), recent = { ...(shared("files.recent") ?? {}) };
    recent[recentKey] = [path, ...(recent[recentKey] ?? []).filter((p) => p !== path)].slice(0, 15);
    const keys = Object.keys(recent);
    if (keys.length > 40) delete recent[keys[0]];
    setShared("files.recent", recent);
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(under(root, path), { on });
        if (this.file !== path || !this.current(context)) return;
        if (text === null) { this.fileError = "This file is no longer available"; return; }
        if (text.includes("\0")) { this.fileError = "Binary file · no text preview"; return; }
        const key = this.fileKey(path), draft = this.drafts.get(key);
        const truncated = text.length > MAX_EDIT;
        this.doc = { key, path: under(root, path), on, original: text, truncated,
          lang: this.langs[key] ?? detectLanguage(path, text), hardTabs: /^\t/m.test(text) };
        // A draft from before stays only if the file hasn't changed on disk since.
        const value = draft && draft.original === text ? draft.value : truncated ? text.slice(0, MAX_EDIT) + "\n… (file truncated)" : text;
        if (draft && draft.original !== text) this.drafts.delete(key);
        this.makeEditor(value);
        if (this.jump?.rel === path && this.jump.line && this.code) {
          const lines = value.split("\n"), n = Math.min(this.jump.line, lines.length) - 1;
          let start = 0;
          for (let i = 0; i < n; i++) start += lines[i].length + 1;
          this.code.set_selected_range({ start, end: start + (lines[n]?.length ?? 0) });
          this.code.focus();
        }
        this.jump = null;
      } catch { if (this.file === path && this.current(context)) this.fileError = "Cannot preview this file (binary, too large, or unreadable)"; }
      finally { cx.notify(); }
    });
  }

  writable() { return this.mode === "write" && this.doc && !this.doc.truncated; }

  // Language and read/write are fixed when the editor is made, so changing either makes it again (text and cursor kept).
  makeEditor(value, selection) {
    const d = this.doc, t = theme(), font = settings();
    this.code?.release();
    const tabs = d.lang === "make" || d.lang === "go" || d.hardTabs;
    this.code = EditorState.new({ language: d.lang === "text" ? "text" : d.lang, readonly: !this.writable(), value,
      font_family: font.font_family, tab_size: ["python", "rust", "go", "java", "c", "cpp", "php", "make"].includes(d.lang) ? 4 : 2, hard_tabs: tabs,
      syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
    if (selection) { try { this.code.set_selected_range(selection); } catch { /* out of range */ } }
    this.code.on("change", (_e, cx) => cx.notify());
  }

  remake(focus) {
    if (!this.code || !this.doc) return;
    const value = this.code.value(), sel = this.code.selected_range();
    this.makeEditor(value, sel);
    if (focus) this.code.focus();
  }

  dirty() { return Boolean(this.code && this.doc && !this.doc.truncated && this.code.value() !== this.doc.original); }

  setMode(mode) {
    this.mode = mode;
    localStorage.setItem("mode", mode);
    this.remake(mode === "write");
  }

  setLanguage(lang) {
    const d = this.doc;
    if (!d) return;
    d.lang = lang;
    this.langs[d.key] = lang;
    localStorage.setItem("langs", JSON.stringify(this.langs));
    this.picking = false;
    this.remake(false);
  }

  // Saves only when the file on disk is still what was opened; otherwise says so (Reload, or Save again to overwrite).
  save(cx, force = false) {
    const d = this.doc, code = this.code;
    if (!d || !code || d.truncated || this.saving) return;
    const text = code.value();
    this.saving = true; this.saveError = null;
    cx.spawn(async cx => {
      try {
        const now = await readTextFile(d.path, { on: d.on }).catch(() => null);
        if (now !== null && now !== d.original && !force) { this.saveError = "conflict"; return; }
        if (now === null) throw new Error("the file is gone or unreadable");
        const tmp = `${d.path}.herdr-save-${Date.now().toString(36)}`;
        const parts = [];
        for (let i = 0; i < text.length; i += CHUNK) parts.push(text.slice(i, i + CHUNK));
        if (!parts.length) parts.push("");
        for (let i = 0; i < parts.length; i++) {
          const r = await exec("sh", ["-c", WRITE_PART, "save", tmp, parts[i], i === 0 ? "first" : "more"], { on: d.on, timeout: 30000 });
          if (r.code !== 0) throw new Error((r.stderr || "").trim().split("\n")[0] || "write failed");
        }
        const r = await exec("sh", ["-c", WRITE_DONE, "save", tmp, d.path], { on: d.on, timeout: 30000 });
        if (r.code !== 0) throw new Error((r.stderr || "").trim().split("\n")[0] || "write failed");
        d.original = text;
        this.drafts.delete(d.key);
        this.savedAt = Date.now();
      } catch (e) {
        this.saveError = String(e?.message ?? e).slice(0, 160);
      } finally {
        this.saving = false;
        cx.notify();
      }
    });
  }

  reload(cx) {
    if (!this.file) return;
    if (this.doc) this.drafts.delete(this.doc.key);
    this.doc = null; this.code?.release(); this.code = null;
    const path = this.file;
    this.file = null;
    this.show(path, cx);
  }

  // The name box for Rename, New file and New directory.
  nameBox(t, depth, icon) {
    return h_flex().id("files-name").h(28).flex_none().pl(8 + depth * 18).pr(8).gap(7).items_center()
      .on_key_down((e, cx) => { if (e.key === "escape") { cx.stop_propagation(); this.edit = null; cx.notify(); } })
      .child(div().w(12).flex_none())
      .child(svg(`mods/files-edit/${icon}.svg`).size(14).flex_none().text_color(t.muted))
      .child(Input.new(this.nameInput).flex_1().h(24).px(6).rounded(5).border_1().border_color(t.accent).bg(t.background).text_size(12.5));
  }

  rows(prefix, depth, out, t) {
    if (out.length >= TOTAL || depth > 40) return out;
    if (this.edit && this.edit.kind !== "rename" && this.edit.parent === prefix) out.push(this.nameBox(t, depth, this.edit.kind === "dir" ? "folder" : "file"));
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path), mark = this.marks[under(this.root, path)];
      const dropTo = entry.dir ? path : prefix;
      if (this.edit?.kind === "rename" && this.edit.rel === path) {
        out.push(this.nameBox(t, depth, entry.dir ? "folder" : "file"));
        if (entry.dir && open) this.rows(path, depth + 1, out, t);
        continue;
      }
      out.push(h_flex().id(`file-${path}`).h(28).flex_none().pl(8 + depth * 18).pr(8).gap(7).items_center().rounded(7).cursor_pointer().hover(s => s.bg(t.hover))
        .when(entry.dir && this.target === path && path !== "", el => el.bg(t.selected))
        .on_hover((hovered, cx) => { if (hovered) this.hover = path; else if (this.hover === path) this.hover = null; cx.notify(); })
        .on_drop((e, cx) => { cx.stop_propagation(); this.upload(e.paths, dropTo, cx); })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.openMenu(path, entry.dir, false); })
        .on_click((_e, cx) => entry.dir ? this.toggle(path, cx) : this.show(path, cx))
        .child(entry.dir ? svg(`mods/files-edit/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
        .child(svg(`mods/files-edit/${entry.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().child(entry.name))
        .when(!entry.dir && this.drafts.has(this.fileKey(path)), el => el.child(div().text_size(11).text_color(t.accent).child("●")))
        .when(Boolean(mark), el => el.child(div().text_size(11).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark)))
        .when(this.hover === path && !this.job, el => el.child(div().id(`dl-${path}`).flex_none().size(20).rounded(4).flex().items_center().justify_center()
          .text_color(t.muted).hover(s => s.bg(t.raised).text_color(t.foreground))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); this.download(path, entry.dir, cx); })
          .child(svg("mods/files-edit/download.svg").size(13)))));
      if (entry.dir && open) this.rows(path, depth + 1, out, t);
    }
    return out;
  }

  render(cx) {
    const m = shared("files-edit.menu");
    if (m?.at > this.menuHandled) {
      this.menuHandled = m.at;
      if (this.menu && m.key === this.menu.key) { const target = this.menu; this.menu = null; cx.spawn(async cx => this.menuAction(m.op, target, cx)); }
    }
    if (key() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const o = shared("files-edit.open");
    if (o?.at > this.openHandled) { this.openHandled = o.at; this.wantOpen = o; }
    if (this.wantOpen && this.root === this.wantOpen.root && (this.on ?? null) === (this.wantOpen.on ?? null)) {
      const w = this.wantOpen; this.wantOpen = null;
      this.jump = { rel: w.rel, line: w.line };
      this.show(w.rel, cx);
    }
    const t = theme();
    const font = this.code ? settings() : null;
    const bare = props()?.bare === true;
    return v_flex().id("files").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center()
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .when(Boolean(this.file), el => el.child(div().id("files-back").w(20).cursor_pointer().text_color(t.muted).on_click((_e, cx) => { this.show(null); cx.notify(); }).child("←")))
        .child((bare ? div().font_medium() : div().font_semibold()).child("Files"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(bare ? 12.5 : 12).text_color(t.dim).child(this.file ? `${this.dirty() ? "● " : ""}${this.file}` : this.root?.split(/[\\/]/).pop() ?? ""))
        .when(Boolean(node(layout(), "center")), el => el.child(div().id("files-expand").flex_none().size(24).rounded(5).flex().items_center().justify_center()
          .cursor_pointer().text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { if (isExpanded()) shrinkPanel(); else expandPanel(); cx.notify(); })
          .child(svg(`mods/files-edit/${isExpanded() ? "shrink" : "expand"}.svg`).size(14)))))
      .when(!this.file && Boolean(this.root), el => el.child(this.uploadBar(t)))
      .when(!this.file, el => el.child(v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().p(6)
        .on_drop((e, cx) => this.upload(e.paths, this.target, cx))
        .on_mouse_down("right", () => this.openMenu("", true, true))
        .children(this.rows("", 0, [], t))
        .when(Boolean(this.error) || !this.entries.get("")?.length, el => el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
        .when(this.limited, el => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")))))
      .when(Boolean(this.file) && Boolean(this.doc), el => el.child(this.toolbar(t)))
      .when(Boolean(this.file) && this.picking, el => el.child(this.languagePicker(t)))
      .when(Boolean(this.file) && !this.picking, el => el.child(this.code
        ? v_flex().id("files-editor").flex_1().min_h(0)
          .on_key_down((e, cx) => {
            if (e.keystroke === "cmd-s") { cx.stop_propagation(); if (this.writable()) this.save(cx); }
            else if (e.keystroke === "cmd-e") { cx.stop_propagation(); this.setMode(this.mode === "write" ? "read" : "write"); cx.notify(); }
          })
          .child(Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0))
        : div().p(12).text_color(t.dim).child(this.fileError || "Loading file…")))
      .when(Boolean(this.confirm || this.ask || this.job || this.note), el => el.child(this.transferStrip(t)));
  }

  // "Upload to <folder>" with the button; drop files anywhere on the list too.
  uploadBar(t) {
    const where = this.target ? `${this.root.split("/").pop()}/${this.target}` : this.root.split("/").pop() || "/";
    return h_flex().flex_none().px(12).py(5).gap(8).items_center().border_b(1).border_color(t.border).text_size(11.5)
      .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`Upload to ${where} · or drop files here`))
      .child(h_flex().id("files-upload").flex_none().px(8).py(2).gap(5).items_center().rounded(5).border_1().border_color(t.border).bg(t.raised)
        .opacity(this.job ? 0.45 : 1).cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => {
          if (this.job) return;
          const target = this.target;
          cx.spawn(async cx => {
            const picked = await pickFiles({ prompt: "Upload", multiple: true }).catch(() => null);
            if (picked?.length) this.upload(picked, target, cx);
          });
        })
        .child(svg("mods/files-edit/upload.svg").size(12)).child("Upload"));
  }

  transferStrip(t) {
    const button = (id, label, primary, action) => div().id(id).flex_none().px(8).py(2).rounded(5).text_size(11.5).font_medium().border_1()
      .border_color(primary ? t.solid : t.border).bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .cursor_pointer().on_click((_e, cx) => { action(cx); cx.notify(); }).child(label);
    const strip = h_flex().flex_none().px(12).py(7).gap(6).items_center().border_t(1).border_color(t.border).bg(t.chrome).text_size(11.5);
    if (this.confirm) {
      const c = this.confirm, name = transfer.baseName(c.rel);
      return strip.child(div().flex_1().min_w(0).truncate().text_color(t.blocked)
          .child(c.isDir ? `Delete ${name} and everything in it?` : `Delete ${name}?`))
        .child(div().id("del-yes").flex_none().px(8).py(2).rounded(5).text_size(11.5).font_medium().bg(t.blocked).text_color(t.background)
          .cursor_pointer().on_click((_e, cx) => this.runDelete(c, cx)).child("Delete"))
        .child(button("del-no", "Cancel", false, () => { this.confirm = null; }));
    }
    if (this.ask) {
      const a = this.ask, n = a.existing.length;
      return strip.child(div().flex_1().min_w(0).truncate().text_color(t.working)
          .child(n === 1 ? `${transfer.baseName(a.existing[0])} already exists` : `${n} of these already exist`))
        .child(button("up-replace", "Replace", true, (cx) => this.runUpload(a, "replace", cx)))
        .child(button("up-both", "Keep both", false, (cx) => this.runUpload(a, "both", cx)))
        .child(button("up-skip", "Skip", false, (cx) => this.runUpload(a, "skip", cx)))
        .child(button("up-cancel", "Cancel", false, () => { this.ask = null; }));
    }
    if (this.job) {
      const j = this.job;
      return strip.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900))
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(`${j.verb}${j.n > 1 ? ` ${j.i} of ${j.n}` : ""} · ${j.name}…`));
    }
    const note = this.note;
    return strip.child(div().flex_1().min_w(0).truncate().text_color(note.error ? t.blocked : t.muted).child(note.text))
      .when(Boolean(note.reveal), el => el.child(button("dl-show", "Show in Finder", false, () => exec("open", ["-R", note.reveal]))))
      .child(div().id("note-close").flex_none().px(4).text_color(t.dim).cursor_pointer().hover(s => s.text_color(t.foreground))
        .on_click((_e, cx) => { this.note = null; cx.notify(); }).child("×"));
  }

  // Dropped or picked local paths into `rel` (relative to the root). Asks first when names are taken.
  upload(paths, rel, cx) {
    if (this.job || !paths?.length || !this.root) return;
    const on = this.on, dir = rel ? under(this.root, rel) : this.root, context = this.context;
    this.note = null;
    cx.spawn(async cx => {
      try {
        const kinds = await transfer.kinds(paths);
        const items = paths.map((src, i) => ({ src, isDir: kinds[i] === "d", dest: `${dir.replace(/\/$/, "")}/${transfer.baseName(src)}` }));
        const taken = await transfer.exists(items.map(x => x.dest), on);
        const a = { items, dir, rel, on, context, existing: items.filter((_, i) => taken[i]).map(x => x.dest) };
        if (a.existing.length) { this.ask = a; cx.notify(); return; }
        this.runUpload(a, "replace", cx);
      } catch (e) { this.note = { text: `Upload failed: ${String(e?.message ?? e)}`, error: true }; cx.notify(); }
    });
  }

  runUpload(a, choice, cx) {
    this.ask = null;
    const taken = new Set(a.existing);
    const items = a.items.filter(x => !(choice === "skip" && taken.has(x.dest)));
    if (!items.length) { this.note = { text: "Nothing uploaded" }; return; }
    this.job = { verb: "Uploading", i: 0, n: items.length, name: "" };
    cx.spawn(async cx => {
      let done = 0;
      const failed = [];
      for (const x of items) {
        this.job = { ...this.job, i: this.job.i + 1, name: transfer.baseName(x.src) };
        cx.notify();
        try {
          const dest = choice === "both" && taken.has(x.dest) ? await transfer.freeName(a.dir, transfer.baseName(x.src), a.on, x.isDir ? "" : null) : x.dest;
          await transfer.upload(x.src, dest, a.on, x.isDir);
          done++;
        } catch (e) { failed.push(`${transfer.baseName(x.src)}: ${String(e?.message ?? e)}`); }
      }
      this.job = null;
      this.note = failed.length
        ? { text: `Uploaded ${done} of ${items.length} · ${failed[0]}`, error: true }
        : { text: `Uploaded ${done === 1 ? transfer.baseName(items[0].src) : `${done} items`} to ${a.dir.split("/").pop() || "/"}` };
      // Show the new files: reload that folder's listing if it's on screen.
      if (this.context === a.context && (a.rel === "" || this.folders.has(a.rel))) {
        try { await this.loadFolder(a.rel, a.context); } catch { /* the next refresh catches up */ }
      }
      cx.notify();
    });
  }

  // Right-click: a file or folder row, or the empty part of the list (root).
  openMenu(rel, isDir, root) {
    if (!this.root) return;
    const key = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    this.menu = { key, rel, isDir, root };
    const I = (n) => `mods/files-menu/${n}.svg`;
    const create = [{ op: "newfile", label: "New file", icon: I("new-file") }, { op: "newdir", label: "New directory", icon: I("new-dir") }];
    const items = root ? create : [
      { op: "download", label: isDir ? "Download as .tar.gz" : "Download", icon: "mods/files-edit/download.svg" },
      { op: "rename", label: "Rename", icon: I("rename") },
      { op: "delete", label: "Delete", icon: I("delete"), danger: true },
      { ...create[0], sep: true }, create[1],
    ];
    openOverlay({ mod: "files-menu", kind: "popup", width: 210, props: { items, key } });
  }

  async menuAction(op, m, cx) {
    if (op === "download") return this.download(m.rel, m.isDir, cx);
    if (op === "delete") { this.confirm = { rel: m.rel, isDir: m.isDir }; this.note = null; cx.notify(); return; }
    let edit;
    if (op === "rename") edit = { kind: "rename", rel: m.rel, parent: m.rel.includes("/") ? m.rel.replace(/\/[^/]*$/, "") : "" };
    else {
      // New entries go inside a folder, or beside a file; a closed folder opens first.
      const parent = m.root ? "" : m.isDir ? m.rel : m.rel.includes("/") ? m.rel.replace(/\/[^/]*$/, "") : "";
      if (parent && !this.folders.has(parent)) this.toggle(parent, cx);
      edit = { kind: op === "newdir" ? "dir" : "file", parent };
    }
    this.edit = edit;
    this.nameInput.set_value(op === "rename" ? transfer.baseName(m.rel) : "");
    cx.notify();
    await cx.sleep(40); // let the box draw before it takes the keyboard
    if (this.edit === edit) this.nameInput.focus();
  }

  // Reload a folder's listing if it's on screen.
  async reloadFolder(rel, context) {
    if (this.context === context && (rel === "" || this.folders.has(rel))) {
      try { await this.loadFolder(rel, context); } catch { /* the next refresh catches up */ }
    }
  }

  // Forget open folders at or under rel (it was renamed or deleted).
  forgetFolder(rel) {
    for (const f of [...this.folders]) if (f === rel || f.startsWith(rel + "/")) { this.folders.delete(f); this.entries.delete(f); }
    if (this.target === rel || this.target.startsWith(rel + "/")) this.target = rel.includes("/") ? rel.replace(/\/[^/]*$/, "") : "";
  }

  commitEdit(cx) {
    const e = this.edit;
    if (!e || this.committing) return;
    const name = this.nameInput.value().trim();
    const bad = !name || name.startsWith("/") || name.split("/").some(p => p === "" || p === "." || p === "..") || (e.kind === "rename" && name.includes("/"));
    if (bad) { this.note = { text: "Use a plain name (no leading /, no . or .. parts)", error: true }; cx.notify(); return; }
    const on = this.on, context = this.context, root = this.root;
    const rel = e.parent ? `${e.parent}/${name}` : name;
    if (e.kind === "rename" && rel === e.rel) { this.edit = null; cx.notify(); return; }
    this.committing = true;
    cx.spawn(async cx => {
      try {
        if (e.kind === "rename") { await transfer.rename(under(root, e.rel), under(root, rel), on); this.forgetFolder(e.rel); }
        else if (e.kind === "dir") await transfer.newDir(under(root, rel), on);
        else await transfer.newFile(under(root, rel), on);
        this.edit = null;
        this.note = { text: e.kind === "rename" ? `Renamed to ${name}` : `Created ${rel}` };
        await this.reloadFolder(e.parent, context);
        // A new file opens ready to edit.
        if (e.kind === "file" && this.context === context) { if (this.mode !== "write") { this.mode = "write"; localStorage.setItem("mode", "write"); } this.show(rel, cx); }
      } catch (err) {
        this.note = { text: String(err?.message ?? err), error: true };
      } finally {
        this.committing = false;
        cx.notify();
      }
    });
  }

  runDelete(c, cx) {
    this.confirm = null;
    const on = this.on, context = this.context, parent = c.rel.includes("/") ? c.rel.replace(/\/[^/]*$/, "") : "";
    cx.spawn(async cx => {
      try {
        await transfer.remove(under(this.root, c.rel), on);
        if (c.isDir) this.forgetFolder(c.rel);
        this.drafts.delete(this.fileKey(c.rel));
        this.note = { text: `Deleted ${transfer.baseName(c.rel)}` };
        await this.reloadFolder(parent, context);
      } catch (err) {
        this.note = { text: `Couldn't delete: ${String(err?.message ?? err)}`, error: true };
      } finally { cx.notify(); }
    });
  }

  // A file or folder (relative to the root) to ~/Downloads; folders as .tar.gz.
  download(rel, isDir, cx) {
    if (this.job || !this.root) return;
    const on = this.on, src = under(this.root, rel), name = transfer.baseName(src);
    this.note = null;
    this.job = { verb: "Downloading", i: 1, n: 1, name: isDir ? `${name}.tar.gz` : name };
    cx.spawn(async cx => {
      try {
        const dest = await transfer.download(src, on, isDir);
        this.note = { text: `Saved ${dest.replace(home(), "~")}`, reveal: dest };
      } catch (e) {
        this.note = { text: `Download failed: ${String(e?.message ?? e)}`, error: true };
      } finally {
        this.job = null;
        cx.notify();
      }
    });
  }

  toolbar(t) {
    const d = this.doc, dirty = this.dirty();
    const seg = (id, label, on, action) => div().id(id).px(8).py(2).rounded(5).text_size(11.5).cursor_pointer()
      .bg(on ? t.selected : t.background).text_color(on ? t.foreground : t.muted).hover(s => s.bg(t.hover))
      .on_click((_e, cx) => { action(cx); cx.notify(); }).child(label);
    const button = (id, label, primary, action, enabled = true) => div().id(id).flex_none().px(9).py(2).rounded(5).text_size(11.5).font_medium()
      .border_1().border_color(primary ? t.solid : t.border).bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .opacity(enabled ? 1 : 0.45).cursor_pointer().on_click((_e, cx) => { if (enabled) action(cx); cx.notify(); }).child(label);
    const status = this.saving ? "Saving…"
      : this.saveError === "conflict" ? "Changed on disk since you opened it"
      : this.saveError ? `Couldn't save: ${this.saveError}`
      : d.truncated ? "Too large to edit (showing the first 400 KB)"
      : dirty ? "Unsaved changes" : this.savedAt && Date.now() - this.savedAt < 4000 ? "Saved" : "";
    return v_flex().flex_none().border_b(1).border_color(t.border)
      .child(h_flex().px(10).py(6).gap(6).items_center()
        .child(h_flex().p(2).gap(2).rounded(6).border_1().border_color(t.border).bg(t.background)
          .child(seg("mode-read", "Read", this.mode === "read", () => this.setMode("read")))
          .child(seg("mode-write", "Write", this.mode === "write", () => this.setMode("write"))))
        .child(div().id("files-lang").flex_none().px(8).py(3).rounded(5).text_size(11.5).cursor_pointer().border_1()
          .border_color(this.picking ? t.accent : t.border).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.picking = !this.picking; cx.notify(); }).child(`${LANG_NAME[d.lang] ?? d.lang} ▾`))
        .child(div().flex_1())
        .child(div().id("files-dl").flex_none().size(24).rounded(5).flex().items_center().justify_center().cursor_pointer()
          .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).opacity(this.job ? 0.45 : 1)
          .on_click((_e, cx) => { this.download(this.file, false, cx); cx.notify(); })
          .child(svg("mods/files-edit/download.svg").size(13)))
        .when(this.saveError === "conflict", el => el
          .child(button("files-reload", "Reload", false, (cx) => this.reload(cx)))
          .child(button("files-overwrite", "Overwrite", false, (cx) => this.save(cx, true))))
        .when(this.writable(), el => el.child(button("files-save", "Save ⌘S", true, (cx) => this.save(cx), dirty && !this.saving))))
      .when(Boolean(status), el => el.child(div().px(12).pb(5).text_size(11).truncate()
        .text_color(this.saveError ? t.blocked : dirty ? t.working : t.dim).child(status)));
  }

  languagePicker(t) {
    const d = this.doc;
    return v_flex().id("files-langs").flex_1().min_h(0).overflow_y_scrollbar().p(8).gap(2)
      .child(div().px(6).pb(4).text_size(11).text_color(t.dim).child(`Show ${this.file.split("/").pop()} as… (remembered for this file)`))
      .children(LANGUAGES.map(([id, name]) => h_flex().id(`lang-${id}`).px(8).py(5).rounded(6).gap(8).items_center().cursor_pointer()
        .bg(d.lang === id ? t.selected : t.background).hover(s => s.bg(t.hover))
        .on_click((_e, cx) => { this.setLanguage(id); cx.notify(); })
        .child(div().flex_1().text_size(12.5).child(name))
        .when(d.lang === id, el => el.child(div().text_size(11).text_color(t.accent).child("✓")))));
  }
}
