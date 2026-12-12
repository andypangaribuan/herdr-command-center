// Ctrl+Tab space switcher with a regex search box. It stays open until you pick or press Esc.
// Tab / Shift+Tab, ↑ / ↓ and Ctrl+Tab move; Enter or a click switches. Opened by work-tabs ("spaces").

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { spaces, props, theme, shared, run, closeOverlay, nextCommand } from "herdr";

// The sidebar's avatar colors (copied from Herdr's spaces mod).
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
const initial = (name) => [...(name ?? "")][0]?.toUpperCase() ?? "?";

// One search word as a case-insensitive regex; if it doesn't compile, as plain text.
function term(q) {
  try { const re = new RegExp(q, "i"); return { test: (s) => re.test(s), bad: false }; }
  catch { const low = q.toLowerCase(); return { test: (s) => s.toLowerCase().includes(low), bad: true }; }
}

// The query split on spaces: a space matches if any word does, and ranks by how many words match.
function matcher(q) {
  const words = q.split(/\s+/).filter(Boolean).map(term);
  return {
    words,
    bad: words.some((w) => w.bad),
    score: (...texts) => words.length ? words.filter((w) => texts.some((x) => w.test(x))).length : 1,
  };
}

export default class SpaceSwitch extends View {
  init(_props, cx) {
    this.done = false;
    this.query = "";
    const list = spaces(), now = list.findIndex((s) => s.active);
    // Start on the next space (Ctrl+Shift+Tab: the previous one), so Ctrl+Tab, Enter flips to it.
    this.selId = list.length ? list[(now + (props()?.back ? list.length - 1 : 1) + list.length) % list.length]?.id : null;
    this.input = InputState.new({ placeholder: "Search spaces (regex)", value: props()?.query ?? "" });
    this.query = props()?.query ?? "";
    if (this.query) this.selId = this.shown()[0]?.id ?? null;
    this.input.on("change", (_e, cx) => { this.query = this.input.value(); this.selId = this.shown()[0]?.id ?? null; cx.notify(); });
    this.input.on("submit", () => this.choose(this.selId));
    this.input.focus();
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "next") this.move(1);
        else if (c === "prev") this.move(-1);
        cx.notify();
      }
    });
  }

  shown() {
    const m = matcher(this.query.trim());
    return spaces().map((s, i) => ({ s, i, n: m.score(s.name, s.machine ?? "this computer") }))
      .filter((x) => x.n > 0)
      .sort((a, b) => b.n - a.n || a.i - b.i)   // most words matched first, then sidebar order
      .map((x) => x.s);
  }

  move(by) {
    const list = this.shown();
    if (!list.length) return;
    const i = Math.max(0, list.findIndex((s) => s.id === this.selId));
    this.selId = list[(i + by + list.length) % list.length].id;
  }

  close() {
    if (this.done) return;
    this.done = true;
    closeOverlay(props()?.overlay);
  }

  choose(id) {
    const s = spaces().find((x) => x.id === id);
    if (!s) return;
    this.close();
    if (!s.active) run("space.select", { id: s.id });
  }

  render() {
    const t = theme(), colors = shared("space.colors") ?? {};
    const list = this.shown(), bad = matcher(this.query.trim()).bad;
    if (list.length && !list.some((s) => s.id === this.selId)) this.selId = list[0].id;
    return v_flex().id("space-switch").size_full().p(6).gap(4).bg(t.popover).text_size(13.5)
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
        .child(svg("mods/workspace-chrome/search.svg").size(14).flex_none().text_color(t.muted))
        .child(Input.new(this.input).flex_1().h(28).text_size(13.5))
        .when(bad, (el) => el.child(div().flex_none().text_size(11).text_color(t.blocked).child("not a regex · plain text"))))
      .child(v_flex().id("space-switch-list").flex_1().min_h(0).gap(2).overflow_y_scrollbar()
        .when(!list.length, (el) => el.child(div().px(10).py(8).text_size(12.5).text_color(t.dim).child("No space matches")))
        .children(list.map((s) => {
          const c = colors[s.id] ?? "ansi6", fill = c.startsWith("#") ? c : (MARK[c] ?? t[c] ?? t.accent);
          return h_flex().id(`sw-${s.id}`).h(36).flex_none().px(8).gap(10).items_center().rounded(8).cursor_pointer()
            .when(s.id === this.selId, (el) => el.bg(t.selected))
            .hover((st) => st.bg(t.hover))
            .on_click(() => this.choose(s.id))
            .child(div().size(22).flex_none().rounded(6).bg(fill).flex().items_center().justify_center()
              .text_size(12).font_semibold().text_color("#ffffff").child(initial(s.name)))
            .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(s.name))
            // What its agents are doing: the same signals as the sidebar.
            .when(s.status === "blocked", (el) => el.child(div().flex_none().px(6).h(18).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you")))
            .when(s.status === "done", (el) => el.child(h_flex().flex_none().gap(5).items_center().text_size(10.5).text_color(t.done).child(div().size(6).rounded(3).bg(t.done)).child("done")))
            .when(s.status === "working", (el) => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
            .when(s.active, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("current")));
        })));
  }
}
