const fs = require("fs");

console.log(fs.readFileSync("README.md", "utf8"));
console.log(fs.readFileSync(`${process.env.SOMEWHERE}/x.txt`, "utf8"));
