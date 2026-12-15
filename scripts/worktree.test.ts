import { jjSource } from "./jj-harness";
import { test, expect } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const source = (await readFile(new URL("../defaults/mods/worktree/main.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "").replace("export default class Worktree", "class Worktree");

// Execute conditional builders and retain text, without native GPUI layout.
function element() {
  const node = { id: "", children: [] as any[] };
  const el: any = new Proxy(node, { get: (_, method) => {
    if (method === "node") return node;
    return (...args: any[]) => {
      if (method === "id") node.id = args[0];
      if (method === "child") node.children.push(args[0]?.node ?? args[0]);
      if (method === "children") node.children.push(...args[0].map((child: any) => child?.node ?? child));
      if (method === "when" && args[0]) args[1](el);
      return el;
    };
  } });
  return el;
}
function textOf(node: any): string {
  return typeof node === "string" ? node : (node?.children ?? []).map(textOf).join(" ");
}
function rowsOf(node: any): any[] {
  return node?.id?.match(/^wt-\d+$/) ? [node] : (node?.children ?? []).flatMap(rowsOf);
}

function harness(focusedMachine: string | null = null, raw: string | null = null, overrides: Record<string, unknown> = {}) {
  let spaceList: any[] = [];
  let paneList: any[] = [];
  const reads = { spaces: 0, panes: 0 };
  const writes: unknown[] = [];
  const destinations: (string | null)[] = [];
  const executions: any[] = [];
  const globals = {
    View: class {}, div: element, v_flex: element, h_flex: element,
    Input: { new: element }, Scrollbar: { vertical: element }, theme: () => ({}),
    window: () => ({active:true}), appHome: () => "/app", readTextFile: async () => raw,
    spaces: () => { reads.spaces++; return structuredClone(spaceList); },
    panes: () => { reads.panes++; return structuredClone(paneList); },
    props: () => ({ overlay: "overlay" }), closeOverlay: () => {},
    run: (command: string, args: any) => {
      writes.push([command, args]);
      if (command === "space.new") destinations.push(args.machine === "" ? null : args.machine ?? focusedMachine);
    },
    exec: async (command: string, args: string[], options: any) => {
      executions.push({ command, args, ...options });
      return { code: 0, stdout: "", stderr: "" };
    },
    ...overrides,
  };
  const { Worktree, root } = new Function(...Object.keys(globals), `${jjSource}\n${source}; return { Worktree, root };`)(...Object.values(globals));
  const worktree = new Worktree();
  Object.assign(worktree, { opening: true, text: "", at: 0, repo: { name: "repo" }, userHome: "/home/user", root: "/home/user/.herdr/worktrees" });
  return { worktree, root, reads, writes, destinations, executions, snapshot: (spaces: unknown[], panes: unknown[]) => { spaceList = spaces; paneList = panes; } };
}

test("open render reads spaces and panes once and refreshes both on the next render", () => {
  const { worktree, reads, snapshot } = harness();
  worktree.list = Array.from({ length: 80 }, (_, i) => ({ path: `/repo/wt-${i}`, workspace: `branch-${i}`, at: 0 }));
  const spaces = worktree.list.map((c: any, i: number) => ({ id: `s${i}`, tabs: [{ id: `tab${i}` }] }));
  const panes = worktree.list.map((c: any, i: number) => ({ tab: `tab${i}`, cwd: `${c.path}/src` }));
  snapshot(spaces, panes);
  const first = rowsOf(worktree.render({}).node);
  expect(reads).toEqual({ spaces: 1, panes: 1 });
  expect(first).toHaveLength(80);
  for (let i = 0; i < first.length; i++) {
    expect(textOf(first[i])).toContain(`branch-${i}`);
    expect(textOf(first[i])).toContain(" open ");
  }
  snapshot(spaces.slice(0, -1), panes.map((p: any, i: number) => i === 0 ? { ...p, cwd: "/elsewhere" } : p));
  const second = rowsOf(worktree.render({}).node);
  expect(reads).toEqual({ spaces: 2, panes: 2 });
  expect(textOf(second[0])).not.toContain(" open ");
  expect(textOf(second[79])).not.toContain(" open ");
  expect(textOf(second[1])).toContain(" open ");
});

test("open clicks read fresh snapshots once and select an existing space or create one", () => {
  const { worktree, reads, writes, snapshot } = harness();
  const checkout = { path: "/repo/worktree", branch: "branch", at: 0 };
  worktree.list = [checkout];
  snapshot([], []);
  worktree.render({});
  snapshot([{ id: "existing", tabs: [{ id: "tab" }] }], [{ tab: "tab", cwd: checkout.path }]);
  worktree.open(checkout);
  expect(reads).toEqual({ spaces: 2, panes: 2 });
  expect(writes).toEqual([["space.select", { id: "existing" }]]);
  snapshot([], []);
  worktree.open(checkout);
  expect(reads).toEqual({ spaces: 3, panes: 3 });
  expect(writes[1]).toEqual(["space.new", { folder: checkout.path, machine: "" }]);
  worktree.open(undefined);
  expect(reads).toEqual({ spaces: 3, panes: 3 });
});

test("space matching keeps deepest checkout, machine, live-folder and fallback rules", () => {
  const { worktree, reads, writes, snapshot } = harness();
  const paths = ["C:/repo", "C:/repo/nested", "C:/repo/fallback", "C:/repo-other"];
  worktree.list = paths.map(path => ({ path }));
  snapshot([
    { id: "remote", machine: "server", folder: paths[0] },
    { id: "nested", folder: paths[0], tabs: [{ id: "tab" }] },
    { id: "fallback", folder: paths[2] },
    { id: "other", folder: paths[3] },
  ], [
    { tab: "tab" },
    { tab: "tab", cwd: "C:\\repo\\nested\\src" },
    { tab: "tab", cwd: paths[0] },
  ]);
  for (const checkout of worktree.list) worktree.open(checkout);
  expect(writes).toEqual([
    ["space.new", { folder: paths[0], machine: "" }],
    ["space.select", { id: "nested" }],
    ["space.select", { id: "fallback" }],
    ["space.select", { id: "other" }],
  ]);
  worktree.on = "server";
  worktree.open(worktree.list[0]);
  expect(writes[4]).toEqual(["space.select", { id: "remote" }]);
  expect(reads).toEqual({ spaces: 5, panes: 5 });
});

test("missing settings keep the old location, while invalid directories cannot create elsewhere", async () => {
  expect(await harness().root("/home/user")).toBe("/home/user/.herdr/worktrees");
  for (const directory of ["", "   ", 42, {}, "relative/worktrees", "C:relative"]) {
    const { root } = harness(null, JSON.stringify({ worktrees: { directory } }));
    await expect(root("/home/user")).rejects.toThrow("worktrees.directory");
  }
  await expect(harness(null, "{").root("/home/user")).rejects.toThrow();
});


const input = (value = "") => ({ value: () => value, set_value(next: string) { value = next; }, on() {}, focus() {} });
function execute(command: string, args: string[], { cwd }: { cwd: string }) {
  if (!["jj", "mkdir", "powershell.exe"].includes(command)) throw new Error(`Unexpected executable: ${command}`);
  const result = Bun.spawnSync([command, ...(command === "jj" ? ["--config", "user.name=Test", "--config", "user.email=test@example.com"] : []), ...args], {
    cwd, env: { ...process.env, JJ_CONFIG: process.platform === "win32" ? "NUL" : "/dev/null" },
  });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}
async function fixture(run: (main: string, linked: string, jj: (...args: string[]) => string) => Promise<void>) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "herdr-workspace-dialog-")));
  const main = join(temp, "repo"), linked = join(temp, "review");
  const jj = (...args: string[]) => {
    const result = execute("jj", args, {cwd: existsSync(main) ? main : temp});
    if (result.code) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  try {
    jj("git", "init", "--no-colocate", main);
    jj("workspace", "add", "--name=review", "--revision=@", linked);
    await run(main, linked, jj);
  } finally { await rm(temp, {recursive:true, force:true}); }
}
const read = (path: string) => readFile(path, "utf8").catch(e => { if (["ENOENT", "EISDIR"].includes(e.code)) return null; throw e; });

