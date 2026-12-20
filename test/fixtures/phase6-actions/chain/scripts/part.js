const fs = require("fs");

fs.appendFileSync(process.env.GITHUB_OUTPUT, `b=${process.env.TITLE}\n`);
