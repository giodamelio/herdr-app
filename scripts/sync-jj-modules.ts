// Mods can import only their own files. Keep clones self-contained without
// expanding the native module API or bypassing the runtime's import boundary.
import { readFile, writeFile } from "node:fs/promises";
export const jjMods = ["changes", "files", "spaces", "sheet-side", "menu"];
export const jjHelper = new URL("../defaults/mods/worktree/jj.js", import.meta.url);
if (import.meta.main) {
  const source = await readFile(jjHelper, "utf8");
  for (const mod of jjMods) await writeFile(new URL(`../defaults/mods/${mod}/jj.js`, import.meta.url), source);
}