test("creation pins the current change, revision switching offers new and edit", async () => {
  await fixture(async (main, linked, jj) => {
    const {worktree, writes} = harness(null, null, {exec: execute, readTextFile: read, props: () => ({})});
    Object.assign(worktree, {on:null, input:input("feature/हिन्दी"), revision:input("@"), repo:{top:main, name:"repo"}, root: join(main,"..","created")});
    const parent = jj("log", "--no-graph", "-r", "@", "-T", "commit_id");
    expect(await worktree.create()).toBe("");
    const folder = writes[0][1].folder;
    expect(folder).toEndWith("/repo/feature-हिन्दी");
    expect(execute("jj", ["log", "--no-graph", "-r", "@-", "-T", "commit_id"], {cwd:folder}).stdout).toBe(parent);
    worktree.revision.set_value(parent);
    expect(await worktree.changeRevision("new")).toBe("");
    expect(jj("log", "--no-graph", "-r", "@-", "-T", "commit_id")).toBe(parent);
    expect(await worktree.changeRevision("edit")).toBe("");
    expect(jj("log", "--no-graph", "-r", "@", "-T", "commit_id")).toBe(parent);
    worktree.input.set_value("..");
    expect(await worktree.create()).toContain("another workspace name");
    worktree.input.set_value("invalid");
    worktree.revision.set_value("missing-revision");
    await expect(worktree.create()).rejects.toThrow();
    expect(existsSync(join(main,"..","created","repo","invalid"))).toBe(false);
  });
});

