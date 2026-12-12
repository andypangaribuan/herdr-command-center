// Keep identical to mods/server-health/forward.js (mods can't import across folders).
// SSH port forwards between this Mac and the machines, shared by the `ports` dialog and the `server-health` page.
// "L" (server → this Mac):  ssh -f -N -L <local>:<target>:<port> <machine>   target:port as the server sees it
// "R" (this Mac → server):  ssh -f -N -R <server port>:<target>:<port> <machine>   target:port as this Mac sees it
// Ours carry an unusual option (MARK) so they can be found with pgrep, and only they get stopped. They run on their
// own (ssh -f) until stopped, or the Mac sleeps / loses the network long enough for ssh to give up.

import { exec, shared, setShared } from "herdr";

export const MARK = "ServerAliveCountMax=7";
const SSH = `-f -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ${MARK}`;

// Every forward we started: { pid, dir: "L" | "R", local, target, port, machine }.
// L: local = this Mac's port. R: local = the server's port; target:port are on the Mac's side.
export async function listForwards() {
  try {
    const r = await exec("sh", ["-c", `pgrep -lf -- '${MARK}' || true`]);
    return r.stdout.split("\n").map((l) => {
      const m = /^(\d+)\s.*-(L|R) (\d+):([^:\s]+):(\d+) (\S+)\s*$/.exec(l);
      return m ? { pid: m[1], dir: m[2], local: Number(m[3]), target: m[4], port: Number(m[5]), machine: m[6] } : null;
    }).filter(Boolean).sort((a, b) => a.machine.localeCompare(b.machine) || a.local - b.local);
  } catch { return []; }
}

// "5432", ":5432", "localhost:5432" or "10.0.0.5:5432" → { target, port }, or null.
export function parseTarget(text) {
  const m = /^\s*(?:([^\s:]+))?:?(\d{1,5})\s*$/.exec(text ?? "");
  const port = Number(m?.[2]);
  if (!m || !port || port > 65535) return null;
  return { target: m[1] && m[1] !== "localhost" ? m[1] : "127.0.0.1", port };
}
export const validPort = (n) => Number.isInteger(n) && n > 0 && n <= 65535;
export const label = (target, port) => (target === "127.0.0.1" ? `:${port}` : `${target}:${port}`);

const listening = async (port) => (await exec("sh", ["-c", `lsof -nP -iTCP:$1 -sTCP:LISTEN >/dev/null 2>&1`, "used", String(port)])).code === 0;

async function ssh(flag, spec, machine) {
  const r = await exec("sh", ["-c", `ssh ${SSH} ${flag} "$1" "$2" </dev/null >/dev/null 2>/tmp/herdr-ports.err; s=$?; [ $s = 0 ] || cat /tmp/herdr-ports.err; exit $s`, "fwd", spec, machine], { timeout: 30000 });
  return r;
}

// Server → this Mac. Local port: `wanted`, else the same port if free here, else +10000, +20000, +30000.
// Resolves with { local, note }; rejects with a readable message.
export async function startLocal({ machine, target = "127.0.0.1", port, wanted }) {
  let local = wanted;
  if (local) {
    if (await listening(local)) throw new Error(`local port ${local} is already in use on this Mac`);
  } else {
    const pick = await exec("sh", ["-c", `p=$1; for c in $p $((p+10000)) $((p+20000)) $((p+30000)); do [ $c -le 65535 ] || continue; lsof -nP -iTCP:$c -sTCP:LISTEN >/dev/null 2>&1 || { echo $c; exit 0; }; done; exit 1`, "pick", String(port)]);
    local = Number(pick.stdout.trim());
    if (!local) throw new Error("no free local port");
  }
  const r = await ssh("-L", `${local}:${target}:${port}`, machine);
  if (r.code !== 0) throw new Error(r.stdout.trim() || `ssh exited ${r.code}`);
  return { local, note: `${machine} ${label(target, port)} → localhost:${local}${!wanted && local !== port ? ` (${port} is busy here)` : ""}` };
}

// This Mac → server, listening there on localhost:<serverPort>. Resolves with { note }.
export async function startRemote({ machine, target = "127.0.0.1", port, serverPort }) {
  const r = await ssh("-R", `${serverPort}:${target}:${port}`, machine);
  if (r.code !== 0) throw new Error(/remote port forwarding failed/i.test(r.stdout) ? `port ${serverPort} is already in use on ${machine}` : r.stdout.trim() || `ssh exited ${r.code}`);
  // Only a warning: the program may start later.
  const idle = target === "127.0.0.1" && !(await listening(port));
  return { note: `this Mac ${label(target, port)} → ${machine} localhost:${serverPort}${idle ? ` (nothing listens on :${port} here yet)` : ""}` };
}

// Stopped from a Stop button: remembered (shared "fwd.stopped", the last 50 pids) so a forward that disappears
// on its own (lost connection, the Mac slept) can be told apart from one the person stopped.
export async function stopForward(f) {
  const mine = Array.isArray(shared("fwd.stopped")) ? shared("fwd.stopped") : [];
  setShared("fwd.stopped", [...mine.filter((p) => p !== String(f.pid)), String(f.pid)].slice(-50));
  try { await exec("kill", [String(f.pid)]); } catch {}
}
export const stoppedByPerson = (pid) => Array.isArray(shared("fwd.stopped")) && shared("fwd.stopped").includes(String(pid));
const fwdText = (f) => (f.dir === "L" ? `${f.machine} ${label(f.target, f.port)} → localhost:${f.local}` : `this Mac ${label(f.target, f.port)} → ${f.machine} localhost:${f.local}`);
export { fwdText };
