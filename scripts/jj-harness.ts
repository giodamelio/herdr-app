import { readFile } from "node:fs/promises";

// The native host supplies `herdr`; evaluate the same helper in the mod harness.
export const jjSource = (await readFile(new URL("../defaults/mods/worktree/jj.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "").replace(/^export /gm, "");
export const stripImports = (source: string) => source.replace(/^import .*;\n/gm, "");
export function integration(exec: Function, readTextFile: Function = async () => null, watchFolder: Function = () => new Promise(() => {})) {
  return new Function("exec", "readTextFile", "window", "watchFolder", `${jjSource}; return { jj, repoOf, jjInfo, checkouts, parseChanges, CHANGE_TEMPLATE, resolveRepo, workingFilesChanged, watchMetadata };`)(exec, readTextFile, () => ({ active: true }), watchFolder);
}
