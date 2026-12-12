// Quick open (⌘P) and search inside files (⌘⇧F) for the focused terminal's folder, here or on the space's machine.
// Opened by work-tabs ("find" / "search") as a dialog with props { mode: "files" | "text" }.
// The search box works like the space switcher: words split on spaces, each a case-insensitive regex.
// A pick opens the Files panel on that file (and line) through shared "files-edit.open".

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { spaces, panes, focused, exec, props, theme, shared, setShared, run, closeOverlay, layout } from "herdr";

const MAX_FILES = 30000, MAX_SHOWN = 200, BATCH = 1500;

// Every file under the folder: git's list in a repo (tracked + untracked, not ignored), else find without the usual junk.
const LIST = `if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then git ls-files -co --exclude-standard 2>/dev/null
else find . \\( -name .git -o -name node_modules -o -name .venv -o -name __pycache__ -o -name .cache -o -name Library \\) -prune -o -type f -print 2>/dev/null | sed 's|^\\./||'; fi | head -n ${MAX_FILES}`;

// Lines matching $1 (a regex; smart case: any capital letter makes it case-sensitive). ripgrep when there, else grep.
const SEARCH = `q="$1"; case "$q" in *[A-Z]*) ci="" ;; *) ci="-i" ;; esac
if command -v rg >/dev/null 2>&1; then rg -n -S --no-heading --color never -M 400 -m 20 -e "$q" . 2>/dev/null
else
  if grep -P x /dev/null 2>/dev/null; [ $? -le 1 ]; then re=-P; else re=-E; fi
  grep -rnI $re $ci -m 20 --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=.venv -e "$q" . 2>/dev/null
fi | cut -c1-400 | head -n 400`;

function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { root: pane?.cwd || f?.cwd || space?.folder, on };
}

function term(q) {
  if (!/[\\^$.*+?()[\]{}|]/.test(q)) { const low = q.toLowerCase(); return { test: (s, lower) => (lower ?? s.toLowerCase()).includes(low), bad: false }; }
  try { const re = new RegExp(q, "i"); return { test: (s) => re.test(s), bad: false }; }
  catch { const low = q.toLowerCase(); return { test: (s) => s.toLowerCase().includes(low), bad: true }; }
}
function words(q) { return q.trim().split(/\s+/).filter(Boolean).map(term); }
const validRegex = (q) => { try { new RegExp(q); return true; } catch { return false; } };

function node(root, id) {
  if (root?.id === id) return root;
  for (const child of root?.children ?? []) { const f = node(child, id); if (f) return f; }
  return null;
}

export default class FindFiles extends View {
  init(_props, cx) {
    this.mode = props()?.mode === "text" ? "text" : "files";
    this.loc = location();
    this.files = null;      // every path (files mode), once listed
    this.hits = [];         // { rel, line, text } (text mode)
    this.error = null;
    this.busy = false;
    this.query = "";
    this.sel = 0;
    this.seq = 0;
    this.fseq = 0;
    this.scroll = ScrollHandle.new();
    this.input = InputState.new({ placeholder: this.mode === "text" ? "Search in files (regex)" : "Open file (regex, words split on spaces)" });
    if (props()?.query) { this.query = props().query; this.input.set_value?.(this.query); }
    this.input.on("change", (_e, cx) => {
      this.query = this.input.value(); this.sel = 0;
      if (this.mode === "text") this.searchSoon(cx);
      else this.filter(cx);
      cx.notify();
    });
    this.input.on("submit", () => this.choose(this.rows()[this.sel]));
    this.input.focus();
    if (!this.loc.root) { this.error = "No folder: focus a terminal first"; return; }
    if (this.mode === "files") this.list(cx);
    else if (this.query) this.searchSoon(cx);
  }

