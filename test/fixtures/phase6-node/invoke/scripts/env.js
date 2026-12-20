// Inert fixture (parsed, never executed): prints environment variables, one read in a required helper.
const { readEnv } = require("./helper");
console.log(process.env.B, process.env.C, readEnv());
