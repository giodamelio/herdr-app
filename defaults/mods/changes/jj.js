// Shared project integration. All paths and commands belong to the target machine.
import { exec, readTextFile, watchFolder, window } from "herdr";

export const JJ = ["--no-pager", "--color=never"];
export const JJ_READ = [...JJ, "--ignore-working-copy", "--at-op=@"];
const versions = new Map();
export async function requireJj(cwd, on) {
  const key = on ?? "";
  if (versions.has(key)) return;
  let result;
  try { result = await exec("jj", ["--version"], { cwd, on }); }
  catch (error) { throw new Error(`Repository features require jj 0.47.1 or newer on this machine: ${error}`); }
  const match = /^jj (\d+)\.(\d+)\.(\d+)/.exec(result.stdout);
  if (result.code !== 0 || !match || (+match[1] === 0 && (+match[2] < 47 || (+match[2] === 47 && +match[3] < 1)))) {
    throw new Error("Repository features require jj 0.47.1 or newer on this machine.");
  }
  versions.set(key, true);
}
export async function jj(cwd, args, on, timeout) {
  const result = await exec("jj", [...JJ, ...args], { cwd, on, ...(timeout ? { timeout } : {}) });
  if (result.code !== 0) throw new Error((result.stderr || result.stdout).trim());
  return result;
}
export const pathOf = path => /^[A-Za-z]:[\\/]|^\\\\/.test(path) ? path.replace(/\\/g, "/") : path;
export function resolveRepo(top, pointer) {
  if (!pointer) return `${top}/.jj/repo`;
  const windows = /^(?:[A-Za-z]:\/|\/\/)/.test(top);
  const raw = pointer.replace(/\r?\n$/, "");
  const target = windows ? raw.replace(/\\/g, "/") : raw;
  const absolute = /^(?:\/|[A-Za-z]:\/)/.test(target);
  const parts = (absolute ? target : `${top}/.jj/${target}`).split("/");
  const out = [];
  for (const part of parts) {
    if (part === "..") out.pop();
    else if (part !== ".") out.push(part);
  }
  return out.join("/");
}
export async function repoOf(cwd, on) {
  await requireJj(cwd, on);
  const result = await exec("jj", [...JJ_READ, "workspace", "root"], { cwd, on });
  if (result.code !== 0) {
    if (/there is no jj repo/i.test(result.stderr)) return null;
    throw new Error(result.stderr || result.stdout);
  }
  const top = pathOf(result.stdout.replace(/\r?\n$/, ""));
  const pointer = await readTextFile(`${top}/.jj/repo`, { on }).catch(error => {
    if (/not a regular file|is a directory/i.test(String(error))) return null;
    throw error;
  });
  const repo = resolveRepo(top, pointer);
  const main = repo.replace(/\/\.jj\/repo$/, "");
  return { top, repo, main, name: main.split("/").at(-1), linked: repo !== `${top}/.jj/repo` };
}
export const LABEL = 'json(change_id.short(8)) ++ "\\t" ++ json(local_bookmarks.map(|b| b.name())) ++ "\\t" ++ json(conflict)';
export async function jjInfo(cwd, on) {
  const repo = await repoOf(cwd, on);
  if (!repo) return null;
  const result = await jj(repo.top, [...JJ_READ.slice(2), "log", "--no-graph", "-r", "@", "-T", LABEL], on);
  const [revision, bookmarks, conflict] = result.stdout.trimEnd().split("\t").map(JSON.parse);
  return { ...repo, revision, bookmarks, conflict, branch: [revision, ...bookmarks].join(" · ") };
}
export async function checkouts(repo, on) {
  const template = 'json(name) ++ "\\t" ++ json(root) ++ "\\t" ++ json(current_workspace) ++ "\\t" ++ json(target.change_id().short(8)) ++ "\\t" ++ json(target.local_bookmarks().map(|b| b.name())) ++ "\\n"';
  const result = await jj(repo.top, [...JJ_READ.slice(2), "workspace", "list", "-T", template], on);
  return result.stdout.split("\n").filter(Boolean).map(line => {
    const [workspace, root, current, revision, bookmarks] = line.split("\t").map(JSON.parse);
    const path = current ? repo.top : root ? pathOf(root) : null;
    return { workspace, path, current, revision, bookmarks, main: path === repo.main, at: 0 };
  }).sort((a, b) => Number(b.main) - Number(a.main) || a.workspace.localeCompare(b.workspace));
}

// JSON quoting keeps tabs, newlines, quotes and fileset metacharacters literal.
export const CHANGE_TEMPLATE = [
  'json(commit_id) ++ "\\t" ++ json(change_id.short(8)) ++ "\\t" ++ json(description.first_line()) ++ "\\n"',
  'diff.stat().files().map(|f| json(f.path()) ++ "\\t" ++ f.status_char() ++ "\\t" ++ f.lines_added() ++ "\\t" ++ f.lines_removed() ++ "\\n").join("")',
  'conflicted_files.map(|f| json(f.path()) ++ "\\n").join("")',
].join(" ++ ");
export function parseChanges(output) {
  const [header, ...entries] = output.replace(/\n$/, "").split("\n");
  const [commit, change, description] = header.split("\t").map(JSON.parse);
  const conflicts = new Set(), files = [];
  for (const entry of entries.filter(Boolean)) {
    const [raw, status, add, del] = entry.split("\t");
    const path = JSON.parse(raw);
    if (!status) conflicts.add(path);
    else files.push({ path, status, add: Number(add) || 0, del: Number(del) || 0 });
  }
  for (const path of conflicts) {
    const file = files.find(file => file.path === path);
    if (file) file.status = "U";
    else files.push({ path, status: "U", add: 0, del: 0 });
  }
  return { commit, change, description, files };
}
// Share scans across Files and Changes without letting one view's cancellation
// cancel the other view's continuations. Failed and cancelled scans can be retried.
const scans = globalThis[Symbol.for("herdr.jjStatus.v1")] ??= new Map();
export async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25);
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await jj(root, ["--quiet", "log", "--no-graph", "-r", "@", "-T", CHANGE_TEMPLATE], on);
          next.changes = parseChanges(next.status.stdout);
        } catch (error) { next.error = error; }
        finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.error && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue;
    return scan;
  }
  return null;
}
export function workingFilesChanged(paths, root) {
  return paths.some(path => {
    const relative = pathOf(path).slice(pathOf(root).length + 1);
    return !/^(?:\.jj|\.git)(?:\/|$)/.test(relative);
  });
}

// Operation-head events include our own snapshots. Compare the immutable commit
// ID with the last displayed scan before asking either panel to scan again.
export function watchMetadata(repo, on, context, cx, current, invalidate) {
  if (on || context.metadata?.root === repo.repo) return;
  context.metadata?.pending?.cancel();
  const watch = { root: repo.repo };
  context.metadata = watch;
  cx.spawn(async cx => {
    try {
      while (current() && context.metadata === watch) {
        watch.pending = watchFolder(`${repo.repo}/op_heads`);
        const paths = await watch.pending;
        if (!paths.length || !current() || context.metadata !== watch) return;
        await cx.sleep(50);
        const result = await jj(repo.top, [...JJ_READ.slice(2), "log", "--no-graph", "-r", "@", "-T", "commit_id"], on);
        if (current() && result.stdout.trim() !== context.revision) invalidate();
      }
    } catch {
      if (context.metadata === watch) context.metadata = null;
    }
  });
}
