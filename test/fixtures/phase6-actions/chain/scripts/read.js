const fs = require("fs");

const data = fs.readFileSync("data.txt", "utf8");
fs.appendFileSync(process.env.GITHUB_OUTPUT, `data=${data}\n`);
