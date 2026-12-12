// The Files panel's right-click menu. props: { items: [{ op, label, icon, danger, sep }], key, overlay }.
// A choice goes back to files-edit as shared "files-edit.menu" { op, key, at }.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, theme, closeOverlay, setShared } from "herdr";

export default class FilesMenu extends View {
  init(_props, cx) {
    this.at = -1;
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  choose(i) {
    const p = props(), it = p?.items?.[i];
    if (!it) return;
    closeOverlay(p.overlay);
    setShared("files-edit.menu", { op: it.op, key: p.key, at: Date.now() });
  }

  render() {
    const t = theme(), list = props()?.items ?? [];
    return v_flex().id("files-menu").track_focus(this.handle).w_full().min_h(0).p(5).bg(t.popover).text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.at = (this.at + 1) % list.length;
        else if (e.key === "up") this.at = (this.at + list.length - 1) % list.length;
        else if (e.key === "enter") this.choose(Math.max(this.at, 0));
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.notify();
      })
      .children(list.map((it, i) => v_flex()
        .when(Boolean(it.sep), (el) => el.child(div().mx(7).my(4).h(1).bg(t.border)))
        .child(h_flex().id(`fm-${i}`).h(30).px(8).gap(9).rounded(7).items_center().cursor_pointer()
          .text_color(it.danger ? t.blocked : t.foreground)
          .when(i === this.at, (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .on_click(() => this.choose(i))
          .child(svg(it.icon).size(14).flex_none().text_color(it.danger ? t.blocked : t.muted))
          .child(div().flex_1().child(it.label)))));
  }
}
