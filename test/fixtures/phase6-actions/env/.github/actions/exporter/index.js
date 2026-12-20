const core = require("@actions/core");
const fs = require("fs");

core.exportVariable("TOOLKIT", process.env.SOURCE);
fs.appendFileSync(process.env.GITHUB_ENV, `RAW=${process.env.SOURCE}\n`);
