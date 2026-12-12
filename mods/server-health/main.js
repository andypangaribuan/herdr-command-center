// Servers page (the layout's center stack, beside Terminals and Board): one card per connected machine with CPU,
// memory, swap, disks, network, uptime, OS, Docker and warnings (reboot needed, failed services, stopped
// containers). Click a card for details: top processes, containers with live CPU/memory, every disk and its
// biggest folders. Read once a minute over herdr-core (Linux /proc, df, ps, docker); the open server every 15s.
// Going red (disk/memory ≥ 90%, CPU ≥ 90% twice in a row) posts a toast once.
// Port forwarding (both ways, through ./forward.js, a copy of ports/forward.js: the same forwards as the Open ports dialog): every
// server's forwards on the overview, one server's on its detail page, each with a form to add one and Stop buttons.
// Saved forwards (☆ Save, kept in localStorage "saved-forwards") reopen when this page loads and reconnect when they
// drop or the Mac wakes; Stop pauses one. Containers: Logs / Shell open a terminal tab on the server, Restart / Stop /
// Start ask "Sure?" first. Graphs: the last hour of CPU, memory and network (localStorage "hist"). Reboot needed:
// why (packages, kernel), then a confirmed reboot that waits until the server answers again.
// Opened by the top bar's Servers segment, ⌘⌥S (work-tabs "servers") or the palette.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextView } from "gpui-base";
import { machines, spaces, exec, theme, run, notify, window, checking, settings, openOverlay } from "herdr";
import * as fwd from "./forward.js";

