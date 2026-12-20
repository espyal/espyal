// Inert fixture (parsed, never executed): require of local modules and a builtin.
const lib = require("./lib.js");
const { run, label } = require("./obj.js");
const path = require("path");
const input = process.env.INPUT;
const out = lib.wrap(input);
const arr = run(out);
const p = path.join("dir", input);
console.log(out, arr, label, lib.name, p);
