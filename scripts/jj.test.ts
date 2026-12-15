import { jjMods, jjHelper } from "./sync-jj-modules";
import { test, expect } from "bun:test";
import { mkdtemp, writeFile, rm, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { integration } from "./jj-harness";

export function execute(command: string, args: string[], { cwd }: { cwd: string }) {
  expect(command).toBe("jj");
  const result = Bun.spawnSync([command, "--config", "user.name=Test", "--config", "user.email=test@example.com", ...args], { cwd, env: { ...process.env, JJ_CONFIG: process.platform === "win32" ? "NUL" : "/dev/null" } });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}
const read = (p: string) => readFile(p, "utf8").catch(e => { if (["EISDIR", "ENOENT"].includes(e.code)) return null; throw e; });

for (const colocate of [true, false]) test(`jj integration snapshots literal paths and groups workspaces (colocate=${colocate})`, async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "herdr-jj-")));
  const h = integration(execute, read);
  const call = async (cwd: string, args: string[]) => (await h.jj(cwd, args)).stdout.trim();
  try {
    await call(temp, ["git", "init", colocate ? "--colocate" : "--no-colocate", "repo"]);
    const main = join(temp, "repo"), linked = join(temp, "review");
    const path = process.platform === "win32" ? "[notes] file.txt" : '[notes] "a"\tline\n.txt';
    await writeFile(join(main, path), "hello\n");
    const initial = h.parseChanges(await call(main, ["log", "--no-graph", "-r", "@", "-T", h.CHANGE_TEMPLATE]));
    expect(initial.files).toEqual([{ path, status: "A", add: 1, del: 0 }]);
    const diff = await call(main, ["--ignore-working-copy", "diff", "--git", "-r", initial.commit, "--", `root-file:${JSON.stringify(path)}`]);
    expect(diff).toContain("+hello");
    await call(main, ["workspace", "add", "--name=review", "--revision=@", linked]);
    const repo = await h.repoOf(main), child = await h.jjInfo(linked);
    expect(child.repo).toBe(repo.repo);
    expect(child.linked).toBe(true);
    expect((await h.checkouts(child)).map((c: any) => c.path)).toEqual([main, linked]);
    await writeFile(join(linked, "child.txt"), "saved by removal\n");
    const change = await call(linked, ["log", "--no-graph", "-r", "@", "-T", "change_id"]);
    await call(linked, ["workspace", "remove", "review"]);
    expect(await call(main, ["file", "show", "-r", change, "child.txt"])).toBe("saved by removal");
    expect((await h.checkouts(repo)).length).toBe(1);
    await call(main, ["commit", "-m", "first change"]);
    expect(h.parseChanges(await call(main, ["log", "--no-graph", "-r", "@", "-T", h.CHANGE_TEMPLATE])).files).toEqual([]);
    expect(await call(main, ["log", "--no-graph", "-r", "@-", "-T", "description"])).toBe("first change");
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test("repo pointers and metadata event filtering preserve literal paths", () => {
  const h = integration(execute);
  expect(h.resolveRepo("/checkouts/review", "../../repo/.jj/repo")).toBe("/checkouts/repo/.jj/repo");
  expect(h.resolveRepo("C:/work/review", "../../../repo/.jj/repo")).toBe("C:/repo/.jj/repo");
  expect(h.resolveRepo("C:/work/review", "..\\..\\..\\repo\\.jj\\repo")).toBe("C:/repo/.jj/repo");
  expect(h.resolveRepo("//server/share/review", "../repo")).toBe("//server/share/review/repo");
  expect(h.workingFilesChanged(["/repo/.jj/repo/op_heads/x"], "/repo")).toBe(false);
  expect(h.workingFilesChanged(["/repo/file.txt"], "/repo")).toBe(true);
});

test("unsupported jj fails before repository operations", async () => {
  const h = integration(async () => ({ code: 0, stdout: "jj 0.46.0\n", stderr: "" }));
  await expect(h.repoOf("/repo")).rejects.toThrow("0.47.1");
});


test("every shipped jj helper is local to its mod and matches the source", async () => {
  const source = await readFile(jjHelper, "utf8");
  for (const mod of jjMods) expect(await readFile(new URL(`../defaults/mods/${mod}/jj.js`, import.meta.url), "utf8")).toBe(source);
});

test("Changes panel previews a pinned scan and Commit starts a new change on the target machine", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "herdr-jj-panel-")));
  const env = { ...process.env, JJ_CONFIG: process.platform === "win32" ? "NUL" : "/dev/null" };
  const calls: { command: string; args: string[]; on: unknown }[] = [];
  const exec = async (command: string, args: string[], options: {cwd: string; on?: string}) => {
    calls.push({command,args,on:options.on});
    const r = Bun.spawnSync([command, "--config", "user.name=Test", "--config", "user.email=test@example.com", ...args], {cwd:options.cwd, env});
    return {code:r.exitCode,stdout:r.stdout.toString(),stderr:r.stderr.toString()};
  };
  const until = async (ready: () => boolean) => {
    for (let i=0; i<200 && !ready(); i++) await Bun.sleep(10);
    expect(ready()).toBe(true);
  };
  try {
    await exec("jj", ["git","init","--no-colocate","repo"], {cwd:temp});
    const root=join(temp,"repo"), on="test-machine";
    await writeFile(join(root,"file.txt"),"hello\n");
    const code=await readFile(new URL("../defaults/mods/changes/main.js",import.meta.url),"utf8");
    const {jjSource}=await import("./jj-harness");
    const Changes=new Function("View","InputState","spaces","panes","focused","exec","readTextFile","watchFolder","window", `${jjSource}\n${code.replace(/^import .*;\n/gm,"").replace("export default class", "return class")}`)(
      class {}, {new:()=>({on(){},set_value(){},value:()=>""})},
      ()=>[{active:true,folder:root,machine:on}],()=>[],()=>null,exec,read,
      ()=>new Promise(()=>{}),()=>({active:true}),
    );
    const view=new Changes();
    const cx={focus_handle:()=>({}),timer:{every(){}},notify(){},sleep:(ms:number)=>Bun.sleep(ms),spawn(task:Function){let done=false;task(cx).finally(()=>done=true);return {is_done:()=>done};}};
    view.init({},cx);
    await until(()=>!view.loading);
    expect(view.error).toBeNull();
    expect(view.files).toEqual([{path:"file.txt",status:"A",add:1,del:0}]);
    expect(view.rows.map((r:any)=>r.text)).toContain("hello");
    // A later write must not change the preview from an earlier scan.
    await writeFile(join(root,"file.txt"),"later\n");
    await view.load("file.txt",view.context);
    expect(view.rows.map((r:any)=>r.text)).toContain("hello");
    view.message="save work"; view.commit(cx);
    await until(()=>!view.busy && !view.loading);
    expect(view.files).toEqual([]);
    const parent=await exec("jj",["log","--no-graph","-r","@-","-T","description"],{cwd:root,on});
    expect(parent.stdout.trim()).toBe("save work");
    expect(calls.slice(1).every(c=>c.command==="jj" && c.on===on)).toBe(true);
  } finally {await rm(temp,{recursive:true,force:true});}
});

