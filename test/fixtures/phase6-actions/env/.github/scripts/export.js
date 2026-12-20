const fs = require("fs");

fs.appendFileSync(process.env.GITHUB_ENV, `NODE_RAW=${process.env.SOURCE}\n`);
