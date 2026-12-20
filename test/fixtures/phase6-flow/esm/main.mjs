// Inert fixture (parsed, never executed): ESM imports of every form.
import def, { greeting, shout, yell } from "./lib.mjs";
import * as lib from "./lib.mjs";
import { readFileSync } from "node:fs";
import missing from "./nope.mjs";
const a = shout(greeting);
const b = lib.extra;
const c = def(process.argv[2]);
const d = yell("x");
const t = readFileSync(a);
const m = missing;
export { a, b, c, d, t, m };
