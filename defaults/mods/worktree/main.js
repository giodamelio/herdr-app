// Jujutsu workspace dialog (the worktree identifier is retained for saved mods): { space, action: "new" | "open" | "remove" } or
// { folder, machine } for a repo without a space; optional { name, revision, tab, argv }.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar } from "gpui-base";
import { run, props, closeOverlay, theme, spaces, panes, terminals, exec, home, appHome, readTextFile } from "herdr";
import { JJ_READ, jj, repoOf, checkouts, pathOf } from "./jj.js";

// Where a space is now: its first terminal's live folder, else where it was made.
function place(s, all = panes()) {
  if (!s) return null;
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return all.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder || null;
}

// The mod owns this preference; paths belong to the space's machine, not the app.
async function root(userHome) {
  const raw = await readTextFile(`${appHome()}/settings.json`);
  const directory = (raw === null ? {} : JSON.parse(raw))?.worktrees?.directory ?? "~/.herdr/worktrees";
  if (typeof directory !== "string" || !directory.trim()) throw new Error("worktrees.directory must be a non-empty path.");
  let path = directory.replace(/\\/g, "/");
  if (path === "~" || path.startsWith("~/")) path = userHome.replace(/\\/g, "/").replace(/\/$/, "") + path.slice(1);
  if (!path.startsWith("/") && !/^[A-Za-z]:\//.test(path)) throw new Error("worktrees.directory must be an absolute path or start with ~/.");
  return path.replace(/\/+$/, "");
}
// Home as ~, accepting Windows separators.
const tilde = (path, userHome) => {
  const [p, h] = [path, userHome].map((s) => s.replace(/\\/g, "/"));
  return p.startsWith(h) ? `~${p.slice(h.length)}` : path;
};
const slug = (name) => {
  const normalized = name.normalize("NFC");
  const safe = normalized.replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "");
  if (safe) return safe;
  // Hash the original name so symbol-only workspace names do not share a folder.
  let hash = 2166136261;
  for (const char of normalized) hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
  return `workspace-${(hash >>> 0).toString(16).padStart(8, "0")}`;
};
const ago = (s) => {
  const d = Date.now() / 1000 - s;
  return d < 3600 ? `${Math.max(1, Math.round(d / 60))}m` : d < 86400 ? `${Math.round(d / 3600)}h` : d < 86400 * 60 ? `${Math.round(d / 86400)}d` : `${Math.round(d / 86400 / 30)}mo`;
};

// The space showing a checkout: its first terminal is in it (the deepest checkout wins).
function spaceOf(path, all, on, spaceList, paneList) {
  const inside = (p, dir) => p === dir || p.startsWith(dir + "/");
  return spaceList.find((s) => (s.machine ?? null) === (on ?? null) && (() => {
    const at = place(s, paneList)?.replace(/\\/g, "/");
    if (!at || !inside(at, path)) return false;
    return !all.some((c) => c.path !== path && c.path.length > path.length && inside(at, c.path));
  })());
}