// Selectable text (copy with ⌘C); color goes on the TextView itself (no CSS in its HTML).
const esc = (x) => String(x ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const sel = (id, text, color) => { const v = TextView.html(id, `<span>${esc(text)}</span>`).selectable(true); return color ? v.text_color(color) : v; };

const PROBE = "snap() { head -1 /proc/stat; awk 'NR>2{gsub(\":\",\" \");if($1!=\"lo\" && $1 !~ /^(veth|docker|br-|virbr|cni|flannel|cali)/){r+=$2;t+=$10}}END{printf \"net %.0f %.0f\\n\",r,t}' /proc/net/dev; }\na=$(snap); sleep 1; b=$(snap)\necho \"$a\n$b\" | awk '/^cpu /{n++; t=0; for(i=2;i<=NF;i++)t+=$i; T[n]=t; I[n]=$5+$6} /^net /{m++; R[m]=$2; X[m]=$3}\n  END{dt=T[2]-T[1]; if(dt>0) printf \"cpu|%d\\n\", 100*(dt-(I[2]-I[1]))/dt; printf \"net|%.0f|%.0f\\n\", R[2]-R[1], X[2]-X[1]}'\nawk '/^MemTotal/{t=$2}/^MemAvailable/{a=$2}/^SwapTotal/{st=$2}/^SwapFree/{sf=$2}END{printf \"mem|%d|%d|%d|%d\\n\", t/1024, (t-a)/1024, st/1024, (st-sf)/1024}' /proc/meminfo\ndf -P -x tmpfs -x devtmpfs -x overlay -x squashfs -x efivarfs -x nfs -x nfs4 -x fuse.sshfs 2>/dev/null | awk 'NR>1 && !seen[$1]++ {gsub(\"%\",\"\",$5); printf \"disk|%s|%s|%d|%d|%d\\n\", $6, $5, $2/1024, $3/1024, $4/1024}'\ndf -Pi / 2>/dev/null | awk 'NR==2{gsub(\"%\",\"\",$5); print \"inode|\" $5}'\necho \"load|$(cut -d' ' -f1-3 /proc/loadavg | tr ' ' '|')|$(nproc)\"\necho \"up|$(cut -d' ' -f1 /proc/uptime)\"\n. /etc/os-release 2>/dev/null; echo \"os|$PRETTY_NAME|$(uname -r)\"\necho \"failed|$(systemctl --failed --no-legend --plain 2>/dev/null | awk '{print $1}' | head -5 | tr '\\n' ' ')\"\n[ -f /var/run/reboot-required ] && echo \"reboot|1|$(stat -c %Y /var/run/reboot-required 2>/dev/null)|$(sort -u /var/run/reboot-required.pkgs 2>/dev/null | head -30 | tr '\\n' ' ')\"\necho \"kern|$(ls -1 /boot/vmlinuz-* 2>/dev/null | sed 's#.*/vmlinuz-##' | sort -V | tail -1)\"\necho \"procs|$(ls -d /proc/[0-9]* 2>/dev/null | wc -l)\"\nps -eo pid=,pcpu=,pmem=,rss=,comm= --sort=-pcpu 2>/dev/null | head -6 | awk '{printf \"pcpu|%s|%s|%s|%d|%s\\n\",$1,$2,$3,$4/1024,$5}'\nps -eo pid=,pcpu=,pmem=,rss=,comm= --sort=-rss 2>/dev/null | head -6 | awk '{printf \"pmem|%s|%s|%s|%d|%s\\n\",$1,$2,$3,$4/1024,$5}'\nif command -v docker >/dev/null 2>&1; then docker ps -a --format 'ctr|{{.Names}}|{{.State}}|{{.Status}}|{{.Image}}|{{.Ports}}' 2>/dev/null | head -60; fi\n";
const STATS = `docker stats --no-stream --format '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}|{{.MemPerc}}|{{.NetIO}}' 2>/dev/null`;
// Biggest folders on one disk (stays on that filesystem); with passwordless sudo when there is one, so nothing is hidden.
const DU = `S=""; sudo -n true 2>/dev/null && S="sudo -n"; $S du -x -m -d1 "$1" 2>/dev/null | sort -rn | head -n 13`;
const EVERY = 60_000, DETAIL_EVERY = 15_000, CARD = 340, GAP = 12;
const HOUR = 3_600_000, BUCKETS = 60;
// docker, or sudo docker when the user isn't in the docker group (passwordless sudo only).
const DOCKER = `D=docker; docker ps -q >/dev/null 2>&1 || D="sudo -n docker"`;
const CTR_ACT = `${DOCKER}; $D "$1" "$2" 2>&1`;
// Checks sudo first, then reboots two seconds later so this command can answer before the connection drops.
const REBOOT = `S=""; [ "$(id -u)" = 0 ] || S="sudo -n"; $S true 2>/dev/null || { echo NOSUDO; exit 1; }; nohup sh -c "sleep 2; $S systemctl reboot || $S reboot" >/dev/null 2>&1 & echo OK`;
const safeName = (n) => /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(n);
const fkey = (f) => `${f.dir}|${f.machine}|${f.target}|${f.port}|${f.local}`;
const dur = (ms) => { const s = Math.round(ms / 1000); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`; };
const since = (ms) => { const d = Math.floor((Date.now() - ms) / 86_400_000); return d <= 0 ? "since today" : d === 1 ? "since yesterday" : `for ${d} days`; };

function parse(out) {
  const h = { disks: [], failed: [], topCpu: [], topMem: [], ctrs: [] };
  for (const line of out.split("\n")) {
    const f = line.split("|"), k = f[0];
    if (k === "cpu") h.cpu = Number(f[1]);
    else if (k === "net") { h.rx = Number(f[1]); h.tx = Number(f[2]); }
    else if (k === "mem") { h.memMb = Number(f[1]); h.memUsed = Number(f[2]); h.swapMb = Number(f[3]); h.swapUsed = Number(f[4]); }
    else if (k === "disk") h.disks.push({ path: f[1], used: Number(f[2]), sizeMb: Number(f[3]), usedMb: Number(f[4]), freeMb: Number(f[5]) });
    else if (k === "inode") h.inode = Number(f[1]);
    else if (k === "load") { h.load = [f[1], f[2], f[3]]; h.cores = Number(f[4]); }
    else if (k === "up") h.up = Number(f[1]);
    else if (k === "os") { h.os = f[1]; h.kernel = f[2]; }
    else if (k === "failed") h.failed = (f[1] ?? "").trim().split(/\s+/).filter(Boolean);
    else if (k === "reboot") { h.reboot = true; h.rebootSince = Number(f[2]) * 1000 || null; h.rebootPkgs = (f[3] ?? "").trim().split(/\s+/).filter(Boolean); }
    else if (k === "kern") h.newestKernel = f[1] || null;
    else if (k === "procs") h.procs = Number(f[1]);
    else if (k === "pcpu" || k === "pmem") (k === "pcpu" ? h.topCpu : h.topMem).push({ pid: f[1], cpu: Number(f[2]), mem: Number(f[3]), rssMb: Number(f[4]), name: f[5] });
    else if (k === "ctr") h.ctrs.push({ name: f[1], state: f[2], status: f[3], image: f[4], ports: ctrPorts(f[5] ?? "") });
  }
  h.mem = h.memMb ? Math.round((100 * h.memUsed) / h.memMb) : undefined;
  h.mainDisks = h.disks.filter((d) => !/^\/boot/.test(d.path));
  h.disk = h.mainDisks.reduce((m, d) => (d.used > (m?.used ?? -1) ? d : m), null);
  return h;
}

// docker's Ports column, shortened: published host ports ("5432", "15300→8123" when the inside port differs,
// "9000-9001" ranges, "/udp" when not TCP) and ports only open inside the container's network.
function ctrPorts(text) {
  const pub = new Set(), inner = new Set();
  for (const part of text.split(/,\s*/)) {
    const m = /:(\d+)(?:-(\d+))?->(\d+)(?:-(\d+))?\/(tcp|udp)/.exec(part);
    if (m) {
      const host = m[2] ? `${m[1]}-${m[2]}` : m[1], inside = m[4] ? `${m[3]}-${m[4]}` : m[3];
      pub.add(`${host === inside ? host : `${host}→${inside}`}${m[5] === "udp" ? "/udp" : ""}`);
      continue;
    }
    const e = /^\s*(\d+(?:-\d+)?)\/(tcp|udp)\s*$/.exec(part);
    if (e) inner.add(`${e[1]}${e[2] === "udp" ? "/udp" : ""}`);
  }
  return { pub: [...pub], inner: [...inner] };
}

const mb = (v) => (v === undefined || Number.isNaN(v) ? "–" : v >= 1024 * 1024 ? `${(v / 1048576).toFixed(1)} TB` : v >= 1024 ? `${(v / 1024).toFixed(v >= 10240 ? 0 : 1)} GB` : `${Math.round(v)} MB`);
const rate = (b) => (b === undefined || Number.isNaN(b) ? "–" : b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB/s` : b >= 1024 ? `${(b / 1024).toFixed(1)} KB/s` : `${b} B/s`);
function uptime(s) {
  if (!s) return "–";
  const d = Math.floor(s / 86400), hr = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d >= 365 ? `${Math.floor(d / 365)}y ${d % 365}d` : d ? `${d}d ${hr}h` : hr ? `${hr}h ${m}m` : `${m}m`;
}
const ago = (at) => { const s = Math.round((Date.now() - at) / 1000); return s < 5 ? "just now" : s < 60 ? `${s}s ago` : `${Math.round(s / 60)}m ago`; };

export default class ServerHealth extends View {
  init(_props, cx) {
    this.data = {};      // machine -> parsed reading + at, or { error, at }
    this.stats = {};     // machine -> { container name -> { cpu, mem, memPct, net } }
    this.du = {};        // "machine|path" -> { busy, rows: [{ mb, path }], error }
    this.sel = null;     // the machine shown in detail
    this.alerted = {};   // machine -> Set of what's red (toasted once)
    this.hot = {};       // machine -> CPU readings ≥ 90 in a row
    this.width = 1000;
    // Port forwarding form: direction, the machine (overview only; detail uses the shown one), and its fields.
    this.forwards = [];
    this.fdir = "L";
    this.fmachine = null;
    this.fbusy = false;
    this.fnote = null;
    this.fIn = {
      L: [InputState.new({ placeholder: "Server port, or host:port it can reach" }), InputState.new({ placeholder: "Mac port (optional)" })],
      R: [InputState.new({ placeholder: "Mac port, or host:port this Mac reaches" }), InputState.new({ placeholder: "Server port (optional)" })],
    };
    for (const st of [...this.fIn.L, ...this.fIn.R]) st.on("submit", (_e, cx) => { this.addForward(cx); cx.notify(); });
    // Saved forwards [{ machine, dir, target, port, local, paused }], their retry state, and the last hour of readings.
    try { this.saved = JSON.parse(localStorage.getItem("saved-forwards") ?? "[]"); } catch { this.saved = []; }
    this.retry = {};     // fkey -> { busy, n, next, error }
    try { this.hist = JSON.parse(localStorage.getItem("hist") ?? "{}"); } catch { this.hist = {}; }
    this.confirm = null; // "machine|container|action" or "reboot|machine", armed for 5 s
    this.ctrBusy = {};   // "machine|container" -> what's running
    this.ctrNote = {};   // machine -> { text, error }
    this.rb = {};        // machine -> { phase: "sending" | "waiting" | "back" | "late" | "error", at, text }
    if (checking()) return;
    this.readForwards(cx);
    this.tick = Date.now();
    // Every 10 s: forwards (and reconnecting saved ones), and servers that are rebooting. A long gap between ticks
    // means the Mac slept: saved forwards from before are likely dead though ssh hasn't noticed, so restart them.
    cx.timer.every(10_000, (cx) => {
      const slept = Date.now() - this.tick > 60_000;
      this.tick = Date.now();
      if (slept) this.restartSaved(cx);
      else if (window()?.visible !== false || this.saved.some((s) => !s.paused)) this.readForwards(cx);
      for (const name of Object.keys(this.rb)) if (this.rb[name].phase === "waiting") this.waitBack(name, cx);
    });
    this.poll(cx);
    cx.timer.every(EVERY, (cx) => { if (window()?.visible !== false) this.poll(cx); });
    cx.timer.every(DETAIL_EVERY, (cx) => { if (this.sel && window()?.visible !== false) this.pollOne(this.sel, cx, true); });
    cx.timer.every(15_000, (cx) => cx.notify()); // "updated 30s ago"
  }

  readForwards(cx) {
    cx.spawn(async (cx) => { this.setForwards(await fwd.listForwards()); cx.notify(); this.keepAlive(cx); });
  }

  // ── saved forwards ──
  savedOf(f) { return this.saved.find((s) => fkey(s) === fkey(f)); }
  running(s) { return this.forwards.find((f) => fkey(f) === fkey(s)); }
  saveSaved() { localStorage.setItem("saved-forwards", JSON.stringify(this.saved)); }
  toggleSave(f) {
    if (this.savedOf(f)) this.saved = this.saved.filter((s) => fkey(s) !== fkey(f));
    else this.saved.push({ machine: f.machine, dir: f.dir, target: f.target, port: f.port, local: f.local, paused: false });
    this.saveSaved();
  }
  setPaused(s, paused, cx) {
    const it = this.saved.find((x) => fkey(x) === fkey(s));
    if (!it) return;
    it.paused = paused; this.saveSaved();
    delete this.retry[fkey(s)];
    if (!paused) this.keepAlive(cx);
  }

  // Start every saved, unpaused forward that isn't running, backing off after failures (15 s, 30 s, … 5 min).
  keepAlive(cx) {
    for (const s of this.saved) {
      const k = fkey(s), r = this.retry[k] ?? {};
      if (s.paused || this.running(s) || r.busy || (r.next && Date.now() < r.next)) continue;
      this.retry[k] = { ...r, busy: true };
      cx.spawn(async (cx) => {
        try {
          if (s.dir === "L") await fwd.startLocal({ machine: s.machine, target: s.target, port: s.port, wanted: s.local });
          else await fwd.startRemote({ machine: s.machine, target: s.target, port: s.port, serverPort: s.local });
          delete this.retry[k];
        } catch (e) {
          const n = (r.n ?? 0) + 1;
          this.retry[k] = { n, next: Date.now() + Math.min(300_000, 15_000 * 2 ** (n - 1)), error: String(e?.message ?? e).split("\n")[0] };
        }
        this.setForwards(await fwd.listForwards());
        cx.notify();
      });
    }
  }

  // After the Mac wakes: kill the saved forwards that are still "running" (not as a person's Stop), then reconnect.
  restartSaved(cx) {
    cx.spawn(async (cx) => {
      const list = await fwd.listForwards();
      const stale = list.filter((f) => this.saved.some((s) => !s.paused && fkey(s) === fkey(f)));
      for (const f of stale) { try { await exec("kill", [String(f.pid)]); } catch {} }
      this.forwards = list.filter((f) => !stale.includes(f));
      this.setForwards(await fwd.listForwards());
      cx.notify();
      this.keepAlive(cx);
    });
  }

  // A forward that's gone but wasn't stopped with a Stop button (here or in the ports dialog) stopped on its own:
  // say so. The person's own stops show nothing.
  // Saved ones aren't reported: they reconnect. A saved one stopped in the ports dialog is paused.
  setForwards(list) {
    const prev = this.forwards ?? [], now = new Set(list.map((f) => f.pid));
    const gone = this.forwardsRead ? prev.filter((f) => !now.has(f.pid) && !list.some((x) => fkey(x) === fkey(f))) : [];
    for (const f of gone) { const s = this.savedOf(f); if (s && fwd.stoppedByPerson(f.pid) && !s.paused) { s.paused = true; this.saveSaved(); } }
    const lost = gone.filter((f) => !fwd.stoppedByPerson(f.pid) && !this.savedOf(f));
    if (lost.length) {
      this.fnote = { text: `Stopped on its own (connection lost, or the Mac slept): ${lost.map(fwd.fwdText).join(", ")}`, error: true };
      notify({ title: "Port forward stopped", body: lost.map(fwd.fwdText).join("\n"), level: "warning" });
    }
    this.forwards = list;
    this.forwardsRead = true;
  }

  // The form's forward, on the shown server (detail) or the picked one (overview).
  addForward(cx) {
    const machine = this.sel ?? this.fmachine ?? this.names()[0], [a, b] = this.fIn[this.fdir], dir = this.fdir;
    const src = fwd.parseTarget(a.value()), other = b.value().trim() ? Number(b.value().trim()) : null;
    const bad = (text) => { this.fnote = { text, error: true }; };
    if (!machine) return bad("No server connected");
    if (!src) return bad(dir === "L" ? "Type a server port (5432) or host:port (10.0.0.5:5432)" : "Type a Mac port (3000) or host:port (192.168.1.5:3000)");
    if (other !== null && !fwd.validPort(other)) return bad("Ports are numbers up to 65535");
    if (dir === "R" && this.forwards.some((f) => f.dir === "R" && f.machine === machine && f.local === (other ?? src.port))) return bad(`${machine} localhost:${other ?? src.port} is already forwarded`);
    this.fbusy = true; this.fnote = null;
    cx.spawn(async (cx) => {
      try {
        const r = dir === "L"
          ? await fwd.startLocal({ machine, target: src.target, port: src.port, wanted: other })
          : await fwd.startRemote({ machine, target: src.target, port: src.port, serverPort: other ?? src.port });
        this.fnote = { text: r.note, error: false };
        a.set_value(""); b.set_value("");
      } catch (e) { this.fnote = { text: `Couldn't forward: ${e?.message ?? e}`, error: true }; }
      this.setForwards(await fwd.listForwards());
      this.fbusy = false;
      cx.notify();
    });
  }

  stopForward(f, cx) {
    const s = this.savedOf(f);
    if (s) { s.paused = true; this.saveSaved(); }
    this.stopping = { ...(this.stopping ?? {}), [f.pid]: true };
    cx.spawn(async (cx) => {
      await fwd.stopForward(f);
      this.setForwards(await fwd.listForwards());
      delete this.stopping[f.pid];
      this.fnote = null;
      cx.notify();
    });
  }

  // Both directions side by side, then the form. `only`: one server (detail page); null: all of them.
  forwardSection(t, only) {
    const list = this.forwards.filter((f) => !only || f.machine === only), names = this.names();
    const machine = only ?? (names.includes(this.fmachine) ? this.fmachine : names[0]);
    const stop = (f) => this.button(t, `fstop-${f.pid}`, this.stopping?.[f.pid] ? "Stopping…" : "Stop", (cx) => this.stopForward(f, cx));
    const text = (f) => (f.dir === "L" ? `${fwd.label(f.target, f.port)}  →  localhost:${f.local}` : `this Mac ${fwd.label(f.target, f.port)}  →  localhost:${f.local} on the server`);
    const star = (f, id) => div().id(id).flex_none().w(22).h(26).flex().items_center().justify_center().rounded(5).cursor_pointer().text_size(14)
      .text_color(this.savedOf(f) ? t.ansi3 : t.dim).hover((s) => s.bg(t.hover).text_color(t.ansi3))
      .on_click((_e, cx) => { cx.stop_propagation(); this.toggleSave(f); cx.notify(); })
      .child(this.savedOf(f) ? "★" : "☆");
    const row = (f) => h_flex().id(`frow-${f.pid}`).min_h(32).px(10).gap(10).items_center().rounded(6).hover((s) => s.bg(t.hover))
      .child(star(f, `fsave-${f.pid}`))
      .when(!only, (el) => el.child(div().w(150).flex_none().text_size(12).child(sel(`fm-${f.pid}`, f.machine, t.muted))))
      .child(div().flex_1().min_w(0).text_size(12.5).child(sel(`fx-${f.pid}`, text(f), t.foreground)))
      .when(f.dir === "L", (el) => el.child(this.button(t, `fopen-${f.pid}`, "Open", () => exec("open", [`http://localhost:${f.local}`]), true)))
      .child(stop(f));
    // A saved forward that isn't running: paused, reconnecting, or waiting to retry after an error.
    const ghost = (s) => {
      const k = fkey(s), r = this.retry[k], id = k.replace(/[^A-Za-z0-9]/g, "-");
      const state = s.paused ? ["paused", t.dim] : r?.busy ? ["reconnecting…", t.ansi3] : r?.error ? [`retry in ${Math.max(0, Math.ceil((r.next - Date.now()) / 1000))}s: ${r.error}`, t.blocked] : ["reconnecting…", t.ansi3];
      return h_flex().id(`fghost-${id}`).min_h(32).px(10).gap(10).items_center().rounded(6).hover((x) => x.bg(t.hover))
        .child(star(s, `fgsave-${id}`))
        .when(!only, (el) => el.child(div().w(150).flex_none().text_size(12).child(sel(`fgm-${id}`, s.machine, t.dim))))
        .child(v_flex().flex_1().min_w(0)
          .child(div().text_size(12.5).child(sel(`fgx-${id}`, text(s), t.dim)))
          .child(div().text_size(11).child(sel(`fgs-${id}`, state[0], state[1]))))
        .child(this.button(t, `fgo-${id}`, s.paused ? "Start" : r?.error ? "Retry now" : "Pause", (cx) => {
          if (s.paused || r?.error) { delete this.retry[k]; this.setPaused(s, false, cx); } else this.setPaused(s, true, cx);
        }, s.paused));
    };
    const column = (dir, title, hint) => {
      const items = list.filter((f) => f.dir === dir);
      const ghosts = this.saved.filter((s) => s.dir === dir && (!only || s.machine === only) && !this.running(s));
      return v_flex().flex_1().min_w(0).gap(4).p(12).rounded(10).border_1().border_color(t.border).bg(t.chrome)
        .child(h_flex().gap(8).items_center()
          .child(div().text_size(12.5).font_semibold().text_color(dir === "L" ? t.done : t.ansi5).child(title))
          .child(div().text_size(11.5).text_color(t.dim).child(`${items.length}`)))
        .child(div().text_size(11).text_color(t.dim).pb(4).child(hint))
        .when(!items.length && !ghosts.length, (el) => el.child(div().px(10).py(6).text_size(12).text_color(t.dim).child("None")))
        .children(items.map(row))
        .children(ghosts.map(ghost));
    };
    const seg = (d, label) => div().id(`fdir-${d}`).px(9).h(24).flex().items_center().rounded(5).text_size(12).cursor_pointer()
      .bg(this.fdir === d ? t.selected : t.chrome).text_color(this.fdir === d ? t.foreground : t.muted).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { this.fdir = d; this.fIn[d][0].focus(); cx.notify(); }).child(label);
    const field = (state, w) => h_flex().h(30).px(8).items_center().rounded(6).border_1().border_color(t.border).bg(t.background)
      .when(Boolean(w), (el) => el.w(w).flex_none()).when(!w, (el) => el.flex_1().min_w(0))
      .child(Input.new(state).flex_1().h(26).text_size(12.5));
    const [a, b] = this.fIn[this.fdir];
    return v_flex().gap(10)
      .child(h_flex().gap(10).items_center()
        .child(div().text_size(13).font_semibold().text_color(t.foreground).child("Port forwarding"))
        .child(div().text_size(12).text_color(t.dim).child(only ? `${list.length} on ${only}` : `${list.length} across ${new Set(list.map((f) => f.machine)).size} server${new Set(list.map((f) => f.machine)).size === 1 ? "" : "s"}`))
        .child(div().text_size(11.5).text_color(t.dim).child("★ saved ones reopen when Herdr starts and reconnect when they drop"))
        .child(div().flex_1())
        .when(Boolean(only), (el) => el.child(this.button(t, "fports", "Ports on this server…", () => openOverlay({ mod: "ports", kind: "dialog", width: 720, height: 720, props: { machine: only } }))))
        .child(this.button(t, "frefresh", "Refresh", (cx) => this.readForwards(cx))))
      .child(h_flex().gap(GAP).items_start()
        .child(column("L", "Server → this Mac", "A server's port, reachable here as localhost:<port>"))
        .child(column("R", "This Mac → server", "A Mac port, reachable on the server as localhost:<port>")))
      .child(v_flex().gap(8).p(12).rounded(10).border_1().border_color(t.border)
        .child(h_flex().gap(10).items_center()
          .child(h_flex().flex_none().p(2).gap(2).rounded(7).border_1().border_color(t.border)
            .child(seg("L", "Server → this Mac")).child(seg("R", "This Mac → server")))
          .when(!only, (el) => el.child(h_flex().flex_1().min_w(0).gap(4).flex_wrap().children(names.map((n) =>
            div().id(`fmach-${n}`).px(8).h(24).flex().items_center().rounded(5).text_size(11.5).cursor_pointer().border_1()
              .border_color(n === machine ? t.accent : t.border).text_color(n === machine ? t.foreground : t.muted).hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => { this.fmachine = n; cx.notify(); }).child(n))))))
        .child(h_flex().gap(6).items_center()
          .child(div().flex_none().whitespace_nowrap().text_size(11.5).text_color(t.dim).child(this.fdir === "L" ? `on ${only ? "server" : machine}` : "on this Mac"))
          .child(field(a))
          .child(div().text_color(t.dim).child("→"))
          .child(field(b, 190))
          .child(this.button(t, "fadd", this.fbusy ? "Forwarding…" : "Forward", (cx) => { if (!this.fbusy) this.addForward(cx); }, true)))
        .when(Boolean(this.fnote), (el) => el.child(div().text_size(11.5).child(sel("fnote", this.fnote.text, this.fnote.error ? t.blocked : t.done)))));
  }

  names() { return machines().filter((m) => m.name && m.layout !== "unavailable").map((m) => m.name).sort(); }

  // ── history: readings of the last hour per machine, saved at most once a minute ──
  record(name, h) {
    const now = Date.now(), list = (this.hist[name] ?? []).filter((p) => now - p.at < HOUR);
    list.push({ at: now, cpu: h.cpu, mem: h.mem, rx: h.rx, tx: h.tx });
    this.hist[name] = list.slice(-360);
    if (!this.histSaved || now - this.histSaved > 60_000) {
      this.histSaved = now;
      for (const k of Object.keys(this.hist)) if (!this.hist[k].some((p) => now - p.at < HOUR)) delete this.hist[k];
      localStorage.setItem("hist", JSON.stringify(this.hist));
    }
  }

  // One bar per minute of the last hour (the minute's average); empty minutes stay blank.
  spark(t, name, key, height, color, max) {
    const now = Date.now(), pts = (this.hist[name] ?? []).filter((p) => now - p.at < HOUR && Number.isFinite(p[key]));
    if (pts.length < 2) return div().h(height).flex().items_center().text_size(10.5).text_color(t.dim).child("graph fills in over the next hour");
    const sum = new Array(BUCKETS).fill(0), n = new Array(BUCKETS).fill(0);
    for (const p of pts) { const b = Math.min(BUCKETS - 1, Math.floor((p.at - (now - HOUR)) / (HOUR / BUCKETS))); sum[b] += p[key]; n[b]++; }
    const vals = sum.map((v, i) => (n[i] ? v / n[i] : null));
    const top = max ?? Math.max(1, ...vals.filter((v) => v !== null));
    return h_flex().h(height).w_full().items_end().gap(1).px(2).pt(2).rounded(4).bg(t.background).children(vals.map((v, i) =>
      div().id(`sp-${name}-${key}-${i}`).flex_1().min_w(0).rounded_t(1)
        .h(v === null ? 0 : Math.max(1, Math.round((Math.min(v, top) / top) * height)))
        .bg(v === null ? t.background : max === 100 && v >= 90 ? t.blocked : max === 100 && v >= 75 ? t.ansi3 : color)));
  }

  peak(name, key) {
    const now = Date.now(), v = (this.hist[name] ?? []).filter((p) => now - p.at < HOUR).map((p) => p[key]).filter(Number.isFinite);
    return v.length ? Math.max(...v) : null;
  }

  // ── containers ──
  ctrAction(name, c, action, cx) {
    const k = `${name}|${c}`;
    this.ctrBusy[k] = action;
    this.ctrNote[name] = null;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("sh", ["-c", CTR_ACT, "act", action, c], { on: name, timeout: 90_000 });
        if (r.code !== 0) throw new Error(r.stdout.trim().split("\n").pop() || `docker ${action} failed`);
        this.ctrNote[name] = { text: `${c}: ${action === "restart" ? "restarted" : action === "stop" ? "stopped" : "started"}`, error: false };
      } catch (e) { this.ctrNote[name] = { text: `${c}: ${String(e?.message ?? e)}`, error: true }; }
      delete this.ctrBusy[k];
      await this.read(name, true);
      cx.notify();
    });
  }

  // Logs or a shell in a new terminal tab on the server (its space, or a new one).
  ctrTab(name, c, kind) {
    if (!safeName(c)) return;
    const script = kind === "logs"
      ? `${DOCKER}; exec $D logs -f --tail 500 ${c}`
      : `${DOCKER}; exec $D exec -it ${c} sh -c 'if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi'`;
    const argv = ["sh", "-c", script], tab = `${kind === "logs" ? "logs" : "sh"} ${c}`;
    const space = spaces().find((x) => x.machine === name);
    if (space) run("tab.new", { space: space.id, name: tab, argv });
    else run("space.new", { machine: name, name, tab, argv });
    run("work-tabs.terminals");
  }

  // Two clicks: the first arms it for 5 s.
  armed(id, cx) {
    if (this.confirm?.id === id && Date.now() - this.confirm.at < 5000) { this.confirm = null; return true; }
    this.confirm = { id, at: Date.now() };
    cx.timer.after(5100, (cx) => cx.notify());
    return false;
  }
  isArmed(id) { return this.confirm?.id === id && Date.now() - this.confirm.at < 5000; }

  // ── reboot ──
  reboot(name, cx) {
    this.rb[name] = { phase: "sending", at: Date.now() };
    cx.spawn(async (cx) => {
      try {
        const r = await exec("sh", ["-c", REBOOT], { on: name, timeout: 20_000 });
        if (/NOSUDO/.test(r.stdout)) throw new Error("needs root or passwordless sudo on the server");
        if (!/OK/.test(r.stdout)) throw new Error(r.stderr.trim() || "the reboot command didn't run");
        this.rb[name] = { phase: "waiting", at: Date.now() };
      } catch (e) { this.rb[name] = { phase: "error", at: Date.now(), text: String(e?.message ?? e) }; }
      cx.notify();
    });
  }

  // Back when it answers with an uptime shorter than the time since the reboot was sent.
  waitBack(name, cx) {
    const rb = this.rb[name];
    if (rb.checking || Date.now() - rb.at < 20_000) return;
    if (Date.now() - rb.at > 15 * 60_000) { this.rb[name] = { ...rb, phase: "late" }; cx.notify(); return; }
    rb.checking = true;
    cx.spawn(async (cx) => {
      await this.read(name, false);
      rb.checking = false;
      const h = this.data[name];
      if (h && !h.error && h.up * 1000 < Date.now() - rb.at + 60_000) {
        this.rb[name] = { phase: "back", at: Date.now(), took: Date.now() - rb.at };
        notify({ title: `${name} is back up`, body: `Rebooted in ${dur(Date.now() - rb.at)}.`, level: "success", action: { name: "work-tabs.servers", args: {} } });
        this.keepAlive(cx);
      }
      cx.notify();
    });
  }

  rebootSection(t, name, h) {
    const rb = this.rb[name];
    if (!h.reboot && !rb) return null;
    const running = h.ctrs.filter((c) => c.state === "running").length, fw = this.forwards.filter((f) => f.machine === name).length;
    const kernels = h.rebootPkgs?.filter((p) => /^linux-image/.test(p)) ?? [], other = h.rebootPkgs?.filter((p) => !/^linux-image/.test(p)) ?? [];
    const newKernel = h.newestKernel && h.kernel && h.newestKernel !== h.kernel;
    const id = `reboot|${name}`;
    const status = !rb ? null
      : rb.phase === "sending" ? ["Sending the reboot…", t.ansi3]
      : rb.phase === "waiting" ? [`Rebooting… waiting for ${name} to answer (${dur(Date.now() - rb.at)})`, t.ansi3]
      : rb.phase === "back" ? [`Back up after ${dur(rb.took)}.`, t.done]
      : rb.phase === "late" ? [`${name} hasn't answered after 15 minutes. Check it in your provider's console.`, t.blocked]
      : [`Couldn't reboot: ${rb.text}`, t.blocked];
    return v_flex().gap(8).p(14).rounded(10).border_1().border_color(t.ansi3 + "66").bg(t.chrome)
      .child(h_flex().gap(10).items_center()
        .child(div().text_size(13).font_semibold().text_color(t.ansi3).child(h.reboot ? "Reboot needed" : "Reboot"))
        .when(Boolean(h.rebootSince), (el) => el.child(div().text_size(12).text_color(t.dim).child(since(h.rebootSince))))
        .child(div().flex_1())
        .when(h.reboot && (!rb || rb.phase === "error" || rb.phase === "back"), (el) => el
          .when(this.isArmed(id), (el) => el.child(this.button(t, "reboot-cancel", "Cancel", () => { this.confirm = null; })))
          .child(div().id("reboot-go").flex_none().px(10).h(26).rounded(6).flex().items_center().text_size(12).cursor_pointer()
            .border_1().border_color(this.isArmed(id) ? t.blocked : t.border).bg(this.isArmed(id) ? t.blocked : t.chrome)
            .text_color(this.isArmed(id) ? t.background : t.muted).hover((s) => s.text_color(this.isArmed(id) ? t.background : t.foreground))
            .on_click((_e, cx) => { if (this.armed(id, cx)) this.reboot(name, cx); cx.notify(); })
            .child(this.isArmed(id) ? `Reboot ${name} now` : "Reboot…"))))
      .when(h.reboot, (el) => el
        .when(newKernel, (el) => el.child(div().text_size(12).child(sel("rb-kern", `New kernel installed: running ${h.kernel}, newest ${h.newestKernel}`, t.foreground))))
        .when(kernels.length > 0 && !newKernel, (el) => el.child(div().text_size(12).child(sel("rb-kp", `Kernel updates: ${kernels.join(", ")}`, t.foreground))))
        .when(other.length > 0, (el) => el.child(div().text_size(12).child(sel("rb-pk", `Also updated: ${other.join(", ")}`, t.muted))))
        .when(!h.rebootPkgs?.length && !newKernel, (el) => el.child(div().text_size(12).text_color(t.muted).child("The system says a reboot is needed (no package list).")))
        .child(div().text_size(11.5).text_color(t.dim).child(`Interrupts ${running} running container${running === 1 ? "" : "s"}${fw ? ` and ${fw} port forward${fw === 1 ? "" : "s"} (saved ones reconnect)` : ""}. Containers come back only if they have a restart policy.`)))
      .when(this.isArmed(id), (el) => el.child(div().text_size(12).text_color(t.blocked).child(`Click "Reboot ${name} now" again within 5 seconds to reboot.`)))
      .when(Boolean(status), (el) => el.child(div().text_size(12).text_color(status[1]).child(status[0])));
  }

  poll(cx) {
    if (this.polling) return;
    this.polling = true;
    cx.notify();
    cx.spawn(async (cx) => {
      await Promise.all(this.names().map((name) => this.read(name, this.sel === name)));
      this.polling = false;
      this.at = Date.now();
      cx.notify();
    });
  }

  pollOne(name, cx, withStats) {
    cx.spawn(async (cx) => { await this.read(name, withStats); cx.notify(); });
  }

  async read(name, withStats) {
    try {
      const r = await exec("sh", ["-c", PROBE], { on: name, timeout: 20000 });
      const h = parse(r.stdout);
      if (h.cpu === undefined && h.memMb === undefined) throw new Error(r.stderr.trim() || "no reading (not Linux?)");
      this.data[name] = { ...h, at: Date.now() };
      this.check(name, h);
      this.record(name, h);
    } catch (e) { this.data[name] = { error: String(e?.message ?? e).split("\n")[0], at: Date.now() }; }
    if (withStats && this.data[name]?.ctrs?.length) {
      try {
        const r = await exec("sh", ["-c", STATS], { on: name, timeout: 20000 });
        const s = {};
        for (const l of r.stdout.split("\n")) {
          const [n, cpu, mem, memPct, net] = l.split("|");
          if (n) s[n] = { cpu: parseFloat(cpu), mem: (mem ?? "").split("/")[0].trim(), memPct: parseFloat(memPct), net };
        }
        this.stats[name] = s;
      } catch {}
    }
  }

  // What needs a look, worst first: [text, level] with level "bad" or "warn".
  issues(h) {
    if (!h || h.error) return h?.error ? [["Unreachable", "bad"]] : [];
    const out = [];
    for (const d of h.mainDisks) if (d.used >= 75) out.push([`Disk ${d.path} ${d.used}%`, d.used >= 90 ? "bad" : "warn"]);
    if (h.mem >= 75) out.push([`Memory ${h.mem}%`, h.mem >= 90 ? "bad" : "warn"]);
    if (h.cpu >= 75) out.push([`CPU ${h.cpu}%`, h.cpu >= 90 ? "bad" : "warn"]);
    if (h.inode >= 75) out.push([`Inodes ${h.inode}%`, h.inode >= 90 ? "bad" : "warn"]);
    if (h.swapMb && h.swapUsed / h.swapMb >= 0.5) out.push([`Swap ${Math.round((100 * h.swapUsed) / h.swapMb)}%`, "warn"]);
    if (h.failed.length) out.push([`${h.failed.length} failed service${h.failed.length > 1 ? "s" : ""}`, "bad"]);
    const down = h.ctrs.filter((c) => c.state !== "running");
    if (down.length) out.push([`${down.length} container${down.length > 1 ? "s" : ""} stopped`, down.some((c) => c.state === "restarting" || /unhealthy/.test(c.status)) ? "bad" : "warn"]);
    const unhealthy = h.ctrs.filter((c) => /unhealthy/.test(c.status)).length;
    if (unhealthy) out.push([`${unhealthy} unhealthy`, "bad"]);
    if (h.reboot) out.push(["Reboot needed", "warn"]);
    return out.sort((a, b) => (a[1] === b[1] ? 0 : a[1] === "bad" ? -1 : 1));
  }

  // A toast when something turns red; again only after it was fine in between.
  check(name, h) {
    const red = this.alerted[name] ??= new Set();
    this.hot[name] = h.cpu >= 90 ? (this.hot[name] ?? 0) + 1 : 0;
    const now = { cpu: this.hot[name] >= 2, mem: h.mem >= 90, disk: (h.disk?.used ?? 0) >= 90 };
    const what = { cpu: `CPU ${h.cpu}%`, mem: `memory ${h.mem}%`, disk: `disk ${h.disk?.path} ${h.disk?.used}% full` };
    for (const k of Object.keys(now)) {
      if (now[k] && !red.has(k)) {
        red.add(k);
        notify({ title: `${name}: ${what[k]}`, body: k === "disk" ? "Free some space before things start failing." : "Running hot.", level: "warning",
          action: { name: "work-tabs.servers", args: {} } });
      } else if (!now[k]) red.delete(k);
    }
  }

  biggest(name, path, cx) {
    const key = `${name}|${path}`;
    if (this.du[key]?.busy) return;
    this.du[key] = { busy: true };
    cx.spawn(async (cx) => {
      try {
        const r = await exec("sh", ["-c", DU, "du", path], { on: name, timeout: 180000 });
        const rows = r.stdout.split("\n").map((l) => { const m = /^(\d+)\s+(.*)$/.exec(l); return m ? { mb: Number(m[1]), path: m[2] } : null; })
          .filter((x) => x && x.path !== path);
        this.du[key] = { rows, error: rows.length ? null : "Nothing readable here" };
      } catch (e) { this.du[key] = { error: String(e?.message ?? e) }; }
      cx.notify();
    });
  }

  // ── pieces ──
  color(t, v) { return v >= 90 ? t.blocked : v >= 75 ? t.ansi3 : t.muted; }

  bar(t, v, h = 4) {
    const c = v >= 90 ? t.blocked : v >= 75 ? t.ansi3 : t.accent;
    return div().h(h).w_full().rounded(h).bg(t.raised).child(div().h(h).rounded(h).bg(c).w(`${Math.max(2, Math.min(100, v || 0))}%`));
  }

  meter(t, label, v, right) {
    return v_flex().gap(5)
      .child(h_flex().gap(8).items_center().text_size(12)
        .child(div().w(52).flex_none().text_color(t.dim).child(label))
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(right ?? ""))
        .child(div().flex_none().font_semibold().text_color(v >= 75 ? this.color(t, v) : t.foreground).child(v === undefined || Number.isNaN(v) ? "–" : `${v}%`)))
      .child(this.bar(t, v));
  }

  chips(t, list, max = 99) {
    return h_flex().gap(6).flex_wrap().children(list.slice(0, max).map(([text, level], i) =>
      div().id(`chip-${i}-${text}`).flex_none().px(7).h(20).rounded(5).flex().items_center().text_size(11).font_medium()
        .bg((level === "bad" ? t.blocked : t.ansi3) + "22").text_color(level === "bad" ? t.blocked : t.ansi3).child(text)));
  }

  button(t, id, label, on, primary) {
    return div().id(id).flex_none().px(10).h(26).rounded(6).flex().items_center().text_size(12).cursor_pointer()
      .border_1().border_color(primary ? t.accent : t.border).text_color(primary ? t.accent : t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((e, cx) => { cx.stop_propagation(); on(cx); cx.notify(); }).child(label);
  }

  card(t, name, w) {
    const h = this.data[name], issues = this.issues(h), bad = issues.some((x) => x[1] === "bad"), warn = issues.length > 0;
    const dot = !h ? t.raised : h.error ? t.dim : bad ? t.blocked : warn ? t.ansi3 : t.done;
    return v_flex().id(`card-${name}`).w(w).flex_none().p(14).gap(10).rounded(10).border_1().border_color(bad ? t.blocked + "66" : t.border).bg(t.chrome)
      .cursor_pointer().hover((s) => s.border_color(t.input))
      .on_click((_e, cx) => { this.sel = name; this.pollOne(name, cx, true); cx.notify(); })
      .child(h_flex().gap(8).items_center()
        .child(div().size(8).flex_none().rounded(4).bg(dot))
        .child(div().flex_1().min_w(0).truncate().text_size(14).font_semibold().text_color(t.foreground).child(name))
        .child(div().flex_none().text_size(11.5).text_color(t.dim).child(h && !h.error ? `up ${uptime(h.up)}` : "")))
      .when(!h, (el) => el.child(div().text_size(12).text_color(t.dim).child("Reading…")))
      .when(Boolean(h?.error), (el) => el.child(div().text_size(12).text_color(t.dim).child(h.error)))
      .when(Boolean(h) && !h.error, (el) => el
        .child(div().truncate().text_size(11.5).text_color(t.dim).child(`${h.os ?? "Linux"} · ${h.cores} cores · ${mb(h.memMb)} RAM`))
        .when(issues.length > 0, (el) => el.child(this.chips(t, issues, 4)))
        .child(this.meter(t, "CPU", h.cpu, `load ${h.load?.join(" ")}`))
        .child(this.meter(t, "Memory", h.mem, `${mb(h.memUsed)} of ${mb(h.memMb)}${h.swapMb ? ` · swap ${mb(h.swapUsed)}` : ""}`))
        .children(h.mainDisks.map((d) => this.meter(t, "Disk", d.used, `${d.path} · ${mb(d.freeMb)} free of ${mb(d.sizeMb)}`)))
        .child(h_flex().gap(12).pt(2)
          .child(v_flex().flex_1().min_w(0).gap(3).child(div().text_size(10.5).text_color(t.dim).child("CPU · last hour")).child(this.spark(t, name, "cpu", 22, t.accent, 100)))
          .child(v_flex().flex_1().min_w(0).gap(3).child(div().text_size(10.5).text_color(t.dim).child("Memory · last hour")).child(this.spark(t, name, "mem", 22, t.ansi5, 100))))
        .child(h_flex().pt(2).gap(12).text_size(11.5).text_color(t.dim)
          .child(div().child(`↓ ${rate(h.rx)}`)).child(div().child(`↑ ${rate(h.tx)}`))
          .child(div().flex_1())
          .when(this.forwards.some((f) => f.machine === name), (el) => el.child(div().text_color(t.ansi5).child(`⇄ ${this.forwards.filter((f) => f.machine === name).length}`)))
          .when(h.ctrs.length > 0, (el) => el.child(div().child(`${h.ctrs.filter((c) => c.state === "running").length}/${h.ctrs.length} containers`)))
          .child(div().child(`${h.procs ?? "?"} procs`))));
  }

  table(t, title, head, rows, widths) {
    return v_flex().gap(4).min_w(0)
      .child(div().text_size(12).font_semibold().text_color(t.muted).pb(2).child(title))
      .child(h_flex().gap(10).px(8).text_size(11).text_color(t.dim).children(head.map((c, i) => (widths[i] ? div().w(widths[i]).flex_none() : div().flex_1().min_w(0)).truncate().child(c))))
      // Every cell is selectable text (⌘C), so names, pids and ports can be copied.
      .children(rows.map((r, n) => h_flex().id(`${title}-${n}`).gap(10).px(8).min_h(26).py(3).items_center().rounded(5).text_size(12).hover((s) => s.bg(t.hover))
        .children(r.map((c, i) => {
          const cell = typeof c === "object" && c !== null && !Array.isArray(c) && ("text" in c || "el" in c) ? c : { text: c };
          return (widths[i] ? div().w(widths[i]).flex_none() : div().flex_1().min_w(0))
            .child(cell.el ?? sel(`${title}-${n}-${i}`, String(cell.text ?? ""), cell.color ?? (i === 0 ? t.foreground : t.muted)));
        }))));
  }

  detail(t, name) {
    const h = this.data[name], s = this.stats[name] ?? {}, space = spaces().find((x) => x.machine === name);
    const box = (title, big, lines, graph) => v_flex().flex_1().min_w(0).p(14).gap(6).rounded(10).border_1().border_color(t.border).bg(t.chrome)
      .child(div().text_size(11.5).text_color(t.dim).child(title))
      .child(div().text_size(22).font_semibold().text_color(t.foreground).child(big))
      .children(lines.map((l) => div().truncate().text_size(11.5).text_color(t.muted).child(l)))
      .when(Boolean(graph), (el) => el.child(div().pt(6).child(graph)));
    const pk = (k, f) => { const v = this.peak(name, k); return v === null ? "" : `peak ${f(v)} in the last hour`; };
    const head = h_flex().gap(10).items_center()
      .child(this.button(t, "detail-back", "← All servers", () => { this.sel = null; }))
      .child(div().text_size(17).font_semibold().text_color(t.foreground).child(name))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(h && !h.error ? `${h.os} · kernel ${h.kernel} · up ${uptime(h.up)}` : ""))
      .when(Boolean(space), (el) => el.child(this.button(t, "detail-open", "Open its space", () => run("space.select", { id: space.id }))))
      .child(this.button(t, "detail-refresh", "Refresh", (cx) => this.pollOne(name, cx, true)));
    if (!h || h.error) return v_flex().gap(16).child(head).child(div().text_color(t.dim).child(h?.error ?? "Reading…"));
    const issues = this.issues(h);
    const ctrs = [...h.ctrs].sort((a, b) => (a.state === b.state ? a.name.localeCompare(b.name) : a.state === "running" ? 1 : -1));
    return v_flex().gap(18)
      .child(head)
      .when(issues.length > 0, (el) => el.child(this.chips(t, issues)))
      .when(Boolean(h.reboot || this.rb[name]), (el) => el.child(this.rebootSection(t, name, h)))
      .child(h_flex().gap(GAP).items_stretch()
        .child(box("CPU", `${h.cpu}%`, [`load ${h.load?.join(" · ")} (1 · 5 · 15 min)`, `${h.cores} cores · ${h.procs} processes`, pk("cpu", (v) => `${v}%`)], this.spark(t, name, "cpu", 44, t.accent, 100)))
        .child(box("Memory", `${h.mem}%`, [`${mb(h.memUsed)} used of ${mb(h.memMb)}`, h.swapMb ? `swap ${mb(h.swapUsed)} of ${mb(h.swapMb)}` : "no swap", pk("mem", (v) => `${v}%`)], this.spark(t, name, "mem", 44, t.ansi5, 100)))
        .child(box("Network", `↓ ${rate(h.rx)}`, [`↑ ${rate(h.tx)}`, "all real interfaces, this second", pk("rx", rate).replace("peak", "peak ↓")], this.spark(t, name, "rx", 44, t.done)))
        .child(box("Disk", h.disk ? `${h.disk.used}%` : "–", [h.disk ? `${h.disk.path}: ${mb(h.disk.freeMb)} free` : "", `inodes ${h.inode ?? "?"}% used`])))
      .child(this.forwardSection(t, name))
      // Disks, each with its biggest folders on demand.
      .child(v_flex().gap(6)
        .child(div().text_size(12).font_semibold().text_color(t.muted).child("Disks"))
        .children(h.disks.map((d) => {
          const key = `${name}|${d.path}`, du = this.du[key];
          return v_flex().gap(4).p(10).rounded(8).border_1().border_color(t.border)
            .child(h_flex().gap(12).items_center().text_size(12.5)
              .child(div().w(140).flex_none().truncate().font_semibold().text_color(t.foreground).child(d.path))
              .child(div().w(150).flex_none().text_color(t.muted).child(`${mb(d.usedMb)} of ${mb(d.sizeMb)}`))
              .child(div().w(110).flex_none().text_color(d.used >= 90 ? t.blocked : t.muted).child(`${mb(d.freeMb)} free`))
              .child(div().flex_1().min_w(60).child(this.bar(t, d.used, 6)))
              .child(div().w(44).flex_none().text_right().font_semibold().text_color(d.used >= 75 ? this.color(t, d.used) : t.foreground).child(`${d.used}%`))
              .child(this.button(t, `du-${d.path}`, du?.busy ? "Scanning…" : du?.rows ? "Scan again" : "Biggest folders", (cx) => this.biggest(name, d.path, cx))))
            .when(Boolean(du?.error), (el) => el.child(div().text_size(11.5).text_color(t.dim).child(du.error)))
            .when(Boolean(du?.rows?.length), (el) => el.child(v_flex().pt(4).gap(2).children(du.rows.map((r, i) =>
              h_flex().id(`dur-${d.path}-${i}`).gap(12).px(6).h(22).items_center().text_size(12).rounded(4).hover((s) => s.bg(t.hover))
                .child(div().w(80).flex_none().text_right().font_semibold().text_color(t.foreground).child(mb(r.mb)))
                .child(div().w(120).flex_none().child(this.bar(t, Math.round((100 * r.mb) / Math.max(1, d.usedMb)), 4)))
                .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(r.path))))));
        })))
      .when(h.failed.length > 0, (el) => el.child(v_flex().gap(4)
        .child(div().text_size(12).font_semibold().text_color(t.blocked).child("Failed services"))
        .children(h.failed.map((u) => div().px(8).text_size(12).text_color(t.foreground).child(u)))))
      .child(h_flex().gap(24).items_start()
        .child(div().flex_1().min_w(0).child(this.table(t, "Top by CPU", ["Process", "PID", "CPU", "Memory"],
          h.topCpu.map((p) => [p.name, p.pid, { text: `${p.cpu}%`, color: p.cpu >= 50 ? t.ansi3 : t.muted }, mb(p.rssMb)]), [0, 70, 60, 70])))
        .child(div().flex_1().min_w(0).child(this.table(t, "Top by memory", ["Process", "PID", "Memory", "CPU"],
          h.topMem.map((p) => [p.name, p.pid, mb(p.rssMb), `${p.cpu}%`]), [0, 70, 70, 60]))))
      .when(Boolean(this.ctrNote[name]), (el) => el.child(div().text_size(12).child(sel("ctr-note", this.ctrNote[name].text, this.ctrNote[name].error ? t.blocked : t.done))))
      .when(ctrs.length > 0, (el) => el.child(this.table(t, `Containers (${h.ctrs.filter((c) => c.state === "running").length} of ${ctrs.length} running)`,
        ["Name", "State", "Status", "Ports (server → inside)", "CPU", "Memory", "Image", ""],
        ctrs.map((c) => {
          const k = `${name}|${c.name}`, busy = this.ctrBusy[k], up = c.state === "running" || c.state === "restarting";
          const act = (a, label) => {
            const id = `${k}|${a}`, armed = this.isArmed(id);
            return div().id(`ca-${c.name}-${a}`).flex_none().px(7).h(22).rounded(5).flex().items_center().text_size(11).cursor_pointer()
              .border_1().border_color(armed ? t.blocked : t.border).text_color(armed ? t.blocked : t.muted).hover((s) => s.bg(t.hover).text_color(armed ? t.blocked : t.foreground))
              .on_click((_e, cx) => {
                cx.stop_propagation();
                if (busy) return;
                if (a === "logs" || a === "shell") this.ctrTab(name, c.name, a);
                else if (a === "start" || this.armed(id, cx)) this.ctrAction(name, c.name, a, cx);
                cx.notify();
              })
              .child(armed ? `${label}?` : label);
          };
          const actions = h_flex().gap(4).items_center()
            .when(Boolean(busy), (el) => el.child(div().text_size(11).text_color(t.ansi3).child(`${busy === "restart" ? "Restarting" : busy === "stop" ? "Stopping" : "Starting"}…`)))
            .when(!busy, (el) => el.child(act("logs", "Logs"))
              .when(up, (el) => el.child(act("shell", "Shell")).child(act("restart", "Restart")).child(act("stop", "Stop")))
              .when(!up, (el) => el.child(act("start", "Start"))));
          const st = s[c.name], bad = c.state !== "running" || /unhealthy/.test(c.status);
          const ports = c.ports ?? { pub: [], inner: [] };
          return [c.name, { text: c.state, color: bad ? (c.state === "exited" ? t.ansi3 : t.blocked) : t.done }, c.status,
            ports.pub.length ? { text: ports.pub.join(", "), color: t.foreground } : { text: ports.inner.length ? `inside only: ${ports.inner.join(", ")}` : "—", color: t.dim },
            st ? `${st.cpu.toFixed(1)}%` : "", st ? st.mem : "", c.image, { el: actions }];
        }), [170, 66, 120, 190, 50, 76, 0, 236])));
  }

  render() {
    const t = theme(), names = this.names();
    const all = names.map((n) => this.issues(this.data[n]));
    const badCount = all.filter((x) => x.some((i) => i[1] === "bad")).length, warnCount = all.filter((x) => x.length && !x.some((i) => i[1] === "bad")).length;
    const inner = this.width - 48, cols = Math.max(1, Math.floor((inner + GAP) / (CARD + GAP))), w = Math.floor((inner - GAP * (cols - 1)) / cols);
    const rows = [];
    for (let i = 0; i < names.length; i += cols) rows.push(names.slice(i, i + cols));
    return v_flex().id("servers-page").size_full().bg(t.background).text_color(t.foreground)
      .on_size_change((size, cx) => { this.width = size.width / (settings().zoom || 1); cx.notify(); })
      .when(!this.sel, (el) => el.child(h_flex().h(52).flex_none().px(24).gap(10).items_center().border_b(1).border_color(t.border)
        .child(svg("mods/server-health/server.svg").size(16).text_color(t.muted))
        .child(div().text_size(15).font_semibold().child("Servers"))
        .child(div().text_size(12).text_color(t.dim).child(`${names.length} connected`))
        .when(badCount > 0, (el) => el.child(div().text_size(12).text_color(t.blocked).child(`· ${badCount} need${badCount > 1 ? "" : "s"} attention`)))
        .when(warnCount > 0, (el) => el.child(div().text_size(12).text_color(t.ansi3).child(`· ${warnCount} with warnings`)))
        .child(div().flex_1())
        .child(div().text_size(11.5).text_color(t.dim).child(this.polling ? "Reading…" : this.at ? `updated ${ago(this.at)}` : ""))
        .child(this.button(t, "servers-refresh", "Refresh", (cx) => this.poll(cx)))))
      .child(v_flex().id("servers-scroll").flex_1().min_h(0).overflow_y_scrollbar().p(24).gap(GAP)
        .when(Boolean(this.sel), (el) => el.child(this.detail(t, this.sel)))
        .when(!this.sel, (el) => el
          .when(!names.length, (el) => el.child(div().text_color(t.dim).child("No servers connected. Add one with Add machine in the sidebar.")))
          .children(rows.map((r, i) => h_flex().id(`row-${i}`).gap(GAP).items_start().children(r.map((n) => this.card(t, n, w)))))
          .when(names.length > 0, (el) => el.child(div().h(12)).child(this.forwardSection(t, null)))));
  }
}
