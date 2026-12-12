// A simple kanban board. It shows the board of the shown space's machine:
//   /files/.task-board when that machine has /files, else ~/.task-board.
// Inside it:
//   board.json        { "columns": [{ "id": "open", "name": "Open" }, ...] }
//   items/<id>.md     one card per file: front matter (column, order, created, updated), "# Title", then notes.
// Everything goes through `sh` on that machine, so nothing needs installing there. Files you add or edit by hand
// show up within a few seconds; a .md without front matter lands in the first column.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { spaces, machines, theme, exec, layout, window, checking } from "herdr";

const DEFAULT_COLUMNS = [
  { id: "open", name: "Open" },
  { id: "in-progress", name: "In progress" },
  { id: "in-review", name: "In review" },
  { id: "complete", name: "Complete" },
];
const TONE = { open: "dim", "in-progress": "working", "in-review": "accent", complete: "done" };
const POLL = 5000;
const SEP = "\x1e";

// Finds the folder, makes it, and prints board.json and every item, each record starting with SEP.
const LIST = `if [ -d /files ]; then d=/files/.task-board; else d="$HOME/.task-board"; fi
mkdir -p "$d/items" || exit 3
printf '\\036DIR %s\\n' "$d"
if [ -f "$d/board.json" ]; then printf '\\036BOARD\\n'; cat "$d/board.json"; fi
for f in "$d"/items/*.md; do [ -f "$f" ] || continue; printf '\\036ITEM %s\\n' "\${f##*/}"; cat "$f"; done`;
const WRITE = `mkdir -p "\${1%/*}" && printf %s "$2" > "$1.tmp" && mv "$1.tmp" "$1"`;
const REMOVE = `rm -f "$1"`;

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "column";
const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) { const f = find(child, id); if (f) return f; }
  return null;
}

function since(iso) {
  const ms = Date.parse(iso ?? "");
  if (!ms) return "";
  const m = Math.floor((Date.now() - ms) / 60_000);
  return m < 1 ? "now" : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
}

