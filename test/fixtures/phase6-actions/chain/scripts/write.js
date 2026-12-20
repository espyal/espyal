const fs = require("fs");

fs.writeFileSync("out.txt", process.env.TITLE);
