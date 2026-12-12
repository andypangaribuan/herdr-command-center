// Open ports: what's listening on the shown space's machine, with the program behind each port.
// On this Mac a port opens straight in the browser. On a server, "Open" first forwards it to this Mac over ssh
// (ssh -f -N -L <local>:<target>:<port> <machine>), then opens http://localhost:<local>. Forwards stay up until
// stopped here (or the Mac sleeps/reboots). Forwarded ports come first; a search box filters by port, program or
// command (words split on spaces, each a regex); the bottom row forwards any port by hand ("5432", or
// "10.0.0.5:5432" for a host the server can reach), optionally to a chosen local port.
// The manual row also goes the other way ("To server": ssh -R <server port>:<host>:<port>): a port on this Mac
// (or a host the Mac reaches) shows up on the server as localhost:<server port>.
// Opened by work-tabs ("ports") as a dialog.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextView } from "gpui-base";
import { spaces, exec, props, theme, closeOverlay } from "herdr";
import * as fwd from "./forward.js";

// Text you can select and copy (⌘C): a TextView in place of a plain label; it takes the parent's size and color.
const esc = (x) => String(x ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const sel = (id, text, color) => { const v = TextView.html(id, `<span>${esc(text)}</span>`).selectable(true); return color ? v.text_color(color) : v; };


// Remote (Linux), with sudo when it's passwordless so every port shows its program: each listener as
// P port addr pid name cmd user age(s) unit description container-id service, then running containers as
// D id name image ports status networks.
const REMOTE = "S=\"\"; sudo -n true 2>/dev/null && S=\"sudo -n\"\n$S ss -ltnpH 2>/dev/null | while read -r st rq sq local peer rest; do\n  port=${local##*:}; addr=${local%:*}\n  pid=$(printf '%s' \"$rest\" | sed -n 's/.*pid=\\([0-9]*\\).*/\\1/p' | head -n1)\n  name=$(printf '%s' \"$rest\" | sed -n 's/.*((\"\\([^\"]*\\)\".*/\\1/p')\n  cmd=\"\"; user=\"\"; age=\"\"; unit=\"\"; desc=\"\"; ctr=\"\"\n  if [ -n \"$pid\" ]; then\n    cmd=$(ps -o args= -p \"$pid\" 2>/dev/null | cut -c1-200); user=$(ps -o user= -p \"$pid\" 2>/dev/null); age=$(ps -o etimes= -p \"$pid\" 2>/dev/null | tr -d ' ')\n    cg=$($S cat /proc/$pid/cgroup 2>/dev/null | tr '\\n' ' ')\n    ctr=$(printf '%s' \"$cg\" | sed -n 's/.*docker[-/]\\([0-9a-f]\\{64\\}\\).*/\\1/p')\n    if [ -z \"$ctr\" ]; then unit=$(printf '%s' \"$cg\" | sed -n 's/.*\\/\\([^/ ]*\\.service\\).*/\\1/p'); fi\n    [ -n \"$unit\" ] && desc=$(systemctl show -p Description --value \"$unit\" 2>/dev/null)\n  fi\n  svc=$(getent services \"$port/tcp\" 2>/dev/null | awk '{print $1}')\n  printf 'P\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' \"$port\" \"$addr\" \"$pid\" \"$name\" \"$cmd\" \"$user\" \"$age\" \"$unit\" \"$desc\" \"$ctr\" \"$svc\"\ndone\n{ docker ps --no-trunc --format 'D\\t{{.ID}}\\t{{.Names}}\\t{{.Image}}\\t{{.Ports}}\\t{{.Status}}\\t{{.Networks}}' 2>/dev/null || $S docker ps --no-trunc --format 'D\\t{{.ID}}\\t{{.Names}}\\t{{.Image}}\\t{{.Ports}}\\t{{.Status}}\\t{{.Networks}}' 2>/dev/null; }\n";

// This Mac: lsof (no units or cgroups here), then Docker Desktop's containers.
const LOCAL = "lsof -nP -iTCP -sTCP:LISTEN -Fpcn 2>/dev/null | awk '/^p/{pid=substr($0,2)} /^c/{c=substr($0,2)} /^n/{n=substr($0,2); i=match(n,/:[0-9]+$/); print substr(n,i+1) \"\\t\" substr(n,1,i-1) \"\\t\" pid \"\\t\" c}' | sort -u | while IFS=\"$(printf '\\t')\" read -r port addr pid name; do\n  printf 'P\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t\\t\\t\\t\\n' \"$port\" \"$addr\" \"$pid\" \"$name\" \"$(ps -o args= -p \"$pid\" 2>/dev/null | cut -c1-200)\" \"$(ps -o user= -p \"$pid\" 2>/dev/null)\" \"$(ps -o etime= -p \"$pid\" 2>/dev/null | tr -d ' ')\"\ndone\ndocker ps --no-trunc --format 'D\\t{{.ID}}\\t{{.Names}}\\t{{.Image}}\\t{{.Ports}}\\t{{.Status}}\\t{{.Networks}}' 2>/dev/null\n";

// Common ports /etc/services doesn't name (or this Mac, which has no getent).
const WELL = { 22: "ssh", 25: "smtp", 53: "dns", 80: "http", 443: "https", 2049: "nfs", 3000: "web dev", 3306: "mysql", 5000: "web dev",
  5173: "vite", 5355: "llmnr", 5432: "postgresql", 5672: "amqp", 6379: "redis", 7681: "ttyd", 8000: "http", 8080: "http", 8123: "clickhouse http",
  8443: "https", 8978: "cloudbeaver", 9000: "http", 9090: "prometheus", 9200: "elasticsearch", 11211: "memcached", 15672: "rabbitmq ui", 27017: "mongodb" };

const ago = (age) => {
  if (!age) return "";
  if (!/^\d+$/.test(age)) return age;  // macOS etime: [[dd-]hh:]mm:ss
  const s = Number(age), d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
};

// The ss/lsof rows and docker's list into one entry per port: who owns it (container, service, process),
// where it listens, and what it probably is.
function parsePorts(out) {
  const ctrs = [], byPort = new Map();
  for (const line of out.split("\n")) {
    const f = line.split("\t");
    if (f[0] === "D" && f[1]) ctrs.push({ id: f[1], name: f[2], image: f[3], ports: f[4] ?? "", status: f[5] ?? "", networks: f[6] ?? "" });
  }
  // Host port -> the container publishing it (and its port inside).
  const published = new Map();
  for (const c of ctrs) {
    for (const m of c.ports.matchAll(/(\[[^\]]*\]|[\d.]+|::)?:(\d+)(?:-(\d+))?->(\d+)(?:-(\d+))?\/tcp/g)) {
      const h0 = Number(m[2]), h1 = Number(m[3] ?? m[2]), c0 = Number(m[4]);
      for (let h = h0; h <= h1; h++) {
        const had = published.get(h);
        published.set(h, { c, cport: c0 + (h - h0), addrs: new Set([...(had?.addrs ?? []), m[1] ?? "0.0.0.0"]) });
      }
    }
  }
  for (const line of out.split("\n")) {
    const f = line.split("\t");
    if (f[0] !== "P") continue;
    const [, port, addr, pid, name, cmd, user, age, unit, desc, ctr, svc] = f, n = Number(port);
    if (!n) continue;
    const had = byPort.get(n);
    if (had) { had.addrs.add(addr); for (const [k, v] of Object.entries({ pid, name, cmd, user, age, unit, desc, ctr, svc })) had[k] ||= v; continue; }
    byPort.set(n, { port: n, addrs: new Set([addr]), pid, name, cmd, user, age, unit, desc, ctr, svc });
  }
  // Published ports with no listener of their own (docker without its userland proxy) still get a row.
  for (const [h, pub] of published) if (!byPort.has(h)) byPort.set(h, { port: h, addrs: pub.addrs, name: "", cmd: "" });
  for (const p of byPort.values()) {
    const pub = published.get(p.port), own = p.ctr ? ctrs.find((c) => c.id.startsWith(p.ctr)) : null;
    p.container = own ?? pub?.c ?? null;
    p.cport = pub?.cport ?? (Number(/-container-port (\d+)/.exec(p.cmd ?? "")?.[1]) || (own ? p.port : null));
    const addrs = [...p.addrs].map((a) => a.replace(/%.*$/, ""));
    p.local = addrs.every((a) => /^(127\.|\[::1\]|::1|localhost)/.test(a));
    p.wide = addrs.some((a) => /^(0\.0\.0\.0|\[::\]|::|\*)$/.test(a));
    p.addrText = addrs.join(", ");
    p.svc = p.svc || WELL[p.cport ?? p.port] || WELL[p.port] || "";
    if (p.container) { p.kind = "docker"; p.title = p.container.name; }
    else if (p.name === "docker-proxy") { p.kind = "docker"; p.title = "Docker port proxy"; }
    else if (p.unit && p.unit !== "docker.service") { p.kind = "service"; p.title = p.desc || p.unit.replace(/\.service$/, ""); }
    else if (p.name === "sshd") { p.kind = "ssh"; p.title = "SSH tunnel (a client's ssh -R)"; }
    else { p.kind = "process"; p.title = p.name || "Unknown program (no permission to see it)"; }
    p.detail = p.kind === "docker" && p.container
      ? [p.container.image, p.cport ? `port ${p.cport} inside` : "", p.container.status, p.container.networks && `network ${p.container.networks}`].filter(Boolean).join(" · ")
      : [p.unit && p.kind === "service" ? p.unit : "", p.name && p.name !== p.title ? p.name : "", p.pid && `pid ${p.pid}`, p.user, p.age && `running ${ago(p.age)}`].filter(Boolean).join(" · ");
    p.showCmd = p.kind !== "docker" && p.cmd && p.cmd !== p.name;
  }
  return [...byPort.values()].sort((a, b) => a.port - b.port);
}