function parseItem(file, text) {
  const meta = {};
  let body = text;
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (fm) {
    for (const line of fm[1].split(/\r?\n/)) {
      const i = line.indexOf(":");
      if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    body = text.slice(fm[0].length);
  }
  body = body.replace(/^\s*\n/, "");
  const h = body.match(/^#\s+(.*)(\r?\n|$)/);
  const title = h ? h[1].trim() : file.replace(/\.md$/, "");
  const notes = (h ? body.slice(h[0].length) : body).trim();
  const order = Number(meta.order);
  return { file, id: file.replace(/\.md$/, ""), title, notes, column: meta.column || null,
    order: Number.isFinite(order) ? order : 0, created: meta.created || null, updated: meta.updated || null };
}

const serialize = (it) => `---\ncolumn: ${it.column}\norder: ${it.order}\ncreated: ${it.created}\nupdated: ${it.updated}\n---\n# ${oneLine(it.title)}\n${it.notes ? `\n${it.notes.trim()}\n` : ""}`;

function parseList(stdout) {
  let dir = null, columns = null;
  const items = [];
  for (const rec of stdout.split(SEP).slice(1)) {
    const nl = rec.indexOf("\n");
    const head = nl < 0 ? rec : rec.slice(0, nl), rest = nl < 0 ? "" : rec.slice(nl + 1);
    if (head.startsWith("DIR ")) dir = head.slice(4).trim();
    else if (head === "BOARD") {
      try {
        const cols = JSON.parse(rest).columns;
        if (Array.isArray(cols)) columns = cols.filter((c) => c && c.id).map((c) => ({ id: String(c.id), name: String(c.name ?? c.id) }));
      } catch { /* a broken board.json: keep the columns shown before */ }
    } else if (head.startsWith("ITEM ")) items.push(parseItem(head.slice(5).trim(), rest));
  }
  return { dir, columns, items };
}

export default class TaskBoard extends View {
  init(_props, cx) {
    this.boards = {};       // machine ("" = this computer) -> { dir, columns, items, error, loading, seq, pending }
    this.drag = null;       // { id }
    this.over = null;       // { column, before }
    this.editing = null;    // { id, title: InputState, notes: TextareaState, confirm }
    this.adding = null;     // { column, input }
    this.renaming = null;   // { id, input }
    this.shownKey = undefined;
    if (checking()) return;
    cx.timer.every(POLL, (cx) => { if (this.visible()) this.load(cx, this.machine()); });
  }

  machine() { return spaces().find((s) => s.active)?.machine ?? null; }

  visible() {
    return find(layout(), "center")?.active === "board" && window()?.visible !== false;
  }

  board(machine) {
    return (this.boards[machine ?? ""] ??= { dir: null, columns: null, items: [], error: null, loading: false, seq: 0, pending: 0, queue: Promise.resolve() });
  }

  load(cx, machine) {
    const b = this.board(machine);
    if (b.loading || b.pending || this.drag || this.editing) return;
    if (machine && machines().find((m) => m.name === machine)?.layout === "unavailable") { b.error = `${machine} is not reachable`; return; }
    b.loading = true;
    const seq = b.seq;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("sh", ["-c", LIST], { on: machine, timeout: 20_000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout || "").trim().split("\n")[0] || `sh exited ${r.code}`);
        const out = parseList(r.stdout ?? "");
        // A change made while this was reading wins; the next poll catches up.
        if (b.seq === seq) {
          b.dir = out.dir;
          b.items = out.items;
          if (out.columns?.length) b.columns = out.columns;
          else if (!b.columns) { b.columns = DEFAULT_COLUMNS.map((c) => ({ ...c })); this.saveBoard(cx, machine); }
        }
        b.error = null;
      } catch (e) {
        b.error = String(e?.message ?? e).slice(0, 200);
      } finally {
        b.loading = false;
        cx.notify();
      }
    });
  }

  // Writes run one at a time per machine, in order.
  enqueue(cx, machine, fn) {
    const b = this.board(machine);
    b.seq++;
    b.pending++;
    cx.spawn(async (cx) => {
      const before = b.queue;
      let release;
      b.queue = new Promise((r) => { release = r; });
      await before;
      try { await fn(b); }
      catch (e) { b.error = String(e?.message ?? e).slice(0, 200); }
      finally { release(); b.pending--; cx.notify(); }
    });
  }

  async sh(machine, script, args) {
    const r = await exec("sh", ["-c", script, "sh", ...args], { on: machine, timeout: 20_000 });
    if (r.code !== 0) throw new Error((r.stderr || "").trim().split("\n")[0] || `sh exited ${r.code}`);
  }

  saveBoard(cx, machine) {
    this.enqueue(cx, machine, async (b) => {
      if (!b.dir) return;
      await this.sh(machine, WRITE, [`${b.dir}/board.json`, JSON.stringify({ columns: b.columns }, null, 2) + "\n"]);
    });
  }

  saveItem(cx, machine, it) {
    it.updated = new Date().toISOString();
    this.enqueue(cx, machine, async (b) => { await this.sh(machine, WRITE, [`${b.dir}/items/${it.file}`, serialize(it)]); });
  }

  removeItem(cx, machine, it) {
    const b = this.board(machine);
    b.items = b.items.filter((x) => x !== it);
    this.enqueue(cx, machine, async (b) => { await this.sh(machine, REMOVE, [`${b.dir}/items/${it.file}`]); });
  }

  // The column a card shows in: its own, or the first when that column is gone.
  colOf(b, it) { return b.columns.some((c) => c.id === it.column) ? it.column : b.columns[0]?.id; }
  cardsIn(b, col) { return b.items.filter((x) => this.colOf(b, x) === col).sort((a, c) => a.order - c.order || a.id.localeCompare(c.id)); }

  move(cx, machine, id, column, beforeId) {
    const b = this.board(machine);
    const it = b.items.find((x) => x.id === id);
    if (!it) return;
    const list = this.cardsIn(b, column).filter((x) => x.id !== id);
    let order;
    const i = beforeId ? list.findIndex((x) => x.id === beforeId) : -1;
    if (i >= 0) order = i > 0 ? (list[i - 1].order + list[i].order) / 2 : list[i].order - 1;
    else order = list.length ? list[list.length - 1].order + 1 : 1;
    if (this.colOf(b, it) === column && it.order === order) return;
    it.column = column;
    it.order = order;
    this.saveItem(cx, machine, it);
  }

  addItem(cx, machine, column, title) {
    const b = this.board(machine);
    const list = this.cardsIn(b, column);
    const now = new Date().toISOString();
    const id = newId();
    const it = { id, file: `${id}.md`, title: oneLine(title), notes: "", column, order: list.length ? list[list.length - 1].order + 1 : 1, created: now, updated: now };
    b.items.push(it);
    this.saveItem(cx, machine, it);
  }

  startAdd(column, cx) {
    const input = InputState.new({ placeholder: "Card title, Enter to add" });
    const machine = this.machine();
    input.on("submit", (_e, cx) => {
      const v = input.value().trim();
      if (v) { this.addItem(cx, machine, column, v); input.set_value(""); }
      cx.notify();
    });
    input.on("blur", (_e, cx) => { if (this.adding?.input === input && !input.value().trim()) { this.adding = null; cx.notify(); } });
    this.adding = { column, input };
    input.focus();
    cx.notify();
  }

  startEdit(it, cx) {
    const title = InputState.new({ value: it.title });
    const notes = TextareaState.new({ value: it.notes, rows: 6, placeholder: "Notes (Markdown)" });
    this.editing = { id: it.id, machine: this.machine(), title, notes, confirm: false };
    title.on("submit", (_e, cx) => this.saveEdit(cx));
    title.focus();
    cx.notify();
  }

  saveEdit(cx) {
    const e = this.editing;
    if (!e) return;
    const it = this.board(e.machine).items.find((x) => x.id === e.id);
    this.editing = null;
    if (it) {
      const title = oneLine(e.title.value()) || it.title, notes = e.notes.value().trim();
      if (title !== it.title || notes !== it.notes) { it.title = title; it.notes = notes; this.saveItem(cx, e.machine, it); }
    }
    cx.notify();
  }

  startRename(c, cx) {
    const input = InputState.new({ value: c.name });
    const machine = this.machine();
    const done = (cx) => {
      if (this.renaming?.input !== input) return;
      const name = oneLine(input.value());
      this.renaming = null;
      if (name && name !== c.name) { c.name = name; this.saveBoard(cx, machine); }
      cx.notify();
    };
    input.on("submit", (_e, cx) => done(cx));
    input.on("blur", (_e, cx) => done(cx));
    this.renaming = { id: c.id, input };
    input.focus();
    cx.notify();
  }

  addColumn(cx) {
    const machine = this.machine(), b = this.board(machine);
    const c = { id: `${slug("column")}-${Date.now().toString(36)}`, name: "New column" };
    b.columns.push(c);
    this.saveBoard(cx, machine);
    this.startRename(c, cx);
  }

  shiftColumn(cx, id, by) {
    const machine = this.machine(), cols = this.board(machine).columns;
    const i = cols.findIndex((c) => c.id === id), j = i + by;
    if (i < 0 || j < 0 || j >= cols.length) return;
    [cols[i], cols[j]] = [cols[j], cols[i]];
    this.saveBoard(cx, machine);
  }

  removeColumn(cx, id) {
    const machine = this.machine(), b = this.board(machine);
    if (b.columns.length <= 1 || this.cardsIn(b, id).length) return;
    b.columns = b.columns.filter((c) => c.id !== id);
    this.saveBoard(cx, machine);
  }

  render(cx) {
    const t = theme();
    const machine = this.machine();
    const key = machine ?? "";
    const visible = this.visible();
    // A different machine, or the board coming into view: read it now rather than at the next poll.
    if (!checking() && visible && (key !== this.shownKey || !this.wasVisible)) {
      this.shownKey = key;
      this.drag = null; this.over = null; this.adding = null; this.renaming = null;
      if (this.editing && this.editing.machine !== machine) this.editing = null;
      this.load(cx, machine);
    }
    this.wasVisible = visible;
    const b = this.board(machine);
    const stop = (_e, cx) => cx.stop_propagation();

    const button = (id, label, primary, action, title) => div().id(id).flex_none().px(8).py(2).rounded(5).text_size(11.5).font_medium().border_1()
      .border_color(primary ? t.solid : t.border).bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .hover((s) => s.opacity(0.85)).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); action(cx); cx.notify(); })
      .child(label);
    const icon = (id, glyph, action) => div().id(id).flex_none().w(20).h(20).rounded(4).text_center().text_size(12).text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_mouse_down("left", stop)
      .on_click((_e, cx) => { cx.stop_propagation(); action(cx); cx.notify(); }).child(glyph);
    const field = (el) => el.px(8).rounded(6).border_1().border_color(t.accent).bg(t.background).text_size(12.5);

    const card = (it, col, cols, n) => {
      if (this.editing?.id === it.id) {
        const e = this.editing;
        return v_flex().id(`card-${it.id}`).w_full().p(8).gap(6).rounded(8).bg(t.background).border_1().border_color(t.accent)
          .on_mouse_down("left", stop).on_mouse_up("left", stop)
          .child(field(Input.new(e.title)).h(30))
          .child(field(Textarea.new(e.notes)).h(120).py(6))
          .child(h_flex().gap(6).items_center()
            .child(e.confirm
              ? button(`del-${it.id}`, "Confirm delete", false, (cx) => { this.editing = null; this.removeItem(cx, e.machine, it); })
              : button(`del-${it.id}`, "Delete", false, () => { e.confirm = true; }))
            .child(div().flex_1())
            .child(button(`cancel-${it.id}`, "Cancel", false, () => { this.editing = null; }))
            .child(button(`save-${it.id}`, "Save", true, (cx) => this.saveEdit(cx))));
      }
      const dragging = this.drag?.id === it.id;
      const target = this.drag && !dragging && this.over?.before === it.id;
      const ci = cols.findIndex((c) => c.id === col.id);
      return v_flex().id(`card-${it.id}`).w_full().px(10).py(8).gap(4).rounded(8).bg(dragging ? t.selected : t.background)
        .border_1().border_color(target ? t.accent : t.border).opacity(dragging ? 0.6 : 1).cursor_pointer()
        .hover((s) => s.border_color(t.input))
        .on_hover((hovered, cx) => {
          if (!this.drag) return;
          if (hovered) this.over = { column: col.id, before: it.id };
          else if (this.over?.before === it.id) this.over = { column: col.id, before: null };
          cx.notify();
        })
        .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.drag = { id: it.id }; this.over = { column: col.id, before: null }; cx.notify(); })
        .on_mouse_up("left", (_e, cx) => {
          cx.stop_propagation();
          const d = this.drag;
          this.drag = null; this.over = null;
          // Released where it was pressed: a click, so edit it. On another card: put it before that one.
          if (d?.id === it.id) this.startEdit(it, cx);
          else if (d) this.move(cx, machine, d.id, col.id, it.id);
          cx.notify();
        })
        .child(h_flex().gap(6).items_start()
          .child(div().flex_1().min_w(0).text_size(13).font_medium().line_height(1.35)
            .text_color(col.id === "complete" ? t.muted : t.foreground).child(it.title))
          .child(div().flex_none().text_size(10.5).text_color(t.dim).child(since(it.updated))))
        .when(Boolean(it.notes), (el) => el.child(div().text_size(11.5).text_color(t.muted).truncate().child(oneLine(it.notes).slice(0, 160))))
        .child(h_flex().gap(2).items_center()
          .child(div().flex_1())
          .when(ci > 0, (el) => el.child(icon(`l-${it.id}`, "‹", (cx) => this.move(cx, machine, it.id, cols[ci - 1].id, null))))
          .when(ci < cols.length - 1, (el) => el.child(icon(`r-${it.id}`, "›", (cx) => this.move(cx, machine, it.id, cols[ci + 1].id, null)))));
    };

    const column = (col, i, cols) => {
      const cards = this.cardsIn(b, col.id);
      const target = this.drag && this.over?.column === col.id;
      const renaming = this.renaming?.id === col.id;
      const adding = this.adding?.column === col.id;
      return v_flex().id(`col-${col.id}`).flex_1().min_w(230).h_full().min_h(0).gap(8).p(8).rounded(10)
        .bg(t.chrome).border_1().border_color(target ? t.accent : t.border)
        .on_hover((hovered, cx) => { if (this.drag && hovered && this.over?.column !== col.id) { this.over = { column: col.id, before: null }; cx.notify(); } })
        .on_mouse_up("left", (_e, cx) => {
          cx.stop_propagation();
          const d = this.drag;
          this.drag = null; this.over = null;
          if (d) this.move(cx, machine, d.id, col.id, null);
          cx.notify();
        })
        .child(h_flex().h(26).gap(6).items_center().px(2)
          .child(div().size(8).rounded(4).flex_none().bg(t[TONE[col.id] ?? "muted"] ?? t.muted))
          .child(renaming
            ? field(Input.new(this.renaming.input)).flex_1().h(26)
            : div().id(`name-${col.id}`).flex_1().min_w(0).truncate().font_semibold().text_size(12.5).cursor_pointer()
              .on_click((_e, cx) => this.startRename(col, cx)).child(col.name))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(String(cards.length)))
          .when(!renaming, (el) => el
            .when(i > 0, (el) => el.child(icon(`cl-${col.id}`, "‹", (cx) => this.shiftColumn(cx, col.id, -1))))
            .when(i < cols.length - 1, (el) => el.child(icon(`cr-${col.id}`, "›", (cx) => this.shiftColumn(cx, col.id, 1))))
            .when(cards.length === 0 && cols.length > 1, (el) => el.child(icon(`cx-${col.id}`, "×", (cx) => this.removeColumn(cx, col.id))))
            .child(icon(`add-${col.id}`, "+", (cx) => this.startAdd(col.id, cx)))))
        .child(v_flex().id(`cards-${col.id}`).flex_1().min_h(0).gap(6).overflow_y_scrollbar()
          .children(cards.map((it, n) => card(it, col, cols, n)))
          .child(adding
            ? field(Input.new(this.adding.input)).h(30)
            : div().id(`new-${col.id}`).px(8).py(5).rounded(6).text_size(12).text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_mouse_down("left", stop)
              .on_click((_e, cx) => this.startAdd(col.id, cx)).child("+ Add a card")));
    };

    const cols = b.columns ?? [];
    return v_flex().id("task-board").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.canvas).border_1().border_color(t.border)
      .text_color(t.foreground).text_size(13)
      .on_mouse_up("left", (_e, cx) => { if (this.drag) { this.drag = null; this.over = null; cx.notify(); } })
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border).bg(t.background)
        .child(div().font_semibold().child("Board"))
        .child(div().text_size(11.5).text_color(t.muted).child(machine ?? "This computer"))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(b.dir ?? ""))
        .when(Boolean(b.loading || b.pending), (el) => el.child(div().text_size(11).text_color(t.dim).child(b.pending ? "saving…" : "reading…")))
        .when(cols.length > 0, (el) => el.child(button("tb-col", "+ Column", false, (cx) => this.addColumn(cx))))
        .child(button("tb-refresh", "Refresh", false, (cx) => this.load(cx, machine))))
      .when(Boolean(b.error), (el) => el.child(h_flex().flex_none().px(14).py(6).gap(8).bg(t.raised).border_b(1).border_color(t.border)
        .text_size(12).text_color(t.blocked).child(`Board: ${b.error}`)))
      .child(cols.length === 0
        ? div().p(24).text_color(t.dim).child(b.error ? "Couldn't read the board." : "Loading the board…")
        : h_flex().id("tb-cols").flex_1().min_h(0).p(10).gap(10).items_start().overflow_x_scrollbar()
          .children(cols.map((c, i) => column(c, i, cols))));
  }
}