test("removal waits for terminals, snapshots files, preserves history and protects the main workspace", async () => {
  await fixture(async (main, linked, jj) => {
    let live = true;
    const {worktree, snapshot, writes} = harness(null, null, {
      exec: execute, readTextFile:read, props: () => ({space:"target", action:"remove"}),
      terminals: () => live ? [{address:"t1",state:"live"},{address:"t2",state:"live"}] : [],
    });
    const loadRepo = new Function("exec", "readTextFile", "window", `${jjSource}; return repoOf;`)(execute, read, () => ({}));
    worktree.repo = await loadRepo(linked);
    snapshot([{id:"target",folder:linked,tabs:[{id:"tab1"}]},{id:"second",folder:linked,tabs:[{id:"tab2"}]},{id:"remote",folder:linked,machine:"other",tabs:[]}], [{tab:"tab1",terminal:"t1"},{tab:"tab2",terminal:"t2",cwd:linked}]);
    await writeFile(join(linked,"keep.txt"), "keep me\n");
    const sleeps: number[] = [];
    expect(await worktree.remove({sleep: async (ms:number) => {expect(existsSync(linked)).toBe(true); sleeps.push(ms); live=false;}})).toBe("");
    expect(sleeps).toEqual([50]);
    expect(writes).toEqual([["space.close", {id:"target",confirmed:true}],["space.close", {id:"second",confirmed:true}]]);
    expect(existsSync(linked)).toBe(false);
    expect(jj("log", "--no-graph", "-r", "all()", "-T", 'diff.summary()')).toContain("keep.txt");
    worktree.repo = await loadRepo(main);
    expect(await worktree.remove({})).toContain("identity changed");
    expect(existsSync(main)).toBe(true);
  });
});

test("workspace-list rows without locations cannot create a space", () => {
  const {worktree,writes} = harness();
  worktree.open({workspace:"old",path:null});
  expect(writes).toEqual([]);
  expect(worktree.error).toContain("no recorded location");
});