// One search word as a case-insensitive regex; if it doesn't compile, as plain text.
function term(q) {
  try { const re = new RegExp(q, "i"); return (s) => re.test(s); }
  catch { const low = q.toLowerCase(); return (s) => s.toLowerCase().includes(low); }
}

export default class Ports extends View {
  init(_props, cx) {
    const space = spaces().find((s) => s.active);
    this.machine = props()?.machine !== undefined ? props().machine : space?.machine ?? null;
    this.ports = null;
    this.forwards = [];     // { pid, local, target, port, machine }
    this.busy = {};         // "target:port" -> "opening" | "stopping"
    this.error = null;
    this.note = null;
    this.query = "";
    this.search = InputState.new({ placeholder: "Search ports, programs, commands (regex)" });
    this.search.on("change", (_e, cx) => { this.query = this.search.value(); cx.notify(); });
    this.remote = InputState.new({ placeholder: this.machine ? "Port, or host:port the server can reach" : "Port" });
    this.local = InputState.new({ placeholder: "Local port (optional)" });
    // The other way: a Mac port to the server.
    this.dir = "L";
    this.macSrc = InputState.new({ placeholder: "Mac port, or host:port this Mac can reach" });
    this.srvDst = InputState.new({ placeholder: "Server port (optional)" });
    const submit = (_e, cx) => { this.manual(cx); cx.notify(); };
    for (const st of [this.remote, this.local, this.macSrc, this.srvDst]) st.on("submit", submit);
    this.search.focus();
    this.refresh(cx);
  }

