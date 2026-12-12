// Upload and download for the Files panel. A remote machine's bytes travel through herdr-core
// (`hc exec --on <machine>`), base64-encoded over a pipe: binary-safe, no SSH setup, no argument-size limits.
// Local spaces just copy. Every command runs through this Mac's bash with `pipefail`, so a broken pipe fails.

import { exec, home } from "herdr";

const TIMEOUT = 600_000; // Herdr's longest exec

// Folders travel as tar.gz; COPYFILE_DISABLE and --no-xattrs keep macOS metadata (._ files) out of Linux.
const UP_FILE = `set -o pipefail
base64 < "$1" | "$4" exec --on "$2" -i sh -c 't="$1.part.$$"; base64 -d > "$t" || { rm -f "$t"; exit 1; }; if [ -e "$1" ]; then cat "$t" > "$1" && rm -f "$t"; else mv -f "$t" "$1"; fi' up "$3"`;
const UP_DIR = `set -o pipefail
cd "\${1%/*}" && COPYFILE_DISABLE=1 tar --no-xattrs -czf - "\${1##*/}" | base64 | "$4" exec --on "$2" -i sh -c 'tmp="\${1%/*}/.herdr-upload-$$"; mkdir "$tmp" || exit 1; if base64 -d | tar xzf - -C "$tmp"; then if [ -e "$1" ]; then cp -R "$tmp/$2/." "$1/" && rm -rf "$tmp"; else mv "$tmp/$2" "$1" && rm -rf "$tmp"; fi; else rm -rf "$tmp"; exit 1; fi' up "$3" "\${1##*/}"`;
const COPY_IN = `if [ -d "$1" ]; then if [ -e "$2" ]; then cp -R "$1/." "$2/"; else cp -R "$1" "$2"; fi; elif [ -e "$2" ]; then cat "$1" > "$2"; else cp "$1" "$2"; fi`;
const DOWN_FILE = `set -o pipefail
"$4" exec --on "$1" base64 "$2" | base64 -d > "$3.part" && mv -f "$3.part" "$3" || { rm -f "$3.part"; exit 1; }`;
const DOWN_DIR = `set -o pipefail
"$4" exec --on "$1" sh -c 'cd "\${1%/*}" && tar czf - "\${1##*/}" | base64' dl "$2" | base64 -d > "$3.part" && mv -f "$3.part" "$3" || { rm -f "$3.part"; exit 1; }`;
const COPY_OUT_DIR = `COPYFILE_DISABLE=1 tar --no-xattrs -czf "$2" -C "\${1%/*}" "\${1##*/}"`;
const EXISTS = `for f; do if [ -e "$f" ]; then printf 1; else printf 0; fi; done`;
const KINDS = `for f; do if [ -d "$f" ]; then printf d; else printf f; fi; done`;
// The first free "name (n).ext" in a folder.
const FREE = `p="$1/$2$3"; n=1; while [ -e "$p" ]; do p="$1/$2 ($n)$3"; n=$((n+1)); done; printf %s "$p"`;

const firstLine = (r, what) => (r.stderr || r.stdout || "").trim().split("\n").pop()?.slice(0, 160) || `${what} failed (${r.code})`;
export const baseName = (p) => p.replace(/\/+$/, "").split("/").pop();
export const parentOf = (p) => p.replace(/\/+$/, "").replace(/\/[^/]*$/, "") || "/";

let hcPath = null;
async function hcBin() {
  if (hcPath) return hcPath;
  const r = await exec("sh", ["-c", "command -v hc"]).catch(() => null);
  hcPath = r?.code === 0 && r.stdout.trim() ? r.stdout.trim() : `${home()}/.local/bin/hc`;
  return hcPath;
}

async function sh(script, args, on, what) {
  const r = await exec("sh", ["-c", script, "x", ...args], { on, timeout: 30_000 });
  if (r.code !== 0) throw new Error(firstLine(r, what));
  return r.stdout;
}
async function bash(script, args, what) {
  const r = await exec("bash", ["-c", script, "x", ...args], { timeout: TIMEOUT });
  if (r.code !== 0) throw new Error(firstLine(r, what));
}

// Which local paths are folders: "d"/"f" per path.
export const kinds = async (paths) => [...(await sh(KINDS, paths, null, "stat"))];
export const exists = async (paths, on) => [...(await sh(EXISTS, paths, on, "check"))].map((c) => c === "1");

// "name (1).ext" (".tar.gz" counts as one extension), free in that folder on that machine.
export async function freeName(dir, name, on, ext = null) {
  let base = name, e = ext ?? "";
  if (ext === null) {
    // "a.txt" → a + .txt, "x.tar.gz" → x + .tar.gz, ".env.local" → .env + .local, ".env" stays whole.
    const m = name.match(/^(.+?)(\.tar\.gz|\.[^./]+)$/);
    if (m) { base = m[1]; e = m[2]; }
  }
  return sh(FREE, [dir, base, e], on, "name");
}

// One local path (file or folder) to `dest` on `on` (null: this Mac). An existing dest is replaced (a file keeps its
// permissions; a folder gets merged into).
export async function upload(src, dest, on, isDir) {
  if (!on) return sh(COPY_IN, [src, dest], null, "copy");
  return bash(isDir ? UP_DIR : UP_FILE, [src, on, dest, await hcBin()], "upload");
}

// A file or folder on `on` to this Mac's ~/Downloads (a folder as .tar.gz), under a free name. Returns where it went.
export async function download(src, on, isDir) {
  const dir = `${home()}/Downloads`;
  const name = baseName(src);
  const dest = isDir ? await freeName(dir, name, null, ".tar.gz") : await freeName(dir, name, null);
  if (!on) {
    if (isDir) await sh(COPY_OUT_DIR, [src, dest], null, "archive");
    else await sh(`cp "$1" "$2"`, [src, dest], null, "copy");
  } else {
    await bash(isDir ? DOWN_DIR : DOWN_FILE, [on, src, dest, await hcBin()], "download");
  }
  return dest;
}

// File operations for the right-click menu, on `on` (null: this Mac). Each refuses to replace something that exists.
const RENAME = `if [ -e "$2" ]; then echo "\${2##*/} already exists" >&2; exit 1; fi; mv -- "$1" "$2"`;
const REMOVE = `rm -rf -- "$1"`;
const NEW_FILE = `if [ -e "$1" ]; then echo "\${1##*/} already exists" >&2; exit 1; fi; mkdir -p -- "\${1%/*}" && : > "$1"`;
const NEW_DIR = `if [ -e "$1" ]; then echo "\${1##*/} already exists" >&2; exit 1; fi; mkdir -p -- "$1"`;
export const rename = (from, to, on) => sh(RENAME, [from, to], on, "rename");
export const remove = (path, on) => sh(REMOVE, [path], on, "delete");
export const newFile = (path, on) => sh(NEW_FILE, [path], on, "new file");
export const newDir = (path, on) => sh(NEW_DIR, [path], on, "new directory");