export default class Worktree extends View {
  init(_props, cx) {
    this.on = this.space()?.machine;
    this.userHome = this.on ? null : home();
    this.opening = props()?.action === "open";
    this.text = props()?.name ?? props()?.branch ?? "";
    this.revising = props()?.action === "revision";
    this.revision = InputState.new({ value: props()?.revision ?? "@", placeholder: "Bookmark, change ID, or revset" });
    this.revision.on("change", (_e, cx) => { this.error = ""; cx.notify(); });
    this.revision.on("submit", (_e, cx) => this.go(cx));
    this.list = undefined; // open: the checkouts, once read
    this.at = 0;
    this.input = InputState.new({ value: this.text, placeholder: this.opening ? "Filter workspaces" : "Workspace name" });
    this.input.on("change", (_e, cx) => { this.text = this.input.value(); this.error = ""; this.at = 0; cx.notify(); });
    this.input.on("submit", (_e, cx) => this.go(cx));
    this.inputFocused = true;
    this.input.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });
    this.handle = cx.focus_handle();
    this.handle.focus(); // the root is mounted from the first frame: keep the keyboard here while loading
    if (props()?.action !== "remove") (this.revising ? this.revision : this.input).focus();
    this.busy = false;
    this.error = "";
    this.repo = undefined; // undefined: looking, null: not a jj repository
    this.bookmarks = [];
    cx.spawn(async (cx) => {
      try {
        if (this.on) {
          let result;
          try { result = await exec("sh", ["-c", 'printf %s "$HOME"'], { on: this.on }); } catch {}
          if (!result || result.code !== 0 || !result.stdout.trim()) result = await exec("powershell.exe", ["-NoProfile", "-Command", "[Console]::Write($HOME)"], { on: this.on });
          if (result.code !== 0 || !result.stdout.trim()) throw new Error("Could not find the remote home folder.");
          this.userHome = result.stdout.trim().replace(/\\/g, "/");
        }
        if (!this.opening && !this.revising && props()?.action !== "remove") this.root = await root(this.userHome);
        this.folder = props()?.folder || place(this.space()) || this.userHome;
        // The repo is set last: Enter does nothing until the warnings it consents to are known.
        const repo = await repoOf(this.folder, this.on);
        if (repo && this.opening) this.list = await checkouts(repo, this.on);
        if (repo && !this.opening && props()?.action !== "remove") {
          const refs = await jj(repo.top, [...JJ_READ.slice(2), "bookmark", "list", "-T", 'if(!remote, json(name) ++ "\\n")'], this.on);
          this.bookmarks = refs.stdout.split("\n").filter(Boolean).map(JSON.parse);
        }
        this.repo = repo;
        cx.notify();
        // The list (and with it the filter input) only mounts once loading is
        // done, so the keyboard must move there now — a focus call made while
        // loading lands on nothing and the dialog stays keyboard-dead.
        this.handle.focus();
        if (props().action !== "remove") cx.timer.after(100, () => (this.revising ? this.revision : this.input).focus());
        if ((props()?.action ?? "new") === "new" && (props()?.name || props()?.branch)) await this.work(cx);
      } catch (error) { this.repo = null; this.error = String(error); cx.notify(); }
    });
  }

  space() {
    const p = props() ?? {};
    return spaces().find((s) => s.id === p.space) ?? (p.folder ? { folder: p.folder, machine: p.machine ?? null, name: "" } : undefined);
  }

  close() {
    closeOverlay(props().overlay);
  }

  go(cx) {
    if (this.busy || !this.repo) return;
    if (this.opening) return this.open(this.shown()[this.at], cx);
    cx.spawn(async (cx) => this.work(cx));
  }

  async work(cx, action = "new") {
    const remove = props()?.action === "remove";
    if (this.busy || !this.repo || (remove && !this.repo.linked)) return;
    this.busy = true;
    this.error = "";
    cx.notify();
    try { this.error = remove ? await this.remove(cx) : this.revising ? await this.changeRevision(action) : await this.create(); }
    catch (error) { this.error = String(error); }
    this.busy = false;
    if (!this.error) this.close();
    cx.notify();
  }

  async create() {
    const name = this.input.value().trim();
    if (!name) return "Type a workspace name.";
    const folder = slug(name);
    if (folder === "." || folder === "..") return "Choose another workspace name.";
    const revision = this.revision.value().trim() || "@";
    // Resolve a single parent before making directories; pin its commit ID.
    const resolved = await jj(this.repo.top, ["log", "--no-graph", "-r", revision, "-T", 'commit_id ++ "\\n"'], this.on);
    const commits = resolved.stdout.trim().split("\n").filter(Boolean);
    if (commits.length !== 1) return "Choose a revision that resolves to exactly one change.";
    const parent = `${this.root}/${this.repo.name}`, path = `${parent}/${folder}`;
    const windows = /^(?:[A-Za-z]:\/|\/\/)/.test(this.repo.top);
    const literal = "'" + parent.replace(/['‘’‚‛]/g, "$&$&") + "'";
    const made = windows
      ? await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `[void][IO.Directory]::CreateDirectory(${literal})`], { cwd: this.repo.top, on: this.on })
      : await exec("mkdir", ["-p", "--", parent], { cwd: this.repo.top, on: this.on });
    if (made.code !== 0) throw new Error(made.stderr);
    await jj(this.repo.top, ["workspace", "add", `--name=${name}`, `--revision=${commits[0]}`, "--", path], this.on, 600_000);
    const p = props();
    run("space.new", { folder: path, machine: this.on ?? "", tab: p.tab, argv: p.argv });
    return "";
  }

  async changeRevision(action) {
    const revision = this.revision.value().trim();
    if (!revision) return "Type a bookmark, change ID, or revset.";
    await jj(this.repo.top, [action, "--", revision], this.on, 600_000);
    return "";
  }

  async updateStale(cx) {
    if (this.busy || !this.folder) return;
    this.busy = true;
    try {
      await jj(this.folder, ["workspace", "update-stale"], this.on, 600_000);
      this.error = "";
    } catch (e) { this.error = String(e); }
    finally { this.busy = false; cx.notify(); }
  }

  shown() {
    const f = this.text.trim().toLowerCase();
    return (this.list ?? []).filter((c) => !f || [c.workspace, c.revision, ...(c.bookmarks ?? []), c.path].join(" ").toLowerCase().includes(f));
  }

  open(c, cx) {
    if (!c) return;
    if (!c.path) { this.error = "This workspace has no recorded location."; cx?.notify(); return; }
    const existing = spaceOf(c.path, this.list, this.on, spaces(), panes());
    const open = () => {
      this.close();
      if (existing) run("space.select", { id: existing.id });
      else run("space.new", { folder: c.path, machine: this.on ?? "" });
    };
    // Older personal callers without a host context retain their direct-open
    // behavior. The shipped dialog always supplies a context for validation.
    if (!cx) return open();
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async cx => {
      try {
        const repo = await repoOf(c.path, this.on);
        if (!repo || repo.repo !== this.repo.repo || repo.top !== c.path) throw new Error("Workspace location is missing or belongs to another repository.");
        open();
      } catch (e) { this.error = String(e); }
      finally { this.busy = false; cx.notify(); }
    });
  }

  async remove(cx) {
    // Re-read identity immediately before stopping processes or deleting anything.
    const repo = await repoOf(this.repo.top, this.on);
    if (!repo || !repo.linked || repo.repo !== this.repo.repo || repo.top !== this.repo.top) return "Workspace identity changed. Reopen this dialog.";
    const list = await checkouts(repo, this.on);
    const target = list.find(c => c.current && c.path === repo.top);
    if (!target) return "Cannot identify this workspace safely.";
    if (!this.closingTerminals) {
      const paneList = panes();
      const inside = path => path && (pathOf(path) === repo.top || pathOf(path).startsWith(repo.top + "/"));
      const targets = spaces().filter(space => (space.machine ?? null) === (this.on ?? null) && (
        inside(place(space, paneList)) || paneList.some(pane => (space.tabs ?? []).some(tab => tab.id === pane.tab) && inside(pane.cwd))
      ));
      const tabs = new Set(targets.flatMap(space => (space.tabs ?? []).map(tab => tab.id)));
      this.closingTerminals = new Set(paneList.filter(pane => pane.terminal && tabs.has(pane.tab)).map(pane => pane.terminal));
      for (const space of targets) run("space.close", { id: space.id, confirmed: true });
    }
    const deadline = Date.now() + 10_000;
    while (this.closingTerminals?.size && terminals().some(t => t.state === "live" && this.closingTerminals.has(t.address))) {
      if (Date.now() >= deadline) return "The space's terminals haven't stopped yet. Press Enter to check again.";
      await cx.sleep(50);
    }
    // jj snapshots this workspace, preserves its change, and refuses the main
    // workspace. No force flags or recursive-delete fallback are used.
    await jj(repo.top, ["workspace", "remove", "--", target.workspace], this.on, 600_000);
    return "";
  }

  key(e, cx) {
    if (e.key === "escape") return this.close();
    if (this.opening) {
      const n = this.shown().length;
      if (e.key === "enter") this.open(this.shown()[this.at], cx);
      else if ((e.key === "down" || e.key === "up") && n) this.at = (this.at + (e.key === "down" ? 1 : n - 1)) % n;
      else return;
      cx.stop_propagation();
      return cx.notify();
    }
    if (e.key === "enter" && props()?.action === "remove") return this.go(cx);
  }

  renderOpen(t) {
    const r = this.repo;
    const rows = this.shown();
    const all = this.list ?? [];
    const spaceList = spaces();
    const paneList = panes();
    const row = (c, i) => {
      const on = i === this.at;
      const there = c.path ? spaceOf(c.path, all.filter(c => c.path), this.on, spaceList, paneList) : null;
      return v_flex()
        .id(`wt-${i}`)
        .flex_none()
        .h(44)
        .px(10)
        .justify_center()
        .rounded(7)
        .cursor_pointer()
        .when(on, (el) => el.bg(t.selected))
        .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
        .on_click((_e, cx) => this.open(c, cx))
        .child(
          h_flex()
            .gap(8)
            .items_center()
            .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child([c.workspace, c.revision, ...(c.bookmarks ?? [])].filter(Boolean).join(" · ")))
            .when(c.main, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("main checkout")))
            .when(Boolean(there), (el) => el.child(div().flex_none().text_size(11).text_color(t.accent).child("open")))
            .when(!there && c.at > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(ago(c.at)))),
        )
        .child(div().truncate().text_size(11.5).text_color(t.dim).child(c.path ? tilde(c.path, this.userHome ?? "") : "Location unknown — open it once with jj to record its path"));
    };
    const count = rows.length === all.length ? `${all.length} workspaces` : `${rows.length}/${all.length} workspaces`;
    return v_flex()
      .id("worktree")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .size_full()
      .p(16)
      .gap(10)
      .bg(t.popover)
      .text_size(13)
      .child(h_flex().child(div().flex_1().font_semibold().text_color(t.foreground).child(`Open workspace${r ? ` of ${r.name}` : ""}`)).child(div().text_size(11).text_color(t.dim).child(r ? count : "")))
      .when(r === undefined || (r && this.list === undefined), (el) => el.child(div().text_color(t.muted).child("\u2026")))
      .when(r === null && !this.error, (el) => el.child(div().text_color(t.muted).child(`${this.folder ? tilde(this.folder, this.userHome ?? "") : "This folder"} is not in a Jujutsu repository.`)))
      .when(Boolean(this.error), (el) => el.child(div().text_color(t.blocked).child(this.error)))
      .when(Boolean(r && this.list), (el) =>
        el
          .child(Input.new(this.input).h(32).px(10).items_center().rounded(6).border(1).border_color(this.inputFocused ? t.accent : t.input).bg(t.background).text_color(t.foreground))
          .child(
            div()
              .relative()
              .flex_1()
              .min_h(0)
              .child(
                v_flex()
                  .id("wt-list")
                  .size_full()
                  .overflow_y_scroll()
                  .children(rows.map(row))
                  .when(rows.length === 0, (el) => el.child(div().p(10).text_color(t.dim).child("No matching workspaces."))),
              )
              .child(Scrollbar.vertical("wt-list").absolute().inset_0()),
          ),
      )
      .child(h_flex().justify_end().text_size(11).text_color(t.dim).child("\u2191\u2193 choose \u00b7 \u21b5 open \u00b7 esc close"));
  }

  render(cx) {
    const t = theme();
    if (this.opening) return this.renderOpen(t);
    const remove = props()?.action === "remove";
    const s = this.space();
    const r = this.repo;
    const title = remove ? `Remove workspace ${s?.name ?? ""}?` : this.revising ? "Change revision" : `New workspace${r ? ` of ${r.name}` : ""}`;
    const detail =
      r === undefined
        ? "…"
        : r === null
          ? `${this.folder ? tilde(this.folder, this.userHome) : "This folder"} is not in a Jujutsu repository.`
          : remove
            ? !r.linked
              ? "The repository-owning workspace cannot be removed."
              : `Closes spaces using this workspace and deletes ${tilde(r.top, this.userHome)}. The snapshotted change stays. Ignored and untracked files may be deleted.`
            : this.revising ? "Start a child change or edit the selected revision." : `A new workspace in ${tilde(this.root, this.userHome)}/${r.name}/, with a child of the selected revision.`;
    const blocked = !r || (remove && !r.linked);
    return v_flex()
      .id("worktree")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .size_full()
      .p(16)
      .gap(10)
      .bg(t.popover)
      .text_size(13)
      .child(div().font_semibold().text_color(t.foreground).child(title))
      .when(r !== null || !this.error, (el) => el.child(div().text_color(t.muted).child(detail)))
      .when(!remove && !this.revising && !blocked, (el) =>
        el.child(
          Input.new(this.input)
            .h(32)
            .px(10)
            .items_center()
            .rounded(6)
            .border(1)
            .border_color(this.inputFocused ? t.accent : t.input)
            .bg(t.background)
            .text_color(t.foreground),
        ),
      )
      .when(!remove && !blocked, el => el.child(Input.new(this.revision).h(32).px(10).rounded(6).border(1).border_color(t.input).bg(t.background)))
      .when(!remove && !blocked && this.bookmarks.length > 0, el => el.child(v_flex().flex_1().min_h(0).overflow_y_scroll().children(this.bookmarks.map(name => div().p(4).cursor_pointer().on_click((_e, cx) => { this.revision.set_value(JSON.stringify(name)); cx.notify(); }).child(name)))))
      .when(this.revising && !blocked, el => el.child(div().cursor_pointer().on_click((_e, cx) => { if (!this.busy) cx.spawn(cx => this.work(cx, "edit")); }).child("Edit selected change")))
      .when(/stale/i.test(this.error), el => el.child(div().cursor_pointer().on_click((_e, cx) => this.updateStale(cx)).child("Update stale workspace")))
      .when(Boolean(this.error), (el) => el.child(div().text_color(t.blocked).child(this.error)))
      .child(div().flex_1())
      .when(!blocked, el => el.child(div().h(30).px(10).rounded(6).bg(t.raised).cursor_pointer()
        .on_click((_e, cx) => this.go(cx)).child(remove ? "Remove workspace" : this.revising ? "New change on revision" : "Create workspace")))
      .child(
        h_flex()
          .justify_end()
          .text_size(11)
          .text_color(t.dim)
          .gap(6)
          .when(this.busy, (el) => el.child(div().frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 90)))
          .child(this.busy ? "working…" : blocked ? "esc close" : remove ? "↵ remove · esc cancel" : this.revising ? "↵ new change · esc cancel" : "↵ create · esc cancel"),
      );
  }
}
