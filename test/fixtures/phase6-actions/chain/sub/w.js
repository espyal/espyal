const fs = require("fs");

fs.writeFileSync("rel.txt", process.env.TITLE);
