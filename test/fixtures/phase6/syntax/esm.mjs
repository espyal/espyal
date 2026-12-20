// ES module: imports, exports and top-level await. Inert fixture, never executed.
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import def, { a as b } from "./lib.mjs";

export const name = path.basename("x/y.txt");
export default function main() {
    return b + def;
}
export { readFile as read };
export * from "./other.mjs";

const text = await readFile(new URL("./data.txt", import.meta.url), "utf8");
const lazy = await import("./lazy.mjs");
console.log(text.length, lazy);