  list(cx) {
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("sh", ["-c", LIST], { cwd: this.loc.root, on: this.loc.on, timeout: 20000 });
        this.files = r.stdout.split("\n").filter(Boolean);
        this.fileSet = new Set(this.files);
        this.filter(cx);
        this.limited = this.files.length >= MAX_FILES;
      } catch (e) { this.error = `Couldn't list files: ${e?.message ?? e}`; }
      this.busy = false;
      cx.notify();
    });
  }

  // Search a moment after typing stops; an older answer arriving late is dropped.
  searchSoon(cx) {
    const seq = ++this.seq, q = this.query.trim();
    if (!q) { this.hits = []; this.busy = false; return; }
    cx.timer.after(250, (cx) => {
      if (seq !== this.seq) return;
      this.busy = true; cx.notify();
      cx.spawn(async (cx) => {
        let hits = [], error = null;
        try {
          const r = await exec("sh", ["-c", SEARCH, "search", q], { cwd: this.loc.root, on: this.loc.on, timeout: 20000 });
          for (const l of r.stdout.split("\n")) {
            const m = /^(?:\.\/)?(.*?):(\d+):(.*)$/.exec(l);
            if (m) hits.push({ rel: m[1], line: Number(m[2]), text: m[3].trim() });
          }
        } catch (e) { error = `Search failed: ${e?.message ?? e}`; }
        if (seq !== this.seq) return;
        this.hits = hits; this.error = error; this.busy = false; this.sel = 0;
        cx.notify();
      });
    });
  }

  recent() {
    const all = shared("files.recent") ?? {};
    const have = this.fileSet;
    return (all[JSON.stringify([this.loc.on ?? null, this.loc.root])] ?? []).filter((p) => !have || have.has(p));
  }

  rows() { return this.mode === "text" ? this.hits : this.filtered ?? []; }

  // Matching 30,000 paths at once is too slow for one go (Herdr interrupts it), so it runs in batches of
  // BATCH paths, one timer tick each; typing again drops the unfinished pass. Only the best MAX_SHOWN are kept:
  // most words matched, then most matched in the file name, then the shorter path.
  filter(cx) {
    const seq = ++this.fseq, q = this.query.trim(), files = this.files ?? [];
    if (!q) {
      const recent = this.recent(), seen = new Set(recent), rows = recent.map((rel) => ({ rel, recent: true }));
      for (const rel of files) { if (rows.length >= MAX_SHOWN) break; if (!seen.has(rel)) rows.push({ rel }); }
      this.filtered = rows; this.filtering = false; this.matched = null;
      return;
    }
    const ws = words(q), top = [], better = (x, y) => x.n !== y.n ? x.n > y.n : x.b !== y.b ? x.b > y.b : x.rel.length < y.rel.length;
    let i = 0, matched = 0;
    this.filtering = true;
    const step = (cx) => {
      if (seq !== this.fseq) return;
      const end = Math.min(i + BATCH, files.length);
      for (; i < end; i++) {
        const rel = files[i], lower = rel.toLowerCase(), cut = rel.lastIndexOf("/") + 1;
        let n = 0, b = 0;
        for (const w of ws) if (w.test(rel, lower)) { n++; if (w.test(rel.slice(cut), lower.slice(cut))) b++; }
        if (!n) continue;
        matched++;
        const row = { rel, n, b };
        if (top.length >= MAX_SHOWN && !better(row, top[top.length - 1])) continue;
        let at = top.length;
        while (at > 0 && better(row, top[at - 1])) at--;
        top.splice(at, 0, row);
        if (top.length > MAX_SHOWN) top.pop();
      }
      this.filtered = top.slice(); this.matched = matched;
      if (i < files.length) cx.timer.after(1, step);
      else this.filtering = false;
      cx.notify();
    };
    step(cx);
  }

  move(by) {
    const n = this.rows().length;
    if (!n) return;
    this.sel = (this.sel + by + n) % n;
    this.scroll.scroll_to_item(this.sel);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    closeOverlay(props()?.overlay);
  }

  choose(row) {
    if (!row) return;
    this.close();
    setShared("files-edit.open", { root: this.loc.root, on: this.loc.on ?? null, rel: row.rel, line: row.line ?? null, at: Date.now() });
    const l = layout();
    if (node(l, "center")?.active === "board") run("layout.select", { stack: "center", child: "main" });
    run("layout.select", { stack: "panel-body", child: "files" });
    run("layout.show", { id: "panel" });
  }

  render() {
    const t = theme(), rows = this.rows(), q = this.query.trim();
    const bad = q && (this.mode === "text" ? !validRegex(q) : words(q).some((w) => w.bad));
    const where = `${this.loc.on ?? "this computer"} · ${this.loc.root ?? ""}`;
    const status = this.error ? this.error
      : this.busy ? (this.mode === "text" ? "Searching…" : "Listing files…")
      : this.filtering ? `Matching… ${this.matched ?? 0} so far`
      : this.mode === "files" ? (q ? `${this.matched ?? 0} match${this.matched === 1 ? "" : "es"}${this.matched > MAX_SHOWN ? `, first ${MAX_SHOWN} shown` : ""}`
        : `${this.files?.length ?? 0} files${this.limited ? " (first 30,000)" : ""}`)
      : q ? `${rows.length} line${rows.length === 1 ? "" : "s"}${rows.length >= 400 ? " (first 400)" : ""}` : "Type to search; Enter opens the file at that line";
    return v_flex().id("find-files").size_full().p(6).gap(4).bg(t.popover).text_size(13)
      .on_key_down((e, cx) => {
        const k = e.key;
        if (k === "tab") this.move(e.modifiers?.shift ? -1 : 1);
        else if (k === "down") this.move(1);
        else if (k === "up") this.move(-1);
        else if (k === "escape") return this.close();
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(h_flex().h(34).flex_none().px(8).gap(8).items_center().rounded(8).border_1().border_color(bad ? t.blocked : t.border).bg(t.background)
        .child(svg("mods/find-files/search.svg").size(14).flex_none().text_color(t.muted))
        .child(Input.new(this.input).flex_1().h(28).text_size(13))
        .when(Boolean(bad), (el) => el.child(div().flex_none().text_size(11).text_color(t.blocked).child(this.mode === "text" ? "not a valid regex" : "not a regex · plain text"))))
      .child(h_flex().flex_none().px(4).gap(8).text_size(11).text_color(t.dim)
        .child(div().flex_1().min_w(0).truncate().child(where))
        .child(div().flex_none().text_color(this.error ? t.blocked : t.dim).child(status)))
      .child(v_flex().id("find-list").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll)
        .children(rows.map((r, i) => {
          const slash = r.rel.lastIndexOf("/"), base = r.rel.slice(slash + 1), dir = slash > 0 ? r.rel.slice(0, slash) : "";
          return h_flex().id(`ff-${i}`).h(this.mode === "text" ? 40 : 30).flex_none().px(8).gap(8).items_center().rounded(6).cursor_pointer()
            .when(i === this.sel, (el) => el.bg(t.selected))
            .hover((s) => s.bg(t.hover))
            .on_click(() => this.choose(r))
            .when(this.mode === "files", (el) => el
              .child(svg("mods/find-files/file.svg").size(13).flex_none().text_color(t.muted))
              .child(div().flex_none().max_w(260).truncate().text_color(t.foreground).child(base))
              .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(dir))
              .when(Boolean(r.recent), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child("recent"))))
            .when(this.mode === "text", (el) => el
              .child(v_flex().flex_1().min_w(0).gap(1)
                .child(div().truncate().text_size(12.5).text_color(t.foreground).child(r.text || " "))
                .child(div().truncate().text_size(11).text_color(t.dim).child(`${r.rel}:${r.line}`))));
        })));
  }
}