  refresh(cx) {
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const r = this.machine
          ? await exec("sh", ["-c", REMOTE], { on: this.machine, timeout: 20000 })
          : await exec("sh", ["-c", LOCAL], { timeout: 20000 });
        this.ports = parsePorts(r.stdout);
        this.error = null;
      } catch (e) { this.error = `Couldn't read ports: ${e?.message ?? e}`; }
      await this.readForwards();
      this.loading = false;
      cx.notify();
    });
  }

  async readForwards() { this.forwards = await fwd.listForwards(); }

  forwardOf(port, target = "127.0.0.1") { return this.forwards.find((f) => f.dir === "L" && f.machine === this.machine && f.port === port && f.target === target); }

  // A port on this Mac (or a host it reaches) to the server, where it listens on localhost:<server port>.
  reverse({ target = "127.0.0.1", port, serverPort }, cx) {
    const key = `R:${serverPort}`;
    if (this.forwards.some((f) => f.dir === "R" && f.machine === this.machine && f.local === serverPort)) {
      this.note = `${this.machine}:${serverPort} is already forwarded`; this.noteError = true; return;
    }
    this.busy[key] = "opening"; this.note = null; this.noteError = false;
    cx.spawn(async (cx) => {
      try { this.note = (await fwd.startRemote({ machine: this.machine, target, port, serverPort })).note; await this.readForwards(); }
      catch (e) { this.note = `Couldn't forward to ${this.machine}: ${e?.message ?? e}`; this.noteError = true; }
      delete this.busy[key];
      cx.notify();
    });
  }

  // Forward target:port on this machine to a local port (wanted, or the same port if free, else +10000…), then open it.
  forward({ target = "127.0.0.1", port, wanted, openAfter = true }, cx) {
    const key = `${target}:${port}`;
    const had = this.forwardOf(port, target);
    if (had) { if (openAfter) exec("open", [`http://localhost:${had.local}`]); return; }
    this.busy[key] = "opening"; this.note = null; this.noteError = false;
    cx.spawn(async (cx) => {
      try {
        const { local, note } = await fwd.startLocal({ machine: this.machine, target, port, wanted });
        await this.readForwards();
        if (openAfter) exec("open", [`http://localhost:${local}`]);
        this.note = note;
      } catch (e) { this.note = `Couldn't forward ${key}: ${e?.message ?? e}`; this.noteError = true; }
      delete this.busy[key];
      cx.notify();
    });
  }

  open(row, cx) {
    if (!this.machine) { exec("open", [`http://localhost:${row.port}`]); return; }
    this.forward({ port: row.port }, cx);
  }

  // The bottom row: "5432", ":5432" or "host:5432", and an optional local port. Forwards without opening a browser.
  manual(cx) {
    if (!this.machine) { this.note = "Forwarding is for servers: this space is on this Mac"; this.noteError = true; return; }
    if (this.dir === "R") {
      const m = /^\s*(?:([^\s:]+))?:?(\d{1,5})\s*$/.exec(this.macSrc.value());
      const port = Number(m?.[2]), sp = this.srvDst.value().trim() ? Number(this.srvDst.value().trim()) : port;
      if (!m || !port || port > 65535) { this.note = "Type a Mac port (3000) or host:port (192.168.1.5:3000)"; this.noteError = true; return; }
      if (!(sp > 0 && sp <= 65535)) { this.note = "The server port must be a number up to 65535"; this.noteError = true; return; }
      this.reverse({ target: m[1] && m[1] !== "localhost" ? m[1] : "127.0.0.1", port, serverPort: sp }, cx);
      this.macSrc.set_value(""); this.srvDst.set_value("");
      return;
    }
    const m = /^\s*(?:([^\s:]+))?:?(\d{1,5})\s*$/.exec(this.remote.value());
    const port = Number(m?.[2]), local = this.local.value().trim() ? Number(this.local.value().trim()) : null;
    if (!m || !port || port > 65535) { this.note = "Type a port (5432) or host:port (10.0.0.5:5432)"; this.noteError = true; return; }
    if (local !== null && !(local > 0 && local <= 65535)) { this.note = "The local port must be a number up to 65535"; this.noteError = true; return; }
    this.forward({ target: m[1] && m[1] !== "localhost" ? m[1] : "127.0.0.1", port, wanted: local, openAfter: false }, cx);
    this.remote.set_value(""); this.local.set_value("");
  }

  stop(f, cx) {
    const key = f.dir === "R" ? `R:${f.local}` : `${f.target}:${f.port}`;
    this.busy[key] = "stopping";
    cx.spawn(async (cx) => {
      await fwd.stopForward(f);
      await this.readForwards();
      delete this.busy[key];
      this.note = f.dir === "R" ? `Stopped ${f.machine}:${f.local}` : `Stopped forwarding ${f.target === "127.0.0.1" ? `:${f.port}` : `${f.target}:${f.port}`}`; this.noteError = false;
      cx.notify();
    });
  }

  render(cx) {
    const t = theme();
    const words = this.query.trim().split(/\s+/).filter(Boolean).map(term);
    const hit = (...texts) => !words.length || words.some((w) => texts.some((x) => x && w(String(x))));
    const btn = (id, label, on, primary, disabled) => div().id(id).flex_none().px(9).py(3).rounded(5).text_size(11.5).cursor_pointer()
      .border_1().border_color(primary ? t.accent : t.border).text_color(primary ? t.accent : t.muted).opacity(disabled ? 0.5 : 1)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { if (!disabled) { on(cx); cx.notify(); } }).child(label);
    const head = (text) => div().px(8).pt(8).pb(3).text_size(11).font_semibold().text_color(t.dim).child(text);
    const program = (port) => (this.ports ?? []).find((p) => p.port === port);

    // Forwarded first: this machine's, then other machines'.
    const fwds = this.forwards.filter((f) => {
      const p = f.dir === "L" && f.target === "127.0.0.1" ? program(f.port) : null;
      return hit(`:${f.port}`, String(f.port), String(f.local), f.target, f.machine, p?.title, p?.name, p?.cmd, p?.detail);
    }).sort((a, b) => Number(b.machine === this.machine) - Number(a.machine === this.machine) || a.local - b.local);
    // Shown above already: our -L sources and the server ports our -R forwards listen on (sshd's).
    const forwardedHere = new Set(this.forwards.filter((f) => f.machine === this.machine && (f.dir === "R" || f.target === "127.0.0.1")).map((f) => (f.dir === "R" ? f.local : f.port)));
    const listening = (this.ports ?? []).filter((p) => !forwardedHere.has(p.port) && hit(`:${p.port}`, String(p.port), p.title, p.name, p.cmd, p.detail, p.svc, p.unit, p.kind, p.addrText, p.container?.name, p.container?.image));

    const revRow = (f) => {
      const here = f.machine === this.machine, busy = this.busy[`R:${f.local}`];
      const what = f.target === "127.0.0.1" ? `this Mac :${f.port}` : `${f.target}:${f.port}`;
      return h_flex().id(`rv-${f.pid}`).min_h(38).flex_none().px(8).py(4).gap(10).items_center().rounded(6).bg(t.ansi5 + "14").hover((s) => s.bg(t.hover))
        .child(div().w(118).flex_none().whitespace_nowrap().font_semibold().child(sel(`rvl-${f.pid}`, `${here ? "server" : f.machine}:${f.local}`, t.ansi5)))
        .child(div().flex_none().text_color(t.dim).child("←"))
        .child(v_flex().flex_1().min_w(0)
          .child(div().font_semibold().child(sel(`rvw-${f.pid}`, what)))
          .child(div().text_size(11).child(sel(`rvd-${f.pid}`, `on ${f.machine} as localhost:${f.local}`, t.dim))))
        .child(btn(`stop-${f.pid}`, busy === "stopping" ? "Stopping…" : "Stop", (cx) => this.stop(f, cx), false, Boolean(busy)));
    };
    const fwdRow = (f) => {
      if (f.dir === "R") return revRow(f);
      const here = f.machine === this.machine, p = here && f.target === "127.0.0.1" ? program(f.port) : null, key = `${f.target}:${f.port}`, busy = this.busy[key];
      const what = f.target === "127.0.0.1" ? `:${f.port}` : `${f.target}:${f.port}`;
      return h_flex().id(`fw-${f.pid}`).min_h(38).flex_none().px(8).py(4).gap(10).items_center().rounded(6).bg(t.done + "14").hover((s) => s.bg(t.hover))
        .child(div().w(118).flex_none().whitespace_nowrap().font_semibold().child(sel(`fwl-${f.pid}`, `localhost:${f.local}`, t.done)))
        .child(div().flex_none().text_color(t.dim).child("→"))
        .child(v_flex().flex_1().min_w(0)
          .child(h_flex().gap(6).items_center()
            .child(div().flex_none().font_semibold().child(sel(`fww-${f.pid}`, what)))
            .child(div().flex_1().min_w(0).child(sel(`fwt-${f.pid}`, p?.title || p?.name || (here ? "" : f.machine), t.muted))))
          .when(Boolean(p?.detail || p?.cmd), (el) => el.child(div().text_size(11).child(sel(`fwd-d-${f.pid}`, p.detail || p.cmd, t.dim)))))
        .child(btn(`stop-${f.pid}`, busy === "stopping" ? "Stopping…" : "Stop", (cx) => this.stop(f, cx), false, Boolean(busy)))
        .child(btn(`open-fw-${f.pid}`, "Open", () => exec("open", [`http://localhost:${f.local}`]), true, false));
    };
    const KIND = { docker: ["docker", t.ansi4], service: ["service", t.ansi2], ssh: ["ssh tunnel", t.ansi5], process: ["process", t.muted] };
    const tag = (text, color) => div().flex_none().px(6).h(17).rounded(4).flex().items_center().text_size(10.5).font_medium().bg(color + "22").text_color(color).child(text);
    const portRow = (p) => {
      const busy = this.busy[`127.0.0.1:${p.port}`], [kindText, kindColor] = KIND[p.kind] ?? KIND.process;
      const reach = p.local ? ["this server only", t.dim] : p.wide ? ["open to the network", t.ansi3] : [`only on ${p.addrText}`, t.muted];
      const id = (k) => `${k}-${p.port}`;
      // Everything about the port, for the Copy button.
      const all = [`port ${p.port}${p.cport && p.cport !== p.port ? ` (inside ${p.cport})` : ""}`, p.title, p.detail, `${reach[0]}: ${p.addrText}`, p.showCmd ? p.cmd : ""].filter(Boolean).join("\n");
      return h_flex().id(`port-${p.port}`).flex_none().px(8).py(7).gap(10).items_start().rounded(6).hover((s) => s.bg(t.hover))
        .child(v_flex().w(70).flex_none().gap(2)
          .child(div().font_semibold().text_size(13).text_color(t.foreground).child(sel(id("p"), `:${p.port}`)))
          .when(Boolean(p.cport) && p.cport !== p.port, (el) => el.child(div().text_size(10.5).text_color(t.dim).child(sel(id("cp"), `→ ${p.cport}`, t.dim)))))
        .child(v_flex().flex_1().min_w(0).gap(3)
          .child(h_flex().gap(6).items_center().min_w(0)
            .child(div().flex_shrink(1).min_w(0).font_semibold().text_color(t.foreground).child(sel(id("t"), p.title)))
            .child(tag(kindText, kindColor))
            .when(Boolean(p.svc), (el) => el.child(tag(p.svc, t.muted))))
          .when(Boolean(p.detail), (el) => el.child(div().text_size(11.5).text_color(t.muted).child(sel(id("d"), p.detail, t.muted))))
          .child(h_flex().gap(6).items_start().text_size(11)
            .child(div().flex_none().text_color(reach[1]).child(reach[0]))
            .child(div().flex_1().min_w(0).text_color(t.dim).child(sel(id("a"), p.addrText, t.dim))))
          .when(Boolean(p.showCmd), (el) => el.child(div().text_size(11).text_color(t.dim).child(sel(id("c"), p.cmd, t.dim)))))
        .child(btn(`copy-${p.port}`, this.copied === p.port ? "Copied" : "Copy", (cx) => { cx.write_to_clipboard(all); this.copied = p.port; }, false, false))
        .when(Boolean(this.machine), (el) => el.child(btn(`fwd-${p.port}`, busy ? "Forwarding…" : "Forward", (cx) => this.forward({ port: p.port, openAfter: false }, cx), false, Boolean(busy))))
        .child(btn(`open-${p.port}`, busy === "opening" ? "Forwarding…" : "Open", (cx) => this.open(p, cx), true, Boolean(busy)));
    };
    const dirSeg = (d, label) => div().id(`dir-${d}`).px(8).h(22).flex().items_center().rounded(4).text_size(11.5).cursor_pointer()
      .bg(this.dir === d ? t.selected : t.popover).text_color(this.dir === d ? t.foreground : t.muted).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { this.dir = d; (d === "L" ? this.remote : this.macSrc).focus(); cx.notify(); }).child(label);
    const field = (state, w) => h_flex().h(30).px(8).items_center().rounded(6).border_1().border_color(t.border).bg(t.background)
      .when(Boolean(w), (el) => el.w(w).flex_none()).when(!w, (el) => el.flex_1().min_w(0))
      .child(Input.new(state).flex_1().h(26).text_size(12.5));

    return v_flex().id("ports").size_full().bg(t.popover).text_size(12.5)
      .on_key_down((e) => { if (e.key === "escape") closeOverlay(props()?.overlay); })
      .child(h_flex().h(40).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(svg("mods/ports/plug.svg").size(15).text_color(t.muted))
        .child(div().font_semibold().child("Open ports"))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(this.machine ?? "this computer"))
        .child(btn("ports-refresh", this.loading ? "Loading…" : "Refresh", (cx) => this.refresh(cx), false, this.loading)))
      .child(h_flex().flex_none().mx(10).mt(8).h(32).px(8).gap(8).items_center().rounded(7).border_1().border_color(t.border).bg(t.background)
        .child(svg("mods/find-files/search.svg").size(13).flex_none().text_color(t.muted))
        .child(Input.new(this.search).flex_1().h(28).text_size(12.5)))
      .when(Boolean(this.note), (el) => el.child(div().px(12).pt(6).text_size(11.5).text_color(this.noteError ? t.blocked : t.done).child(this.note)))
      .when(Boolean(this.error), (el) => el.child(div().px(12).py(8).text_color(t.blocked).child(this.error)))
      .child(v_flex().id("ports-list").flex_1().min_h(0).overflow_y_scrollbar().px(6).pb(6).gap(2)
        .when(fwds.length > 0, (el) => el.child(head(`FORWARDED (${fwds.length})`)).children(fwds.map(fwdRow)))
        .child(head(this.ports === null ? "LISTENING" : `LISTENING (${listening.length})`))
        .when(this.ports === null && !this.error, (el) => el.child(div().px(8).py(4).text_color(t.dim).child("Reading ports…")))
        .when(this.ports !== null && !listening.length, (el) => el.child(div().px(8).py(4).text_color(t.dim).child(words.length ? "No port matches" : "Nothing is listening")))
        .children(listening.map(portRow)))
      .when(Boolean(this.machine), (el) => el.child(v_flex().flex_none().px(10).py(8).gap(6).border_t(1).border_color(t.border)
        .child(h_flex().gap(8).items_center()
          .child(h_flex().flex_none().p(2).gap(2).rounded(6).border_1().border_color(t.border)
            .child(dirSeg("L", "To this Mac")).child(dirSeg("R", "To server")))
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(this.dir === "L"
            ? `A port on ${this.machine} → this Mac (Enter)`
            : `A port on this Mac → ${this.machine}, as its localhost:<port> (Enter)`)))
        .child(h_flex().gap(6).items_center()
          .child(field(this.dir === "L" ? this.remote : this.macSrc))
          .child(div().text_color(t.dim).child("→"))
          .child(field(this.dir === "L" ? this.local : this.srvDst, 170))
          .child(btn("manual-fwd", "Forward", (cx) => this.manual(cx), true, false)))));
  }
}
