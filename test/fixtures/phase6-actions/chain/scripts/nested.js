const fs = require("fs");

fs.appendFileSync("nested.txt", process.env.TITLE);