test("metadata watches ignore our snapshots and invalidate external revision changes", async () => {
  let wake!: (paths: string[]) => void, commit="one", invalidated=0, running=true;
  const watch=()=>new Promise<string[]>(resolve=>{wake=resolve;});
  const h=integration(async ()=>({code:0,stdout:commit,stderr:""}),read,watch);
  const context={revision:"one"};
  const cx={sleep:async()=>{},spawn(fn:Function){fn(cx);}};
  h.watchMetadata({repo:"/repo/.jj/repo",top:"/repo"},null,context,cx,()=>running,()=>{invalidated++;context.revision=commit;});
  wake(["/repo/.jj/repo/op_heads/op1"]); await Bun.sleep(0);
  expect(invalidated).toBe(0);
  commit="two";
  wake(["/repo/.jj/repo/op_heads/op2"]); await Bun.sleep(0);
  expect(invalidated).toBe(1);
  wake(["/repo/.jj/repo/op_heads/op2"]); await Bun.sleep(0);
  expect(invalidated).toBe(1);
  running=false; wake([]);
});

test("jj scans report deletions, renames, binaries, symlinks, ignored files and merge conflicts", async () => {
  const temp=await realpath(await mkdtemp(join(tmpdir(),"herdr-jj-diffs-")));
  const h=integration(execute,read);
  const call=async(args:string[])=>(await h.jj(temp,args)).stdout.trim();
  const scan=async()=>h.parseChanges(await call(["log","--no-graph","-r","@","-T",h.CHANGE_TEMPLATE]));
  try {
    await call(["git","init","--no-colocate"]);
    await writeFile(join(temp,".gitignore"),"ignored/\n");
    await writeFile(join(temp,"old.txt"),"rename\n");
    await writeFile(join(temp,"delete.txt"),"delete\n");
    await writeFile(join(temp,"conflict.txt"),"base\n");
    await call(["commit","-m","base"]);
    const base=await call(["log","--no-graph","-r","@-","-T","commit_id"]);
    const {rename,mkdir,symlink}=await import("node:fs/promises");
    await rename(join(temp,"old.txt"),join(temp,"new.txt"));
    await rm(join(temp,"delete.txt"));
    await writeFile(join(temp,"binary"),new Uint8Array([0,1,2,3]));
    await mkdir(join(temp,"ignored"));
    await writeFile(join(temp,"ignored/file"),"ignored");
    if(process.platform!=="win32") await symlink("new.txt",join(temp,"link"));
    const result=await scan();
    expect(result.files.find((f:any)=>f.path==="delete.txt").status).toBe("D");
    expect(result.files.find((f:any)=>f.path==="new.txt").status).toBe("R");
    expect(result.files.some((f:any)=>f.path.startsWith("ignored/"))).toBe(false);
    const binary=await call(["--ignore-working-copy","diff","--git","-r",result.commit,"--","binary"]);
    expect(binary).toContain("Binary files");
    if(process.platform!=="win32") expect(result.files.some((f:any)=>f.path==="link")).toBe(true);
    // Create two conflicting children, then merge them into a working-copy change.
    await call(["new",base]);
    await writeFile(join(temp,"conflict.txt"),"left\n");
    const left=(await scan()).commit;
    await call(["new",base]);
    await writeFile(join(temp,"conflict.txt"),"right\n");
    const right=(await scan()).commit;
    await call(["new",left,right]);
    expect((await scan()).files.find((f:any)=>f.path==="conflict.txt").status).toBe("U");
  } finally {await rm(temp,{recursive:true,force:true});}
});
