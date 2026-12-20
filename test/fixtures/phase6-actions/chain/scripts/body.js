const fs = require("fs");

fs.appendFileSync(process.env.GITHUB_OUTPUT, `${process.env.TITLE}\n`);
